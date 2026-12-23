"""
CRONUS HANDS — the stdio MCP server that gives her a body.

Speaks newline-delimited JSON-RPC 2.0 over stdin/stdout, exactly the wire
protocol McpClientService.ts expects (initialize → tools/list → tools/call).
Same proven shape as Taskboard's `taskboard.exe mcp`; this one is Python
because the Win32 layer (SendInput / EnumWindows / SetCursorPos) is ctypes-
clean and Cronus already runs Python sidecars (kokoro_server.py).

Tools (all coords are SCREEN pixels, primary-monitor space):
  hands_click(x, y[, button])        move + click (left/right/double)
  hands_type(text)                   type text into the focused field
  hands_scroll(dx, dy)               wheel scroll (positive = down)
  hands_hotkey(keys)                 modifier combo, e.g. "Ctrl+S", "Alt+Tab"
  hands_press_key(key)               a single key: Escape, Enter, Tab, arrows…
  hands_launch(app)                  start an app/window by name or path
  hands_highlight(x, y, w, h)        draw an overlay box, fade it out
  hands_window_list()                enumerate visible top-level windows

Design rule (learned from the orb + CRN-1 subtask #1):
  Eyes SEES, hands ACTS. Hands never needs the screen — coordinates come
  from the model or from Alan reading the screen. No vision dependency here,
  which is exactly why hands builds FIRST: it's testable with zero eyes.

Run:  python hands_server.py        (stdin/stdout JSON-RPC; stderr = log)
"""

import ctypes
import ctypes.wintypes as wt
import json
import os
import subprocess
import sys
import threading
import time

# ── Win32 plumbing ──────────────────────────────────────────────────────────

user32 = ctypes.windll.user32
kernel32 = ctypes.windll.kernel32  # GetModuleHandleW lives here, NOT user32

# DPI AWARENESS (2026-12-22, solved by Alan's eyes: "it lands bottom right").
# Python defaults to DPI-UNAWARE: Windows virtualizes our whole coordinate
# space to 1707x960 LOGICAL pixels while the screen is physically 2560x1440
# at 150%. Cronus measures and Alan thinks in PHYSICAL pixels, so a box aimed
# at physical center (1280,720) got scaled 1.5x by DWM and landed toward the
# bottom-right. Declare PER_MONITOR_AWARE_V2 at import so every coordinate
# every tool uses is physical — the docstring contract, finally true.
def _enable_dpi_awareness():
    try:
        user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))  # PER_MONITOR_AWARE_V2
    except Exception:  # pre-Win10-1703 or locked-down: fall back to system-aware
        try:
            user32.SetProcessDPIAware()
        except Exception:
            pass  # worst case: stay unaware, coords virtualize as before

_enable_dpi_awareness()

# SendInput input-struct types
INPUT_MOUSE = 0
INPUT_KEYBOARD = 1

# Mouse flags
MOUSEEVENTF_MOVE = 0x0001
MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010
MOUSEEVENTF_WHEEL = 0x0800
MOUSEEVENTF_ABSOLUTE = 0x8000

# Virtual key codes for keyboard SendInput (a subset — everything else maps
# by VK_* constants; full table below).
VK = {
    "backspace": 0x08, "tab": 0x09, "enter": 0x0D, "shift": 0x10,
    "ctrl": 0x11, "control": 0x11, "alt": 0x12, "pause": 0x13,
    "capslock": 0x14, "escape": 0x1B, "esc": 0x1B, "space": 0x20,
    "pageup": 0x21, "pagedown": 0x22, "end": 0x23, "home": 0x24,
    "left": 0x25, "up": 0x26, "right": 0x27, "down": 0x28,
    "select": 0x29, "print": 0x2A, "execute": 0x2B, "printscreen": 0x2C,
    "insert": 0x2D, "delete": 0x2E, "help": 0x2F,
    "0": 0x30, "1": 0x31, "2": 0x32, "3": 0x33, "4": 0x34,
    "5": 0x35, "6": 0x36, "7": 0x37, "8": 0x38, "9": 0x39,
    "a": 0x41, "b": 0x42, "c": 0x43, "d": 0x44, "e": 0x45,
    "f": 0x46, "g": 0x47, "h": 0x48, "i": 0x49, "j": 0x4A,
    "k": 0x4B, "l": 0x4C, "m": 0x4D, "n": 0x4E, "o": 0x4F,
    "p": 0x50, "q": 0x51, "r": 0x52, "s": 0x53, "t": 0x54,
    "u": 0x55, "v": 0x56, "w": 0x57, "x": 0x58, "y": 0x59,
    "z": 0x5A, "lwin": 0x5B, "win": 0x5B, "rwin": 0x5C,
    "sleep": 0x5F, "numpad0": 0x60, "numpad1": 0x61, "numpad2": 0x62,
    "numpad3": 0x63, "numpad4": 0x64, "numpad5": 0x65, "numpad6": 0x66,
    "numpad7": 0x67, "numpad8": 0x68, "numpad9": 0x69,
    "multiply": 0x6A, "add": 0x6B, "separator": 0x6C, "subtract": 0x6D,
    "decimal": 0x6E, "divide": 0x6F,
    "f1": 0x70, "f2": 0x71, "f3": 0x72, "f4": 0x73, "f5": 0x74,
    "f6": 0x75, "f7": 0x76, "f8": 0x77, "f9": 0x78, "f10": 0x79,
    "f11": 0x7A, "f12": 0x7B, "f13": 0x7C, "f14": 0x7D, "f15": 0x7E,
    "numlock": 0x90, "scrolllock": 0x91,
    "lshift": 0xA0, "rshift": 0xA1, "lctrl": 0xA2, "rctrl": 0xA3,
    "lalt": 0xA4, "ralt": 0xA5,
    "semicolon": 0xBA, "plus": 0xBB, "comma": 0xBC, "minus": 0xBD,
    "period": 0xBE, "slash": 0xBF, "grave": 0xC0,
    "openbracket": 0xDB, "backslash": 0xDC, "closebracket": 0xDD,
    "quote": 0xDE,
}

