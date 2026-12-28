#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <QuartzCore/CAMetalLayer.h>
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>

#define BPN_MAX_WINDOWS 8u
#define BPN_MAX_TOUCHES 10u
#define BPN_MAX_TOUCH_EVENTS 64u
#define BPN_MAX_TEXT_BYTES (1024u * 1024u)
#define BPN_MAX_CLIPBOARD_BYTES (64u * 1024u * 1024u)

typedef struct BpnTouchPoint {
    uint32_t active;
    uint64_t id;
    float x;
    float y;
    float pressure;
    uint32_t phase;
} BpnTouchPoint;

typedef struct BpnTouchEvent {
    uint64_t id;
    float x;
    float y;
    float pressure;
    uint32_t phase;
} BpnTouchEvent;

static size_t bpnMacUtf8TrimLen(const uint8_t *buf, size_t len) {
    if (!buf || len == 0u) return 0u;
    size_t i = len;
    size_t cont = 0u;
    while (i > 0u && cont < 3u && (buf[i - 1u] & 0xC0u) == 0x80u) {
        i--;
        cont++;
    }
    if (i == 0u) return 0u;
    uint8_t lead = buf[i - 1u];
    size_t need = 1u;
    if ((lead & 0x80u) == 0x00u) need = 1u;
    else if ((lead & 0xE0u) == 0xC0u) need = 2u;
    else if ((lead & 0xF0u) == 0xE0u) need = 3u;
    else if ((lead & 0xF8u) == 0xF0u) need = 4u;
    else return i - 1u;
    if (len - (i - 1u) < need) return i - 1u;
    return len;
}

static int bpnMacBufAppend(uint8_t **buf, uint32_t *len, uint32_t *cap, const uint8_t *src, size_t src_len, size_t max_bytes) {
    if (!buf || !len || !cap || !src || src_len == 0u) return 0;
    if ((size_t)(*len) > max_bytes || src_len > max_bytes - (size_t)(*len)) return 0;
    size_t need = (size_t)(*len) + src_len;
    if (need > (size_t)(*cap)) {
        size_t new_cap = (*cap == 0u) ? 256u : (size_t)(*cap);
        while (new_cap < need) {
            if (new_cap >= max_bytes / 2u) {
                new_cap = max_bytes;
                break;
            }
            new_cap *= 2u;
        }
        uint8_t *nb = (uint8_t *)realloc(*buf, new_cap);
        if (!nb) return 0;
        *buf = nb;
        *cap = (uint32_t)new_cap;
    }
    memcpy((*buf) + (*len), src, src_len);
    *len += (uint32_t)src_len;
    return 1;
}

static int bpnMacBufSet(uint8_t **buf, uint32_t *len, uint32_t *cap, const uint8_t *src, size_t src_len, size_t max_bytes) {
    if (!buf || !len || !cap) return 0;
    *len = 0u;
    if (!src || src_len == 0u) return 1;
    return bpnMacBufAppend(buf, len, cap, src, src_len, max_bytes);
}

static uint32_t bpnMapNsTouchPhase(NSTouchPhase p) {
    switch (p) {
        case NSTouchPhaseBegan: return 0u;
        case NSTouchPhaseMoved:
        case NSTouchPhaseStationary: return 1u;
        case NSTouchPhaseEnded: return 2u;
        case NSTouchPhaseCancelled: return 3u;
        default: return 1u;
    }
}

@class BpnWindow;

// AppKit owns the view and its layer. Blood holds the window until close.
@interface BpnMetalView : NSView <NSTextInputClient> {
    NSRange _markedRange;
    NSRange _selectedRange;
}
- (void)clearMarkedState;
@end

static uint64_t keyMask(unsigned short code) {
    switch (code) {
        case 13: return 1ull << 0;
        case 1:  return 1ull << 1;
        case 0:  return 1ull << 2;
        case 2:  return 1ull << 3;
        case 126:return 1ull << 4;
        case 125:return 1ull << 5;
        case 123:return 1ull << 6;
        case 124:return 1ull << 7;
        case 49: return 1ull << 8;
        case 36: return 1ull << 9;
        case 53: return 1ull << 10;
        case 38: return 1ull << 11;
        case 40: return 1ull << 12;
        case 3:  return 1ull << 11;
        case 14: return 1ull << 13;
        case 35: return 1ull << 14;
        case 18: return 1ull << 15;
        case 19: return 1ull << 16;
        case 20: return 1ull << 17;
        case 12: return 1ull << 18;
        case 15: return 1ull << 19;
        case 8:  return 1ull << 22;
        case 11: return 1ull << 23;
        case 5:  return 1ull << 24;
        case 21: return 1ull << 25;
        case 23: return 1ull << 26;
        case 48: return 1ull << 27;
        case 46: return 1ull << 28;
        default: return 0;
    }
}

static uint8_t macKeyToHid(unsigned short code) {
    switch (code) {
        case 0x00: return 4;
        case 0x0B: return 5;
        case 0x08: return 6;
        case 0x02: return 7;
        case 0x0E: return 8;
        case 0x03: return 9;
        case 0x05: return 10;
        case 0x04: return 11;
        case 0x22: return 12;
        case 0x26: return 13;
        case 0x28: return 14;
        case 0x25: return 15;
        case 0x2E: return 16;
        case 0x2D: return 17;
        case 0x1F: return 18;
        case 0x23: return 19;
        case 0x0C: return 20;
        case 0x0F: return 21;
        case 0x01: return 22;
        case 0x11: return 23;
        case 0x20: return 24;
        case 0x09: return 25;
        case 0x0D: return 26;
        case 0x07: return 27;
        case 0x10: return 28;
        case 0x06: return 29;
        case 0x12: return 30;
        case 0x13: return 31;
        case 0x14: return 32;
        case 0x15: return 33;
        case 0x17: return 34;
        case 0x16: return 35;
        case 0x1A: return 36;
        case 0x1C: return 37;
        case 0x19: return 38;
        case 0x1D: return 39;
        case 0x24: return 40;
        case 0x35: return 41;
        case 0x33: return 42;
        case 0x30: return 43;
        case 0x31: return 44;
        case 0x1B: return 45;
        case 0x18: return 46;
        case 0x21: return 47;
        case 0x1E: return 48;
        case 0x2A: return 49;
        case 0x29: return 51;
        case 0x27: return 52;
        case 0x32: return 53;
        case 0x2B: return 54;
        case 0x2F: return 55;
        case 0x2C: return 56;
        case 0x39: return 57;
        case 0x7A: return 58;
        case 0x78: return 59;
        case 0x63: return 60;
        case 0x76: return 61;
        case 0x60: return 62;
        case 0x61: return 63;
        case 0x62: return 64;
        case 0x64: return 65;
        case 0x65: return 66;
        case 0x6D: return 67;
        case 0x67: return 68;
        case 0x6F: return 69;
        case 0x72: return 73;
        case 0x73: return 74;
        case 0x74: return 75;
        case 0x75: return 76;
        case 0x77: return 77;
        case 0x79: return 78;
        case 0x7C: return 79;
        case 0x7B: return 80;
        case 0x7D: return 81;
        case 0x7E: return 82;
        case 0x47: return 83;
        case 0x4B: return 84;
        case 0x43: return 85;
        case 0x4E: return 86;
        case 0x45: return 87;
        case 0x4C: return 88;
        case 0x53: return 89;
        case 0x54: return 90;
        case 0x55: return 91;
        case 0x56: return 92;
        case 0x57: return 93;
        case 0x58: return 94;
        case 0x59: return 95;
        case 0x5B: return 96;
        case 0x5C: return 97;
        case 0x52: return 98;
        case 0x41: return 99;
        case 0x3B: return 224;
        case 0x38: return 225;
        case 0x3A: return 226;
        case 0x37: return 227;
        case 0x3E: return 228;
        case 0x3C: return 229;
        case 0x3D: return 230;
        case 0x36: return 231;
        default:   return 0;
    }
}

