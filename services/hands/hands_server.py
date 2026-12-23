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
  hands_highlight(x, y, w, h[, shape, ms, color, text, to_x, to_y])
                                     draw an overlay annotation, expire it
  hands_move(x, y[, steps])          move the cursor (no click)
  hands_drag(x, y, to_x, to_y)       press-move-release drag (or 'path')
  hands_wait(ms)                     pause the hand (bounded, 0-10s)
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


# ── Own-window target guard (BUILD 1, CRN-1) ─────────────────────────────
# Never aim hands at our own harness windows. Injecting clicks/keys into our
# own HUD is self-sabotage - the Cronus HUD ate focus and clicks all through
# the 2026-12-22/23 battery nights. Titles matching these patterns are refused
# BEFORE injection; force=true is the documented override for the rare legit
# case (e.g. deliberately testing the HUD itself).
PROTECTED_TITLE_PATTERNS = ("cronus", "cosmos")

GA_ROOT = 2


def _title_of(hwnd):
    if not hwnd:
        return ""
    n = user32.GetWindowTextLengthW(hwnd)
    buf = ctypes.create_unicode_buffer(n + 1)
    user32.GetWindowTextW(hwnd, buf, n + 1)
    return buf.value


def _is_protected_title(title):
    t = (title or "").lower()
    return any(p in t for p in PROTECTED_TITLE_PATTERNS)


def _window_under_point(x, y):
    """Top-level window owning screen point (x,y), or None."""
    try:
        user32.WindowFromPoint.restype = ctypes.c_void_p
        user32.WindowFromPoint.argtypes = [wt.POINT]
        hwnd = user32.WindowFromPoint(wt.POINT(int(x), int(y)))
        if not hwnd:
            return None
        user32.GetAncestor.restype = ctypes.c_void_p
        top = user32.GetAncestor(hwnd, GA_ROOT)
        return top or hwnd
    except Exception as e:  # noqa: BLE001
        log(f"window-under-point failed: {e}")
        return None


def _protected_at(x, y, args):
    """Guard refusal message if (x,y) sits on a protected window, else None."""
    if bool(args.get("force", False)):
        return None
    title = _title_of(_window_under_point(x, y))
    if _is_protected_title(title):
        return (f"refused: ({x},{y}) lands on {title!r} - our own harness window. "
                f"Hands never target the HUD. Use force=true to override.")
    return None


def _protected_window(target, hwnd, args):
    """Guard refusal message if the named window is protected, else None."""
    if bool(args.get("force", False)):
        return None
    title = _title_of(hwnd)
    if _is_protected_title(title):
        return (f"refused: {target!r} ({title!r}) is our own harness window - "
                f"hands never target the HUD. Use force=true to override.")
    return None


# ── tool implementations ────────────────────────────────────────────────────


# --- Clipboard helpers (OURS, not OpenSkydive's — they SendInput everything;
# this is our fix for the 720-char payload ceiling: paste long text in one
# Ctrl+V instead of chunking keystrokes). 64-bit handle hygiene per commit
# 2465a6b's lesson: EVERY handle-crossing call gets true argtypes/restypes.
CF_UNICODETEXT = 13
GMEM_MOVEABLE = 0x0042


def _clipboard_get_text():
    """Current clipboard text, or None. Best effort — never raises."""
    try:
        kernel32 = ctypes.windll.kernel32
        kernel32.GlobalLock.restype = ctypes.c_void_p
        kernel32.GlobalLock.argtypes = [ctypes.c_void_p]
        kernel32.GlobalUnlock.argtypes = [ctypes.c_void_p]
        user32.GetClipboardData.restype = ctypes.c_void_p
        user32.GetClipboardData.argtypes = [ctypes.c_uint]
        user32.OpenClipboard.argtypes = [ctypes.c_void_p]
        if not user32.OpenClipboard(None):
            return None
        try:
            if not user32.IsClipboardFormatAvailable(CF_UNICODETEXT):
                return None
            h = user32.GetClipboardData(CF_UNICODETEXT)
            if not h:
                return None
            p = kernel32.GlobalLock(h)
            if not p:
                return None
            try:
                return ctypes.c_wchar_p(p).value
            finally:
                kernel32.GlobalUnlock(h)
        finally:
            user32.CloseClipboard()
    except Exception as e:  # noqa: BLE001
        log(f"clipboard get failed: {e}")
        return None


