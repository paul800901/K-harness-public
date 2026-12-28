"""Exercise the actual Win32 messages between processes. No physical keys, clipboard or focus."""
import ctypes as c
import runpy
import subprocess
import sys
from pathlib import Path
import os

module = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/desktop-input.py"))
insert = module["insert_text"]
w, win, send, read = (module[k] for k in ("w", "win", "message", "value"))
original = "原𠮷稿[替換]結尾"
api = insert.__globals__
if len(sys.argv) > 1:
    rich = c.WinDLL("Msftedit.dll")
    create = win("CreateWindowExW", w.HWND, w.DWORD, w.LPCWSTR, w.LPCWSTR, w.DWORD,
                 c.c_int, c.c_int, c.c_int, c.c_int, w.HWND, w.HMENU, w.HINSTANCE, w.LPVOID)
    handle = create(0, sys.argv[1], original, int(sys.argv[2]), 0, 0, 1300, 200, w.HWND(-3), None, None, None)
    assert handle
    send(handle, 0xB1, 5, 7)
    print(os.getpid(), handle, flush=True)
    msg = w.MSG()
    while module["user"].GetMessageW(c.byref(msg), None, 0, 0) > 0:
        module["user"].DispatchMessageW(c.byref(msg))
    sys.exit()

for kind, style in (("Edit", 0xc4), ("RICHEDIT50W", 0xc4), ("Edit", 0x40),
                    ("Edit", 0x60), ("Edit", 0x840), ("Static", 0)):
    with subprocess.Popen([sys.executable, "-I", "-B", __file__, kind, str(style)], stdout=subprocess.PIPE,
                          text=True, creationflags=subprocess.CREATE_NO_WINDOW) as proc:
        child, h = map(int, proc.stdout.readline().split())
        pid = w.DWORD()
        tid = win("GetWindowThreadProcessId", w.DWORD, w.HWND, c.POINTER(w.DWORD))(h, c.byref(pid))
        assert tid and pid.value == child
        try:
            # Simulate the foreground only. The cross-process text and selection calls stay real.
            def info(_, pointer):
                pointer._obj.active, pointer._obj.focus = 99, h
                return True

            def title(_, buf, length):
                buf.value = "*test" if style == 0xc4 and read(h) != original else "test"
                return len(buf.value)

            api.update(foreground=lambda: 99, gui_info=info, root=lambda *_: 99,
                       visible=lambda _: True, title_of=title, focused=module["focused"],
                       style_of=module["style_of"])
            assert insert("other", "失焦").startswith("未寫入")
            text = "繁中，。：！「𠮷」\n第二行\n\n最後一行"
            if style == 0xc4:
                api["style_of"] = lambda *args: module["style_of"](*args) | (0x200000 if read(h) != original else 0)
                expected = "原𠮷稿[" + text.replace("\n", "\r\n") + "]結尾"
                api["MAX_READ_UNITS"] = len(expected.encode("utf-16-le")) // 2 - 1
                assert insert("test", text).startswith("未寫入")
                assert read(h) == original
                api["MAX_READ_UNITS"] = module["MAX_READ_UNITS"]
            result = insert("test", text)
            if style == 0xc4:
                assert result.startswith("已插入"), result
                assert read(h) == "原𠮷稿[" + text.replace("\n", "\r\n") + "]結尾", repr(read(h))
                assert send(h, 0xba) == 4
                send(h, 0x304)
                assert read(h) == original
                sequence = iter(((99, h), None))
                api["focused"] = lambda title=None: next(sequence)
                assert insert("test", "失焦").startswith("未寫入")
                assert read(h) == original
                api["focused"] = module["focused"]
                send(h, 0xB1, 5, 7)
                assert insert("test", text).startswith("已插入")
                assert insert("test", "再寫").startswith("未寫入")
                assert insert("*test", "再寫").startswith("已插入")
                assert read(h).endswith("最後一行再寫]結尾")
                sequence = iter(((99, h), (99, h), (100, h)))
                api["focused"] = lambda title=None: next(sequence)
                assert insert("*test", "換視窗").startswith("寫入結果不明")
            else:
                assert result.startswith("未寫入")
                if style != 0x60:  # Windows blocks cross-process password text reads.
                    assert read(h) == original
                if style != 0x40:
                    assert insert("test", "單行").startswith("未寫入")
            print(kind, style, result)
        finally:
            win("PostThreadMessageW", w.BOOL, w.DWORD, w.UINT, w.WPARAM, w.LPARAM)(tid, 0x12, 0, 0)
            proc.wait(timeout=4)