static void hidSetBit(uint64_t words[4], uint8_t hid) {
    if (hid == 0) return;
    words[hid >> 6] |= (1ull << (hid & 63u));
}

static void hidClearBit(uint64_t words[4], uint8_t hid) {
    if (hid == 0) return;
    words[hid >> 6] &= ~(1ull << (hid & 63u));
}

static int hidIsSet(const uint64_t words[4], uint8_t hid) {
    if (hid == 0) return 0;
    return (words[hid >> 6] & (1ull << (hid & 63u))) != 0ull;
}

@interface BpnWindow : NSWindow {
@public
    uint64_t windowId;
    uint32_t width, height, buttons, clicks, pendingClicks, mouseReleased, pendingMouseReleased;
    uint64_t keys, pressed, pendingPressed, released, pendingReleased;
    uint64_t hidKeys[4], hidPressed[4], pendingHidPressed[4], hidReleased[4], pendingHidReleased[4];
    float mouseX, mouseY, dx, dy, scroll, scrollX, scaleFactor;
    float pendingDx, pendingDy, pendingScroll, pendingScrollX;
    float pinchDelta, rotateDelta, pendingPinchDelta, pendingRotateDelta;
    uint8_t *textBuf;
    uint32_t textLen;
    uint32_t textCap;
    uint8_t *imePreeditBuf;
    uint32_t imePreeditLen;
    uint32_t imePreeditCap;
    uint8_t *imeCommitBuf;
    uint32_t imeCommitLen;
    uint32_t imeCommitCap;
    BpnTouchPoint touches[BPN_MAX_TOUCHES];
    BpnTouchPoint committedTouches[BPN_MAX_TOUCHES];
    BpnTouchEvent pendingTouchEvents[BPN_MAX_TOUCH_EVENTS];
    uint32_t pendingTouchEventCount;
    BpnTouchEvent touchEvents[BPN_MAX_TOUCH_EVENTS];
    uint32_t touchEventCount;
    BOOL closed, resized, pendingResized, focused, grabbed, wantsGrab, cursorVisible, cursorHiddenByUs;
    BOOL textInputEnabled, suppressingTextCallbacks;
}
- (void)syncSize;
- (void)syncCursorVisibility;
- (void)grab:(BOOL)enable;
- (void)appendText:(NSString *)chars;
- (void)clearImePreedit;
- (void)setImePreedit:(NSString *)str;
- (void)appendImeCommit:(NSString *)str;
- (void)cancelMarkedText;
- (void)upsertTouchId:(uint64_t)tid x:(float)x y:(float)y pressure:(float)p phase:(uint32_t)phase;
- (void)commitPendingFrame;
@end

static BpnWindow *g_bpn_windows[BPN_MAX_WINDOWS];
static uint64_t g_bpn_next_window_id = 1ull;

static void bpnRegisterWindow(BpnWindow *win) {
    if (!win) return;
    for (uint32_t i = 0; i < BPN_MAX_WINDOWS; i++) {
        if (g_bpn_windows[i] == win) return;
    }
    for (uint32_t i = 0; i < BPN_MAX_WINDOWS; i++) {
        if (!g_bpn_windows[i]) {
            g_bpn_windows[i] = win;
            return;
        }
    }
}

static void bpnUnregisterWindow(BpnWindow *win) {
    if (!win) return;
    for (uint32_t i = 0; i < BPN_MAX_WINDOWS; i++) {
        if (g_bpn_windows[i] == win) {
            g_bpn_windows[i] = nil;
        }
    }
}

static BpnWindow *bpnFindRegisteredWindow(NSWindow *nsWin) {
    if (!nsWin) return nil;
    for (uint32_t i = 0; i < BPN_MAX_WINDOWS; i++) {
        if (g_bpn_windows[i] == nsWin) {
            return g_bpn_windows[i];
        }
    }
    return nil;
}

static NSString *bpnExtractString(id stringObj) {
    if (!stringObj) return nil;
    if ([stringObj isKindOfClass:[NSAttributedString class]]) {
        return [(NSAttributedString *)stringObj string];
    }
    if ([stringObj isKindOfClass:[NSString class]]) {
        return (NSString *)stringObj;
    }
    return nil;
}

@implementation BpnMetalView
- (instancetype)initWithFrame:(NSRect)frameRect {
    self = [super initWithFrame:frameRect];
    if (self) {
        _markedRange = NSMakeRange(NSNotFound, 0);
        _selectedRange = NSMakeRange(0, 0);
        self.allowedTouchTypes = NSTouchTypeMaskIndirect;
    }
    return self;
}
- (CALayer *)makeBackingLayer { return [CAMetalLayer layer]; }
- (BOOL)wantsUpdateLayer { return YES; }
- (BOOL)acceptsFirstResponder { return YES; }

- (void)clearMarkedState {
    _markedRange = NSMakeRange(NSNotFound, 0);
    _selectedRange = NSMakeRange(0, 0);
}

- (void)setMarkedText:(id)string selectedRange:(NSRange)selectedRange replacementRange:(NSRange)replacementRange {
    (void)replacementRange;
    BpnWindow *win = bpnFindRegisteredWindow(self.window);
    if (!win || !win->textInputEnabled || !win->focused || win->suppressingTextCallbacks) {
        [self clearMarkedState];
        return;
    }
    NSString *s = bpnExtractString(string);
    if (s && s.length > 0) {
        _markedRange = NSMakeRange(0, s.length);
        _selectedRange = selectedRange;
    } else {
        [self clearMarkedState];
    }
    [win setImePreedit:s];
}

- (void)unmarkText {
    [self clearMarkedState];
    BpnWindow *win = bpnFindRegisteredWindow(self.window);
    if (win) [win clearImePreedit];
}

- (void)insertText:(id)string replacementRange:(NSRange)replacementRange {
    (void)replacementRange;
    BOOL wasMarked = [self hasMarkedText];
    NSString *s = bpnExtractString(string);
    [self clearMarkedState];
    BpnWindow *win = bpnFindRegisteredWindow(self.window);
    if (!win) return;
    [win clearImePreedit];
    if (!win->textInputEnabled || !win->focused || win->suppressingTextCallbacks) return;
    if (s && s.length > 0) {
        if (wasMarked) {
            [win appendImeCommit:s];
        } else {
            [win appendText:s];
        }
    }
}

