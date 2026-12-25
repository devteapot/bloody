#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <QuartzCore/CAMetalLayer.h>
#include <stdint.h>
#include <stddef.h>
#include <string.h>

#define BPN_MAX_WINDOWS 8u
#define BPN_TEXT_BUF_CAP 256u
#define BPN_IME_BUF_CAP 256u
#define BPN_MAX_TOUCHES 10u

typedef struct BpnTouchPoint {
    uint32_t active;
    uint64_t id;
    float x;
    float y;
    float pressure;
    uint32_t phase;
} BpnTouchPoint;

@class BpnWindow;

// AppKit owns the view and its layer. Blood holds the window until close.
@interface BpnMetalView : NSView <NSTextInputClient> {
    NSRange _markedRange;
    NSRange _selectedRange;
}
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

@interface BpnWindow : NSWindow {
@public
    uint64_t windowId;
    uint32_t width, height, buttons, clicks, pendingClicks;
    uint64_t keys, pressed, pendingPressed;
    uint64_t hidKeys[4], hidPressed[4], pendingHidPressed[4];
    float mouseX, mouseY, dx, dy, scroll, scrollX, scaleFactor;
    float pendingDx, pendingDy, pendingScroll, pendingScrollX;
    float pinchDelta, rotateDelta, pendingPinchDelta, pendingRotateDelta;
    uint8_t textBuf[BPN_TEXT_BUF_CAP];
    uint32_t textLen;
    uint8_t imePreeditBuf[BPN_IME_BUF_CAP];
    uint32_t imePreeditLen;
    uint8_t imeCommitBuf[BPN_IME_BUF_CAP];
    uint32_t imeCommitLen;
    BpnTouchPoint touches[BPN_MAX_TOUCHES];
    BOOL closed, resized, pendingResized, focused, grabbed, wantsGrab, cursorVisible, cursorHiddenByUs;
}
- (void)syncSize;
- (void)syncCursorVisibility;
- (void)grab:(BOOL)enable;
- (void)setImePreedit:(NSString *)str;
- (void)appendImeCommit:(NSString *)str;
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

- (void)setMarkedText:(id)string selectedRange:(NSRange)selectedRange replacementRange:(NSRange)replacementRange {
    (void)replacementRange;
    NSString *s = bpnExtractString(string);
    if (s && s.length > 0) {
        _markedRange = NSMakeRange(0, s.length);
        _selectedRange = selectedRange;
    } else {
        _markedRange = NSMakeRange(NSNotFound, 0);
        _selectedRange = NSMakeRange(0, 0);
    }
    BpnWindow *win = bpnFindRegisteredWindow(self.window);
    if (win) [win setImePreedit:s];
}

- (void)unmarkText {
    _markedRange = NSMakeRange(NSNotFound, 0);
    BpnWindow *win = bpnFindRegisteredWindow(self.window);
    if (win) [win setImePreedit:nil];
}

