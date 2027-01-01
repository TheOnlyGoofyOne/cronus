"""
CRONUS EYES — the stdio MCP server that gives her resident perception.

Speaks newline-delimited JSON-RPC 2.0 over stdin/stdout, exactly the wire
protocol McpClientService.ts expects (initialize -> tools/list -> tools/call).
Same proven shape as hands_server.py: small Python sidecar, one capability
per tool, restart-to-apply, stderr = log.

Design (banked 2026-12-21 from Freefall's architecture — do NOT rediscover):
  - 4 fps capture ceiling (human-flicker rate). Don't chase more frames —
    chase fresher state.
  - FrameRing: bounded, thread-safe deque of timestamped frames. The ring
    HOLDS more than 4; the rate is 4. Keep newest, drop stale intermediates.
  - Change-gate: a frame is only SENT to the model when something actually
    changed (tiny grayscale-thumbnail diff) or a ~1.5s heartbeat fires.
    Idle screen -> nothing sent -> zero model tax.
  - On-demand glance: the model queries the live frame when it needs to look;
    ring history answers "what did that look like 3 seconds ago".

Relationship to vision_screen (native one-shot tool): they COEXIST.
vision_screen stays the one-shot "analyze the screen now" path; eyes is the
resident ring + stream + history. Eyes never loads a model (VRAM law) — it
only delivers pixels; the resident brain decides what they mean.

Capture backend: dxcam primary (cold-probed 2026-12-31: median 10.4ms at
4K), mss graceful fallback (median 59.7ms) — the openskydive real.py
optional-with-graceful-fail pattern, inverted by measurement (Q2 resolved).

Tools:
  eyes_glance([force, max_width])       live frame through the change-gate
  eyes_history(seconds_ago)             frame from the ring, N seconds back
  eyes_status()                         backend, fps, ring, latency, gate state
  eyes_point_obscured(x, y)             is (x,y) covered by Cronus's own
                                        overlay windows? (BUILD 6 scavenge:
                                        openskydive input_obscured)

Run:  python eyes_server.py        (stdin/stdout JSON-RPC; stderr = log)
"""

import base64
import ctypes
import ctypes.wintypes as wt
import io
import json
import os
import sys
import threading
import time
from collections import deque

import numpy as np
from PIL import Image

# ── tuning constants (banked spec) ──────────────────────────────────────────

TARGET_FPS = 4              # capture ceiling — human-flicker rate
FRAME_PERIOD = 1.0 / TARGET_FPS
RING_MAX = 32               # frames held: 32 / 4fps = 8 seconds of history
VIEW_MAX_W = 1280           # ring frames are downscaled to this width
THUMB_SIZE = (64, 36)       # grayscale diff thumbnail for the change-gate
CHANGE_THRESHOLD = 3.0      # mean abs gray-level diff (0-255) that counts
                            # as "something changed"
HEARTBEAT_S = 1.5           # max silence before a frame is sent anyway
LATENCY_WINDOW = 100        # rolling capture-latency samples for status

# ── DPI awareness (same law as hands: physical pixels everywhere) ───────────

user32 = ctypes.windll.user32


def _enable_dpi_awareness():
    try:
        user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))  # PER_MONITOR_V2
    except Exception:
        try:
            user32.SetProcessDPIAware()
        except Exception:
            pass


_enable_dpi_awareness()

# ── audit log (forensic trail, same doctrine as hands' canary night) ────────

_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
AUDIT_LOG = os.path.join(_ROOT, "databases", "eyes_audit.log")


def log(msg):
    line = f"[eyes] {msg}\n"
    try:
        sys.stderr.write(line)
        sys.stderr.flush()
    except Exception:
        pass
    try:
        os.makedirs(os.path.dirname(AUDIT_LOG), exist_ok=True)
        with open(AUDIT_LOG, "a", encoding="utf-8") as f:
            f.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {line}")
    except Exception:
        pass


# ── overlay sidecar (Fix B, CRN-1 row 9b, 2026-12-31) ────────────────────────
# The hands overlay WINDOW spans the whole virtual desktop, so window-rect
# geometry makes EVERY point read OBSCURED while ANY annotation (or the 900ms
# action-feedback ping) is alive. The hands server now publishes live
# annotation rects here on every change; this sidecar gives point_obscured
# per-annotation granularity. Single-writer assumption: exactly one hands
# process owns the overlay (Cronus runs one).