- (void)doCommandBySelector:(SEL)selector {
    (void)selector;
}

- (BOOL)hasMarkedText {
    return _markedRange.location != NSNotFound && _markedRange.length > 0;
}

- (NSRange)markedRange {
    return _markedRange;
}

- (NSRange)selectedRange {
    return _selectedRange;
}

- (NSArray<NSAttributedStringKey> *)validAttributesForMarkedText {
    return @[];
}

- (NSAttributedString *)attributedSubstringForProposedRange:(NSRange)range actualRange:(NSRangePointer)actualRange {
    (void)range;
    if (actualRange) *actualRange = NSMakeRange(NSNotFound, 0);
    return nil;
}

- (NSUInteger)characterIndexForPoint:(NSPoint)point {
    (void)point;
    return 0;
}

- (NSRect)firstRectForCharacterRange:(NSRange)range actualRange:(NSRangePointer)actualRange {
    (void)range;
    if (actualRange) *actualRange = NSMakeRange(NSNotFound, 0);
    return NSZeroRect;
}

- (void)magnifyWithEvent:(NSEvent *)event {
    BpnWindow *win = bpnFindRegisteredWindow(self.window);
    if (win) {
        win->pendingPinchDelta += (float)event.magnification;
    }
}

- (void)rotateWithEvent:(NSEvent *)event {
    BpnWindow *win = bpnFindRegisteredWindow(self.window);
    if (win) {
        // AppKit reports rotation in degrees; convert to radians.
        win->pendingRotateDelta += (float)(event.rotation * (3.14159265358979323846 / 180.0));
    }
}

- (void)ingestTouchesFromEvent:(NSEvent *)event {
    BpnWindow *win = bpnFindRegisteredWindow(self.window);
    if (!win) return;
    NSSet<NSTouch *> *touches = [event touchesMatchingPhase:NSTouchPhaseAny inView:self];
    for (NSTouch *t in touches) {
        uint64_t tid = (uint64_t)[t.identity hash];
        if (tid == 0) tid = 1;
        NSPoint np = t.normalizedPosition;
        uint32_t phase = bpnMapNsTouchPhase(t.phase);
        [win upsertTouchId:tid x:(float)np.x y:(float)np.y pressure:1.0f phase:phase];
    }
}

- (void)touchesBeganWithEvent:(NSEvent *)event {
    [self ingestTouchesFromEvent:event];
}

- (void)touchesMovedWithEvent:(NSEvent *)event {
    [self ingestTouchesFromEvent:event];
}

- (void)touchesEndedWithEvent:(NSEvent *)event {
    [self ingestTouchesFromEvent:event];
}

- (void)touchesCancelledWithEvent:(NSEvent *)event {
    [self ingestTouchesFromEvent:event];
}
@end

