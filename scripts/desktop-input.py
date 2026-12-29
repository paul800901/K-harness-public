"""Foreground-only tools in the existing Windows-MCP server. No keys or clipboard."""
import ctypes as c
from ctypes import wintypes as w
import os
import threading
import time

user = c.WinDLL("user32", use_last_error=True)
MAX_READ_UNITS = 500_000


class GuiInfo(c.Structure):
    _fields_ = [("cbSize", w.DWORD), ("flags", w.DWORD)] + [
        (field, w.HWND) for field in ("active", "focus", "capture", "menu", "move", "caret")
    ] + [("caretRect", w.RECT)]


def win(name, result, *args):
    fn = getattr(user, name)
    fn.argtypes, fn.restype = args, result
    return fn


foreground = win("GetForegroundWindow", w.HWND)
window_thread = win("GetWindowThreadProcessId", w.DWORD, w.HWND, c.POINTER(w.DWORD))
gui_info = win("GetGUIThreadInfo", w.BOOL, w.DWORD, c.POINTER(GuiInfo))
root = win("GetAncestor", w.HWND, w.HWND, w.UINT)
enabled = win("IsWindowEnabled", w.BOOL, w.HWND)
visible = win("IsWindowVisible", w.BOOL, w.HWND)
unicode_window = win("IsWindowUnicode", w.BOOL, w.HWND)
style_of = win("GetWindowLongW", w.LONG, w.HWND, c.c_int)
class_name = win("GetClassNameW", c.c_int, w.HWND, w.LPWSTR, c.c_int)
title_of = win("GetWindowTextW", c.c_int, w.HWND, w.LPWSTR, c.c_int)
send = win("SendMessageTimeoutW", w.LPARAM, w.HWND, w.UINT, w.WPARAM, w.LPARAM,
           w.UINT, w.UINT, c.POINTER(w.WPARAM))


def focused(title=None):
    top = foreground()
    info = GuiInfo(c.sizeof(GuiInfo))
    if (not top or not gui_info(0, c.byref(info)) or info.active != top
            or info.flags & 0x1e or not info.focus or root(info.focus, 2) != top
            or not visible(info.focus) or not enabled(info.focus)):
        return None
    if title is not None:
        buf = c.create_unicode_buffer(1024)
        if not 0 < title_of(top, buf, len(buf)) < len(buf) - 1 or buf.value != title:
            return None
    return top, info.focus


def message(hwnd, msg, wp=0, lp=0):
    result = w.WPARAM()
    if not send(hwnd, msg, wp, lp, 0x22, 800, c.byref(result)):  # ABORTIFHUNG | ERRORONEXIT
        raise OSError()
    return result.value


def value(hwnd):
    length = message(hwnd, 0x0E)
    if length > MAX_READ_UNITS:
        raise ValueError()
    buf = c.create_unicode_buffer(length + 2)
    n = message(hwnd, 0x0D, len(buf), c.addressof(buf))
    if n > length:
        raise ValueError()
    return buf.value


def selection(hwnd):
    start, end = w.DWORD(), w.DWORD()
    message(hwnd, 0xB0, c.addressof(start), c.addressof(end))
    return start.value, end.value


def editable(hwnd):
    style = style_of(hwnd, -16)
    if not style or style & (0x20 | 0x800) or message(hwnd, 0xD2):  # password / read-only
        return None
    return style & 4  # ES_MULTILINE. Scroll bars can change when the text grows.