# Named keys that send_key() accepts but that aren't single VKs.
# (Arrows, letters, digits, F-keys, modifiers all resolve via VK above.)


class POINT(ctypes.Structure):
    _fields_ = [("x", wt.LONG), ("y", wt.LONG)]


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ("dx", wt.LONG), ("dy", wt.LONG), ("mouseData", wt.DWORD),
        ("dwFlags", wt.DWORD), ("time", wt.DWORD), ("dwExtraInfo", ctypes.c_void_p),
    ]


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", wt.WORD), ("wScan", wt.WORD), ("dwFlags", wt.DWORD),
        ("time", wt.DWORD), ("dwExtraInfo", ctypes.c_void_p),
    ]


class _INPUT_UNION(ctypes.Union):
    _fields_ = [("mi", MOUSEINPUT), ("ki", KEYBDINPUT)]


class INPUT(ctypes.Structure):
    _fields_ = [("type", wt.UINT), ("_pad", wt.ULONG), ("u", _INPUT_UNION)]


def _send(inputs):
    """SendInput with a list of INPUT structs. Returns count sent."""
    if not inputs:
        return 0
    sent = user32.SendInput(len(inputs), ctypes.byref(inputs[0]), ctypes.sizeof(INPUT))
    n = sent or 0
    if sent < len(inputs):
        # Retry the missing tail once after a beat — the classic stuck-key fix.
        # SendInput can silently drop events when the input queue is busy,
        # leaving a modifier logically DOWN forever (the ghost). Alan's
        # "I had to hit control to keep typing" bug, born right here.
        time.sleep(0.02)
        missing = inputs[sent:]
        sent2 = user32.SendInput(len(missing), ctypes.byref(missing[0]), ctypes.sizeof(INPUT))
        n = sent + (sent2 or 0)
        log(f"send retried: {sent}/{len(inputs)} -> {n}/{len(inputs)}")
    if n != len(inputs):  # partial after retry = still racy; log, don't spam
        log(f"send PARTIAL n={n}/{len(inputs)} events="
            + ",".join(f"{i.u.ki.wVk}:{'UP' if i.u.ki.dwFlags else 'DN'}" for i in inputs))
    return n


def _mouse(dx=0, dy=0, flags=0, data=0):
    return INPUT(type=INPUT_MOUSE, _pad=0,
                 u=_INPUT_UNION(mi=MOUSEINPUT(dx=dx, dy=dy, mouseData=data,
                                              dwFlags=flags, time=0, dwExtraInfo=None)))


# Keys that live on the extended (numpad-cluster) keyboard side. Without
# KEYEVENTF_EXTENDEDKEY, apps misread them (arrows become numpad 4/2/6...).
EXTENDED_VKS = {0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28,  # PgUp/Dn, Home/End, arrows
                0x2D, 0x2E,  # Ins, Del
                0x5B, 0x5C,  # LWin, RWin
                0x2A, 0x2B, 0x2F}  # PrintScreen, Execute, Help


def _key(vk, up=False):
    """Build one keyboard SendInput event.

    THE STUCK-KEY GHOST: sending wVk with wScan=0 works for Windows but old
    Win32 apps (Notepad, Notepad++) track key state BY SCAN CODE. The matching
    KEYUP then never lands in their internal state and the modifier stays
    logically down forever — typed text turns into Ctrl+letter chaos until the
    user physically hits the stuck key. Fix: always send the real scan code
    (MapVirtualKeyW) plus KEYEVENTF_EXTENDEDKEY for extended-cluster keys.
    """
    scan = user32.MapVirtualKeyW(vk, 0)  # MAPVK_VK_TO_VSC
    flags = 0x0002 if up else 0
    if vk in EXTENDED_VKS:
        flags |= 0x0001  # KEYEVENTF_EXTENDEDKEY
    return INPUT(type=INPUT_KEYBOARD, _pad=0,
                 u=_INPUT_UNION(ki=KEYBDINPUT(wVk=vk, wScan=scan,
                                              dwFlags=flags,
                                              time=0, dwExtraInfo=None)))


def _key_down(vk):
    return _key(vk, up=False)


def _key_up(vk):
    return _key(vk, up=True)