SIDECAR_PATH = os.path.join(_ROOT, "databases", "overlay_annotations.json")
SIDECAR_FRESH_S = 10.0


def _sidecar_check(x, y):
    """Returns (hits, live_count, granular). granular=False means the
    sidecar is missing/stale/unreadable -> caller falls back to the coarse
    window-rect enumeration."""
    try:
        with open(SIDECAR_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        if time.time() - float(data.get("updated", 0)) > SIDECAR_FRESH_S:
            return [], 0, False
        now = time.time()
        hits = []
        live = 0
        for a in data.get("annotations", []):
            try:
                if float(a.get("expires", 0)) <= now:
                    continue
            except (TypeError, ValueError):
                continue
            live += 1
            r = a.get("rect")
            if (isinstance(r, (list, tuple)) and len(r) == 4
                    and r[0] <= x <= r[2] and r[1] <= y <= r[3]):
                hits.append(a)
        return hits, live, True
    except Exception:
        return [], 0, False


# ── shared state ─────────────────────────────────────────────────────────────

_lock = threading.Lock()
_ring = deque(maxlen=RING_MAX)       # (ts, view_rgb_ndarray, thumb_int16_ndarray)
_latencies = deque(maxlen=LATENCY_WINDOW)
_backend = "none"
_captured = 0
_frames_sent = 0
_last_change_ts = 0.0
_last_sent_ts = 0.0
_last_sent_thumb = None              # np int16 thumbnail of last frame SENT
_start_ts = time.time()
_native_size = (0, 0)
_view_size = (0, 0)


# ── capture backend (dxcam primary, mss fallback — openskydive pattern) ─────

class Capture:
    def __init__(self):
        self._cam = None
        self._sct = None
        self._mon = None

    def start(self):
        global _backend, _native_size
        try:
            import dxcam
            cam = dxcam.create(output_idx=0, output_color="BGRA")
            if cam is None:
                raise RuntimeError("dxcam.create returned None")
            self._cam = cam
            _backend = "dxcam"
            log("capture backend: dxcam (primary)")
        except Exception as e:
            log(f"dxcam unavailable ({e!r}) — falling back to mss")
            import mss
            self._sct = mss.MSS()
            self._mon = self._sct.monitors[1]  # primary monitor
            _backend = "mss"
            log("capture backend: mss (fallback)")
        # native size once, for status reporting
        try:
            if self._cam is not None:
                f = self._cam.grab()
                if f is not None:
                    _native_size = (f.shape[1], f.shape[0])
            elif self._sct is not None:
                _native_size = (self._mon["width"], self._mon["height"])
        except Exception:
            pass

    def grab_rgb(self):
        """One grab -> contiguous RGB ndarray at native resolution, or None."""
        if self._cam is not None:
            f = self._cam.grab()
            if f is None:
                return None
            return np.ascontiguousarray(f[:, :, :3][:, :, ::-1])
        if self._sct is not None:
            shot = self._sct.grab(self._mon)
            arr = np.asarray(shot, dtype=np.uint8)  # BGRA
            return np.ascontiguousarray(arr[:, :, :3][:, :, ::-1])
        return None


_cap = Capture()


def _capture_loop():
    global _captured, _last_change_ts, _view_size
    _cap.start()
    prev_thumb = None
    while True:
        t0 = time.perf_counter()
        try:
            rgb = _cap.grab_rgb()
        except Exception as e:
            log(f"grab failed: {e!r}")
            time.sleep(0.5)
            continue
        dt_ms = (time.perf_counter() - t0) * 1000.0
        if rgb is None:
            time.sleep(0.02)
            continue
        try:
            img = Image.fromarray(rgb)
            w, h = img.size
            if w > VIEW_MAX_W:
                nh = max(1, int(h * VIEW_MAX_W / w))
                img = img.resize((VIEW_MAX_W, nh), Image.BILINEAR)
            view = np.asarray(img, dtype=np.uint8)
            thumb = np.asarray(
                img.convert("L").resize(THUMB_SIZE, Image.BILINEAR), dtype=np.int16
            )
            now = time.time()
            with _lock:
                _ring.append((now, view, thumb))
                _latencies.append(dt_ms)
                _captured += 1
                _view_size = (view.shape[1], view.shape[0])
                if prev_thumb is None:
                    _last_change_ts = now
                else:
                    diff = float(np.mean(np.abs(thumb - prev_thumb)))
                    if diff > CHANGE_THRESHOLD:
                        _last_change_ts = now
                prev_thumb = thumb
        except Exception as e:
            log(f"frame pipeline failed: {e!r}")
        time.sleep(max(0.0, FRAME_PERIOD - (time.perf_counter() - t0)))


# ── frame encoding ───────────────────────────────────────────────────────────

def _encode_png_b64(view, max_width):
    img = Image.fromarray(view)
    if max_width and img.width > max_width:
        nh = max(1, int(img.height * max_width / img.width))
        img = img.resize((max_width, nh), Image.BILINEAR)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def _coord_note(sent_w, sent_h):
    """Fix A (CRN-1 row 9b, 2026-12-31): frames ride downscaled for token
    economy, but every hands tool acts in PHYSICAL pixels. Without the
    conversion the see->act leg of the loop lands at 1/scale of the right
    spot (battery-confirmed: 1280px frame vs 3840px native = 3x miss).
    The note rides in glance/history text so the model always has the
    factor in hand — no separate eyes_status call needed."""
    nw, nh = _native_size
    if not nw or not sent_w or nw <= sent_w:
        return ""
    scale = nw / sent_w
    return (f" | coords: frame {sent_w}x{sent_h} covers the primary monitor "
            f"at native {nw}x{nh} — multiply frame coords by {scale:.3f} for "
            f"physical screen pixels (the space every hands tool uses)")


# ── tool handlers ────────────────────────────────────────────────────────────

def tool_glance(args):
    """Live frame through the change-gate. Returns str (no frame) or dict
    with image_b64 (frame sent)."""
    global _last_sent_thumb, _last_sent_ts
    force = bool(args.get("force", False))
    try:
        max_width = int(args.get("max_width", VIEW_MAX_W))
    except (TypeError, ValueError):
        max_width = VIEW_MAX_W
    max_width = max(320, min(max_width, 1920))
    now = time.time()
    with _lock:
        if not _ring:
            return ("eyes: capture ring is empty — the backend may have failed; "
                    "call eyes_status for the backend and latency state")
        ts, view, thumb = _ring[-1]
        stable_for = now - _last_change_ts
        span = _ring[-1][0] - _ring[0][0]
        if _last_sent_thumb is None:
            changed, since_sent = True, None
            should_send = True
        else:
            diff = float(np.mean(np.abs(thumb - _last_sent_thumb)))
            changed = diff > CHANGE_THRESHOLD
            since_sent = now - _last_sent_ts
            should_send = force or changed or since_sent >= HEARTBEAT_S
        if should_send:
            _last_sent_thumb = thumb
            _last_sent_ts = now
            b64 = _encode_png_b64(view, max_width)
            sent_w = min(view.shape[1], max_width)
            sent_h = max(1, int(view.shape[0] * sent_w / view.shape[1]))
            text = (f"live frame (screen stable for {stable_for:.1f}s; "
                    f"ring holds {len(_ring)} frames over {span:.1f}s; "
                    f"frame width {sent_w}px){_coord_note(sent_w, sent_h)}")
            return {"text": text, "image_b64": b64}
        return (f"no change since the last frame sent {since_sent:.1f}s ago — "
                f"screen stable for {stable_for:.1f}s. The change-gate withheld "
                f"the frame to save model tokens. Pass force=true to receive it "
                f"anyway.")


def tool_history(args):
    """Frame from the ring, N seconds back."""
    try:
        seconds_ago = float(args.get("seconds_ago", 3))
    except (TypeError, ValueError):
        seconds_ago = 3.0
    seconds_ago = max(0.0, min(seconds_ago, 30.0))
    now = time.time()
    with _lock:
        if not _ring:
            return "eyes: capture ring is empty — no history yet"
        target = now - seconds_ago
        best = min(_ring, key=lambda e: abs(e[0] - target))
        age = now - best[0]
        span = _ring[-1][0] - _ring[0][0]
        b64 = _encode_png_b64(best[1], VIEW_MAX_W)
        note = ""
        if span < seconds_ago:
            note = (f" NOTE: the ring only spans {span:.1f}s, so this is the "
                    f"OLDEST frame available ({age:.1f}s old), not the requested "
                    f"{seconds_ago:.1f}s.")
        sent_w = min(best[1].shape[1], VIEW_MAX_W)
        sent_h = max(1, int(best[1].shape[0] * sent_w / best[1].shape[1]))
        text = (f"frame from {age:.1f}s ago (requested {seconds_ago:.1f}s; "
                f"ring spans {span:.1f}s).{note}{_coord_note(sent_w, sent_h)}")
        return {"text": text, "image_b64": b64}


def tool_status(args):
    now = time.time()
    with _lock:
        span = (_ring[-1][0] - _ring[0][0]) if len(_ring) > 1 else 0.0
        fps = (_captured / (now - _start_ts)) if _start_ts else 0.0
        lat = (sum(_latencies) / len(_latencies)) if _latencies else 0.0
        return (
            f"backend={_backend} | uptime={now - _start_ts:.0f}s | "
            f"capture={_captured} frames ({fps:.1f} fps actual) | "
            f"mean grab latency={lat:.1f}ms | "
            f"ring={len(_ring)}/{RING_MAX} frames, span {span:.1f}s | "
            f"view={_view_size[0]}x{_view_size[1]} native={_native_size[0]}x{_native_size[1]} | "
            f"frames sent to model={_frames_sent} | "
            f"screen stable for {now - _last_change_ts:.1f}s | "
            f"last frame sent {('%.1fs ago' % (now - _last_sent_ts)) if _last_sent_ts else 'never'} | "
            f"heartbeat={HEARTBEAT_S}s threshold={CHANGE_THRESHOLD}"
        )


def tool_point_obscured(args):
    """BUILD 6 (scavenge: openskydive input_obscured) — is (x,y) covered by
    Cronus's OWN overlay windows? Geometry answer via window rects, not
    pixels: the overlay-blindness doctrine says a screenshot cannot see the
    overlay layer, so window geometry is the honest source."""
    try:
        x = int(args.get("x"))
        y = int(args.get("y"))
    except (TypeError, ValueError):
        return "eyes_point_obscured: needs integer x and y (physical screen pixels)"

    hits_ann, live, granular = _sidecar_check(x, y)
    if granular:
        if hits_ann:
            a = hits_ann[0]
            r = a.get("rect", [0, 0, 0, 0])
            lbl = a.get("label")
            return (f"OBSCURED at ({x},{y}): covered by a live "
                    f"'{a.get('shape', '?')}' annotation"
                    + (f" labeled {lbl!r}" if lbl else "")
                    + f" (rect {r[0]},{r[1]}-{r[2]},{r[3]}). Per-annotation "
                    f"geometry — other points are not judged by this one.")
        return (f"clear at ({x},{y}): {live} live annotation(s) exist and "
                f"none covers this point (per-annotation geometry via the "
                f"hands sidecar). Note: overlay GEOMETRY only — other apps' "
                f"floating windows are not judged (hands_uia_read is the "
                f"source for those).")

    EnumWindowsProc = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)

    class RECT(ctypes.Structure):
        _fields_ = [("left", wt.LONG), ("top", wt.LONG),
                    ("right", wt.LONG), ("bottom", wt.LONG)]

    hits = []

    def _enum(hwnd, _lparam):
        try:
            if not user32.IsWindowVisible(hwnd):
                return True
            n = user32.GetWindowTextLengthW(hwnd)
            if n <= 0:
                return True
            buf = ctypes.create_unicode_buffer(n + 1)
            user32.GetWindowTextW(hwnd, buf, n + 1)
            title = buf.value
            if "CronusOverlay" not in title:
                return True
            r = RECT()
            user32.GetWindowRect(hwnd, ctypes.byref(r))
            if r.left <= x <= r.right and r.top <= y <= r.bottom:
                hits.append((title, r.left, r.top, r.right, r.bottom))
        except Exception:
            pass
        return True

    try:
        user32.EnumWindows(EnumWindowsProc(_enum), 0)
    except Exception as e:
        return f"eyes_point_obscured: window enumeration failed: {e!r}"

    if hits:
        t, l, tp, rr, b = hits[0]
        return (f"OBSCURED at ({x},{y}): covered by '{t}' "
                f"(rect {l},{tp}-{rr},{b}). Move the overlay or pick another "
                f"point before acting here. (Coarse window-rect fallback: "
                f"sidecar unavailable — while ANY overlay annotation is alive, "
                f"every point reads obscured here.)")
    return (f"clear at ({x},{y}): no CronusOverlay window covers this point. "
            f"Note: this checks overlay GEOMETRY only — other apps' floating "
            f"windows are not judged (hands_uia_read is the source for those).")


