const BTN_LMB = 1;
const BTN_RMB = 2;
const BTN_MMB = 4;
const BTN_X1 = 8;
const BTN_X2 = 16;
const ALL_MOUSE_BUTTONS = BTN_LMB | BTN_RMB | BTN_MMB | BTN_X1 | BTN_X2;
const MOUSE_BUTTON_BITS = Object.freeze([BTN_LMB, BTN_RMB, BTN_MMB, BTN_X1, BTN_X2]);

function utf8FloorBoundary(bytes, maxLen) {
  let n = Math.min(bytes.length, maxLen);
  if (n <= 0) return 0;
  let i = n;
  while (i > 0 && (bytes[i - 1] & 0xC0) === 0x80) i--;
  if (i === 0) return 0;
  const leadIdx = i - 1;
  const lead = bytes[leadIdx];
  let expected;
  if ((lead & 0x80) === 0x00) expected = 1;
  else if ((lead & 0xE0) === 0xC0) expected = 2;
  else if ((lead & 0xF0) === 0xE0) expected = 3;
  else if ((lead & 0xF8) === 0xF0) expected = 4;
  else return leadIdx;
  if (n - leadIdx < expected) return leadIdx;
  if (n - leadIdx > expected) return leadIdx + expected;
  return n;
}

function safeGetGamepads() {
  if (typeof navigator === "undefined" || typeof navigator.getGamepads !== "function") return null;
  try {
    return navigator.getGamepads() || [];
  } catch (_) {
    return null;
  }
}

const PAD_SOUTH = 1 << 0;
const PAD_EAST = 1 << 1;
const PAD_WEST = 1 << 2;
const PAD_NORTH = 1 << 3;
const PAD_LB = 1 << 4;
const PAD_RB = 1 << 5;
const PAD_SELECT = 1 << 6;
const PAD_START = 1 << 7;
const PAD_LSTICK = 1 << 8;
const PAD_RSTICK = 1 << 9;
const PAD_DPAD_UP = 1 << 10;
const PAD_DPAD_DOWN = 1 << 11;
const PAD_DPAD_LEFT = 1 << 12;
const PAD_DPAD_RIGHT = 1 << 13;

const DOM_CODE_TO_HID = Object.freeze({
  KeyA: 4, KeyB: 5, KeyC: 6, KeyD: 7, KeyE: 8, KeyF: 9, KeyG: 10, KeyH: 11,
  KeyI: 12, KeyJ: 13, KeyK: 14, KeyL: 15, KeyM: 16, KeyN: 17, KeyO: 18, KeyP: 19,
  KeyQ: 20, KeyR: 21, KeyS: 22, KeyT: 23, KeyU: 24, KeyV: 25, KeyW: 26, KeyX: 27,
  KeyY: 28, KeyZ: 29,
  Digit1: 30, Digit2: 31, Digit3: 32, Digit4: 33, Digit5: 34,
  Digit6: 35, Digit7: 36, Digit8: 37, Digit9: 38, Digit0: 39,
  Enter: 40, Escape: 41, Backspace: 42, Tab: 43, Space: 44,
  Minus: 45, Equal: 46, BracketLeft: 47, BracketRight: 48, Backslash: 49,
  Semicolon: 51, Quote: 52, Backquote: 53, Comma: 54, Period: 55, Slash: 56,
  CapsLock: 57,
  F1: 58, F2: 59, F3: 60, F4: 61, F5: 62, F6: 63,
  F7: 64, F8: 65, F9: 66, F10: 67, F11: 68, F12: 69,
  PrintScreen: 70, ScrollLock: 71, Pause: 72,
  Insert: 73, Home: 74, PageUp: 75, Delete: 76, End: 77, PageDown: 78,
  ArrowRight: 79, ArrowLeft: 80, ArrowDown: 81, ArrowUp: 82,
  NumLock: 83, NumpadDivide: 84, NumpadMultiply: 85, NumpadSubtract: 86,
  NumpadAdd: 87, NumpadEnter: 88,
  Numpad1: 89, Numpad2: 90, Numpad3: 91, Numpad4: 92, Numpad5: 93,
  Numpad6: 94, Numpad7: 95, Numpad8: 96, Numpad9: 97, Numpad0: 98,
  NumpadDecimal: 99,
  ControlLeft: 224, ShiftLeft: 225, AltLeft: 226, MetaLeft: 227,
  ControlRight: 228, ShiftRight: 229, AltRight: 230, MetaRight: 231,
});

const MODIFIER_CODES = new Set([
  "ControlLeft", "ControlRight",
  "ShiftLeft", "ShiftRight",
  "AltLeft", "AltRight",
  "MetaLeft", "MetaRight",
]);

/**
 * Maps a DOM KeyboardEvent.code string (e.g. "KeyW", "ShiftLeft") to a USB HID Usage Page 0x07 scancode.
 */
export function domCodeToHid(code) {
  return DOM_CODE_TO_HID[code] || 0;
}

function mouseButtonBit(button) {
  if (button === 0) return BTN_LMB;
  if (button === 2) return BTN_RMB;
  if (button === 1) return BTN_MMB;
  if (button === 3) return BTN_X1;
  if (button === 4) return BTN_X2;
  return 0;
}

const TEXT_ENTRY_SELECTOR =
  'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';
const BUTTON_SELECTOR = "button";

function isInside(node, selector) {
  return !!node && typeof node.closest === "function" && node.closest(selector) !== null;
}

function eventInside(e, selector) {
  const inner = typeof e.composedPath === "function" ? e.composedPath()[0] : null;
  return isInside(inner, selector) || isInside(e.target, selector);
}