def _press(vk, dwell=0.02):
    """Press + release a key as TWO separate SendInput calls with a beat between.

    THE GHOST, PART 2: batching down+up in one SendInput event stream can lose
    the KEYUP in the target window's queue (old Win32 apps like Notepad digest
    synthetic events on their own thread — the up arrives mid-digest and is
    dropped, leaving the modifier logically DOWN forever). Splitting into two
    calls with a dwell lets the target window process each state change.
    Verified in the one-at-a-time battery, 2026-12-20.
    """
    _send([_key_down(vk)])
    time.sleep(dwell)
    _send([_key_up(vk)])


# ── screen geometry (for absolute mouse moves) ─────────────────────────────


def _screen_size():
    w = user32.GetSystemMetrics(0)   # SM_CXSCREEN
    h = user32.GetSystemMetrics(1)   # SM_CYSCREEN
    return w or 1920, h or 1080


def _move_cursor(x, y):
    sw, sh = _screen_size()
    # absolute coords are 0..57110 / 0..57110 across the primary monitor
    nx = int(round(x * 65535 / (sw - 1))) if sw > 1 else 0
    ny = int(round(y * 65535 / (sh - 1))) if sh > 1 else 0
    _send([_mouse(dx=nx, dy=ny, flags=MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE)])


def _get_cursor():
    p = POINT()
    user32.GetCursorPos(ctypes.byref(p))
    return p.x, p.y


# ── tool implementations ────────────────────────────────────────────────────


def tool_click(args):
    x = int(args.get("x", 0))
    y = int(args.get("y", 0))
    button = str(args.get("button", "left")).lower()
    double = bool(args.get("double", False))
    _move_cursor(x, y)
    time.sleep(0.03)  # let the cursor land before the click registers
    if button == "right":
        down, up = MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP
    else:
        down, up = MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP
    n_clicks = 2 if double else 1
    for i in range(n_clicks):
        _send([_mouse(flags=down)])
        time.sleep(0.02)
        _send([_mouse(flags=up)])
        if i < n_clicks - 1:
            time.sleep(0.06)
    cx, cy = _get_cursor()
    return f"clicked ({cx},{cy}) {button}" + (" (double)" if double else "")


def _activate(hwnd):
    """Force a window to the foreground. THE FOCUS THIEF, solved:
    SendInput fires at whatever window has focus — but our own app (Bionic/
    Cronus) usually holds it, so keystrokes fly into the void. Windows also
    refuses SetForegroundWindow from a background process. The reliable
    sequence: minimize+restore (resets the foreground lock), SetForegroundWindow,
    AttachThreadInput dance, then a real click in the client area to plant the
    caret. Verified in the battery, 2026-12-20: without this, typing landed
    nowhere; with it, full text lands."""
    user32.ShowWindow(hwnd, 6)   # SW_MINIMIZE — resets the fg-lock
    time.sleep(0.15)
    user32.ShowWindow(hwnd, 9)   # SW_RESTORE
    time.sleep(0.15)
    # The key insight: after min/restore, SetForegroundWindow works directly —
    # the AttachThreadInput dance is only needed when fg != hwnd (and when
    # both threads are the same, the dance is a no-op anyway).
    user32.SetForegroundWindow(hwnd)
    time.sleep(0.2)
    if user32.GetForegroundWindow() != hwnd:
        fg = user32.GetForegroundWindow()
        fg_tid = user32.GetWindowThreadProcessId(fg, None)
        our_tid = user32.GetWindowThreadProcessId(hwnd, None)
        user32.AttachThreadInput(our_tid, fg_tid, True)
        user32.SetForegroundWindow(hwnd)
        user32.BringWindowToTop(hwnd)
        user32.AttachThreadInput(our_tid, fg_tid, False)
        time.sleep(0.2)
    # physical click in the client area to plant the caret. NOTE: the click
    # itself can BOUNCE focus back to whatever window was foreground before
    # (the fg-lock again) — so re-assert foreground AFTER the click.
    rect = wt.RECT()
    user32.GetWindowRect(hwnd, ctypes.byref(rect))
    cx = rect.left + (rect.right - rect.left) // 2
    cy = rect.top + int((rect.bottom - rect.top) * 0.4)
    user32.SetCursorPos(cx, cy)
    time.sleep(0.1)
    user32.mouse_event(0x0002, 0, 0, 0, 0)  # LEFTDOWN
    time.sleep(0.04)
    user32.mouse_event(0x0004, 0, 0, 0, 0)  # LEFTUP
    time.sleep(0.2)
    if user32.GetForegroundWindow() != hwnd:
        user32.SetForegroundWindow(hwnd)
        time.sleep(0.15)
    return user32.GetForegroundWindow() == hwnd