def insert_text(window_title: str, text: str) -> str:
    """在已核對的前景原生 Edit / RichEdit 焦點處插入文字或取代選取內容。window_title 是完整視窗標題。
    保留剪貼簿，換行不按 Enter。不用於密碼、登入或終端機。結果不明不得重送。"""
    attempted = False
    try:
        if not text or "\0" in text:
            return "未寫入，文字空白或含空字元。"
        target = focused(window_title) if window_title and window_title.strip() else None
        if not target:
            return "未寫入，請重新核對視窗與欄位焦點。"
        _, hwnd = target
        name = c.create_unicode_buffer(128)
        class_name(hwnd, name, len(name))
        kind = name.value.lower()
        if kind not in ("edit", "richedit20w", "richedit50w") or not unicode_window(hwnd):
            return "未寫入，不支援這種欄位。"
        style = editable(hwnd)
        if style is None:
            return "未寫入，禁止操作此欄位。"
        lines = text.replace("\r\n", "\n").replace("\r", "\n")
        if "\n" in lines and not style & 4:
            return "未寫入，單行欄位不能換行。"
        replacement = lines.replace("\n", "\r\n")
        before = value(hwnd)
        a, b = selection(hwnd)
        # EM_GETSEL counts UTF-16 units. RichEdit offsets count a paragraph break as one.
        def internal(s):
            return s if kind == "edit" else s.replace("\r\n", "\r")
        data = internal(before).encode("utf-16-le")
        if not 0 <= a <= b <= len(data) // 2:
            return "未寫入，選取範圍已變動。"
        expected = (data[:a*2].decode("utf-16-le") + internal(replacement)
                    + data[b*2:].decode("utf-16-le"))
        units = len(expected.encode("utf-16-le")) // 2
        # RichEdit counts each paragraph once in EM_GETSEL but returns CRLF in WM_GETTEXT.
        read_units = units if kind == "edit" else units + expected.count("\r")
        if units > message(hwnd, 0xD5) or read_units > MAX_READ_UNITS:
            return "未寫入，超過欄位長度限制。"
        buf = c.create_unicode_buffer(replacement)
        if (editable(hwnd) != style or value(hwnd) != before or selection(hwnd) != (a, b)
                or focused(window_title) != target):
            return "未寫入，欄位或焦點已變動。"
        attempted = True
        message(hwnd, 0xC2, 1, c.addressof(buf))  # EM_REPLACESEL, undoable
        # A successful edit can add a dirty flag to the window title.
        if (focused() == target and editable(hwnd) == style
                and internal(value(hwnd)) == expected):
            return "已插入文字，欄位完整比對一致，未按送出。"
    except (OSError, ValueError):
        if not attempted:
            return "未寫入，無法核對欄位。"
    return "寫入結果不明，請檢查原欄位，不要重送。"


class NavigationStopped(Exception):
    pass


def active_window(title):
    hwnd = foreground()
    info = GuiInfo(c.sizeof(GuiInfo))
    buf = c.create_unicode_buffer(1024)
    pid = w.DWORD()
    thread = window_thread(hwnd, c.byref(pid))
    if (not hwnd or not thread or not pid.value or not visible(hwnd) or not enabled(hwnd)
            or not gui_info(0, c.byref(info)) or info.active != hwnd or info.flags & 0x1e
            or not 0 < title_of(hwnd, buf, len(buf)) < len(buf) - 1 or buf.value != title):
        raise NavigationStopped("前景視窗或標題不符。")
    return hwnd, thread, pid.value


def on_screen(node):
    return not node.IsOffscreen


def find_visible(hwnd, name):
    from windows_mcp import uia
    window = uia.ControlFromHandle(hwnd)
    condition = uia.CreatePropertyCondition(uia.PropertyId.NameProperty, name)
    found = None
    for node in window.FindAll(uia.TreeScope.TreeScope_Descendants, condition):
        if not on_screen(node) or node.IsPassword or node.Name != name:
            continue
        if found is not None:
            raise NavigationStopped("同一視窗有多個同名項目。")
        found = node
    return found


def navigation_action(node):
    from windows_mcp import uia
    kind = node.ControlType
    if kind in (uia.ControlType.ButtonControl, uia.ControlType.HyperlinkControl):
        pattern = node.GetPattern(uia.PatternId.InvokePattern)
        action = pattern.Invoke if pattern else None
    elif kind in (uia.ControlType.TabItemControl, uia.ControlType.ListItemControl):
        pattern = node.GetPattern(uia.PatternId.SelectionItemPattern)
        action = pattern.Select if pattern else None
    else:
        action = None
    if not action or not node.IsEnabled:
        raise NavigationStopped("目標無法安全導覽。")
    return action


def require_uncovered(node, name):
    from windows_mcp import uia
    if node.IsPassword or not on_screen(node) or node.Name != name:
        raise NavigationStopped("目標已改變。")
    # UIA can expose a control behind a floating window. Check the actual hit
    # before invoking the element itself, never replay a click by coordinates.
    bounds = node.BoundingRectangle
    if bounds.width() <= 0 or bounds.height() <= 0:
        raise NavigationStopped("目標沒有可核對的畫面範圍。")
    hit = uia.ControlFromPoint(bounds.xcenter(), bounds.ycenter())
    for _ in range(4):
        if not hit:
            break
        if uia.ControlsAreSame(hit, node):
            return
        hit = hit.GetParentControl()
    raise NavigationStopped("目標已被遮住或位置不符。")