HANDLERS = {
    "eyes_glance": tool_glance,
    "eyes_history": tool_history,
    "eyes_status": tool_status,
    "eyes_point_obscured": tool_point_obscured,
}


# ── tool definitions ─────────────────────────────────────────────────────────

TOOLS = [
    {
        "name": "eyes_glance",
        "description": (
            "Look at the screen NOW. Returns a live frame (PNG) of the desktop "
            "through the change-gate: if nothing changed since the last frame "
            "you received and less than 1.5s passed, the frame is withheld "
            "(text says so) to save tokens — pass force=true to receive it "
            "anyway. Ring frames are 1280px wide; for pixel-level text detail "
            "use hands_uia_read, and the native vision_screen tool remains the "
            "one-shot analyze-the-screen path. The response text carries the "
            "scale factor converting frame coords to physical screen pixels "
            "(the space every hands tool uses)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "force": {"type": "boolean",
                          "description": "send the frame even if unchanged (default false)"},
                "max_width": {"type": "integer",
                              "description": "frame width cap 320-1920 (default 1280)"},
            },
        },
    },
    {
        "name": "eyes_history",
        "description": (
            "What did the screen look like N seconds ago? Returns the closest "
            "ring frame (the ring holds ~8 seconds at 4fps). If the request "
            "exceeds the ring span, the oldest available frame is returned "
            "with an honest note."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "seconds_ago": {"type": "number",
                                "description": "how far back, 0-30 seconds (default 3)"},
            },
            "required": ["seconds_ago"],
        },
    },
    {
        "name": "eyes_status",
        "description": (
            "Eyes health: capture backend (dxcam or mss), actual fps, ring "
            "depth and span, mean grab latency, frames sent to the model, "
            "screen-stable age, and change-gate settings. No pixels."
        ),
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "eyes_point_obscured",
        "description": (
            "Is screen point (x,y) covered by Cronus's OWN overlay "
            "annotations (CronusOverlay)? Per-annotation geometry via the "
            "hands sidecar when available (a point is judged only against "
            "LIVE annotation rects); falls back to coarse window-rect "
            "enumeration. Geometry is the honest source — screenshots cannot "
            "see the overlay layer. Use before hands_click/drag on points "
            "near HUD elements. Other apps' windows are not judged."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "x": {"type": "integer", "description": "physical screen X"},
                "y": {"type": "integer", "description": "physical screen Y"},
            },
            "required": ["x", "y"],
        },
    },
]