def tool_type(args):
    text = str(args.get("text", ""))
    if not text:
        return "nothing to type"
    target = args.get("window")
    if target:
        hwnd = _find_hwnd_by_title(target)
        if hwnd is None:
            return f"no visible window matching {target!r}"
        activated = _activate(hwnd)
        if not activated:
            log(f"activate FAILED for {target!r} (hwnd={hwnd}); typing anyway")
        target_note = f" into {target!r}"
    else:
        target_note = " at current focus"

    # SendInput with KEYEVENTF_UNICODE sends the raw chars — the only reliable
    # way to get arbitrary text (incl. symbols, non-US layouts) into a field.
    KEYEVENTF_UNICODE = 0x0004

    # THE FRAGMENT BUG, SOLVED: a large SendInput batch (59+ events) is
    # rejected WHOLESALE — SendInput returns 0 and NOTHING lands. Small
    # batches work. So: send one char at a time with a short dwell. Slow but
    # complete — 43 chars in ~1.3s, invisible to the user.
    time.sleep(0.25)  # let the focused window finish activating
    # THE BLOCKING-TYPE BUG (2026-12-22, battery test 7b): char-per-call at
    # 30ms dwell made 720 chars take ~22s — over the client's 8s timeout — and
    # the server is single-threaded, so every OTHER hands call queued behind
    # the type and timed out too ("hands unresponsive"). Whole batches >59
    # events get rejected wholesale (fragment bug), but small chunks are fine:
    # 12 events/call with a short dwell types 720 chars in ~0.6s.
    events = []
    for ch in text:
        if ch == "\n":
            events.append(_key(VK["enter"]))
        elif ch == "\t":
            events.append(_key(VK["tab"]))
        else:
            events.append(INPUT(type=INPUT_KEYBOARD, _pad=0,
                        u=_INPUT_UNION(ki=KEYBDINPUT(
                            wVk=0, wScan=ord(ch),
                            dwFlags=KEYEVENTF_UNICODE, time=0, dwExtraInfo=None))))
    dropped = 0
    CHUNK = 12
    for i in range(0, len(events), CHUNK):
        chunk = events[i:i + CHUNK]
        sent = _send(chunk)  # helper retries the missing tail once
        if sent < len(chunk):
            dropped += len(chunk) - sent
            log(f"type chunk {i}: {sent}/{len(chunk)}")
        time.sleep(0.01)

    note = f", {dropped} chars dropped" if dropped else ""
    return f"typed {len(text)} chars{target_note}{note}"


def tool_scroll(args):
    dx = int(args.get("dx", 0))
    dy = int(args.get("dy", 0))
    WHEEL_DELTA = 120
    ins = []
    if dy:
        ins.append(_mouse(flags=MOUSEEVENTF_WHEEL, data=-dy * WHEEL_DELTA))
    if dx:
        ins.append(_mouse(flags=MOUSEEVENTF_WHEEL | 0x00010000, data=-dx * WHEEL_DELTA))
    n = _send(ins) if ins else 0
    return f"scrolled dx={dx} dy={dy}"


def _parse_combo(combo):
    """'Ctrl+S' → ['ctrl','s'] ; 'Alt+Tab' → ['alt','tab'] ; 'Ctrl+Shift+Esc' ok."""
    parts = [p.strip().lower() for p in combo.replace(" ", "+").split("+") if p.strip()]
    return parts


def _combo_to_vks(parts):
    """Map combo parts to VKs. Unknown token → best-effort passthrough."""
    vks = []
    for p in parts:
        if p in VK:
            vks.append(VK[p])
        elif len(p) == 1:
            vks.append(VK.get(p, 0))
        else:
            vks.append(0)
    return vks


def tool_hotkey(args):
    combo = str(args.get("keys", ""))
    parts = _parse_combo(combo)
    if not parts:
        return "no keys given"
    # THE FOCUS WAR (2026-12-22, battery test 6): Ctrl+A fired into the Cronus
    # HUD because hotkey had no target — only hands_type got a window param.
    # Same gap class as click/press_key; window param now on hotkey + press_key.
    target = args.get("window")
    if target:
        hwnd = _find_hwnd_by_title(target)
        if hwnd is None:
            return f"no visible window matching {target!r}"
        _activate(hwnd)
    vks = [v for v in _combo_to_vks(parts) if v]
    if not vks:
        return f"hotkey '{combo}': no recognized keys in combo"
    mods = vks[:-1]
    # Hold modifiers down, tap the final key, release modifiers in reverse —
    # each state change its own SendInput so the target window can't lose an up.
    # The finally block is GHOST INSURANCE: whatever happens (exception mid-
    # combo, partial send), every modifier goes back UP before we return —
    # a logically-down Ctrl is how the 2026-12-20 jam started.
    try:
        for vk in mods:
            _send([_key_down(vk)])
            time.sleep(0.015)
        _press(vks[-1])
    finally:
        for vk in reversed(mods):
            _send([_key_up(vk)])
            time.sleep(0.015)
    return f"hotkey {combo}"


def tool_press_key(args):
    key = str(args.get("key", "")).strip().lower()
    if not key:
        return "no key given"
    vk = VK.get(key)
    if vk is None:
        return f"unknown key '{key}'"
    target = args.get("window")
    if target:
        hwnd = _find_hwnd_by_title(target)
        if hwnd is None:
            return f"no visible window matching {target!r}"
        _activate(hwnd)
    _press(vk)
    return f"pressed {key}" + (f" into {target!r}" if target else "")