function keyInside(e, selector) {
  return eventInside(e, selector)
    || (typeof document !== "undefined" && isInside(document.activeElement, selector));
}

export function isDomKeyEvent(e, overlaySelector = "") {
  const keyOwnerSelector = overlaySelector ? `${TEXT_ENTRY_SELECTOR}, ${overlaySelector}` : TEXT_ENTRY_SELECTOR;
  if (keyInside(e, keyOwnerSelector)) return true;
  const activates = e.code === "Space" || e.code === "Enter" || e.code === "NumpadEnter";
  return activates && keyInside(e, BUTTON_SELECTOR);
}

const detachedLockCanvases = new WeakSet();
let detachedLockListenerInstalled = false;

function ensureDetachedLockListener() {
  if (detachedLockListenerInstalled || typeof document === "undefined") return;
  detachedLockListenerInstalled = true;
  document.addEventListener("pointerlockchange", () => {
    const el = document.pointerLockElement;
    if (el && detachedLockCanvases.has(el)) {
      if (typeof document.exitPointerLock === "function") {
        try { document.exitPointerLock(); } catch (_) {}
      }
    }
  });
}

/**
 * Attach keyboard (with 256-bit USB HID state and blur release), pointer + pointer-lock,
 * and gamepad + rumble input to a canvas.
 *
 * DOM controls keep their own input. The game ignores keys while a text control or an element
 * inside `handlers.overlaySelector` has focus. A focused button keeps Space and Enter, and the game
 * still receives other keys. The game ignores pointer, wheel, and touch events that start on any
 * of these elements.
 */