def _clipboard_set_text(text):
    """Put text on the clipboard. True on success. Never raises."""
    try:
        kernel32 = ctypes.windll.kernel32
        kernel32.GlobalAlloc.restype = ctypes.c_void_p
        kernel32.GlobalAlloc.argtypes = [ctypes.c_uint, ctypes.c_size_t]
        kernel32.GlobalLock.restype = ctypes.c_void_p
        kernel32.GlobalLock.argtypes = [ctypes.c_void_p]
        kernel32.GlobalUnlock.argtypes = [ctypes.c_void_p]
        user32.SetClipboardData.argtypes = [ctypes.c_uint, ctypes.c_void_p]
        user32.OpenClipboard.argtypes = [ctypes.c_void_p]
        if not user32.OpenClipboard(None):
            return False
        try:
            user32.EmptyClipboard()
            data = text.encode("utf-16-le") + b"\x00\x00"
            h = kernel32.GlobalAlloc(GMEM_MOVEABLE, len(data))
            if not h:
                return False
            p = kernel32.GlobalLock(h)
            if not p:
                return False
            try:
                ctypes.memmove(p, data, len(data))
            finally:
                kernel32.GlobalUnlock(h)
            return bool(user32.SetClipboardData(CF_UNICODETEXT, h))
        finally:
            user32.CloseClipboard()
    except Exception as e:  # noqa: BLE001
        log(f"clipboard set failed: {e}")
        return False


def tool_click(args):
    x = int(args.get("x", 0))
    y = int(args.get("y", 0))
    prot = _protected_at(x, y, args)
    if prot:
        return prot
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
    if bool(args.get("ping", True)):
        _auto_ping({"shape": "circle", "x": cx, "y": cy, "w": 0, "h": 0,
                    "color_hex": PING_ACCENT, "ping": True,
                    "label": button + (" x2" if double else "")})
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
        prot = _protected_window(target, hwnd, args)
        if prot:
            return prot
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

    # LONG TEXT → CLIPBOARD PASTE (our 720-char-ceiling fix): one Ctrl+V
    # instead of chunked keystrokes. Previous clipboard contents are saved
    # and restored around the paste. Fall through to SendInput if the
    # clipboard is unavailable (locked by another app, etc.).
    PASTE_THRESHOLD = 200
    if len(text) >= PASTE_THRESHOLD and str(args.get("method", "auto")) != "sendinput":
        prev = _clipboard_get_text()
        if _clipboard_set_text(text):
            _send([_key_down(VK["ctrl"]), _key_down(VK["v"]),
                   _key_up(VK["v"]), _key_up(VK["ctrl"])])
            time.sleep(0.5)  # let the target digest the paste before restore
            if prev is not None:
                _clipboard_set_text(prev)
            log(f"pasted {len(text)} chars via clipboard")
            return (f"pasted {len(text)} chars{target_note} via clipboard"
                    + (" — previous clipboard restored" if prev is not None else ""))
        log("clipboard paste unavailable — falling back to chunked SendInput")

    # FOREGROUND GUARD (scavenged from OpenSkydive's _type_win): if the focus
    # window changes mid-type, STOP — the remaining chars would land in the
    # wrong app. Checked per chunk (~12 chars of granularity, near-free).
    user32.GetForegroundWindow.restype = ctypes.c_void_p
    start_hwnd = user32.GetForegroundWindow()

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
        if i > 0 and start_hwnd and user32.GetForegroundWindow() != start_hwnd:
            return (f"input interrupted after ~{i} chars — the foreground "
                    f"window changed mid-type. Check the destination "
                    f"before retrying.")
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
    x = args.get("x")
    y = args.get("y")
    # POINT SCROLL (scavenged from OpenSkydive's real.py): with x,y the cursor
    # moves to the target FIRST so the wheel lands on the intended window,
    # then placement is verified — if something moved the cursor mid-move the
    # wheel would scroll the wrong pane, so abort honestly instead.
    if x is not None and y is not None:
        x, y = int(x), int(y)
        prot = _protected_at(x, y, args)
        if prot:
            return prot.replace("lands on", "scroll target lands on")
        _move_cursor(x, y)
        time.sleep(0.05)
        cx, cy = _get_cursor()
        if abs(cx - x) > 8 or abs(cy - y) > 8:
            return (f"scroll aborted: cursor landed at ({cx},{cy}), not ({x},{y}) "
                    f"— something moved it. Check the target before retrying.")
    WHEEL_DELTA = 120
    ins = []
    if dy:
        ins.append(_mouse(flags=MOUSEEVENTF_WHEEL, data=-dy * WHEEL_DELTA))
    if dx:
        ins.append(_mouse(flags=MOUSEEVENTF_WHEEL | 0x00010000, data=-dx * WHEEL_DELTA))
    n = _send(ins) if ins else 0
    if bool(args.get("ping", True)):
        px, py = (x, y) if (x is not None and y is not None) else _get_cursor()
        _auto_ping({"shape": "circle", "x": px, "y": py, "w": 0, "h": 0,
                    "color_hex": PING_ACCENT, "ping": True,
                    "label": f"scroll dx={dx} dy={dy}"})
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
        prot = _protected_window(target, hwnd, args)
        if prot:
            return prot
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
        prot = _protected_window(target, hwnd, args)
        if prot:
            return prot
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