def tool_launch(args):
    app = str(args.get("app", "")).strip()
    if not app:
        return "no app given"
    # THE FALSE-POSITIVE LAUNCH (2026-12-22, hands battery test 2): `start "" "x"`
    # via cmd.exe returns instantly whether or not the target exists, so the
    # tool said "launched" twice with zero windows to show. Now: os.startfile
    # (ShellExecute) — resolves PATH names, full paths, URLs, and RAISES
    # synchronously on failure. Fallback to cmd start only if startfile balks.
    # And the return text itself demands window-list verification, because
    # spawn-success != window-exists.
    try:
        os.startfile(app)
    except OSError:
        try:
            subprocess.Popen(f'start "" "{app}"', shell=True)
        except Exception as e:  # noqa: BLE001
            return f"launch failed: {e}"
    except Exception as e:  # noqa: BLE001
        return f"launch failed: {e}"
    return (f"launched {app} — VERIFICATION REQUIRED: call hands_window_list and "
            f"confirm the app's window title actually appears before claiming success")


# Color name -> (R, G, B) for the highlight fill. GDI brushes take 0xBBGGRR.
HIGHLIGHT_COLORS = {
    "yellow": (255, 220, 40),
    "red": (230, 50, 50),
    "blue": (60, 140, 255),
    "green": (60, 220, 110),
    "white": (245, 245, 245),
}


def tool_highlight(args):
    x = int(args.get("x", 0))
    y = int(args.get("y", 0))
    w = int(args.get("w", 0))
    h = int(args.get("h", 0))
    ms = int(args.get("ms", 1200))
    color_name = str(args.get("color", "yellow")).lower()
    color = HIGHLIGHT_COLORS.get(color_name, HIGHLIGHT_COLORS["yellow"])
    # THE HEISENBUG (2026-12-22 ghost-box night — the longest hunt of it):
    # running the overlay-window code as a SCRIPT-launched process crashes it
    # (AV 0xC0000409 in wndproc; 3/3 plain, and the same file with a debug
    # print inside wndproc is 3/3 clean — timing/allocation-sensitive, mechanism
    # never fully pinned). Drawing INSIDE the JSON-RPC server process also
    # crashes (12/12). The ONLY configuration that survived every matrix —
    # 17/17 clean across bare children, hidden spawns, DEVNULL stdio, piped
    # and console — is: `python -c` launch + module IMPORT + background-thread
    # pump. So that is exactly what we spawn: a tiny inline helper that imports
    # this very file and paints the box on a thread, then exits after expiry.
    # Fire-and-forget; bonus: a misbehaving box can never kill the server.
    helper_dir = os.path.dirname(os.path.abspath(__file__))
    c_code = (
        "import sys, threading, time\n"
        "sys.path.insert(0, %s)\n"
        "import hands_server as hs\n"
        "threading.Thread(target=lambda: hs._draw_highlight(%d, %d, %d, %d, %d, %s), "
        "daemon=True).start()\n"
        "time.sleep(%f)\n"
    ) % (repr(helper_dir), x, y, w, h, ms, repr(color), ms / 1000.0 + 2.0)
    try:
        subprocess.Popen([sys.executable, "-u", "-c", c_code],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         creationflags=0x08000000)  # CREATE_NO_WINDOW — no console flash
    except Exception as e:  # noqa: BLE001
        return f"hands error: could not spawn box helper: {e}"
    return f"highlighting ({x},{y}) {w}x{h} for {ms}ms"