@implementation BpnWindow
- (void)syncSize {
    NSView *view = self.contentView;
    NSSize size = [view convertSizeToBacking:view.bounds.size];
    if (size.width < 1 || size.height < 1) return;
    CGFloat sf = self.backingScaleFactor;
    if (sf < 1.0) sf = 1.0;
    scaleFactor = (float)sf;
    uint32_t w = (uint32_t)llround(size.width), h = (uint32_t)llround(size.height);
    if (w != width || h != height) {
        width = w;
        height = h;
        pendingResized = YES;
        CAMetalLayer *layer = (CAMetalLayer *)view.layer;
        layer.contentsScale = sf;
        layer.drawableSize = CGSizeMake(w, h);
    }
}
- (void)syncCursorVisibility {
    BOOL shouldHide = grabbed || !cursorVisible;
    if (shouldHide && !cursorHiddenByUs) {
        [NSCursor hide];
        cursorHiddenByUs = YES;
    } else if (!shouldHide && cursorHiddenByUs) {
        [NSCursor unhide];
        cursorHiddenByUs = NO;
    }
}
- (void)grab:(BOOL)enable {
    if (enable == grabbed) {
        [self syncCursorVisibility];
        return;
    }
    if (enable) {
        if (!self.keyWindow || !NSApp.active) return;
        if (CGAssociateMouseAndMouseCursorPosition(false) != kCGErrorSuccess) return;
        grabbed = YES;
        [self syncCursorVisibility];
    } else {
        CGAssociateMouseAndMouseCursorPosition(true);
        grabbed = NO;
        [self syncCursorVisibility];
    }
}
- (void)close {
    textInputEnabled = NO;
    [self cancelMarkedText];
    wantsGrab = NO;
    cursorVisible = YES;
    [self grab:NO];
    focused = NO;
    closed = YES;
    [super close];
}
- (void)becomeKeyWindow {
    focused = YES;
    [super becomeKeyWindow];
}
- (void)resignKeyWindow {
    focused = NO;
    [self cancelMarkedText];
    [self grab:NO];
    pendingReleased |= keys;
    for (int i = 0; i < 4; i++) pendingHidReleased[i] |= hidKeys[i];
    pendingMouseReleased |= buttons;
    keys = buttons = 0;
    memset(hidKeys, 0, sizeof(hidKeys));
    [super resignKeyWindow];
}
- (void)dealloc {
    free(textBuf);
    free(imePreeditBuf);
    free(imeCommitBuf);
    textBuf = NULL;
    imePreeditBuf = NULL;
    imeCommitBuf = NULL;
    textLen = textCap = 0u;
    imePreeditLen = imePreeditCap = 0u;
    imeCommitLen = imeCommitCap = 0u;
    [super dealloc];
}
- (void)clearImePreedit {
    imePreeditLen = 0u;
}
- (void)cancelMarkedText {
    BOOL prevSuppress = suppressingTextCallbacks;
    suppressingTextCallbacks = YES;
    if ([self.contentView isKindOfClass:[BpnMetalView class]]) {
        BpnMetalView *view = (BpnMetalView *)self.contentView;
        [[view inputContext] discardMarkedText];
        [view clearMarkedState];
    }
    imePreeditLen = 0u;
    suppressingTextCallbacks = prevSuppress;
}
- (void)setImePreedit:(NSString *)str {
    if (!str || str.length == 0) {
        imePreeditLen = 0u;
        return;
    }
    if (!textInputEnabled || suppressingTextCallbacks) return;
    NSData *utf8Data = [str dataUsingEncoding:NSUTF8StringEncoding];
    if (!utf8Data || utf8Data.length == 0) {
        imePreeditLen = 0u;
        return;
    }
    (void)bpnMacBufSet(&imePreeditBuf, &imePreeditLen, &imePreeditCap,
                       (const uint8_t *)utf8Data.bytes, utf8Data.length, BPN_MAX_TEXT_BYTES);
}
- (void)appendImeCommit:(NSString *)str {
    if (!textInputEnabled || suppressingTextCallbacks) return;
    if (!str || str.length == 0) return;
    NSData *utf8Data = [str dataUsingEncoding:NSUTF8StringEncoding];
    if (!utf8Data || utf8Data.length == 0) return;
    (void)bpnMacBufAppend(&imeCommitBuf, &imeCommitLen, &imeCommitCap,
                          (const uint8_t *)utf8Data.bytes, utf8Data.length, BPN_MAX_TEXT_BYTES);
}
- (void)upsertTouchId:(uint64_t)tid x:(float)x y:(float)y pressure:(float)p phase:(uint32_t)phase {
    if (phase > 3u) phase = 3u;

    int slot = -1;
    uint32_t activeCount = 0u;
    for (uint32_t i = 0; i < BPN_MAX_TOUCHES; i++) {
        if (touches[i].active) {
            activeCount++;
            if (touches[i].id == tid) {
                slot = (int)i;
            }
        }
    }

    if (phase >= 2u) {
        if (slot < 0) return;
        touches[slot].active = 0u;
        if (pendingTouchEventCount >= BPN_MAX_TOUCH_EVENTS) {
            for (uint32_t i = pendingTouchEventCount; i > 0u; --i) {
                if (pendingTouchEvents[i - 1u].phase == 1u) {
                    memmove(&pendingTouchEvents[i - 1u], &pendingTouchEvents[i],
                            (size_t)(pendingTouchEventCount - i) * sizeof(BpnTouchEvent));
                    pendingTouchEventCount--;
                    break;
                }
            }
        }
        if (pendingTouchEventCount < BPN_MAX_TOUCH_EVENTS) {
            BpnTouchEvent *ev = &pendingTouchEvents[pendingTouchEventCount++];
            ev->id = tid;
            ev->x = x;
            ev->y = y;
            ev->pressure = p;
            ev->phase = phase;
        }
        return;
    }

    int freeSlot = slot;
    if (freeSlot < 0) {
        for (uint32_t i = 0; i < BPN_MAX_TOUCHES; i++) {
            if (!touches[i].active) {
                freeSlot = (int)i;
                break;
            }
        }
    }

    if (phase == 0u) {
        if (freeSlot < 0) return;
        uint32_t nextActive = (slot >= 0) ? activeCount : (activeCount + 1u);
        if (pendingTouchEventCount + 1u + nextActive > BPN_MAX_TOUCH_EVENTS) {
            return;
        }
        BpnTouchEvent *ev = &pendingTouchEvents[pendingTouchEventCount++];
        ev->id = tid;
        ev->x = x;
        ev->y = y;
        ev->pressure = p;
        ev->phase = 0u;
    } else {
        if (slot < 0) return;
        int coalesced = 0;
        for (uint32_t i = pendingTouchEventCount; i > 0u; --i) {
            if (pendingTouchEvents[i - 1u].id == tid) {
                if (pendingTouchEvents[i - 1u].phase == 1u) {
                    pendingTouchEvents[i - 1u].x = x;
                    pendingTouchEvents[i - 1u].y = y;
                    pendingTouchEvents[i - 1u].pressure = p;
                    coalesced = 1;
                }
                break;
            }
        }
        if (!coalesced && pendingTouchEventCount + 1u + activeCount <= BPN_MAX_TOUCH_EVENTS) {
            BpnTouchEvent *ev = &pendingTouchEvents[pendingTouchEventCount++];
            ev->id = tid;
            ev->x = x;
            ev->y = y;
            ev->pressure = p;
            ev->phase = 1u;
        }
    }

    touches[freeSlot].active = 1u;
    touches[freeSlot].id = tid;
    touches[freeSlot].x = x;
    touches[freeSlot].y = y;
    touches[freeSlot].pressure = p;
    touches[freeSlot].phase = 1u;
}
- (void)commitPendingFrame {
    pressed = pendingPressed;
    pendingPressed = 0;
    released = pendingReleased;
    pendingReleased = 0;
    memcpy(hidPressed, pendingHidPressed, sizeof(hidPressed));
    memset(pendingHidPressed, 0, sizeof(pendingHidPressed));
    memcpy(hidReleased, pendingHidReleased, sizeof(hidReleased));
    memset(pendingHidReleased, 0, sizeof(pendingHidReleased));
    clicks = pendingClicks;
    pendingClicks = 0;
    mouseReleased = pendingMouseReleased;
    pendingMouseReleased = 0;
    dx = pendingDx;
    dy = pendingDy;
    scroll = pendingScroll;
    scrollX = pendingScrollX;
    pinchDelta = pendingPinchDelta;
    rotateDelta = pendingRotateDelta;
    pendingDx = pendingDy = pendingScroll = pendingScrollX = 0;
    pendingPinchDelta = pendingRotateDelta = 0;
    resized = pendingResized;
    pendingResized = NO;
    if (pendingTouchEventCount > 0u) {
        memcpy(touchEvents, pendingTouchEvents, (size_t)pendingTouchEventCount * sizeof(BpnTouchEvent));
    }
    touchEventCount = pendingTouchEventCount;
    pendingTouchEventCount = 0u;
    memcpy(committedTouches, touches, sizeof(committedTouches));
}
- (void)appendText:(NSString *)chars {
    if (!textInputEnabled || suppressingTextCallbacks) return;
    if (!chars || chars.length == 0) return;
    NSData *utf8Data = [chars dataUsingEncoding:NSUTF8StringEncoding];
    if (!utf8Data || utf8Data.length == 0) return;
    const uint8_t *p = (const uint8_t *)utf8Data.bytes;
    size_t len = utf8Data.length;
    size_t i = 0u;
    while (i < len) {
        uint8_t c = p[i];
        size_t clen = 1u;
        uint32_t cp = c;
        if ((c & 0x80u) == 0u) {
            clen = 1u;
            cp = c;
        } else if ((c & 0xE0u) == 0xC0u && i + 1u < len) {
            clen = 2u;
            cp = ((uint32_t)(c & 0x1Fu) << 6) | (uint32_t)(p[i + 1u] & 0x3Fu);
        } else if ((c & 0xF0u) == 0xE0u && i + 2u < len) {
            clen = 3u;
            cp = ((uint32_t)(c & 0x0Fu) << 12) | ((uint32_t)(p[i + 1u] & 0x3Fu) << 6) |
                 (uint32_t)(p[i + 2u] & 0x3Fu);
        } else if ((c & 0xF8u) == 0xF0u && i + 3u < len) {
            clen = 4u;
            cp = ((uint32_t)(c & 0x07u) << 18) | ((uint32_t)(p[i + 1u] & 0x3Fu) << 12) |
                 ((uint32_t)(p[i + 2u] & 0x3Fu) << 6) | (uint32_t)(p[i + 3u] & 0x3Fu);
        }
        // Filter ASCII control characters and Apple private-use function keys (U+F700..U+F8FF).
        if (!(cp < 0x20u || cp == 0x7Fu || (cp >= 0xF700u && cp <= 0xF8FFu))) {
            (void)bpnMacBufAppend(&textBuf, &textLen, &textCap, p + i, clen, BPN_MAX_TEXT_BYTES);
        }
        i += clen;
    }
}
- (void)sendEvent:(NSEvent *)event {
    switch (event.type) {
        case NSEventTypeKeyDown: {
            if (event.modifierFlags & NSEventModifierFlagCommand) {
                if (event.keyCode == 12 || event.keyCode == 13) {
                    [self performClose:nil];
                    return;
                }
                break;
            }
            if (!event.isARepeat) {
                uint64_t kbit = keyMask(event.keyCode);
                if (kbit && (keys & kbit) == 0ull) pendingPressed |= kbit;
                keys |= kbit;
                uint8_t hid = macKeyToHid(event.keyCode);
                if (hid && !hidIsSet(hidKeys, hid)) hidSetBit(pendingHidPressed, hid);
                hidSetBit(hidKeys, hid);
            }
            if (textInputEnabled && focused &&
                !(event.modifierFlags & (NSEventModifierFlagControl | NSEventModifierFlagCommand))) {
                if ([self.contentView isKindOfClass:[BpnMetalView class]]) {
                    [(BpnMetalView *)self.contentView interpretKeyEvents:@[event]];
                }
            }
            return;
        }
        case NSEventTypeKeyUp: {
            uint64_t kbit = keyMask(event.keyCode);
            if (kbit && (keys & kbit) != 0ull) pendingReleased |= kbit;
            keys &= ~kbit;
            uint8_t hid = macKeyToHid(event.keyCode);
            if (hid && hidIsSet(hidKeys, hid)) hidSetBit(pendingHidReleased, hid);
            hidClearBit(hidKeys, hid);
            return;
        }
        case NSEventTypeFlagsChanged: {
            NSEventModifierFlags flags = event.modifierFlags;
            if (flags & NSEventModifierFlagShift) {
                if ((keys & (1ull << 20)) == 0ull) pendingPressed |= 1ull << 20;
                keys |= 1ull << 20;
                if (!hidIsSet(hidKeys, 225)) hidSetBit(pendingHidPressed, 225);
                hidSetBit(hidKeys, 225);
            } else {
                if ((keys & (1ull << 20)) != 0ull) pendingReleased |= 1ull << 20;
                keys &= ~(1ull << 20);
                if (hidIsSet(hidKeys, 225)) hidSetBit(pendingHidReleased, 225);
                if (hidIsSet(hidKeys, 229)) hidSetBit(pendingHidReleased, 229);
                hidClearBit(hidKeys, 225);
                hidClearBit(hidKeys, 229);
            }
            if (flags & NSEventModifierFlagControl) {
                if ((keys & (1ull << 21)) == 0ull) pendingPressed |= 1ull << 21;
                keys |= 1ull << 21;
                if (!hidIsSet(hidKeys, 224)) hidSetBit(pendingHidPressed, 224);
                hidSetBit(hidKeys, 224);
            } else {
                if ((keys & (1ull << 21)) != 0ull) pendingReleased |= 1ull << 21;
                keys &= ~(1ull << 21);
                if (hidIsSet(hidKeys, 224)) hidSetBit(pendingHidReleased, 224);
                if (hidIsSet(hidKeys, 228)) hidSetBit(pendingHidReleased, 228);
                hidClearBit(hidKeys, 224);
                hidClearBit(hidKeys, 228);
            }
            if (flags & NSEventModifierFlagOption) {
                if (!hidIsSet(hidKeys, 226)) hidSetBit(pendingHidPressed, 226);
                hidSetBit(hidKeys, 226);
            } else {
                if (hidIsSet(hidKeys, 226)) hidSetBit(pendingHidReleased, 226);
                if (hidIsSet(hidKeys, 230)) hidSetBit(pendingHidReleased, 230);
                hidClearBit(hidKeys, 226);
                hidClearBit(hidKeys, 230);
            }
            if (flags & NSEventModifierFlagCommand) {
                if (!hidIsSet(hidKeys, 227) && !hidIsSet(hidKeys, 231)) {
                    // macOS can swallow keyup events for non-modifier keys held during Command chords.
                    uint64_t modKeys = (1ull << 20) | (1ull << 21);
                    uint64_t nonModKeys = keys & ~modKeys;
                    if (nonModKeys) {
                        pendingReleased |= nonModKeys;
                        keys &= modKeys;
                    }
                    uint64_t keep0 = 1ull << 57;      // CapsLock
                    uint64_t keep3 = 0xFFull << 32;   // HID 224..231 modifiers
                    pendingHidReleased[0] |= hidKeys[0] & ~keep0;
                    hidKeys[0] &= keep0;
                    pendingHidReleased[1] |= hidKeys[1];
                    hidKeys[1] = 0ull;
                    pendingHidReleased[2] |= hidKeys[2];
                    hidKeys[2] = 0ull;
                    pendingHidReleased[3] |= hidKeys[3] & ~keep3;
                    hidKeys[3] &= keep3;
                }
                if (!hidIsSet(hidKeys, 227)) hidSetBit(pendingHidPressed, 227);
                hidSetBit(hidKeys, 227);
            } else {
                if (hidIsSet(hidKeys, 227)) hidSetBit(pendingHidReleased, 227);
                if (hidIsSet(hidKeys, 231)) hidSetBit(pendingHidReleased, 231);
                hidClearBit(hidKeys, 227);
                hidClearBit(hidKeys, 231);
            }
            if (flags & NSEventModifierFlagCapsLock) {
                if (!hidIsSet(hidKeys, 57)) hidSetBit(pendingHidPressed, 57);
                hidSetBit(hidKeys, 57);
            } else {
                if (hidIsSet(hidKeys, 57)) hidSetBit(pendingHidReleased, 57);
                hidClearBit(hidKeys, 57);
            }
            break;
        }
        case NSEventTypeScrollWheel:
            pendingScroll += (float)event.scrollingDeltaY;
            pendingScrollX += (float)event.scrollingDeltaX;
            break;
        case NSEventTypeMouseMoved:
        case NSEventTypeLeftMouseDown:
        case NSEventTypeLeftMouseUp:
        case NSEventTypeLeftMouseDragged:
        case NSEventTypeRightMouseDown:
        case NSEventTypeRightMouseUp:
        case NSEventTypeRightMouseDragged:
        case NSEventTypeOtherMouseDown:
        case NSEventTypeOtherMouseUp:
        case NSEventTypeOtherMouseDragged: {
            NSView *view = self.contentView;
            NSPoint p = [view convertPoint:event.locationInWindow fromView:nil];
            if (event.type == NSEventTypeLeftMouseUp) {
                if (buttons & 1u) pendingMouseReleased |= 1u;
                buttons &= ~1u;
            }
            if (event.type == NSEventTypeRightMouseUp) {
                if (buttons & 2u) pendingMouseReleased |= 2u;
                buttons &= ~2u;
            }
            if (event.type == NSEventTypeOtherMouseUp) {
                NSInteger bn = event.buttonNumber;
                if (bn == 2) { if (buttons & 4u) pendingMouseReleased |= 4u; buttons &= ~4u; }
                else if (bn == 3) { if (buttons & 8u) pendingMouseReleased |= 8u; buttons &= ~8u; }
                else if (bn == 4) { if (buttons & 16u) pendingMouseReleased |= 16u; buttons &= ~16u; }
            }
            if (!grabbed && !NSPointInRect(p, view.bounds)) break;
            if (event.type == NSEventTypeMouseMoved || event.type == NSEventTypeLeftMouseDragged ||
                event.type == NSEventTypeRightMouseDragged || event.type == NSEventTypeOtherMouseDragged) {
                pendingDx += (float)event.deltaX;
                pendingDy += (float)event.deltaY;
            }
            if (event.type == NSEventTypeLeftMouseDown) {
                if ((buttons & 1u) == 0u) pendingClicks |= 1u;
                buttons |= 1u;
            }
            if (event.type == NSEventTypeRightMouseDown) {
                if ((buttons & 2u) == 0u) pendingClicks |= 2u;
                buttons |= 2u;
            }
            if (event.type == NSEventTypeOtherMouseDown) {
                NSInteger bn = event.buttonNumber;
                if (bn == 2) { if ((buttons & 4u) == 0u) pendingClicks |= 4u; buttons |= 4u; }
                else if (bn == 3) { if ((buttons & 8u) == 0u) pendingClicks |= 8u; buttons |= 8u; }
                else if (bn == 4) { if ((buttons & 16u) == 0u) pendingClicks |= 16u; buttons |= 16u; }
            }
            NSSize bsize = [view convertSizeToBacking:view.bounds.size];
            NSPoint bp = [view convertPointToBacking:p];
            if (bsize.width > 0 && bsize.height > 0) {
                mouseX = (float)bp.x;
                mouseY = (float)(bsize.height - bp.y);
            }
            break;
        }
        default: break;
    }
    [super sendEvent:event];
}
@end