# ── resident overlay (scavenged 2026-12-23 from openskydive backends/overlay.py) ──
#
# THE HEISENBUG, RETIRED: the old design hand-rolled a Win32 layered window
# with a custom WNDPROC per highlight, spawned via `python -c` helper (the
# only config that survived the 17/17 bisect — but still: per-call process
# spawn, 1-2s cold start, WM_HIGHLIGHT_CLOSE dance, stuck-box guards).
# OpenSkydive solved the same problem with ZERO hand-rolled Win32: one
# RESIDENT Tk window on a daemon thread, annotations as expiry-stamped list
# entries, a 50ms tick that drains a queue, filters expired items and
# redraws the canvas. A box CANNOT stick when expiry is a list filter —
# no WNDPROC, no message pump of ours, no helper processes, ~0ms paint.
# Adapted for us: virtual-desktop geometry (multi-monitor, negative coords),
# our 5-color palette, backward-compatible solid-ish "box" shape, plus the
# shapes stolen from theirs (rect / circle / arrow / text).
#
# Stays true: screenshots CANNOT see layered overlays (tonight's proof) —
# verify with eyes, hands_window_list (title "CronusOverlay"), or the log.

OVERLAY_COLORS = {
    "yellow": "#ffdc28",
    "red": "#e63232",
    "blue": "#3c8cff",
    "green": "#3cdc6e",
    "white": "#f5f5f5",
}
OVERLAY_KEY = "#010102"          # color-key transparent bg (theirs)
OVERLAY_TITLE = "CronusOverlay"  # enumerable window title for watchers

# Action-feedback pings — scavenged from OpenSkydive's auto_overlay (agent.py
# _emit_auto_overlay): every pointer action paints a short-lived amber halo /
# arrow so the user ALWAYS sees what the hand is touching. Their identity:
# accent #fbbf24 over a dark #020617 halo, double-stroke, TTL ≈ 0.6-1.8s.
# Fixed colors — the ping is the system's voice, not a user choice.
PING_ACCENT = "#fbbf24"
PING_HALO = "#020617"
PING_MS = 900


def _ping_label(c, x, y, a):
    """Small accent-on-panel label above a ping (OpenSkydive labels its
    auto-overlay with the action description)."""
    label = a.get("label")
    if not label:
        return
    tid = c.create_text(x, y, text=str(label), anchor="w",
                        fill=PING_ACCENT, font=("Segoe UI", 13, "bold"))
    bbox = c.bbox(tid)
    if bbox:
        panel = c.create_rectangle(bbox[0] - 8, bbox[1] - 5,
                                   bbox[2] + 8, bbox[3] + 5,
                                   fill=PING_HALO, outline=PING_ACCENT)
        c.tag_lower(panel, tid)