export function attachWebInput(canvas, handlers = {}) {
  detachedLockCanvases.delete(canvas);
  const overlaySelector = handlers.overlaySelector || "";
  const keyOwnerSelector = overlaySelector ? `${TEXT_ENTRY_SELECTOR}, ${overlaySelector}` : TEXT_ENTRY_SELECTOR;
  const controlSelector = `${keyOwnerSelector}, ${BUTTON_SELECTOR}`;
  const keysDown = new Set();
  const hidU32 = new Uint32Array(8);
  const hidPressedLatch = new Uint32Array(8);
  const hidReleasedLatch = new Uint32Array(8);
  let pointerX = 0;
  let pointerY = 0;
  let mouseDx = 0;
  let mouseDy = 0;
  let pointerButtons = 0;
  let pointerPressedLatch = 0;
  let pointerReleasedLatch = 0;
  let activePointerId = null;
  let wheelDelta = 0;
  let wheelXDelta = 0;
  let wheelUnit = 0;
  let gamepadsSeen = false;
  let desiredLocked = null;
  let lastReportedLocked = false;
  let lastWasmExports = null;
  let detached = false;

  const activeTouches = new Map();
  let prevTwoFingerId0 = null;
  let prevTwoFingerId1 = null;
  let prevTwoFingerDist = 0;
  let prevTwoFingerAngle = 0;
  let pinchDelta = 0;
  let rotateDelta = 0;
  let imeActive = false;
  let imePreedit = "";
  const imeCommitQueue = [];
  const utf8Encoder = typeof TextEncoder === "function" ? new TextEncoder() : null;

  function wrapAnglePi(rad) {
    let a = rad;
    while (a > Math.PI) a -= Math.PI * 2;
    while (a < -Math.PI) a += Math.PI * 2;
    return a;
  }

  function updateTwoFingerGestures() {
    const live = [];
    for (const t of activeTouches.values()) {
      if (t.alive) live.push(t);
    }
    if (live.length >= 2) {
      const id0 = live[0].id;
      const id1 = live[1].id;
      const dx = live[1].clientX - live[0].clientX;
      const dy = live[1].clientY - live[0].clientY;
      const dist = Math.hypot(dx, dy);
      const angle = Math.atan2(dy, dx);
      if (id0 === prevTwoFingerId0 && id1 === prevTwoFingerId1 && prevTwoFingerDist > 1e-4 && dist > 1e-4) {
        pinchDelta += (dist / prevTwoFingerDist) - 1.0;
        rotateDelta += wrapAnglePi(angle - prevTwoFingerAngle);
      }
      prevTwoFingerId0 = id0;
      prevTwoFingerId1 = id1;
      prevTwoFingerDist = dist;
      prevTwoFingerAngle = angle;
    } else {
      prevTwoFingerId0 = null;
      prevTwoFingerId1 = null;
      prevTwoFingerDist = 0;
      prevTwoFingerAngle = 0;
    }
  }

  function encodeUtf8(str) {
    if (utf8Encoder) return utf8Encoder.encode(str);
    const out = [];
    for (let i = 0; i < str.length; i++) {
      const cp = str.codePointAt(i);
      if (cp > 0xFFFF) i++;
      if (cp <= 0x7F) out.push(cp);
      else if (cp <= 0x7FF) out.push(0xC0 | (cp >> 6), 0x80 | (cp & 0x3F));
      else if (cp <= 0xFFFF) out.push(0xE0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
      else out.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3F), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
    }
    return new Uint8Array(out);
  }

  function setHidBit(hid, down) {
    if (hid <= 0 || hid >= 256) return;
    const idx = hid >>> 5;
    const bit = 1 << (hid & 31);
    const wasDown = (hidU32[idx] & bit) !== 0;
    if (down) {
      if (!wasDown) hidPressedLatch[idx] = (hidPressedLatch[idx] | bit) >>> 0;
      hidU32[idx] = (hidU32[idx] | bit) >>> 0;
    } else {
      if (wasDown) hidReleasedLatch[idx] = (hidReleasedLatch[idx] | bit) >>> 0;
      hidU32[idx] = (hidU32[idx] & ~bit) >>> 0;
    }
  }

  function updatePointerButtons(x, y, nextButtons) {
    const next = nextButtons & ALL_MOUSE_BUTTONS;
    const pressed = next & ~pointerButtons;
    const released = pointerButtons & ~next;
    pointerButtons = next;
    if (pointerButtons === 0) activePointerId = null;
    if (pressed) {
      pointerPressedLatch |= pressed;
      if (handlers.onPointerDown) {
        for (let i = 0; i < MOUSE_BUTTON_BITS.length; i++) {
          const bit = MOUSE_BUTTON_BITS[i];
          if (pressed & bit) {
            handlers.onPointerDown(x, y, bit);
            if (detached) return;
          }
        }
      }
    }
    if (released) {
      pointerReleasedLatch |= released;
      if (handlers.onPointerUp) {
        for (let i = 0; i < MOUSE_BUTTON_BITS.length; i++) {
          const bit = MOUSE_BUTTON_BITS[i];
          if (released & bit) {
            handlers.onPointerUp(x, y, bit);
            if (detached) return;
          }
        }
      }
    }
  }

  function releaseAllInputs() {
    if (keysDown.size > 0) {
      for (const code of Array.from(keysDown)) {
        keysDown.delete(code);
        if (handlers.onKeyUp) {
          handlers.onKeyUp(code);
          if (detached) return;
        }
      }
    }
    for (let i = 0; i < 8; i++) {
      hidReleasedLatch[i] = (hidReleasedLatch[i] | hidU32[i]) >>> 0;
      hidU32[i] = 0;
      hidPressedLatch[i] = 0;
    }
    pointerPressedLatch = 0;
    activePointerId = null;
    updatePointerButtons(pointerX, pointerY, 0);
    if (detached) return;
    mouseDx = 0;
    mouseDy = 0;
    for (const t of activeTouches.values()) {
      if (t.alive) {
        t.alive = false;
        t.phase = 3;
        t.queue.push({ clientX: t.clientX, clientY: t.clientY, phase: 3 });
      }
    }
    prevTwoFingerId0 = null;
    prevTwoFingerId1 = null;
    prevTwoFingerDist = 0;
    prevTwoFingerAngle = 0;
    imeActive = false;
    imePreedit = "";
  }

  function getPointerScale() {
    const rect = canvas.getBoundingClientRect();
    const fallbackDpr = (typeof window !== "undefined" && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0)
      ? window.devicePixelRatio
      : 1;
    const scaleX = (rect.width > 0 && canvas.width > 0) ? (canvas.width / rect.width) : fallbackDpr;
    const scaleY = (rect.height > 0 && canvas.height > 0) ? (canvas.height / rect.height) : fallbackDpr;
    return { rect, scaleX, scaleY };
  }

  function toCanvasPx(clientX, clientY, scale = getPointerScale()) {
    const { rect, scaleX, scaleY } = scale;
    return {
      x: (clientX - rect.left) * scaleX,
      y: (clientY - rect.top) * scaleY,
    };
  }

  function toCanvasCoords(e) {
    return toCanvasPx(e.clientX, e.clientY);
  }

  /**
   * Desired-state pointer-lock reconciler.
   *
   * DOM events (`pointerlockchange` and `pointerlockerror`) are the single notification channel.
   * `desiredLocked` holds `null` (observe external locks), `true` (armed for next user gesture),
   * or `false` (release active or late-arriving lock). The `requestPointerLock()` Promise handles
   * detached/canceled late grants and reconciliation without double-firing `onPointerLockError`.
   */
  function isLocked() {
    return typeof document !== "undefined" && document.pointerLockElement === canvas;
  }

  function releaseCanvasPointerLock() {
    if (isLocked() && typeof document.exitPointerLock === "function") {
      try { document.exitPointerLock(); } catch (_) {}
    }
  }

  function reconcile(exp = lastWasmExports, notifyChange = false) {
    if (detached) return;
    let locked = isLocked();
    if (locked && desiredLocked === false) {
      desiredLocked = "releasing";
      releaseCanvasPointerLock();
      if (detached) return;
      locked = isLocked();
      if (desiredLocked === "releasing" && !locked) desiredLocked = null;
    } else if (locked && desiredLocked !== "releasing" && desiredLocked !== "relocking") {
      desiredLocked = null;
    } else if (!locked && desiredLocked === "releasing") {
      desiredLocked = null;
    } else if (!locked && desiredLocked === "relocking") {
      desiredLocked = true;
    }
    if (exp && typeof exp.bloody_wasm_pointer_lock_set_state === "function") {
      exp.bloody_wasm_pointer_lock_set_state(locked ? 1 : 0);
    }
    if (detached || !notifyChange) return;
    locked = isLocked();
    if (locked !== lastReportedLocked) {
      lastReportedLocked = locked;
      if (handlers.onPointerLockChange) handlers.onPointerLockChange(locked);
    }
  }

  function cancelOrReleasePointerLock(exp = lastWasmExports) {
    if (isLocked()) {
      desiredLocked = "releasing";
      releaseCanvasPointerLock();
      if (detached) return;
      if (desiredLocked === "releasing" && !isLocked()) desiredLocked = null;
      reconcile(exp);
    } else {
      desiredLocked = false;
      reconcile(exp);
    }
  }

  function pollPointerLockRequest(exp) {
    if (detached || !exp || typeof exp.bloody_wasm_pointer_lock_take_request !== "function") return;
    const req = exp.bloody_wasm_pointer_lock_take_request() | 0;
    if (detached) return;
    if (req === 1) {
      if (isLocked()) {
        desiredLocked = (desiredLocked === "releasing" || desiredLocked === "relocking") ? "relocking" : null;
      } else {
        desiredLocked = true;
      }
    } else if (req === 0) {
      cancelOrReleasePointerLock(exp);
    }
  }

  function tryRequestPointerLock() {
    if (detached) return;
    desiredLocked = null;
    if (typeof canvas.requestPointerLock !== "function") {
      reconcile();
      if (!detached && handlers.onPointerLockError) {
        handlers.onPointerLockError(new Error("Pointer lock is not supported"));
      }
      return;
    }
    ensureDetachedLockListener();
    let res;
    try {
      res = canvas.requestPointerLock();
    } catch (err) {
      if (detached) return;
      reconcile();
      if (!detached && handlers.onPointerLockError) {
        handlers.onPointerLockError(err);
      }
      return;
    }
    if (res && typeof res.then === "function") {
      res.then(
        () => {
          if (detached) {
            if (detachedLockCanvases.has(canvas)) {
              releaseCanvasPointerLock();
            }
            return;
          }
          reconcile();
        },
        () => {
          if (detached) return;
          reconcile();
        },
      );
    } else if (!detached && isLocked()) {
      reconcile();
    }
  }

  function syncPointerLock(exp) {
    if (detached || !exp) return;
    lastWasmExports = exp;
    reconcile(exp);
    if (detached) return;
    pollPointerLockRequest(exp);
  }

  function onPointerLockError(err) {
    if (detached) return;
    reconcile();
    if (detached) return;
    if (handlers.onPointerLockError) handlers.onPointerLockError(err);
  }

  function isDomKey(e) {
    return isDomKeyEvent(e, overlaySelector);
  }

  // Pointer guards look only at the event target. Focus moves off a DOM control after pointerdown,
  // so checking document.activeElement would drop the first canvas click after using a control.
  function isDomPointer(e) {
    return eventInside(e, controlSelector);
  }

  function releaseNonModifierKeys() {
    for (const code of Array.from(keysDown)) {
      if (MODIFIER_CODES.has(code)) continue;
      keysDown.delete(code);
      setHidBit(domCodeToHid(code), false);
      if (handlers.onKeyUp) {
        handlers.onKeyUp(code);
        if (detached) return;
      }
    }
  }

  function preventScrollKey(e) {
    const scrolls = e.code === "Space" || e.code.startsWith("Arrow");
    if (scrolls && !keyInside(e, controlSelector)) e.preventDefault();
  }

  function onKeyDown(e) {
    const isMeta = e.code === "MetaLeft" || e.code === "MetaRight";
    if (isMeta && !e.repeat) {
      // macOS swallows keyup events for non-modifier keys held during Command chords.
      releaseNonModifierKeys();
      if (detached) return;
    }
    if (isDomKey(e)) return;
    const isModifier = MODIFIER_CODES.has(e.code);
    if (e.metaKey && !isModifier) return;
    if (e.repeat) {
      preventScrollKey(e);
      return;
    }
    if (!isMeta && !e.metaKey && e.code !== "Escape") {
      pollPointerLockRequest(lastWasmExports);
      if (detached) return;
      if ((desiredLocked === true || desiredLocked === "relocking") && !isLocked()) {
        tryRequestPointerLock();
        if (detached) return;
      }
    }
    keysDown.add(e.code);
    setHidBit(domCodeToHid(e.code), true);
    if (handlers.onKeyDown) {
      handlers.onKeyDown(e.code, e);
      if (detached) return;
    }
    preventScrollKey(e);
  }

  function onKeyUp(e) {
    const wasDown = keysDown.delete(e.code);
    if (!wasDown && isDomKey(e)) return;
    setHidBit(domCodeToHid(e.code), false);
    if (wasDown && handlers.onKeyUp) handlers.onKeyUp(e.code, e);
  }

  function onBlur() {
    releaseAllInputs();
    if (detached) return;
    if (handlers.onBlur) handlers.onBlur();
  }

  function onVisibilityChange() {
    if (typeof document !== "undefined" && document.hidden) {
      releaseAllInputs();
    }
  }

  function onPointerLockChange() {
    reconcile(lastWasmExports, true);
  }

  function isIgnoredPointer(e) {
    if (e.isPrimary === false) return true;
    if (activePointerId !== null && e.pointerId !== undefined && e.pointerId !== activePointerId) return true;
    return false;
  }

  function onPointerMove(e) {
    if (isIgnoredPointer(e)) return;
    const dom = isDomPointer(e);
    const locked = isLocked();
    if (!locked && pointerButtons === 0 && dom) return;
    const { rect, scaleX, scaleY } = getPointerScale();
    if (locked) {
      mouseDx += (e.movementX || 0) * scaleX;
      mouseDy += (e.movementY || 0) * scaleY;
    } else {
      const x = (e.clientX - rect.left) * scaleX;
      const y = (e.clientY - rect.top) * scaleY;
      if (typeof e.movementX === "number" && typeof e.movementY === "number") {
        mouseDx += e.movementX * scaleX;
        mouseDy += e.movementY * scaleY;
      } else {
        mouseDx += x - pointerX;
        mouseDy += y - pointerY;
      }
      pointerX = x;
      pointerY = y;
    }
    // Chorded mouse buttons arrive as pointermove with updated e.buttons.
    if (typeof e.buttons === "number") {
      updatePointerButtons(pointerX, pointerY, e.buttons);
      if (detached) return;
      if (pointerButtons !== 0 && activePointerId === null && e.pointerId !== undefined) {
        activePointerId = e.pointerId;
      }
    }
    if (handlers.onPointerMove) handlers.onPointerMove(pointerX, pointerY, mouseDx, mouseDy);
  }

  function onPointerDown(e) {
    if (isIgnoredPointer(e) || isDomPointer(e)) return;
    pollPointerLockRequest(lastWasmExports);
    if (detached) return;
    if ((desiredLocked === true || desiredLocked === "relocking") && !isLocked()) {
      tryRequestPointerLock();
      if (detached) return;
    }
    const { x, y } = toCanvasCoords(e);
    pointerX = x;
    pointerY = y;
    const bit = mouseButtonBit(e.button);
    const next = typeof e.buttons === "number" ? (e.buttons | bit) : (pointerButtons | bit);
    updatePointerButtons(x, y, next);
    if (detached) return;
    if (pointerButtons !== 0 && e.pointerId !== undefined) {
      activePointerId = e.pointerId;
    }
    if (!isLocked() && typeof canvas.setPointerCapture === "function") {
      try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
    }
  }

  function onPointerUp(e) {
    if (isIgnoredPointer(e)) return;
    const bit = mouseButtonBit(e.button);
    const hasButtons = typeof e.buttons === "number";
    const next = hasButtons ? (e.buttons & ~bit) : (pointerButtons & ~bit);
    if ((pointerButtons & bit) === 0 && (!hasButtons || (pointerButtons & ALL_MOUSE_BUTTONS) === (next & ALL_MOUSE_BUTTONS)) && isDomPointer(e)) {
      return;
    }
    const { x, y } = toCanvasCoords(e);
    pointerX = x;
    pointerY = y;
    updatePointerButtons(x, y, next);
  }

  function onPointerCancel(e) {
    if (isIgnoredPointer(e)) return;
    if (pointerButtons === 0 && isDomPointer(e)) return;
    const { x, y } = toCanvasCoords(e);
    pointerX = x;
    pointerY = y;
    pointerPressedLatch = 0;
    activePointerId = null;
    updatePointerButtons(x, y, 0);
  }

  function onWheel(e) {
    if (isDomPointer(e)) return;
    e.preventDefault();
    const dy = -(e.deltaY || 0) || 0;
    const dx = e.deltaX || 0;
    const mode = (typeof e.deltaMode === "number" && e.deltaMode >= 0 && e.deltaMode <= 2) ? (e.deltaMode | 0) : 0;
    wheelDelta += dy;
    wheelXDelta += dx;
    wheelUnit = mode;
    if (handlers.onWheel) handlers.onWheel(dy, dx, mode);
  }

  function onContextMenu(e) {
    if (isDomPointer(e)) return;
    e.preventDefault();
  }

  function ingestTouchEvent(e, phase) {
    if (isDomPointer(e)) return;
    if (typeof e.preventDefault === "function") e.preventDefault();
    const scale = getPointerScale();
    const list = e.changedTouches || [];
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      const id = (t.identifier >>> 0) + 1;
      let rec = activeTouches.get(id);
      if (!rec && activeTouches.size >= 10) continue;
      const clientX = t.clientX;
      const clientY = t.clientY;
      const { x, y } = toCanvasPx(clientX, clientY, scale);
      if (!rec) {
        rec = { id, x, y, clientX, clientY, phase, alive: phase < 2, queue: [] };
        activeTouches.set(id, rec);
      } else {
        rec.x = x;
        rec.y = y;
        rec.clientX = clientX;
        rec.clientY = clientY;
        rec.phase = phase;
        rec.alive = phase < 2;
      }
      const q = rec.queue;
      if (phase === 1 && q.length > 0 && q[q.length - 1].phase === 1) {
        q[q.length - 1].clientX = clientX;
        q[q.length - 1].clientY = clientY;
      } else {
        q.push({ clientX, clientY, phase });
      }
    }
    updateTwoFingerGestures();
    if (handlers.onTouch) {
      handlers.onTouch(
        Array.from(activeTouches.values(), (t) => {
          const pt = toCanvasPx(t.clientX, t.clientY, scale);
          t.x = pt.x;
          t.y = pt.y;
          return { id: t.id, x: pt.x, y: pt.y, phase: t.phase };
        }),
        phase,
        e,
      );
    }
  }

  function onTouchStart(e) { ingestTouchEvent(e, 0); }
  function onTouchMove(e) { ingestTouchEvent(e, 1); }
  function onTouchEnd(e) { ingestTouchEvent(e, 2); }
  function onTouchCancel(e) { ingestTouchEvent(e, 3); }

  // Composition events only fire on editable elements, including one a game focuses to open the IME.
  // Only `overlaySelector` can therefore mark composition as belonging to the page.
  function isDomComposition(e) {
    return overlaySelector !== "" && eventInside(e, overlaySelector);
  }

  function onCompositionStart(e) {
    if (isDomComposition(e)) return;
    imeActive = true;
    imePreedit = (e && typeof e.data === "string") ? e.data : "";
    if (handlers.onCompositionStart) handlers.onCompositionStart(imePreedit, e);
  }

  function onCompositionUpdate(e) {
    if (isDomComposition(e)) return;
    imeActive = true;
    imePreedit = (e && typeof e.data === "string") ? e.data : "";
    if (handlers.onCompositionUpdate) handlers.onCompositionUpdate(imePreedit, e);
  }

  function onCompositionEnd(e) {
    if (isDomComposition(e)) return;
    const committed = (e && typeof e.data === "string") ? e.data : imePreedit;
    imeActive = false;
    imePreedit = "";
    if (committed && committed.length > 0) {
      imeCommitQueue.push(committed);
    }
    if (handlers.onCompositionEnd) handlers.onCompositionEnd(committed, e);
  }

  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("keyup", onKeyUp);
  window.addEventListener("blur", onBlur);
  window.addEventListener("compositionstart", onCompositionStart);
  window.addEventListener("compositionupdate", onCompositionUpdate);
  window.addEventListener("compositionend", onCompositionEnd);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
    document.addEventListener("pointerlockchange", onPointerLockChange);
    document.addEventListener("pointerlockerror", onPointerLockError);
  }
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerCancel);
  canvas.addEventListener("wheel", onWheel, { passive: false });
  canvas.addEventListener("contextmenu", onContextMenu);
  canvas.addEventListener("touchstart", onTouchStart, { passive: false });
  canvas.addEventListener("touchmove", onTouchMove, { passive: false });
  canvas.addEventListener("touchend", onTouchEnd, { passive: false });
  canvas.addEventListener("touchcancel", onTouchCancel, { passive: false });

  function mapGamepad(gp) {
    if (!gp || !gp.connected) return null;
    const b = gp.buttons || [];
    const pressed = (idx) => !!(b[idx] && (b[idx].pressed || b[idx].value > 0.5));
    let buttons = 0;
    if (pressed(0)) buttons |= PAD_SOUTH;
    if (pressed(1)) buttons |= PAD_EAST;
    if (pressed(2)) buttons |= PAD_WEST;
    if (pressed(3)) buttons |= PAD_NORTH;
    if (pressed(4)) buttons |= PAD_LB;
    if (pressed(5)) buttons |= PAD_RB;
    if (pressed(8)) buttons |= PAD_SELECT;
    if (pressed(9)) buttons |= PAD_START;
    if (pressed(10)) buttons |= PAD_LSTICK;
    if (pressed(11)) buttons |= PAD_RSTICK;
    if (pressed(12)) buttons |= PAD_DPAD_UP;
    if (pressed(13)) buttons |= PAD_DPAD_DOWN;
    if (pressed(14)) buttons |= PAD_DPAD_LEFT;
    if (pressed(15)) buttons |= PAD_DPAD_RIGHT;
    const axes = gp.axes || [];
    return {
      connected: true,
      buttons: buttons >>> 0,
      lx: axes[0] || 0,
      ly: axes[1] || 0,
      rx: axes[2] || 0,
      ry: axes[3] || 0,
      lt: b[6] ? b[6].value : 0,
      rt: b[7] ? b[7].value : 0,
    };
  }

  return {
    keysDown,
    getHidWords() {
      return new Uint32Array(hidU32);
    },
    getPointer() {
      const wheel = wheelDelta;
      const wheelX = wheelXDelta;
      const scrollUnit = wheelUnit;
      const dx = mouseDx;
      const dy = mouseDy;
      wheelDelta = 0;
      wheelXDelta = 0;
      wheelUnit = 0;
      mouseDx = 0;
      mouseDy = 0;
      return { x: pointerX, y: pointerY, dx, dy, buttons: pointerButtons, wheel, wheelX, scrollUnit };
    },
    getTouches() {
      const list = [];
      if (activeTouches.size === 0) return list;
      const scale = getPointerScale();
      for (const [id, rec] of activeTouches.entries()) {
        if (rec.queue.length > 0) {
          const ev = rec.queue.shift();
          const pt = toCanvasPx(ev.clientX, ev.clientY, scale);
          rec.x = pt.x;
          rec.y = pt.y;
          list.push({ id, x: pt.x, y: pt.y, phase: ev.phase });
          if (rec.queue.length === 0 && !rec.alive) {
            activeTouches.delete(id);
          }
        } else if (rec.alive) {
          const pt = toCanvasPx(rec.clientX, rec.clientY, scale);
          rec.x = pt.x;
          rec.y = pt.y;
          list.push({ id, x: pt.x, y: pt.y, phase: 1 });
        } else {
          activeTouches.delete(id);
        }
      }
      return list;
    },
    getGestures() {
      const p = pinchDelta;
      const r = rotateDelta;
      pinchDelta = 0;
      rotateDelta = 0;
      return { pinchDelta: p, rotateDelta: r };
    },
    getIme() {
      const commits = imeCommitQueue.splice(0, imeCommitQueue.length);
      return { active: imeActive, preedit: imePreedit, commits };
    },
    requestPointerLock() {
      if (detached) return;
      if (isLocked() && (desiredLocked === "releasing" || desiredLocked === "relocking")) {
        desiredLocked = "relocking";
        reconcile();
        return;
      }
      desiredLocked = true;
      if (!isLocked()) tryRequestPointerLock();
      else reconcile();
    },
    exitPointerLock() {
      if (detached) return;
      cancelOrReleasePointerLock();
    },
    isPointerLocked() {
      return !detached && isLocked();
    },
    syncPointerLock(exp) {
      syncPointerLock(exp);
    },
    /**
     * Poll gamepads. Returns null when no gamepads have ever been seen (zero cost).
     */
    pollGamepads() {
      const pads = safeGetGamepads();
      if (!pads) return null;
      if (!gamepadsSeen) {
        let any = false;
        for (let i = 0; i < pads.length; i++) {
          if (pads[i] && pads[i].connected) { any = true; break; }
        }
        if (!any) return null;
        gamepadsSeen = true;
      }
      const result = [];
      for (let i = 0; i < 4; i++) {
        result.push(mapGamepad(pads[i]));
      }
      return result;
    },
    /**
     * Unified per-frame bridge: pushes HID keys, pointer + deltas, and gamepads into Wasm exports,
     * and drains dual-rumble haptics back out to connected browser controllers.
     */
    syncToWasm(exp) {
      if (detached || !exp) return;
      if (typeof exp.bloody_wasm_hid_set_u32 === "function") {
        for (let i = 0; i < 8; i++) {
          exp.bloody_wasm_hid_set_u32(i, hidU32[i] >>> 0);
          if (detached) return;
        }
      }
      if (typeof exp.bloody_wasm_hid_set_edges_u32 === "function") {
        for (let i = 0; i < 8; i++) {
          if (hidPressedLatch[i] !== 0 || hidReleasedLatch[i] !== 0) {
            exp.bloody_wasm_hid_set_edges_u32(i, hidPressedLatch[i] >>> 0, hidReleasedLatch[i] >>> 0);
            if (detached) return;
          }
        }
      }
      hidPressedLatch.fill(0);
      hidReleasedLatch.fill(0);
      const ptr = this.getPointer();
      const pressedButtons = pointerPressedLatch >>> 0;
      const releasedButtons = pointerReleasedLatch >>> 0;
      pointerPressedLatch = 0;
      pointerReleasedLatch = 0;
      if (typeof exp.bloody_wasm_pointer_set === "function") {
        exp.bloody_wasm_pointer_set(ptr.x, ptr.y, ptr.buttons >>> 0, 0);
        if (detached) return;
      }
      if (typeof exp.bloody_wasm_pointer_set_edges === "function" && (pressedButtons !== 0 || releasedButtons !== 0)) {
        exp.bloody_wasm_pointer_set_edges(pressedButtons, releasedButtons);
        if (detached) return;
      }
      if (typeof exp.bloody_wasm_pointer_add_wheel === "function" && (ptr.wheel !== 0 || ptr.wheelX !== 0)) {
        exp.bloody_wasm_pointer_add_wheel(ptr.wheelX, ptr.wheel, ptr.scrollUnit >>> 0);
        if (detached) return;
      }
      if (typeof exp.bloody_wasm_pointer_add_delta === "function" && (ptr.dx !== 0 || ptr.dy !== 0)) {
        exp.bloody_wasm_pointer_add_delta(ptr.dx, ptr.dy);
        if (detached) return;
      }
      syncPointerLock(exp);
      if (detached) return;
      if (typeof exp.bloody_wasm_touch_set === "function") {
        if (typeof exp.bloody_wasm_touch_clear_ended === "function") {
          exp.bloody_wasm_touch_clear_ended();
          if (detached) return;
        }
        const touches = this.getTouches();
        for (let i = 0; i < touches.length; i++) {
          const t = touches[i];
          exp.bloody_wasm_touch_set(t.id >>> 0, t.x, t.y, t.phase >>> 0);
          if (detached) return;
        }
      }
      const gest = this.getGestures();
      if (typeof exp.bloody_wasm_gesture_add === "function" && (gest.pinchDelta !== 0 || gest.rotateDelta !== 0)) {
        exp.bloody_wasm_gesture_add(gest.pinchDelta, gest.rotateDelta);
        if (detached) return;
      }
      const ime = this.getIme();
      if (typeof exp.bloody_wasm_ime_set_active === "function") {
        exp.bloody_wasm_ime_set_active(ime.active ? 1 : 0);
        if (detached) return;
      }
      if (ime.active && typeof exp.bloody_wasm_ime_set_preedit_len === "function") {
        const bytes = encodeUtf8(ime.preedit);
        const cap = typeof exp.bloody_wasm_ime_preedit_cap === "function" ? (exp.bloody_wasm_ime_preedit_cap() >>> 0) : 4096;
        if (detached) return;
        const n = utf8FloorBoundary(bytes, cap);
        if (exp.memory && typeof exp.bloody_wasm_ime_preedit_ptr === "function") {
          const prePtr = exp.bloody_wasm_ime_preedit_ptr() >>> 0;
          if (detached) return;
          new Uint8Array(exp.memory.buffer, prePtr, n).set(bytes.subarray(0, n));
        } else if (typeof exp.bloody_wasm_ime_preedit_write_byte === "function") {
          for (let i = 0; i < n; i++) {
            exp.bloody_wasm_ime_preedit_write_byte(i, bytes[i]);
            if (detached) return;
          }
        }
        exp.bloody_wasm_ime_set_preedit_len(n, n, n);
        if (detached) return;
      }
      if (ime.commits.length > 0 && typeof exp.bloody_wasm_ime_commit_push_byte === "function") {
        for (let c = 0; c < ime.commits.length; c++) {
          const bytes = encodeUtf8(ime.commits[c]);
          for (let i = 0; i < bytes.length; i++) {
            exp.bloody_wasm_ime_commit_push_byte(bytes[i]);
            if (detached) return;
          }
        }
      }
      const pads = safeGetGamepads();
      if (pads) {
        const setPad = exp.set_gamepad || exp.bloody_wasm_pad_set;
        const popMs = exp.pop_rumble_ms || exp.bloody_wasm_rumble_pop_ms;
        const getLow = exp.rumble_low || exp.bloody_wasm_rumble_low;
        const getHigh = exp.rumble_high || exp.bloody_wasm_rumble_high;
        for (let slot = 0; slot < 4; slot++) {
          const gp = pads[slot] || null;
          const st = mapGamepad(gp);
          if (typeof setPad === "function") {
            if (st) setPad(slot, 1, st.buttons, st.lx, st.ly, st.rx, st.ry, st.lt, st.rt);
            else setPad(slot, 0, 0, 0, 0, 0, 0, 0, 0);
            if (detached) return;
          }
          if (gp && gp.vibrationActuator && typeof popMs === "function") {
            const ms = popMs(slot) >>> 0;
            if (detached) return;
            if (ms > 0) {
              const strong = typeof getLow === "function" ? getLow(slot) : 0.5;
              if (detached) return;
              const weak = typeof getHigh === "function" ? getHigh(slot) : 0.5;
              if (detached) return;
              gp.vibrationActuator.playEffect("dual-rumble", {
                startDelay: 0,
                duration: ms,
                strongMagnitude: Math.max(0, Math.min(1, strong)),
                weakMagnitude: Math.max(0, Math.min(1, weak)),
              }).catch(() => {});
            }
          }
        }
      }
    },
    detach() {
      if (detached) return;
      detached = true;
      desiredLocked = false;
      lastReportedLocked = false;
      lastWasmExports = null;
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("compositionstart", onCompositionStart);
      window.removeEventListener("compositionupdate", onCompositionUpdate);
      window.removeEventListener("compositionend", onCompositionEnd);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
        document.removeEventListener("pointerlockchange", onPointerLockChange);
        document.removeEventListener("pointerlockerror", onPointerLockError);
      }
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointercancel", onPointerCancel);
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("contextmenu", onContextMenu);
      canvas.removeEventListener("touchstart", onTouchStart);
      canvas.removeEventListener("touchmove", onTouchMove);
      canvas.removeEventListener("touchend", onTouchEnd);
      canvas.removeEventListener("touchcancel", onTouchCancel);
      if (isLocked()) {
        releaseCanvasPointerLock();
      }
      detachedLockCanvases.add(canvas);
    },
  };
}

