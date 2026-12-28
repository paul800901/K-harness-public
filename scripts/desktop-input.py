"""One extra tool in the existing Windows-MCP server. Never type keys or access the clipboard."""
import ctypes as c
from ctypes import wintypes as w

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


if __name__ == "__main__":
    from windows_mcp import __main__ as server
    build = getattr(server, "_build_mcp", None)
    if callable(build):
        build().tool(name="InsertText")(insert_text)
    else:
        import sys
        print("Windows-MCP 未提供既有擴充入口，未載入 InsertText。", file=sys.stderr)
    server.main()