# ── JSON-RPC loop (same wire shape as hands_server.py) ───────────────────────

SERVER_INFO = {"name": "cronus-eyes", "version": "1.0.0"}


def handle(line):
    global _frames_sent
    try:
        msg = json.loads(line)
    except json.JSONDecodeError:
        return {"jsonrpc": "2.0", "id": None,
                "error": {"code": -32700, "message": "parse error"}}

    method = msg.get("method")
    req_id = msg.get("id")
    params = msg.get("params") or {}

    try:
        if method == "tools/call":
            log(f"RPC tools/call #{req_id}: {params.get('name')} "
                f"args={json.dumps(params.get('arguments') or {})[:200]}")
        else:
            log(f"RPC {method} #{req_id}")
    except Exception:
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
            out = handler(args)
        except Exception as e:
            out = f"eyes error: {e}"
        if isinstance(out, dict) and out.get("image_b64"):
            if name == "eyes_glance":
                _frames_sent += 1
            content = [
                {"type": "text", "text": out.get("text", "")},
                {"type": "image", "data": out["image_b64"],
                 "mimeType": "image/png"},
            ]
        else:
            content = [{"type": "text", "text": str(out)}]
        return {"jsonrpc": "2.0", "id": req_id,
                "result": {"content": content}}
    if method == "notifications/initialized":
        return None
    if method == "ping":
        return {"jsonrpc": "2.0", "id": req_id, "result": {}}
    return {"jsonrpc": "2.0", "id": req_id,
            "error": {"code": -32601, "message": f"unknown method '{method}'"}}


def main():
    # MOJIBAKE law (hands 2026-12-22): the wire protocol is UTF-8 regardless
    # of the Windows locale encoding.
    try:
        sys.stdin.reconfigure(encoding="utf-8")
        sys.stdout.reconfigure(encoding="utf-8")
    except (AttributeError, ValueError):
        pass
    t = threading.Thread(target=_capture_loop, daemon=True, name="eyes-capture")
    t.start()
    log(f"cronus-eyes v{SERVER_INFO['version']} ready "
        f"({len(TOOLS)} tools) — stdin/stdout JSON-RPC, capture thread started")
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