- (void)insertText:(id)string replacementRange:(NSRange)replacementRange {
    (void)replacementRange;
    NSString *s = bpnExtractString(string);
    _markedRange = NSMakeRange(NSNotFound, 0);
    _selectedRange = NSMakeRange(0, 0);
    BpnWindow *win = bpnFindRegisteredWindow(self.window);
    if (win) {
        [win setImePreedit:nil];
        if (s && s.length > 0) [win appendImeCommit:s];
    }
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

- (void)ingestTouchesFromEvent:(NSEvent *)event phase:(uint32_t)phase {
    BpnWindow *win = bpnFindRegisteredWindow(self.window);
    if (!win) return;
    NSSet<NSTouch *> *touches = [event touchesMatchingPhase:NSTouchPhaseAny inView:self];
    for (NSTouch *t in touches) {
        uint64_t tid = (uint64_t)[t.identity hash];
        if (tid == 0) tid = 1;
        NSPoint np = t.normalizedPosition;
        [win upsertTouchId:tid x:(float)np.x y:(float)np.y pressure:1.0f phase:phase];
    }
}

- (void)touchesBeganWithEvent:(NSEvent *)event {
    [self ingestTouchesFromEvent:event phase:0u];
}

- (void)touchesMovedWithEvent:(NSEvent *)event {
    [self ingestTouchesFromEvent:event phase:1u];
}

- (void)touchesEndedWithEvent:(NSEvent *)event {
    [self ingestTouchesFromEvent:event phase:2u];
}

- (void)touchesCancelledWithEvent:(NSEvent *)event {
    [self ingestTouchesFromEvent:event phase:3u];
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
    [self grab:NO];
    keys = pressed = pendingPressed = buttons = clicks = pendingClicks = 0;
    memset(hidKeys, 0, sizeof(hidKeys));
    memset(hidPressed, 0, sizeof(hidPressed));
    memset(pendingHidPressed, 0, sizeof(pendingHidPressed));
    [super resignKeyWindow];
}
- (void)setImePreedit:(NSString *)str {
    if (!str || str.length == 0) {
        imePreeditLen = 0u;
        return;
    }
    const char *utf8 = str.UTF8String;
    if (!utf8) {
        imePreeditLen = 0u;
        return;
    }
    size_t ulen = strlen(utf8);
    if (ulen > BPN_IME_BUF_CAP) ulen = BPN_IME_BUF_CAP;
    memcpy(imePreeditBuf, utf8, ulen);
    imePreeditLen = (uint32_t)ulen;
}
- (void)appendImeCommit:(NSString *)str {
    if (!str || str.length == 0) return;
    const char *utf8 = str.UTF8String;
    if (!utf8) return;
    size_t ulen = strlen(utf8);
    if (ulen > 0 && imeCommitLen + (uint32_t)ulen <= BPN_IME_BUF_CAP) {
        memcpy(imeCommitBuf + imeCommitLen, utf8, ulen);
        imeCommitLen += (uint32_t)ulen;
    }
}
- (void)upsertTouchId:(uint64_t)tid x:(float)x y:(float)y pressure:(float)p phase:(uint32_t)phase {
    int slot = -1;
    for (uint32_t i = 0; i < BPN_MAX_TOUCHES; i++) {
        if (touches[i].active && touches[i].id == tid) {
            slot = (int)i;
            break;
        }
    }
    if (slot < 0) {
        for (uint32_t i = 0; i < BPN_MAX_TOUCHES; i++) {
            if (!touches[i].active) {
                slot = (int)i;
                break;
            }
        }
    }
    if (slot < 0) return;
    touches[slot].active = 1u;
    touches[slot].id = tid;
    touches[slot].x = x;
    touches[slot].y = y;
    touches[slot].pressure = p;
    touches[slot].phase = phase;
}
- (void)commitPendingFrame {
    pressed = pendingPressed;
    pendingPressed = 0;
    memcpy(hidPressed, pendingHidPressed, sizeof(hidPressed));
    memset(pendingHidPressed, 0, sizeof(pendingHidPressed));
    clicks = pendingClicks;
    pendingClicks = 0;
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
}
- (void)appendText:(NSString *)chars {
    if (!chars || chars.length == 0) return;
    NSUInteger n = chars.length;
    for (NSUInteger i = 0; i < n; i++) {
        unichar ch = [chars characterAtIndex:i];
        // Filter ASCII control characters and Apple private-use function keys (0xF700..0xF8FF).
        if (ch < 0x20 || ch == 0x7F || (ch >= 0xF700 && ch <= 0xF8FF)) continue;
        NSString *sub = [chars substringWithRange:NSMakeRange(i, 1)];
        const char *utf8 = sub.UTF8String;
        if (!utf8) continue;
        size_t ulen = strlen(utf8);
        if (ulen > 0 && textLen + (uint32_t)ulen <= BPN_TEXT_BUF_CAP) {
            memcpy(textBuf + textLen, utf8, ulen);
            textLen += (uint32_t)ulen;
        }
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
            keys |= keyMask(event.keyCode);
            pendingPressed |= keyMask(event.keyCode);
            uint8_t hid = macKeyToHid(event.keyCode);
            hidSetBit(hidKeys, hid);
            hidSetBit(pendingHidPressed, hid);
            if (!(event.modifierFlags & (NSEventModifierFlagControl | NSEventModifierFlagCommand))) {
                [self appendText:event.characters];
                if ([self.contentView isKindOfClass:[BpnMetalView class]]) {
                    [(BpnMetalView *)self.contentView interpretKeyEvents:@[event]];
                }
            }
            return;
        }
        case NSEventTypeKeyUp: {
            keys &= ~keyMask(event.keyCode);
            hidClearBit(hidKeys, macKeyToHid(event.keyCode));
            return;
        }
        case NSEventTypeFlagsChanged: {
            NSEventModifierFlags flags = event.modifierFlags;
            if (flags & NSEventModifierFlagShift) {
                keys |= 1ull << 20;
                hidSetBit(hidKeys, 225);
                hidSetBit(pendingHidPressed, 225);
            } else {
                keys &= ~(1ull << 20);
                hidClearBit(hidKeys, 225);
                hidClearBit(hidKeys, 229);
            }
            if (flags & NSEventModifierFlagControl) {
                keys |= 1ull << 21;
                hidSetBit(hidKeys, 224);
                hidSetBit(pendingHidPressed, 224);
            } else {
                keys &= ~(1ull << 21);
                hidClearBit(hidKeys, 224);
                hidClearBit(hidKeys, 228);
            }
            if (flags & NSEventModifierFlagOption) {
                hidSetBit(hidKeys, 226);
                hidSetBit(pendingHidPressed, 226);
            } else {
                hidClearBit(hidKeys, 226);
                hidClearBit(hidKeys, 230);
            }
            if (flags & NSEventModifierFlagCommand) {
                hidSetBit(hidKeys, 227);
                hidSetBit(pendingHidPressed, 227);
            } else {
                hidClearBit(hidKeys, 227);
                hidClearBit(hidKeys, 231);
            }
            if (flags & NSEventModifierFlagCapsLock) hidSetBit(hidKeys, 57);
            else hidClearBit(hidKeys, 57);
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
            if (event.type == NSEventTypeLeftMouseUp) buttons &= ~1u;
            if (event.type == NSEventTypeRightMouseUp) buttons &= ~2u;
            if (event.type == NSEventTypeOtherMouseUp) {
                NSInteger bn = event.buttonNumber;
                if (bn == 2) buttons &= ~4u;
                else if (bn == 3) buttons &= ~8u;
                else if (bn == 4) buttons &= ~16u;
            }
            if (!grabbed && !NSPointInRect(p, view.bounds)) break;
            if (event.type == NSEventTypeMouseMoved || event.type == NSEventTypeLeftMouseDragged ||
                event.type == NSEventTypeRightMouseDragged || event.type == NSEventTypeOtherMouseDragged) {
                pendingDx += (float)event.deltaX;
                pendingDy += (float)event.deltaY;
            }
            if (event.type == NSEventTypeLeftMouseDown) { buttons |= 1u; pendingClicks |= 1u; }
            if (event.type == NSEventTypeRightMouseDown) { buttons |= 2u; pendingClicks |= 2u; }
            if (event.type == NSEventTypeOtherMouseDown) {
                NSInteger bn = event.buttonNumber;
                if (bn == 2) { buttons |= 4u; pendingClicks |= 4u; }
                else if (bn == 3) { buttons |= 8u; pendingClicks |= 8u; }
                else if (bn == 4) { buttons |= 16u; pendingClicks |= 16u; }
            }
            if (view.bounds.size.width > 0 && view.bounds.size.height > 0) {
                mouseX = (float)(2.0 * p.x / view.bounds.size.width - 1.0);
                mouseY = (float)(2.0 * p.y / view.bounds.size.height - 1.0);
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
        if (!NSApp) {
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
        if (getenv("BLOODY_MACOS_TEST_WINDOW")) win.level = NSFloatingWindowLevel;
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
        [NSApp activate];
        // Launching a CLI binary from a background terminal may leave it behind
        // the terminal window. Show it once without forcing keyboard focus.
        if (!NSApp.active) [win orderFrontRegardless];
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
        for (uint32_t i = 0; i < BPN_MAX_TOUCHES; i++) {
            if (win->touches[i].active && win->touches[i].phase >= 2u) {
                win->touches[i].active = 0u;
            }
        }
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
    return win ? win->keys | win->pressed : 0;
}

uint64_t bpn_window_hid_word(uint64_t h, uint32_t word_idx) {
    BpnWindow *win = (BpnWindow *)h;
    if (!win || word_idx >= 4u) return 0;
    return win->hidKeys[word_idx] | win->hidPressed[word_idx];
}

uint32_t bpn_window_poll_text(uint64_t h, uint8_t *dst, size_t dst_len) {
    BpnWindow *win = (BpnWindow *)h;
    if (!win || win->textLen == 0u) return 0u;
    uint32_t n = win->textLen;
    if (dst && dst_len > 0u) {
        if ((size_t)n > dst_len) n = (uint32_t)dst_len;
        memcpy(dst, win->textBuf, n);
    } else {
        n = 0u;
    }
    win->textLen = 0u;
    return n;
}

uint32_t bpn_window_poll_ime_preedit(uint64_t h, uint8_t *dst, size_t dst_len) {
    BpnWindow *win = (BpnWindow *)h;
    if (!win || win->imePreeditLen == 0u) return 0u;
    uint32_t n = win->imePreeditLen;
    if (dst && dst_len > 0u) {
        if ((size_t)n > dst_len) n = (uint32_t)dst_len;
        memcpy(dst, win->imePreeditBuf, n);
    } else {
        n = 0u;
    }
    return n;
}

uint32_t bpn_window_poll_ime_commit(uint64_t h, uint8_t *dst, size_t dst_len) {
    BpnWindow *win = (BpnWindow *)h;
    if (!win || win->imeCommitLen == 0u) return 0u;
    uint32_t n = win->imeCommitLen;
    if (dst && dst_len > 0u) {
        if ((size_t)n > dst_len) n = (uint32_t)dst_len;
        memcpy(dst, win->imeCommitBuf, n);
    } else {
        n = 0u;
    }
    win->imeCommitLen = 0u;
    return n;
}

uint32_t bpn_window_touch_count(uint64_t h) {
    BpnWindow *win = (BpnWindow *)h;
    if (!win) return 0u;
    uint32_t c = 0u;
    for (uint32_t i = 0; i < BPN_MAX_TOUCHES; i++) {
        if (win->touches[i].active) c++;
    }
    return c;
}

uint64_t bpn_window_touch_get(uint64_t h, uint32_t idx, float *out_data, size_t out_len) {
    BpnWindow *win = (BpnWindow *)h;
    if (!win) return 0ull;
    uint32_t seen = 0u;
    for (uint32_t i = 0; i < BPN_MAX_TOUCHES; i++) {
        if (!win->touches[i].active) continue;
        if (seen == idx) {
            if (out_data && out_len >= 4u) {
                out_data[0] = win->touches[i].x;
                out_data[1] = win->touches[i].y;
                out_data[2] = win->touches[i].pressure;
                out_data[3] = (float)win->touches[i].phase;
            }
            return win->touches[i].id;
        }
        seen++;
    }
    return 0ull;
}

float bpn_window_mouse_x(uint64_t h) { return h ? ((BpnWindow *)h)->mouseX : 0; }
float bpn_window_mouse_y(uint64_t h) { return h ? ((BpnWindow *)h)->mouseY : 0; }
uint32_t bpn_window_mouse_buttons(uint64_t h) {
    BpnWindow *win = (BpnWindow *)h;
    return win ? win->buttons | win->clicks : 0;
}

uint32_t bpn_clipboard_get(uint8_t *dst, size_t dst_len) {
    if (!dst || dst_len == 0u) return 0u;
    @autoreleasepool {
        NSPasteboard *pb = [NSPasteboard generalPasteboard];
        NSString *s = [pb stringForType:NSPasteboardTypeString];
        if (!s) return 0u;
        const char *utf8 = s.UTF8String;
        if (!utf8) return 0u;
        size_t len = strlen(utf8);
        if (len > dst_len) len = dst_len;
        memcpy(dst, utf8, len);
        return (uint32_t)len;
    }
}

uint32_t bpn_clipboard_set(const uint8_t *src, size_t src_len) {
    if (!src) return 0u;
    @autoreleasepool {
        NSString *s = [[[NSString alloc] initWithBytes:src length:src_len encoding:NSUTF8StringEncoding] autorelease];
        if (!s) return 0u;
        NSPasteboard *pb = [NSPasteboard generalPasteboard];
        [pb clearContents];
        return [pb setString:s forType:NSPasteboardTypeString] ? 1u : 0u;
    }
}