uint64_t bpn_window_open(const uint8_t *title, size_t len, uint32_t w, uint32_t h) {
    if (![NSThread isMainThread] || !w || !h) return 0;
    @autoreleasepool {
        BOOL isInitialLaunch = (NSApp == nil);
        if (isInitialLaunch) {
            // In-memory registration default disables Press-and-Hold accent popovers
            // without writing to user preferences; explicit user defaults still win.
            [[NSUserDefaults standardUserDefaults] registerDefaults:@{
                @"ApplePressAndHoldEnabled": @NO,
            }];
            [NSApplication sharedApplication];
            [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
            [NSApp finishLaunching];
        }
        NSScreen *screen = NSScreen.mainScreen;
        if (!screen) return 0;
        // WindowConfig uses drawable pixels. AppKit uses points.
        CGFloat scale = screen.backingScaleFactor;
        NSRect rect = NSMakeRect(0, 0, w / scale, h / scale);
        NSWindowStyleMask style = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                                  NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable;
        BpnWindow *win = [[BpnWindow alloc] initWithContentRect:rect styleMask:style
                                    backing:NSBackingStoreBuffered defer:NO screen:screen];
        if (!win) return 0;
        win->windowId = g_bpn_next_window_id++;
        win->cursorVisible = YES;
        win->cursorHiddenByUs = NO;
        win->scaleFactor = (float)(scale >= 1.0 ? scale : 1.0);
        win.releasedWhenClosed = NO;
        // Automated presentation tests need an unobscured drawable even if the
        // terminal regains focus between test processes.
        BOOL isTestWindow = getenv("BLOODY_MACOS_TEST_WINDOW") != NULL;
        if (isTestWindow) win.level = NSFloatingWindowLevel;
        win.title = [[[NSString alloc] initWithBytes:title length:len encoding:NSUTF8StringEncoding] autorelease] ?: @"Bloody";
        win.acceptsMouseMovedEvents = YES;
        win.contentMinSize = NSMakeSize(160, 90);
        BpnMetalView *view = [[[BpnMetalView alloc] initWithFrame:rect] autorelease];
        view.wantsLayer = YES;
        win.contentView = view;
        [win makeFirstResponder:view];
        bpnRegisterWindow(win);
        [win center];
        [win makeKeyAndOrderFront:nil];
        if (isInitialLaunch && !isTestWindow) {
            // Standalone CLI binaries launched from Terminal do not receive cooperative
            // activation yield on macOS 14+; request activation once on initial launch.
            #pragma clang diagnostic push
            #pragma clang diagnostic ignored "-Wdeprecated-declarations"
            [NSApp activateIgnoringOtherApps:YES];
            #pragma clang diagnostic pop
            if (!NSApp.active) {
                [NSApp activate];
                if (!NSApp.active) [win orderFrontRegardless];
            }
        } else {
            [NSApp activate];
            if (isTestWindow && !NSApp.active) [win orderFrontRegardless];
        }
        win->focused = win.keyWindow;
        [win syncSize];
        win->pendingResized = NO;
        win->resized = NO;
        return (uintptr_t)win;
    }
}

void bpn_window_close(uint64_t handle) {
    @autoreleasepool {
        BpnWindow *win = (BpnWindow *)handle;
        if (win) {
            bpnUnregisterWindow(win);
            if (!win->closed) [win close];
            [win release];
        }
    }
}

static void bpnDrainEventsForRegistry(BpnWindow *primary) {
    // AppKit can deliver the first visibility change after makeKeyAndOrderFront.
    // Limit the wait so the caller can still run timers while hidden.
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:0.05];
    while (!primary->closed) {
        BOOL visible = (primary.occlusionState & NSWindowOcclusionStateVisible) != 0;
        NSEvent *event = [NSApp nextEventMatchingMask:NSEventMaskAny
            untilDate:visible ? NSDate.distantPast : deadline inMode:NSDefaultRunLoopMode dequeue:YES];
        if (!event) break;
        BpnWindow *owner = bpnFindRegisteredWindow(event.window);
        if (owner && !owner->closed &&
            event.type != NSEventTypeAppKitDefined &&
            event.type != NSEventTypeSystemDefined &&
            event.type != NSEventTypeApplicationDefined) {
            [owner sendEvent:event];
        } else {
            [NSApp sendEvent:event];
        }
    }
}