class _Overlay:
    """Resident Tk overlay window. One instance per server process, lazy-built
    on first use, owned by a daemon thread. Public API is queue-only, so it is
    safe to call from the JSON-RPC thread."""

    def __init__(self):
        import queue as _queue
        self._queue = _queue.Queue()
        self._ready = threading.Event()
        self._thread = threading.Thread(target=self._run, name="cronus-overlay", daemon=True)
        self._thread.start()
        if not self._ready.wait(3.0):
            raise RuntimeError("overlay window did not come up in 3s")

    # -- public (thread-safe: queue only) -------------------------------------
    def show(self, ann, ttl_ms):
        item = dict(ann)
        item["_expires"] = time.monotonic() + max(0.3, ttl_ms / 1000.0)
        self._queue.put(("show", item))

    def clear(self):
        self._queue.put(("clear", None))

    # -- overlay thread --------------------------------------------------------
    def _run(self):
        try:
            import tkinter as tk
            root = tk.Tk()
            # NO withdraw() here — it hides the toplevel and the overlay never
            # shows (caught 2026-12-23 by the EnumWindows watcher: 0 visible
            # CronusOverlay windows). Tk's own default window is replaced by
            # overrideredirect + color-key anyway; no flash worth hiding for.
            root.overrideredirect(True)
            root.attributes("-topmost", True)
            root.title(OVERLAY_TITLE)
            # Virtual-desktop geometry — keeps multi-monitor negatives real.
            vx = user32.GetSystemMetrics(76)   # SM_XVIRTUALSCREEN
            vy = user32.GetSystemMetrics(77)   # SM_YVIRTUALSCREEN
            vw = user32.GetSystemMetrics(78)   # SM_CXVIRTUALSCREEN
            vh = user32.GetSystemMetrics(79)   # SM_CYVIRTUALSCREEN
            self._origin = (vx, vy)
            root.geometry(f"{vw}x{vh}+{vx}+{vy}")
            root.configure(bg=OVERLAY_KEY)
            root.attributes("-transparentcolor", OVERLAY_KEY)
            self._canvas = tk.Canvas(root, width=vw, height=vh, bg=OVERLAY_KEY,
                                     highlightthickness=0, bd=0)
            self._canvas.pack(fill="both", expand=True)
            root.update_idletasks()
            self._apply_ex_styles(root)
            self._ann = []
            self._shown = False
            root.withdraw()  # start hidden; deiconified on first annotation
            log(f"overlay: up, hwnd={root.winfo_id()} origin={self._origin} size={vw}x{vh}")
            self._ready.set()
            root.after(50, self._tick)
            root.mainloop()
        except Exception as e:  # noqa: BLE001
            import traceback
            log(f"overlay thread died: {e!r}\n{traceback.format_exc()}")
        finally:
            self._ready.set()

    def _tick(self):
        """Drain the queue, drop expired annotations, redraw. THE ANTI-STUCK
        mechanism: expiry is a list filter, not a window lifecycle."""
        import queue as _queue
        try:
            root = self._canvas.master
            # THE EMPTY-QUEUE TICK DEATH (2026-12-23): the drain loop MUST have
            # its own try/except queue.Empty — collapsed into one outer try, the
            # very first empty-queue tick raised, killed the tick without
            # rescheduling, and froze the overlay hidden forever (empty-message
            # 'tick died' in the log was the clue; queue.Empty str() is "").
            try:
                while True:
                    cmd, payload = self._queue.get_nowait()
                    if cmd == "show":
                        self._ann.append(payload)
                    elif cmd == "clear":
                        self._ann.clear()
            except _queue.Empty:
                pass
            now = time.monotonic()
            self._ann = [a for a in self._ann if a.get("_expires", 0) > now]
            # Lifecycle made OBSERVABLE: window hidden when the annotation list
            # is empty, shown while anything is live. Expiry is then verifiable
            # from outside via IsWindowVisible (and no permanently-hidden
            # full-screen window ever sits in the window list).
            if self._ann and not self._shown:
                root.deiconify()
                root.attributes("-topmost", True)
                self._shown = True
            elif not self._ann and self._shown:
                root.withdraw()
                self._shown = False
            if self._shown:
                self._redraw()
                root.attributes("-topmost", True)
            root.after(50, self._tick)
        except Exception as e:  # noqa: BLE001
            import traceback
            log(f"overlay tick died: {e!r}\n{traceback.format_exc()}")

    def _apply_ex_styles(self, root):
        """Click-through + no-activate + no-taskbar-button — OpenSkydive's
        exact flag set (validates our own d0e5f0b TOOLWINDOW finding)."""
        try:
            raw = int(root.winfo_id())
            GA_ROOT = 2
            user32.GetAncestor.argtypes = [wt.HWND, wt.UINT]
            user32.GetAncestor.restype = wt.HWND
            hwnd = user32.GetAncestor(wt.HWND(raw), GA_ROOT) or raw
            GWL_EXSTYLE = -20
            flags = 0x00080000 | 0x00000020 | 0x08000000 | 0x00000080
            # LAYERED | TRANSPARENT | NOACTIVATE | TOOLWINDOW
            user32.GetWindowLongW.argtypes = [wt.HWND, ctypes.c_int]
            user32.GetWindowLongW.restype = wt.LONG
            user32.SetWindowLongW.argtypes = [wt.HWND, ctypes.c_int, wt.LONG]
            user32.SetWindowLongW.restype = wt.LONG
            ex = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
            user32.SetWindowLongW(hwnd, GWL_EXSTYLE, ex | flags)
            log(f"overlay: ex-styles applied hwnd={hwnd} ex={ex | flags:#x}")
        except Exception as e:  # noqa: BLE001
            log(f"overlay ex-styles failed (cosmetic only): {e}")

    def _redraw(self):
        import math
        c = self._canvas
        ox, oy = self._origin
        c.delete("all")
        for a in self._ann:
            shape = a.get("shape", "box")
            color = a.get("color_hex", OVERLAY_COLORS["yellow"])
            x = int(a.get("x", 0)) - ox
            y = int(a.get("y", 0)) - oy
            w = int(a.get("w", 0))
            h = int(a.get("h", 0))
            tx = a.get("to_x")
            ty = a.get("to_y")
            if shape == "box":
                # the backward-compatible solid-ish highlight: stippled fill +
                # outline (Tk canvas has no per-shape alpha; stipple reads as
                # translucency and never blocks the desktop visually)
                c.create_rectangle(x, y, x + max(w, 1), y + max(h, 1),
                                   fill=color, outline=color, stipple="gray50", width=2)
            elif shape == "rect":
                c.create_rectangle(x, y, x + max(w, 1), y + max(h, 1),
                                   outline=color, width=3)
            elif shape == "circle":
                if tx is not None and ty is not None:
                    r = max(24, int(math.hypot(int(tx) - x, int(ty) - y)))
                else:
                    r = max(w, h) // 2 or 68
                if a.get("ping"):
                    # OpenSkydive double-stroke: dark halo under the accent
                    c.create_oval(x - r, y - r, x + r, y + r, outline=PING_HALO, width=8)
                    c.create_oval(x - r, y - r, x + r, y + r, outline=color, width=5)
                    _ping_label(c, x, y - r - 16, a)
                else:
                    c.create_oval(x - r, y - r, x + r, y + r, outline=color, width=3)
            elif shape == "arrow":
                ex = int(tx) if tx is not None else x + 140
                ey = int(ty) if ty is not None else y + 70
                if a.get("ping"):
                    c.create_line(x, y, ex, ey, fill=PING_HALO, width=8)
                    c.create_line(x, y, ex, ey, fill=color, width=5, arrow="last")
                    _ping_label(c, x, y - 20, a)
                else:
                    c.create_line(x, y, ex, ey, fill=color, width=4, arrow="last")
            elif shape == "text":
                label = str(a.get("text", ""))
                tid = c.create_text(x, y - 12, text=label, anchor="w",
                                    fill=color, font=("Segoe UI", 13, "bold"))
                bbox = c.bbox(tid)
                if bbox:
                    panel = c.create_rectangle(bbox[0] - 8, bbox[1] - 5,
                                               bbox[2] + 8, bbox[3] + 5,
                                               fill="#020617", outline=color)
                    c.tag_lower(panel, tid)