def _draw_highlight(x, y, w, h, ms, color):
    """Highlight box via Win32 (no extra deps).

    GHOST-BOX HISTORY — five bugs, all found by probing, none by reading:
    1. Z-order: window sat below everything (no WS_EX_TOPMOST, SetWindowPos 0).
    2. No message pump: window existed but WM_PAINT never dispatched — DWM
       composited an EMPTY surface. Screenshots saw the box; eyes saw nothing.
    3. Wrong DLL: GetModuleHandleW is kernel32, not user32.
    4. ctypes struct assignment: a WINFUNCTYPE can't go into a c_void_p field
       directly — must ctypes.cast(fn, c_void_p) AND keep the callable alive.
    5. THE GHOST: WS_EX_LAYERED + alpha with NO paint handler = invisible box.
       Fix: real WM_PAINT with a solid GDI brush fill. Verified by probe +
       eyes on 2026-12-20 (white box visible on primary monitor).
    """
    from ctypes import wintypes

    WS_EX_LAYERED = 0x80000
    WS_EX_TOPMOST = 0x00000008
    WS_EX_TOOLWINDOW = 0x00000080  # NO taskbar button — an overlay is not an app
    WS_POPUP = 0x80000000
    SWP_NOACTIVATE = 0x0010
    SWP_SHOWNOACTIVATE = 4
    HWND_TOPMOST = -1
    WM_HIGHLIGHT_CLOSE = 0x8001  # WM_APP+1 — same-thread close request

    class WNDCLASSEXW(ctypes.Structure):
        _fields_ = [("cbSize", wt.UINT), ("style", wt.UINT),
                    ("lpfnWndProc", ctypes.c_void_p), ("cbClsExtra", wt.INT),
                    ("cbWndExtra", wt.INT), ("hInstance", wt.HINSTANCE),
                    ("hIcon", wt.HANDLE), ("hCursor", wt.HANDLE),
                    ("hbrBackground", wt.HBRUSH), ("lpszMenuName", wt.LPCWSTR),
                    ("lpszClassName", wt.LPCWSTR), ("hIconSm", wt.HANDLE)]

    class PAINTSTRUCT(ctypes.Structure):
        _fields_ = [("hdc", wt.HDC), ("erase", wt.BOOL), ("ps", wt.RECT)]

    user32.DefWindowProcW.restype = ctypes.c_ssize_t
    user32.DefWindowProcW.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM]
    # 64-BIT HYGIENE (2026-12-22 crash hunt, bisected old-vs-new: the OLD code
    # segfaulted 1-in-3 runs, this is pre-existing, not the stuck-box edit).
    # Without argtypes/restype, ctypes assumes 32-bit C ints — every HWND and
    # HINSTANCE got truncated, then sign-extended back to 64 bits on the NEXT
    # call. Any handle above 0x7FFFFFFF became garbage -> intermittent AV
    # (exit 0xC0000409 / SIGSEGV) that killed the whole server mid-highlight.
    # That is why the box sometimes rendered and sometimes took the process
    # down with it. Every call in this path now declares its true types.
    kernel32.GetModuleHandleW.restype = wt.HINSTANCE
    user32.RegisterClassExW.argtypes = [ctypes.POINTER(WNDCLASSEXW)]
    user32.RegisterClassExW.restype = wt.WORD  # ATOM = c_ushort
    user32.CreateWindowExW.argtypes = [wt.DWORD, wt.LPCWSTR, wt.LPCWSTR, wt.DWORD,
                                       ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                       wt.HWND, wt.HANDLE, wt.HINSTANCE, ctypes.c_void_p]  # lpParam: None allowed
    user32.CreateWindowExW.restype = wt.HWND
    user32.IsWindow.argtypes = [wt.HWND]; user32.IsWindow.restype = wt.BOOL
    user32.IsWindowVisible.argtypes = [wt.HWND]; user32.IsWindowVisible.restype = wt.BOOL
    user32.ShowWindow.argtypes = [wt.HWND, ctypes.c_int]; user32.ShowWindow.restype = wt.BOOL
    user32.SetWindowPos.argtypes = [wt.HWND, wt.HWND, ctypes.c_int, ctypes.c_int,
                                    ctypes.c_int, ctypes.c_int, wt.UINT]
    user32.SetWindowPos.restype = wt.BOOL
    user32.PostMessageW.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM]
    user32.PostMessageW.restype = wt.BOOL
    user32.DestroyWindow.argtypes = [wt.HWND]; user32.DestroyWindow.restype = wt.BOOL
    user32.GetMessageW.argtypes = [ctypes.POINTER(wt.MSG), wt.HWND, wt.UINT, wt.UINT]
    user32.TranslateMessage.argtypes = [ctypes.POINTER(wt.MSG)]
    user32.DispatchMessageW.argtypes = [ctypes.POINTER(wt.MSG)]  # real API takes const MSG* — byref, NOT by-value
    user32.DispatchMessageW.restype = ctypes.c_ssize_t  # LRESULT; not in wintypes
    # paint path (called from wndproc, same truncation hazard)
    user32.BeginPaint.argtypes = [wt.HWND, ctypes.POINTER(PAINTSTRUCT)]
    user32.BeginPaint.restype = wt.HDC
    user32.GetClientRect.argtypes = [wt.HWND, ctypes.POINTER(wt.RECT)]
    user32.GetClientRect.restype = wt.BOOL
    user32.EndPaint.argtypes = [wt.HWND, ctypes.POINTER(PAINTSTRUCT)]
    user32.EndPaint.restype = wt.BOOL
    user32.FillRect.argtypes = [wt.HDC, ctypes.POINTER(wt.RECT), wt.HBRUSH]
    gdi32 = ctypes.windll.gdi32
    gdi32.CreateSolidBrush.argtypes = [wt.COLORREF]; gdi32.CreateSolidBrush.restype = wt.HBRUSH
    gdi32.DeleteObject.argtypes = [wt.HANDLE]; gdi32.DeleteObject.restype = wt.BOOL
    bgr = (color[2] << 16) | (color[1] << 8) | color[0]  # RGB -> 0xBBGGRR

    @ctypes.WINFUNCTYPE(ctypes.c_ssize_t, wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM)
    def wndproc(hwnd, msg, wp, lp):
        if msg == 0x000F:  # WM_PAINT — solid fill, the fix that killed the ghost
            ps = PAINTSTRUCT()
            hdc = user32.BeginPaint(hwnd, ctypes.byref(ps))
            rect = wt.RECT()
            user32.GetClientRect(hwnd, ctypes.byref(rect))
            hbr = gdi32.CreateSolidBrush(bgr)
            user32.FillRect(hdc, ctypes.byref(rect), hbr)  # FillRect is user32, NOT gdi32 —
            gdi32.DeleteObject(hbr)                        # the original ghost-box bug, found by debug print
            user32.EndPaint(hwnd, ctypes.byref(ps))
            return 0
        if msg == 0x8001:  # WM_HIGHLIGHT_CLOSE — destroy ON OUR OWN THREAD
            user32.DestroyWindow(hwnd)  # same-thread: immediate, no marshaling
            user32.PostQuitMessage(0)
            return 0
        if msg == 0x0002:  # WM_DESTROY
            user32.PostQuitMessage(0)
            return 0
        return user32.DefWindowProcW(hwnd, msg, wp, lp)

    hinst = kernel32.GetModuleHandleW(None)
    wc = WNDCLASSEXW()
    wc.cbSize = ctypes.sizeof(WNDCLASSEXW)
    # Keep the WINFUNCTYPE alive (GC would free the fnptr otherwise) and cast
    # it into the c_void_p field — ctypes assigns struct fields by value.
    wc._keepalive_wndproc = wndproc
    wc.lpfnWndProc = ctypes.cast(wndproc, ctypes.c_void_p)
    wc.hInstance = hinst
    wc.lpszClassName = "CronusHighlight"
    user32.RegisterClassExW(ctypes.byref(wc))

    hwnd = user32.CreateWindowExW(
        WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW, "CronusHighlight", None,
        WS_POPUP, x, y, w, h, None, None, hinst, None)
    if not hwnd:
        log("highlight: CreateWindowExW failed")
        return
    # Semi-transparent overlay. THE FINAL GHOST: alpha=0 meant the box painted
    # perfectly (PrintWindow proved it) but DWM blended it into NOTHING.
    # SetLayeredWindowAttributes' BYTE args need explicit argtypes or ctypes
    # truncates/misorders them and alpha lands as 0.
    user32.SetLayeredWindowAttributes.argtypes = [wt.HWND, wt.COLORREF, wt.BYTE, wt.DWORD]
    user32.SetLayeredWindowAttributes(hwnd, 0, 205, 0x01)  # LWA_ALPHA
    user32.ShowWindow(hwnd, SWP_SHOWNOACTIVATE)
    user32.SetWindowPos(hwnd, HWND_TOPMOST, x, y, w, h, SWP_NOACTIVATE | 0x0001 | 0x0002)
    log(f"highlight: hwnd={hwnd} bounds=({x},{y},{w},{h}) visible={user32.IsWindowVisible(hwnd)}")

    def _close():
        # THE STUCK-BOX BUG (2026-12-22, battery test 3 through Cronus): the old
        # cross-thread DestroyWindow marshaled WM_DESTROY into a pumping window
        # thread and could wedge it "not responding" (Alan's spinner + taskbar
        # buttons he had to kill manually), and this thread had NO error
        # handling — any throw killed it silently and the box lived forever.
        # Now: PostMessage a close request the window handles on its OWN thread,
        # verify it's gone, force-destroy as fallback, and LOG everything.
        time.sleep(ms / 1000.0)
        try:
            if not user32.IsWindow(hwnd):
                log("highlight: already gone at expiry")
                return
            user32.PostMessageW(hwnd, 0x8001, 0, 0)  # WM_HIGHLIGHT_CLOSE
            time.sleep(0.5)
            if user32.IsWindow(hwnd):
                log("highlight: survived close message — forcing destroy")
                user32.DestroyWindow(hwnd)
            log(f"highlight: expired, gone={not user32.IsWindow(hwnd)}")
        except Exception as e:  # noqa: BLE001
            log(f"highlight close failed: {e}")

    threading.Thread(target=_close, daemon=True).start()
    msg = wt.MSG()
    while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
        user32.TranslateMessage(ctypes.byref(msg))
        user32.DispatchMessageW(ctypes.byref(msg))