uint32_t bpn_window_poll(uint64_t handle) {
    BpnWindow *win = (BpnWindow *)handle;
    if (!win) return 0;
    @autoreleasepool {
        bpnDrainEventsForRegistry(win);
        if (!win->closed) {
            [NSApp updateWindows];
            if (!(win.occlusionState & NSWindowOcclusionStateVisible)) {
                [win grab:NO];
                [win commitPendingFrame];
                return 2;
            }
            [win grab:win->wantsGrab];
            [win syncSize];
            win->focused = win.keyWindow;
        }
        [win commitPendingFrame];
        return win->closed;
    }
}

uint64_t bpn_window_id(uint64_t h) { return h ? ((BpnWindow *)h)->windowId : 0ull; }
uint32_t bpn_window_is_focused(uint64_t h) { return h ? (((BpnWindow *)h)->focused ? 1u : 0u) : 0u; }

uint64_t bpn_window_metal_layer(uint64_t h) {
    return h ? (uintptr_t)((BpnWindow *)h).contentView.layer : 0;
}
uint32_t bpn_window_backend_kind(uint64_t h) { return h ? 3u : 0u; }
uint64_t bpn_window_handle_a(uint64_t h) { return bpn_window_metal_layer(h); }
uint64_t bpn_window_handle_b(uint64_t h) { (void)h; return 0; }
uint64_t bpn_window_x11_display(uint64_t h) { (void)h; return 0; }
uint64_t bpn_window_x11_window(uint64_t h) { (void)h; return 0; }
uint32_t bpn_window_width(uint64_t h) { return h ? ((BpnWindow *)h)->width : 0; }
uint32_t bpn_window_height(uint64_t h) { return h ? ((BpnWindow *)h)->height : 0; }
uint32_t bpn_window_resized(uint64_t h) { return h ? ((BpnWindow *)h)->resized : 0; }
float bpn_window_mouse_dx(uint64_t h) { return h ? ((BpnWindow *)h)->dx : 0; }
float bpn_window_mouse_dy(uint64_t h) { return h ? ((BpnWindow *)h)->dy : 0; }
float bpn_window_scroll_delta(uint64_t h) { return h ? ((BpnWindow *)h)->scroll : 0; }
float bpn_window_scroll_x(uint64_t h) { return h ? ((BpnWindow *)h)->scrollX : 0; }
float bpn_window_scale_factor(uint64_t h) { return h ? ((BpnWindow *)h)->scaleFactor : 1.0f; }
float bpn_window_gesture_pinch_delta(uint64_t h) { return h ? ((BpnWindow *)h)->pinchDelta : 0.0f; }
float bpn_window_gesture_rotate_delta(uint64_t h) { return h ? ((BpnWindow *)h)->rotateDelta : 0.0f; }