_overlay = None
_overlay_lock = threading.Lock()


def _get_overlay():
    """Lazy singleton. Returns None (never raises) when the overlay is down —
    callers report an honest failure instead of pretending."""
    global _overlay
    if _overlay is not None:
        return _overlay
    with _overlay_lock:
        if _overlay is None:
            try:
                _overlay = _Overlay()
            except Exception as e:  # noqa: BLE001
                log(f"overlay unavailable: {e}")
                return None
    return _overlay


def _auto_ping(ann, ttl_ms=PING_MS):
    """Queue a short-lived action-feedback ping on the resident overlay.
    Feedback must NEVER fail an action: silent no-op when the overlay is
    down, logged exception otherwise — the click/drag itself still happened."""
    ov = _get_overlay()
    if ov is None:
        return
    try:
        ov.show(ann, ttl_ms)
        log(f"ping: {ann.get('shape')} ({ann.get('x')},{ann.get('y')}) "
            f"ttl={ttl_ms}ms label={ann.get('label')!r}")
    except Exception as e:  # noqa: BLE001
        log(f"ping failed (action unaffected): {e}")


def tool_highlight(args):
    x = int(args.get("x", 0))
    y = int(args.get("y", 0))
    w = int(args.get("w", 0))
    h = int(args.get("h", 0))
    ms = max(300, min(int(args.get("ms", 1200)), 60000))
    color_name = str(args.get("color", "yellow")).lower()
    if color_name not in OVERLAY_COLORS:
        return f"unknown color {color_name!r}; use {sorted(OVERLAY_COLORS)}"
    shape = str(args.get("shape", "box")).lower()
    if shape not in ("box", "rect", "circle", "arrow", "text"):
        return f"unknown shape {shape!r}; use box|rect|circle|arrow|text"
    text = args.get("text")
    if shape == "text" and not text:
        return "shape 'text' requires 'text'"
    to_x = args.get("to_x")
    to_y = args.get("to_y")
    if shape == "arrow" and (to_x is None or to_y is None):
        return "shape 'arrow' requires to_x and to_y"
    if shape in ("box", "rect") and (w <= 0 or h <= 0):
        return "shapes box/rect require positive w and h"
    ov = _get_overlay()
    if ov is None:
        return "overlay unavailable (Tk failed to start) — nothing was drawn"
    ann = {"shape": shape, "x": x, "y": y, "w": w, "h": h,
           "color_hex": OVERLAY_COLORS[color_name], "text": text}
    if to_x is not None:
        ann["to_x"] = int(to_x)
    if to_y is not None:
        ann["to_y"] = int(to_y)
    ov.show(ann, ms)
    log(f"highlight queued: shape={shape} ({x},{y}) {w}x{h} ms={ms} color={color_name}")
    return (f"highlighting ({x},{y}) {w}x{h} {shape} for {ms}ms — note: "
            f"screenshots cannot see the overlay layer; verify by eyes or "
            f"hands_window_list (look for '{OVERLAY_TITLE}')")


