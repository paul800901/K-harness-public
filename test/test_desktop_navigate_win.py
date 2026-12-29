"""Private-desktop integration probe; run with K_TEST_SCRATCH from test/scratch.mjs.

The private desktop is never switched to. Foreground, offscreen and hit-testing
checks are substituted: UIA discovery and Invoke remain real Windows calls.
"""
import asyncio
import ctypes as c
from ctypes import wintypes as w
import os
from pathlib import Path
import runpy
import subprocess
import sys
import threading
import time
import uuid

if sys.platform != "win32":
    raise SystemExit("Windows only")

user = c.WinDLL("user32", use_last_error=True)
kernel = c.WinDLL("kernel32", use_last_error=True)


def api(dll, name, result, *args):
    fn = getattr(dll, name)
    fn.restype, fn.argtypes = result, args
    return fn


create_desktop = api(user, "CreateDesktopW", w.HANDLE, w.LPCWSTR, w.LPCWSTR,
                     c.c_void_p, w.DWORD, w.DWORD, c.c_void_p)
close_desktop = api(user, "CloseDesktop", w.BOOL, w.HANDLE)
create_window = api(user, "CreateWindowExW", w.HWND, w.DWORD, w.LPCWSTR, w.LPCWSTR,
                    w.DWORD, c.c_int, c.c_int, c.c_int, c.c_int, w.HWND, w.HMENU,
                    w.HINSTANCE, c.c_void_p)
defproc = api(user, "DefWindowProcW", c.c_ssize_t, w.HWND, w.UINT, w.WPARAM, w.LPARAM)
destroy = api(user, "DestroyWindow", w.BOOL, w.HWND)
post = api(user, "PostMessageW", w.BOOL, w.HWND, w.UINT, w.WPARAM, w.LPARAM)
set_timer = api(user, "SetTimer", c.c_size_t, w.HWND, c.c_size_t, w.UINT, c.c_void_p)
kill_timer = api(user, "KillTimer", w.BOOL, w.HWND, c.c_size_t)
module_handle = api(kernel, "GetModuleHandleW", w.HMODULE, w.LPCWSTR)
WNDPROC = c.WINFUNCTYPE(c.c_ssize_t, w.HWND, w.UINT, w.WPARAM, w.LPARAM)


class WNDCLASS(c.Structure):
    _fields_ = [("style", w.UINT), ("proc", WNDPROC), ("extra_class", c.c_int),
                ("extra_window", c.c_int), ("instance", w.HINSTANCE), ("icon", w.HICON),
                ("cursor", w.HANDLE), ("background", w.HANDLE), ("menu", w.LPCWSTR),
                ("name", w.LPCWSTR)]


register = api(user, "RegisterClassW", w.ATOM, c.POINTER(WNDCLASS))
get_message = api(user, "GetMessageW", c.c_int, c.POINTER(w.MSG), w.HWND, w.UINT, w.UINT)
dispatch = api(user, "DispatchMessageW", c.c_ssize_t, c.POINTER(w.MSG))
quit_message = api(user, "PostQuitMessage", None, c.c_int)