void bpn_window_set_cursor_grab(uint64_t h, uint32_t enabled) {
    BpnWindow *win = (BpnWindow *)h;
    if (!win || win->closed) return;
    win->wantsGrab = enabled != 0;
    [win grab:win->wantsGrab];
}

uint32_t bpn_window_is_cursor_grabbed(uint64_t h) {
    return h ? (((BpnWindow *)h)->grabbed ? 1u : 0u) : 0u;
}

void bpn_window_set_cursor_visible(uint64_t h, uint32_t visible) {
    BpnWindow *win = (BpnWindow *)h;
    if (!win || win->closed) return;
    win->cursorVisible = visible != 0;
    [win syncCursorVisibility];
}

void bpn_window_set_fullscreen(uint64_t h, uint32_t fullscreen) {
    BpnWindow *win = (BpnWindow *)h;
    if (!win || win->closed) return;
    @autoreleasepool {
        BOOL isFs = (win.styleMask & NSWindowStyleMaskFullScreen) != 0;
        if ((fullscreen != 0) != isFs) {
            [win toggleFullScreen:nil];
        }
    }
}

void bpn_window_set_title(uint64_t h, const uint8_t *title, size_t len) {
    BpnWindow *win = (BpnWindow *)h;
    if (!win || win->closed || !title) return;
    @autoreleasepool {
        NSString *s = [[[NSString alloc] initWithBytes:title length:len encoding:NSUTF8StringEncoding] autorelease];
        if (s) win.title = s;
    }
}

uint64_t bpn_window_keys_mask(uint64_t h) {
    BpnWindow *win = (BpnWindow *)h;
    return win ? win->keys : 0;
}

uint64_t bpn_window_keys_pressed_mask(uint64_t h) {
    BpnWindow *win = (BpnWindow *)h;
    return win ? win->pressed : 0;
}

uint64_t bpn_window_keys_released_mask(uint64_t h) {
    BpnWindow *win = (BpnWindow *)h;
    return win ? win->released : 0;
}

uint64_t bpn_window_hid_word(uint64_t h, uint32_t word_idx) {
    BpnWindow *win = (BpnWindow *)h;
    if (!win || word_idx >= 4u) return 0;
    return win->hidKeys[word_idx];
}

uint64_t bpn_window_hid_pressed_word(uint64_t h, uint32_t word_idx) {
    BpnWindow *win = (BpnWindow *)h;
    if (!win || word_idx >= 4u) return 0;
    return win->hidPressed[word_idx];
}

uint64_t bpn_window_hid_released_word(uint64_t h, uint32_t word_idx) {
    BpnWindow *win = (BpnWindow *)h;
    if (!win || word_idx >= 4u) return 0;
    return win->hidReleased[word_idx];
}

uint32_t bpn_window_text_len(uint64_t h) {
    BpnWindow *win = (BpnWindow *)h;
    return win ? win->textLen : 0u;
}

void bpn_window_set_text_input_enabled(uint64_t h, uint32_t enabled) {
    BpnWindow *win = (BpnWindow *)h;
    if (!win || win->closed) return;
    BOOL want = enabled != 0u;
    if (want == win->textInputEnabled) return;
    @autoreleasepool {
        if (want) {
            win->textInputEnabled = YES;
        } else {
            win->textInputEnabled = NO;
            [win cancelMarkedText];
            win->textLen = 0u;
            win->imeCommitLen = 0u;
        }
    }
}

uint32_t bpn_window_is_text_input_enabled(uint64_t h) {
    BpnWindow *win = (BpnWindow *)h;
    return (win && win->textInputEnabled) ? 1u : 0u;
}

void bpn_window_inject_text(uint64_t h, const uint8_t *src, size_t len) {
    BpnWindow *win = (BpnWindow *)h;
    if (!win || win->closed || !src || len == 0u) return;
    @autoreleasepool {
        NSString *s = [[[NSString alloc] initWithBytes:src length:len encoding:NSUTF8StringEncoding] autorelease];
        if (!s) return;
        [win appendText:s];
    }
}

uint32_t bpn_window_poll_text(uint64_t h, uint8_t *dst, size_t dst_len) {
    BpnWindow *win = (BpnWindow *)h;
    if (!win || !win->textBuf || win->textLen == 0u || !dst || dst_len == 0u) return 0u;
    size_t n = (size_t)win->textLen;
    if (n > dst_len) {
        n = bpnMacUtf8TrimLen(win->textBuf, dst_len);
    }
    if (n > 0u) {
        memcpy(dst, win->textBuf, n);
        size_t rem = (size_t)win->textLen - n;
        if (rem > 0u) memmove(win->textBuf, win->textBuf + n, rem);
        win->textLen = (uint32_t)rem;
    }
    return (uint32_t)n;
}

uint32_t bpn_window_ime_preedit_len(uint64_t h) {
    BpnWindow *win = (BpnWindow *)h;
    return win ? win->imePreeditLen : 0u;
}

uint32_t bpn_window_poll_ime_preedit(uint64_t h, uint8_t *dst, size_t dst_len) {
    BpnWindow *win = (BpnWindow *)h;
    if (!win || !win->imePreeditBuf || win->imePreeditLen == 0u || !dst || dst_len == 0u) return 0u;
    size_t n = (size_t)win->imePreeditLen;
    if (n > dst_len) {
        n = bpnMacUtf8TrimLen(win->imePreeditBuf, dst_len);
    }
    if (n > 0u) memcpy(dst, win->imePreeditBuf, n);
    return (uint32_t)n;
}

uint32_t bpn_window_ime_commit_len(uint64_t h) {
    BpnWindow *win = (BpnWindow *)h;
    return win ? win->imeCommitLen : 0u;
}