def _find_hwnd_by_title(sub):
    """Find a visible window whose title contains `sub` (case-insensitive).
    Returns HWND or None. Newest-wins heuristic: EnumWindows returns
    most-recently-used first, so the first match is usually right."""
    hits = []

    @ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
    def cb(hwnd, lp):
        if user32.IsWindowVisible(hwnd):
            n = user32.GetWindowTextLengthW(hwnd)
            if n > 0:
                buf = ctypes.create_unicode_buffer(n + 1)
                user32.GetWindowTextW(hwnd, buf, n + 1)
                if sub.lower() in buf.value.lower():
                    hits.append(hwnd)
        return True

    user32.EnumWindows(cb, 0)
    return hits[0] if hits else None


def tool_window_list(args):
    """Enumerate visible top-level windows with titles."""
    results = []

    @ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
    def cb(hwnd, lp):
        if not user32.IsWindowVisible(hwnd):
            return True
        length = user32.GetWindowTextLengthW(hwnd)
        if length <= 0:
            return True
        buf = ctypes.create_unicode_buffer(length + 1)
        user32.GetWindowTextW(hwnd, buf, length + 1)
        title = buf.value
        if title.strip():
            results.append(title)
        return True

    user32.EnumWindows(cb, 0)
    return json.dumps({"windows": results[:40], "count": len(results)})


# ── tool registry ───────────────────────────────────────────────────────────