def navigate_on_worker(title, names, timeout, stopped, fd):
    start = time.monotonic()
    verified = attempted = 0
    times = []

    def check():
        if active_window(title) != window:
            raise NavigationStopped("前景視窗已切換。")
        if time.monotonic() >= deadline:
            raise NavigationStopped("限時內未核對到目標。")
        if stopped.is_set() or os.fstat(fd).st_size:
            raise NavigationStopped("導覽已中斷。")

    try:
        window = active_window(title)
        deadline = start + timeout / 1000
        for i, name in enumerate(names):
            while True:
                check()
                node = find_visible(window[0], name)
                check()
                if node is not None:
                    break
                if not i and len(names) > 1:
                    raise NavigationStopped("起始目標不存在。")
                stopped.wait(min(0.08, max(0, deadline - time.monotonic())))
            require_uncovered(node, name)
            check()
            if i:
                verified += 1
            times.append(round((time.monotonic() - start) * 1000))
            if i == len(names) - 1:
                break
            if find_visible(window[0], names[i+1]) is not None:
                raise NavigationStopped("下一項已經可見，無法確認畫面轉換。")
            invoke = navigation_action(node)
            require_uncovered(node, name)
            check()
            attempted += 1
            deadline = time.monotonic() + timeout / 1000
            if not invoke(waitTime=0):
                raise NavigationStopped("未確認程式是否接受導覽。")
        reason = None
    except NavigationStopped as exc:
        reason = str(exc)
    except Exception:
        reason = "視窗或控制項無法確認。"
    result = dict(status="stopped" if reason else "verified", attemptedSteps=attempted,
                  verifiedSteps=verified, observedMs=times, elapsedMs=round((time.monotonic()-start)*1000))
    if reason:
        result["reason"] = reason + "先核對畫面，勿重送已嘗試的動作。"
    else:
        result["visible"] = names[-1]
    return result


async def navigate(window_title: str, path: list[str], timeout_ms: int = 3000) -> dict:
    """同一前景視窗的低風險導覽。先核對完整標題，path 依序填唯一可見的控制項全名，
    例如 ["進階","顯示","字型大小"]。按鈕或連結用啟動，分頁或清單項目用選取。
    每步等下一項新出現才繼續，最後一項只核對、不按。只有一項時只等候。
    不用於送出、刪除、交易、登入、權限或其他敏感操作。中斷或未確認勿重送。"""
    from windows_mcp.infrastructure.thread_affinity import run_uia_affine
    if (not window_title.strip() or "\0" in window_title or not 1 <= len(path) <= 5
            or any(not s.strip() or "\0" in s or len(s) > 256 for s in path)
            or len(set(path)) != len(path) or type(timeout_ms) is not int or not 1 <= timeout_ms <= 8000):
        raise ValueError("請提供前景完整標題、1–5 個相異項目及每步 1–8000 毫秒的等待上限。")
    try:
        fd = os.open(os.environ["K_DESKTOP_INTERRUPT"],
                     os.O_CREAT | os.O_EXCL | os.O_TEMPORARY | os.O_RDWR | os.O_BINARY)
    except (KeyError, OSError):
        return dict(status="stopped", attemptedSteps=0, verifiedSteps=0, reason="其他導覽中或無法建立停止訊號。")
    stopped = threading.Event()
    # Cancelling the await can abandon a running UIA thread. Only the owner
    # closes the signal, so a second call cannot take it while that thread exits.
    ownership = threading.Lock()
    started = False

    def worker():
        nonlocal started
        with ownership:
            if stopped.is_set():
                return
            started = True
        try:
            return navigate_on_worker(window_title, path, timeout_ms, stopped, fd)
        finally:
            os.close(fd)

    try:
        return await run_uia_affine(worker)
    finally:
        with ownership:
            stopped.set()
            if not started:
                os.close(fd)


if __name__ == "__main__":
    from windows_mcp import __main__ as server
    build = getattr(server, "_build_mcp", None)
    if callable(build):
        build().tool(name="InsertText")(insert_text)
        if os.environ.get("K_DESKTOP_INTERRUPT"):
            build().tool(name="Navigate")(navigate)
    else:
        import sys
        print("Windows-MCP 未提供既有擴充入口，未載入 InsertText。", file=sys.stderr)
    server.main()