uint32_t bpn_window_poll_ime_commit(uint64_t h, uint8_t *dst, size_t dst_len) {
    BpnWindow *win = (BpnWindow *)h;
    if (!win || !win->imeCommitBuf || win->imeCommitLen == 0u || !dst || dst_len == 0u) return 0u;
    size_t n = (size_t)win->imeCommitLen;
    if (n > dst_len) {
        n = bpnMacUtf8TrimLen(win->imeCommitBuf, dst_len);
    }
    if (n > 0u) {
        memcpy(dst, win->imeCommitBuf, n);
        size_t rem = (size_t)win->imeCommitLen - n;
        if (rem > 0u) memmove(win->imeCommitBuf, win->imeCommitBuf + n, rem);
        win->imeCommitLen = (uint32_t)rem;
    }
    return (uint32_t)n;
}

static int bpnMacTouchIdInEvents(const BpnWindow *win, uint64_t tid) {
    for (uint32_t i = 0; i < win->touchEventCount; i++) {
        if (win->touchEvents[i].id == tid) return 1;
    }
    return 0;
}

uint32_t bpn_window_touch_count(uint64_t h) {
    BpnWindow *win = (BpnWindow *)h;
    if (!win) return 0u;
    uint32_t c = win->touchEventCount;
    for (uint32_t i = 0; i < BPN_MAX_TOUCHES; i++) {
        if (win->committedTouches[i].active && !bpnMacTouchIdInEvents(win, win->committedTouches[i].id)) c++;
    }
    return c;
}

uint64_t bpn_window_touch_get(uint64_t h, uint32_t idx, float *out_data, size_t out_len) {
    BpnWindow *win = (BpnWindow *)h;
    if (!win) return 0ull;
    if (idx < win->touchEventCount) {
        const BpnTouchEvent *ev = &win->touchEvents[idx];
        if (out_data && out_len >= 4u) {
            out_data[0] = ev->x;
            out_data[1] = ev->y;
            out_data[2] = ev->pressure;
            out_data[3] = (float)ev->phase;
        }
        return ev->id;
    }
    uint32_t seen = win->touchEventCount;
    for (uint32_t i = 0; i < BPN_MAX_TOUCHES; i++) {
        if (!win->committedTouches[i].active) continue;
        if (bpnMacTouchIdInEvents(win, win->committedTouches[i].id)) continue;
        if (seen == idx) {
            if (out_data && out_len >= 4u) {
                out_data[0] = win->committedTouches[i].x;
                out_data[1] = win->committedTouches[i].y;
                out_data[2] = win->committedTouches[i].pressure;
                out_data[3] = 1.0f;
            }
            return win->committedTouches[i].id;
        }
        seen++;
    }
    return 0ull;
}

float bpn_window_mouse_x(uint64_t h) { return h ? ((BpnWindow *)h)->mouseX : 0; }
float bpn_window_mouse_y(uint64_t h) { return h ? ((BpnWindow *)h)->mouseY : 0; }
uint32_t bpn_window_mouse_buttons(uint64_t h) {
    BpnWindow *win = (BpnWindow *)h;
    return win ? win->buttons : 0;
}
uint32_t bpn_window_mouse_pressed(uint64_t h) {
    BpnWindow *win = (BpnWindow *)h;
    return win ? win->clicks : 0;
}
uint32_t bpn_window_mouse_released(uint64_t h) {
    BpnWindow *win = (BpnWindow *)h;
    return win ? win->mouseReleased : 0;
}

uint64_t bpn_window_open_headless(uint32_t w, uint32_t h) {
    return bpn_window_open((const uint8_t *)"Headless", 8u, w, h);
}

void bpn_window_inject_key(uint64_t h, uint64_t action_bit, uint32_t hid, uint32_t down) {
    BpnWindow *win = (BpnWindow *)h;
    if (!win) return;
    uint8_t hcode = (hid <= 255u) ? (uint8_t)hid : 0u;
    if (down != 0u) {
        if (action_bit && (win->keys & action_bit) == 0ull) win->pendingPressed |= action_bit;
        win->keys |= action_bit;
        if (hcode && !hidIsSet(win->hidKeys, hcode)) hidSetBit(win->pendingHidPressed, hcode);
        hidSetBit(win->hidKeys, hcode);
    } else {
        if (action_bit && (win->keys & action_bit) != 0ull) win->pendingReleased |= action_bit;
        win->keys &= ~action_bit;
        if (hcode && hidIsSet(win->hidKeys, hcode)) hidSetBit(win->pendingHidReleased, hcode);
        hidClearBit(win->hidKeys, hcode);
    }
}

void bpn_window_inject_mouse_button(uint64_t h, uint32_t btn_bit, uint32_t down, float x, float y) {
    BpnWindow *win = (BpnWindow *)h;
    if (!win) return;
    win->mouseX = x;
    win->mouseY = y;
    if (btn_bit == 0u) return;
    if (down != 0u) {
        if ((win->buttons & btn_bit) == 0u) win->pendingClicks |= btn_bit;
        win->buttons |= btn_bit;
    } else {
        if ((win->buttons & btn_bit) != 0u) win->pendingMouseReleased |= btn_bit;
        win->buttons &= ~btn_bit;
    }
}

static uint8_t *g_mac_clip_buf = NULL;
static uint32_t g_mac_clip_len = 0u;
static uint32_t g_mac_clip_cap = 0u;
static int g_mac_clip_valid = 0;

static void bpnMacClipboardRefresh(void) {
    g_mac_clip_len = 0u;
    @autoreleasepool {
        NSPasteboard *pb = [NSPasteboard generalPasteboard];
        NSString *s = [pb stringForType:NSPasteboardTypeString];
        if (!s) return;
        const char *utf8 = s.UTF8String;
        if (!utf8) return;
        (void)bpnMacBufSet(&g_mac_clip_buf, &g_mac_clip_len, &g_mac_clip_cap,
                           (const uint8_t *)utf8, strlen(utf8), BPN_MAX_CLIPBOARD_BYTES);
    }
}

uint32_t bpn_clipboard_len(void) {
    bpnMacClipboardRefresh();
    g_mac_clip_valid = 1;
    return g_mac_clip_len;
}

uint32_t bpn_clipboard_get(uint8_t *dst, size_t dst_len) {
    if (!dst || dst_len == 0u) return 0u;
    if (!g_mac_clip_valid) {
        bpnMacClipboardRefresh();
    }
    g_mac_clip_valid = 0;
    if (!g_mac_clip_buf || g_mac_clip_len == 0u) return 0u;
    size_t len = (size_t)g_mac_clip_len;
    if (len > dst_len) {
        len = bpnMacUtf8TrimLen(g_mac_clip_buf, dst_len);
    }
    if (len > 0u) memcpy(dst, g_mac_clip_buf, len);
    return (uint32_t)len;
}

uint32_t bpn_clipboard_set(const uint8_t *src, size_t src_len) {
    if (!src && src_len > 0u) return 0u;
    g_mac_clip_valid = 0;
    @autoreleasepool {
        NSString *s = [[[NSString alloc] initWithBytes:(src ? src : (const uint8_t *)"")
                                                length:src_len
                                              encoding:NSUTF8StringEncoding] autorelease];
        if (!s) return 0u;
        NSPasteboard *pb = [NSPasteboard generalPasteboard];
        [pb clearContents];
        return [pb setString:s forType:NSPasteboardTypeString] ? 1u : 0u;
    }
}