/**
 * Resize canvas backing store to match CSS size times devicePixelRatio.
 * Returns the effective DPR used.
 */
export function fitCanvasDpr(canvas, maxDpr = 2.0) {
  const dpr = Math.min((typeof window !== "undefined" && window.devicePixelRatio) || 1, maxDpr);
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return dpr;
  const w = Math.max(1, Math.round(rect.width * dpr));
  const h = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  return dpr;
}

/**
 * Keep a CSS-sized canvas sharp across container resizes and monitor DPR changes.
 * Returns an unsubscribe function.
 */
export function autoFitCanvas(canvas, maxDpr = 2.0, onFit) {
  let disposed = false;
  let mqCleanup = null;
  const apply = () => {
    if (disposed) return;
    const dpr = fitCanvasDpr(canvas, maxDpr);
    if (onFit) onFit(dpr, canvas.width, canvas.height);
  };
  function watchDpr() {
    if (mqCleanup) { mqCleanup(); mqCleanup = null; }
    if (disposed) return;
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const cur = window.devicePixelRatio || 1;
    const mq = window.matchMedia(`(resolution: ${cur}dppx)`);
    const onChange = () => {
      if (disposed) return;
      apply();
      if (disposed) return;
      watchDpr();
    };
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onChange, { once: true });
      mqCleanup = () => mq.removeEventListener("change", onChange);
    }
  }
  apply();
  if (!disposed) watchDpr();
  let ro = null;
  if (!disposed && typeof ResizeObserver === "function") {
    ro = new ResizeObserver(apply);
    ro.observe(canvas);
  }
  return () => {
    disposed = true;
    if (ro) ro.disconnect();
    if (mqCleanup) { mqCleanup(); mqCleanup = null; }
  };
}