def child(cancel):
    scratch = Path(os.environ["K_TEST_SCRATCH"])
    (scratch / ".runtime").mkdir(exist_ok=True)
    project = Path(__file__).resolve().parents[1]
    helper_code = ("import {desktopStopSignal} from './src/desktop-control-mcp.mjs'; "
                   "const s=desktopStopSignal(process.argv[1]); console.log(s.file); "
                   "process.stdin.once('data',()=>{s.interrupt();console.log('done');});")
    helper = subprocess.Popen(["node", "--input-type=module", "-e", helper_code, str(scratch)],
                              cwd=project, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True, encoding="utf-8",
                              creationflags=subprocess.CREATE_NO_WINDOW)
    signal = Path(helper.stdout.readline().strip())
    assert signal.parent == scratch / ".runtime" and not signal.exists()
    os.environ["K_DESKTOP_INTERRUPT"] = str(signal)
    script = Path(__file__).resolve().parents[1] / "scripts" / "desktop-input.py"
    ns = runpy.run_path(str(script))
    navigate = ns["navigate"]
    shared = navigate.__globals__
    ready = threading.Event()
    state = {"hwnd": None, "clicks": []}
    first_clicked = threading.Event()
    title = "K private UIA probe " + uuid.uuid4().hex
    instance = module_handle(None)

    def gui():
        @WNDPROC
        def proc(hwnd, msg, wp, lp):
            if msg == 0x0111:  # WM_COMMAND from native BUTTON
                ident = wp & 0xffff
                state["clicks"].append(ident)
                if ident == 1:
                    first_clicked.set()
                if ident in (1, 2):
                    set_timer(hwnd, ident, 250, None)
                return 0
            if msg == 0x0113:  # delayed next stage
                kill_timer(hwnd, wp)
                ident = int(wp) + 1
                create_window(0, "BUTTON", chr(64 + ident), 0x50000000,
                              10, 10 + ident * 40, 120, 30, hwnd, ident, instance, None)
                return 0
            if msg == 0x0010:
                destroy(hwnd)
                return 0
            if msg == 0x0002:
                quit_message(0)
                return 0
            return defproc(hwnd, msg, wp, lp)

        cls = "KPrivateProbe" + uuid.uuid4().hex
        wc = WNDCLASS(0, proc, 0, 0, instance, None, None, None, None, cls)
        if not register(c.byref(wc)):
            raise c.WinError(c.get_last_error())
        hwnd = create_window(0, cls, title, 0x10cf0000, 10, 10, 300, 300,
                             None, None, instance, None)
        if not hwnd:
            raise c.WinError(c.get_last_error())
        state["hwnd"] = hwnd
        if not create_window(0, "BUTTON", "A", 0x50000000, 10, 50, 120, 30,
                             hwnd, 1, instance, None):
            raise c.WinError(c.get_last_error())
        ready.set()
        msg = w.MSG()
        while get_message(c.byref(msg), None, 0, 0) > 0:
            dispatch(c.byref(msg))

    thread = threading.Thread(target=gui, daemon=True)
    thread.start()
    if not ready.wait(5):
        raise RuntimeError("private window failed to start")

    # Private desktops cannot be the user's foreground and have no meaningful
    # screen hit-test. Scope lookup strictly to the HWND created by this test.
    shared["active_window"] = lambda actual_title: (state["hwnd"], 1, 1) if actual_title == title else None

    shared["on_screen"] = lambda node: True
    shared["require_uncovered"] = lambda node, name: None
    try:
        def interrupt():
            if not first_clicked.wait(5):
                return
            helper.stdin.write("stop\n")
            helper.stdin.flush()
            assert helper.stdout.readline().strip() == "done"
        stopper = None
        if cancel:
            stopper = threading.Thread(target=interrupt)
            stopper.start()
        result = asyncio.run(navigate(title, ["A", "B", "C"], 3000))
        if stopper:
            stopper.join(6)
            assert not stopper.is_alive()
            assert result["status"] == "stopped" and "中斷" in result["reason"], result
            assert result["attemptedSteps"] == 1 and result["verifiedSteps"] == 0, result
            assert state["clicks"] == [1], state
            print("interrupted after A:", result, flush=True)
        else:
            assert result["status"] == "verified", result
            assert result["attemptedSteps"] == 2 and result["verifiedSteps"] == 2, result
            assert state["clicks"] == [1, 2], state
            assert result["observedMs"][1] >= 150 and result["observedMs"][2] - result["observedMs"][1] >= 150, result
            print("delayed A -> B -> C:", result, flush=True)
        assert not signal.exists()
    finally:
        post(state["hwnd"], 0x10, 0, 0)
        thread.join(5)
        assert not thread.is_alive()
        if helper.poll() is None:
            helper.stdin.close()
            helper.wait(timeout=5)
        assert helper.returncode == 0, helper.stderr.read()


def parent():
    scratch = os.environ.get("K_TEST_SCRATCH")
    if not scratch or not Path(scratch).is_dir():
        raise SystemExit("Set K_TEST_SCRATCH to a test/scratch.mjs directory")
    name = "KProbe-" + uuid.uuid4().hex
    desktop = create_desktop(name, None, None, 0, 0x01ff, None)
    if not desktop:
        raise c.WinError(c.get_last_error())
    try:
        startup = subprocess.STARTUPINFO()
        startup.lpDesktop = name
        for mode in ("success", "cancel"):
            proc = subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", __file__, "--child", mode],
                                  startupinfo=startup, creationflags=subprocess.CREATE_NO_WINDOW,
                                  capture_output=True, text=True, encoding="utf-8", timeout=30)
            print(proc.stdout, end="")
            print(proc.stderr, end="", file=sys.stderr)
            if proc.returncode:
                raise SystemExit(proc.returncode)
    finally:
        if not close_desktop(desktop):
            raise c.WinError(c.get_last_error())


if __name__ == "__main__":
    child(sys.argv[2] == "cancel") if len(sys.argv) == 3 and sys.argv[1] == "--child" else parent()