def tool_move(args):
    x = int(args.get("x", 0))
    y = int(args.get("y", 0))
    steps = int(args.get("steps", 0))  # 0 = instant jump; >1 = smooth glide
    if steps > 1:
        sx, sy = _get_cursor()
        for i in range(1, steps + 1):
            _move_cursor(int(sx + (x - sx) * i / steps),
                         int(sy + (y - sy) * i / steps))
            time.sleep(0.008)
    else:
        _move_cursor(x, y)
    time.sleep(0.03)
    cx, cy = _get_cursor()
    if bool(args.get("ping", True)):
        # OpenSkydive skips 'move' (the cursor IS the feedback); we ping at
        # the destination anyway — twice tonight Alan reported 'cursor stayed
        # put' with a clean audit log, and a ping makes the landing visible.
        _auto_ping({"shape": "circle", "x": x, "y": y, "w": 0, "h": 0,
                    "color_hex": PING_ACCENT, "ping": True,
                    "label": f"move ({x},{y})"})
    return f"moved cursor to ({cx},{cy})"


def tool_drag(args):
    x = int(args.get("x", 0))
    y = int(args.get("y", 0))
    to_x = args.get("to_x")
    to_y = args.get("to_y")
    path = args.get("path")
    button = str(args.get("button", "left")).lower()
    if button not in ("left", "right"):
        return f"unknown button {button!r}; use left|right"
    down_f = MOUSEEVENTF_RIGHTDOWN if button == "right" else MOUSEEVENTF_LEFTDOWN
    up_f = MOUSEEVENTF_RIGHTUP if button == "right" else MOUSEEVENTF_LEFTUP
    # Waypoints: an explicit multi-point path (theirs supports 2..64) wins,
    # else from (x,y) -> (to_x,to_y).
    if path and isinstance(path, list):
        pts = [tuple(int(v) for v in p[:2]) for p in path
               if isinstance(p, (list, tuple)) and len(p) >= 2]
        if len(pts) < 2:
            return "path needs >=2 [x,y] points"
    elif to_x is not None and to_y is not None:
        pts = [(x, y), (int(to_x), int(to_y))]
    else:
        return "drag needs to_x/to_y or a 'path' list of [x,y] points"
    prot = _protected_at(pts[0][0], pts[0][1], args)
    if prot:
        return prot.replace("lands on", "drag origin lands on")
    _move_cursor(*pts[0])
    time.sleep(0.05)
    _send([_mouse(flags=down_f)])
    time.sleep(0.08)  # let the target see the press before we move
    STEPS = 12
    guard = bool(args.get("guard", True))
    for (ax, ay), (bx, by) in zip(pts, pts[1:]):
        for i in range(1, STEPS + 1):
            ex = int(ax + (bx - ax) * i / STEPS)
            ey = int(ay + (by - ay) * i / STEPS)
            _move_cursor(ex, ey)
            time.sleep(0.008)
            # TAKEOVER GUARD (scavenged from OpenSkydive, their 16px
            # threshold): if the cursor drifts from our planned path, a human
            # grabbed the mouse mid-drag — release the button safely and
            # abort instead of yanking their pointer or dropping the item
            # somewhere dumb.
            if guard:
                cx2, cy2 = _get_cursor()
                if abs(cx2 - ex) > 16 or abs(cy2 - ey) > 16:
                    _send([_mouse(flags=up_f)])
                    return (f"drag cancelled at ({cx2},{cy2}): the mouse was "
                            f"taken over mid-drag (expected ~({ex},{ey})). "
                            f"Button released — nothing was dropped.")
    time.sleep(0.05)
    _send([_mouse(flags=up_f)])
    cx, cy = _get_cursor()
    if bool(args.get("ping", True)):
        _auto_ping({"shape": "arrow", "x": pts[0][0], "y": pts[0][1],
                    "to_x": cx, "to_y": cy, "w": 0, "h": 0,
                    "color_hex": PING_ACCENT, "ping": True, "label": "drag"})
    return f"dragged {pts[0]} -> ({cx},{cy}) with {button} button"