TOOLS = [
    {
        "name": "hands_click",
        "description": "Move the mouse to screen coords (x,y) and click. button: left|right. double: bool for a double-click.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "x": {"type": "integer", "description": "screen X coordinate"},
                "y": {"type": "integer", "description": "screen Y coordinate"},
                "button": {"type": "string", "enum": ["left", "right"]},
                "double": {"type": "boolean"},
            },
            "required": ["x", "y"],
        },
    },
    {
        "name": "hands_type",
        "description": "Type text (Unicode-safe). Newlines/tabs become Enter/Tab. With 'window': activates that window by title substring first, then types into it (recommended). Without 'window': types at whatever currently has focus.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "text": {"type": "string", "description": "the text to type"},
                "window": {"type": "string", "description": "optional title substring of the target window, e.g. 'Notepad'"},
            },
            "required": ["text"],
        },
    },
    {
        "name": "hands_scroll",
        "description": "Scroll the wheel. dy positive = scroll down, dx positive = scroll right.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "dx": {"type": "integer"},
                "dy": {"type": "integer"},
            },
        },
    },
    {
        "name": "hands_hotkey",
        "description": "Press a modifier combo, e.g. 'Ctrl+S', 'Ctrl+Shift+Esc'. With 'window': activates that window by title substring first, then sends the combo (recommended — without it the combo lands wherever focus currently is, which is often Cronus's own HUD).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "keys": {"type": "string", "description": "combo like 'Ctrl+S'"},
                "window": {"type": "string", "description": "optional title substring of the target window"},
            },
            "required": ["keys"],
        },
    },
    {
        "name": "hands_press_key",
        "description": "Press a single key: Escape, Enter, Tab, arrows (left/right/up/down), F1-F12, letters, digits, etc. With 'window': activates that window by title substring first (recommended — without it the key lands wherever focus currently is).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "key": {"type": "string", "description": "key name, e.g. 'Escape'"},
                "window": {"type": "string", "description": "optional title substring of the target window"},
            },
            "required": ["key"],
        },
    },
    {
        "name": "hands_launch",
        "description": "Launch an application by name or full path (e.g. 'chrome', 'notepad', 'D:\\Tools\\app.exe').",
        "inputSchema": {
            "type": "object",
            "properties": {"app": {"type": "string", "description": "app name or path"}},
            "required": ["app"],
        },
    },
    {
        "name": "hands_highlight",
        "description": "Draw a highlight box over a screen region (x,y,w,h) for ms milliseconds — show, don't tell. Coords are absolute virtual-desktop pixels (negative x = left monitors).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "x": {"type": "integer"}, "y": {"type": "integer"},
                "w": {"type": "integer"}, "h": {"type": "integer"},
                "ms": {"type": "integer"},
                "color": {"type": "string", "enum": ["yellow", "red", "blue", "green", "white"]},
            },
            "required": ["x", "y", "w", "h"],
        },
    },
    {
        "name": "hands_window_list",
        "description": "List visible top-level windows (titles). Situational awareness before acting.",
        "inputSchema": {"type": "object", "properties": {}},
    },
]

HANDLERS = {
    "hands_click": tool_click,
    "hands_type": tool_type,
    "hands_scroll": tool_scroll,
    "hands_hotkey": tool_hotkey,
    "hands_press_key": tool_press_key,
    "hands_launch": tool_launch,
    "hands_highlight": tool_highlight,
    "hands_window_list": tool_window_list,
}


def log(msg):
    sys.stderr.write(f"[hands] {msg}\n")
    sys.stderr.flush()


# ── JSON-RPC loop ───────────────────────────────────────────────────────────

SERVER_INFO = {"name": "cronus-hands", "version": "1.0.0"}


def handle(line):
    """Process one JSON-RPC message. Returns a response dict (or None for notifications)."""
    try:
        msg = json.loads(line)
    except json.JSONDecodeError:
        return {"jsonrpc": "2.0", "id": None,
                "error": {"code": -32700, "message": "parse error"}}

    method = msg.get("method")
    req_id = msg.get("id")
    params = msg.get("params") or {}

    if method == "initialize":
        return {"jsonrpc": "2.0", "id": req_id,
                "result": {"protocolVersion": "2025-03-26",
                           "capabilities": {"tools": {}},
                           "serverInfo": SERVER_INFO}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": req_id,
                "result": {"tools": TOOLS}}
    if method == "tools/call":
        name = params.get("name", "")
        args = params.get("arguments") or {}
        handler = HANDLERS.get(name)
        if not handler:
            return {"jsonrpc": "2.0", "id": req_id,
                    "error": {"code": -32601, "message": f"unknown tool '{name}'"}}
        try:
            text = handler(args)
        except Exception as e:  # noqa: BLE001
            text = f"hands error: {e}"
        return {"jsonrpc": "2.0", "id": req_id,
                "result": {"content": [{"type": "text", "text": str(text)}]}}
    if method == "notifications/initialized":
        return None
    if method == "ping":
        return {"jsonrpc": "2.0", "id": req_id, "result": {}}
    return {"jsonrpc": "2.0", "id": req_id,
            "error": {"code": -32601, "message": f"unknown method '{method}'"}}


def main():
    # THE MOJIBAKE BUG (2026-12-22, battery test 6 pixel-read): Python on
    # Windows decodes stdin/stdout in the LOCALE encoding (cp1252), so Cronus's
    # UTF-8 JSON arrived mangled — an em-dash (E2 80 94) became 'â€"' (3 chars,
    # status bar said 36 for a 34-char string). The wire protocol is UTF-8 by
    # spec; force it regardless of locale.
    try:
        sys.stdin.reconfigure(encoding="utf-8")
        sys.stdout.reconfigure(encoding="utf-8")
    except (AttributeError, ValueError):  # pragma: no cover — exotic embedders
        pass
    log(f"cronus-hands v{SERVER_INFO['version']} ready "
        f"({len(TOOLS)} tools) — stdin/stdout JSON-RPC")
    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        resp = handle(raw)
        if resp is not None:
            sys.stdout.write(json.dumps(resp) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()