const CURSOR_CSS = ["default", "pointer", "crosshair"];

export function setCursorStyle(canvas, cursorId) {
  const css = CURSOR_CSS[cursorId] || "default";
  if (canvas.style.cursor !== css) {
    canvas.style.cursor = css;
  }
}

/** Limits a frame delta to `[0, maxDtSec]` seconds. A NaN delta becomes 0. */
export function clampFrameDt(dtSec, maxDtSec = 0.1) {
  return dtSec > 0 ? Math.min(dtSec, maxDtSec >= 0 ? maxDtSec : 0.1) : 0;
}

/**
 * Calls `onFrame(dtSec, nowMs)` once per animation frame with a clamped delta. The Wasm module turns
 * the delta into fixed steps with its own clock. The first frame after `start` has a delta of 0.
 * The loop stops when `onFrame` throws.
 */
export function createFrameLoop({ onFrame, maxDtSec = 0.1 }) {
  let running = false;
  let lastTime = null;
  let rafId = 0;

  function stop() {
    running = false;
    cancelAnimationFrame(rafId);
  }

  function frame(now) {
    if (!running) return;
    const dtSec = lastTime === null ? 0 : clampFrameDt((now - lastTime) / 1000, maxDtSec);
    lastTime = now;
    rafId = requestAnimationFrame(frame);
    try {
      onFrame(dtSec, now);
    } catch (err) {
      stop();
      throw err;
    }
  }

  return {
    start() {
      if (running) return;
      running = true;
      lastTime = null;
      rafId = requestAnimationFrame(frame);
    },
    stop,
    get running() {
      return running;
    },
  };
}