def tool_wait(args):
    ms = max(0, min(int(args.get("ms", 1000)), 10000))
    time.sleep(ms / 1000.0)
    return f"waited {ms}ms"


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
                "ping": {"type": "boolean", "description": "flash an amber halo at the click point (default true)"},
            },
            "required": ["x", "y"],
        },
    },
    {
        "name": "hands_type",
        "description": "Type text (Unicode-safe). Newlines/tabs become Enter/Tab. Text of 200+ chars is pasted via clipboard instead (previous clipboard contents restored after). With 'window': activates that window by title substring first, then types into it (recommended). Without 'window': types at whatever currently has focus. Aborts honestly if the foreground window changes mid-type.",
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
        "description": "Scroll the wheel. dy positive = scroll down, dx positive = scroll right. Optional x,y: move the cursor to that point first (point-scroll a specific window/pane), verified before the wheel fires.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "dx": {"type": "integer"},
                "dy": {"type": "integer"},
                "x": {"type": "integer", "description": "optional: scroll AT this point (cursor moves there first)"},
                "y": {"type": "integer"},
                "ping": {"type": "boolean", "description": "flash an amber halo at the scroll point (default true)"},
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
        "description": "Draw an overlay annotation — show, don't tell. Default shape 'box' fills (x,y,w,h); 'rect' outlines the box; 'circle' centers on (x,y) with radius from w/h or to_x/to_y; 'arrow' points from (x,y) to (to_x,to_y); 'text' draws a label at (x,y). Expires after ms. Screenshots CANNOT see the overlay layer — verify by eyes or hands_window_list ('CronusOverlay'). Coords are physical virtual-desktop pixels (negative x = left monitors).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "x": {"type": "integer"}, "y": {"type": "integer"},
                "w": {"type": "integer", "description": "box width (box/rect) or circle diameter hint"},
                "h": {"type": "integer", "description": "box height (box/rect)"},
                "ms": {"type": "integer", "description": "lifetime in ms (300-60000, default 1200)"},
                "shape": {"type": "string", "enum": ["box", "rect", "circle", "arrow", "text"]},
                "color": {"type": "string", "enum": ["yellow", "red", "blue", "green", "white"]},
                "text": {"type": "string", "description": "label for shape 'text'"},
                "to_x": {"type": "integer", "description": "arrow endpoint / circle-through point"},
                "to_y": {"type": "integer"},
            },
            "required": ["x", "y"],
        },
    },
    {
        "name": "hands_move",
        "description": "Move the mouse cursor to (x,y) without clicking. steps>1 glides smoothly (e.g. to hover menus).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "x": {"type": "integer"}, "y": {"type": "integer"},
                "steps": {"type": "integer", "description": "0 = instant (default), >1 = glide in that many steps"},
                "ping": {"type": "boolean", "description": "flash an amber halo at the destination (default true)"},
            },
            "required": ["x", "y"],
        },
    },
    {
        "name": "hands_drag",
        "description": "Press, move, release — drag something across the screen. From (x,y) to (to_x,to_y), or through a multi-point 'path' of [x,y] waypoints. button: left|right.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "x": {"type": "integer"}, "y": {"type": "integer"},
                "to_x": {"type": "integer"}, "to_y": {"type": "integer"},
                "path": {"type": "array", "items": {"type": "array", "items": {"type": "integer"}},
                         "description": "optional list of [x,y] waypoints (overrides to_x/to_y)"},
                "button": {"type": "string", "enum": ["left", "right"]},
                "guard": {"type": "boolean", "description": "abort safely if the user grabs the mouse mid-drag (default true)"},
                "ping": {"type": "boolean", "description": "flash an amber arrow start->end after the drag (default true)"},
            },
            "required": ["x", "y"],
        },
    },
    {
        "name": "hands_wait",
        "description": "Pause the hand for ms milliseconds (0-10000). Use after actions that need the UI to settle.",
        "inputSchema": {
            "type": "object",
            "properties": {"ms": {"type": "integer"}},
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
    "hands_move": tool_move,
    "hands_drag": tool_drag,
    "hands_wait": tool_wait,
    "hands_window_list": tool_window_list,
}


# Forensic log file: the client may swallow stderr, so the audit trail also
# lands on disk where we can always read it. (2026-12-23, canary night.)
AUDIT_LOG = r"D:\SashasFolder\COSMOS\WORKSPACE\hands_audit.log"


def log(msg):
    line = f"[hands] {msg}\n"
    try:
        sys.stderr.write(line)
        sys.stderr.flush()
    except Exception:  # noqa: BLE001 — stderr may be a dead pipe
        pass
    try:
        with open(AUDIT_LOG, "a", encoding="utf-8") as f:
            f.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {line}")
    except Exception:  # noqa: BLE001 — never break the server for a log
        pass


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

    # THE AUDIT TRAIL (2026-12-23, the canary night): every inbound RPC gets a
    # timestamped stderr line. When Cronus's model confabulated four
    # 'hands_window_list' calls (identical phantom lists, canary window
    # missing, cursor watcher saw zero movement), there was NO server-side
    # record of what actually arrived. Now there always is: if a call this
    # server never saw is 'reported', the lie is provable from this log alone.
    try:
        if method == "tools/call":
            log(f"RPC tools/call #{req_id}: {params.get('name')} "
                f"args={json.dumps(params.get('arguments') or {})[:200]}")
        else:
            log(f"RPC {method} #{req_id}")
    except Exception:  # noqa: BLE001 — logging must never break the loop
        pass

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