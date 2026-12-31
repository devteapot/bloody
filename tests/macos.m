// Run with scripts/test-macos.sh in an unlocked desktop session.
// All events stay inside this process.
#import "../pkg/platform_native/csrc/window_mac.m"
#include <assert.h>
#include <string.h>
#include <unistd.h>

uint64_t bgn_init(uint32_t);
void bgn_shutdown(uint64_t);
uint32_t bgn_attach_surface(uint64_t, uint32_t, uint64_t, uint64_t, uint32_t, uint32_t);
uint32_t bgn_surface_format(uint64_t);
uint32_t bgn_configure_surface(uint64_t, uint32_t, uint32_t, uint32_t, uint32_t, uint64_t);
uint64_t bgn_acquire_swapchain(uint64_t);
uint64_t bgn_begin_encoder(uint64_t);
uint64_t bgn_begin_render(uint64_t, uint64_t, const uint8_t *, size_t,
                          uint32_t, uint64_t, uint32_t, uint32_t, float, uint32_t);
uint64_t bgn_end_render(uint64_t, uint64_t);
uint64_t bgn_finish_encoder(uint64_t, uint64_t);
uint64_t bgn_submit(uint64_t, uint64_t);
uint32_t bgn_present_swapchain(uint64_t, uint64_t);
uint32_t bgn_error_count(uint64_t);
uint64_t ban_init(uint32_t);
uint32_t ban_has_hardware(uint64_t);
uint32_t ban_play_bus(uint64_t, uint32_t, float, float, float, float, uint32_t, uint32_t);
uint64_t ban_active_voices(uint64_t);
void ban_shutdown(uint64_t);

static void present(uint64_t dev) {
    uint64_t texture = bgn_acquire_swapchain(dev);
    assert(texture);
    uint8_t att[44];
    memset(att, 0, sizeof(att));
    float cr = 0.06f, cg = 0.18f, cb = 0.25f, ca = 1.0f;
    memcpy(att + 0, &texture, 8);
    memcpy(att + 28, &cr, 4);
    memcpy(att + 32, &cg, 4);
    memcpy(att + 36, &cb, 4);
    memcpy(att + 40, &ca, 4);
    uint64_t pass = bgn_begin_render(dev, bgn_begin_encoder(dev), att, sizeof(att), 0, 0, 0, 0, 1.0f, 0u);
    assert(pass);
    assert(bgn_submit(dev, bgn_finish_encoder(dev, bgn_end_render(dev, pass))));
    assert(bgn_present_swapchain(dev, texture));
    assert(!bgn_error_count(dev));
}

static void pollVisible(uint64_t handle) {
    for (int i = 0; i < 100; i++) {
        uint32_t status = bpn_window_poll(handle);
        assert(status != 1);
        if (status == 0) return;
    }
    assert(0 && "Test window covered for five seconds");
}

static void key(NSWindow *window, NSEventType type) {
    [NSApp postEvent:[NSEvent keyEventWithType:type location:NSZeroPoint modifierFlags:0
        timestamp:0 windowNumber:window.windowNumber context:nil characters:@"w"
        charactersIgnoringModifiers:@"w" isARepeat:NO keyCode:13] atStart:NO];
}

static uint32_t g_interpret_key_events_calls = 0u;

@interface BpnCountingMetalView : BpnMetalView
@end

@implementation BpnCountingMetalView
- (void)interpretKeyEvents:(NSArray<NSEvent *> *)eventArray {
    g_interpret_key_events_calls++;
    [super interpretKeyEvents:eventArray];
}
@end

static void postKey(NSWindow *window, NSEventType type, NSString *ch, unsigned short code, BOOL isRepeat) {
    [NSApp postEvent:[NSEvent keyEventWithType:type location:NSZeroPoint modifierFlags:0
        timestamp:0 windowNumber:window.windowNumber context:nil characters:ch
        charactersIgnoringModifiers:ch isARepeat:isRepeat keyCode:code] atStart:NO];
}

static void waitForKeyWindow(uint64_t h, NSWindow *expectedKey) {
    for (int i = 0; i < 100; i++) {
        (void)bpn_window_poll(h);
        if (expectedKey.keyWindow) return;
        usleep(10000);
    }
    assert(expectedKey.keyWindow && "Expected window did not become key window");
}

static void testTextInputGating(void) {
    uint64_t h = bpn_window_open((const uint8_t *)"Text input test", 15, 320, 240);
    assert(h);
    BpnWindow *win = (BpnWindow *)h;
    NSDictionary<NSString *, id> *regDomain =
        [[NSUserDefaults standardUserDefaults] volatileDomainForName:NSRegistrationDomain];
    assert([regDomain[@"ApplePressAndHoldEnabled"] isEqual:@NO]);
    assert(bpn_window_is_text_input_enabled(h) == 0u);

    BpnCountingMetalView *view = [[[BpnCountingMetalView alloc] initWithFrame:win.contentView.frame] autorelease];
    view.wantsLayer = YES;
    win.contentView = view;
    [win makeFirstResponder:view];
    g_interpret_key_events_calls = 0u;

    #pragma clang diagnostic push
    #pragma clang diagnostic ignored "-Wdeprecated-declarations"
    [NSApp activateIgnoringOtherApps:YES];
    #pragma clang diagnostic pop
    [win makeKeyAndOrderFront:nil];
    waitForKeyWindow(h, win);
    assert(bpn_window_is_focused(h) == 1u);

    // Hold W and repeat accentable A while text input is disabled.
    postKey(win, NSEventTypeKeyDown, @"w", 13, NO);
    postKey(win, NSEventTypeKeyDown, @"a", 0, NO);
    postKey(win, NSEventTypeKeyDown, @"a", 0, YES);
    postKey(win, NSEventTypeKeyDown, @"a", 0, YES);
    pollVisible(h);
    assert(g_interpret_key_events_calls == 0u);
    assert((bpn_window_keys_mask(h) & ((1ull << 0) | (1ull << 2))) == ((1ull << 0) | (1ull << 2)));
    assert((bpn_window_hid_word(h, 0u) & ((1ull << 4) | (1ull << 26))) == ((1ull << 4) | (1ull << 26)));
    assert(bpn_window_text_len(h) == 0u);
    assert(bpn_window_ime_preedit_len(h) == 0u);
    assert(bpn_window_ime_commit_len(h) == 0u);

    // Stale callbacks while disabled must be ignored.
    [view setMarkedText:@"e" selectedRange:NSMakeRange(0, 1) replacementRange:NSMakeRange(NSNotFound, 0)];
    [view insertText:@"e" replacementRange:NSMakeRange(NSNotFound, 0)];
    assert(![view hasMarkedText]);
    assert(bpn_window_text_len(h) == 0u);
    assert(bpn_window_ime_preedit_len(h) == 0u);
    assert(bpn_window_ime_commit_len(h) == 0u);

    // Enable text input: held keys remain down and interpretKeyEvents runs.
    bpn_window_set_text_input_enabled(h, 1u);
    assert(bpn_window_is_text_input_enabled(h) == 1u);
    postKey(win, NSEventTypeKeyDown, @"a", 0, NO);
    pollVisible(h);
    assert(g_interpret_key_events_calls == 1u);
    assert((bpn_window_keys_mask(h) & ((1ull << 0) | (1ull << 2))) == ((1ull << 0) | (1ull << 2)));

    // Drain any text/IME state produced by the active system input source, then test
    // deterministic text insertion and embedded-NUL filtering independently of keyboard layout.
    [win cancelMarkedText];
    uint8_t drain_buf[64] = {0};
    while (bpn_window_poll_text(h, drain_buf, sizeof(drain_buf)) > 0u) {}
    while (bpn_window_poll_ime_commit(h, drain_buf, sizeof(drain_buf)) > 0u) {}

    const uint8_t nul_text[3] = { 'A', 0x00, 'B' };
    bpn_window_inject_text(h, nul_text, sizeof(nul_text));
    uint8_t ch_buf[8] = {0};
    assert(bpn_window_poll_text(h, ch_buf, sizeof(ch_buf)) == 2u && ch_buf[0] == 'A' && ch_buf[1] == 'B');

    [view insertText:@"a" replacementRange:NSMakeRange(NSNotFound, 0)];
    assert(bpn_window_text_len(h) == 1u);

    // Transfer focus to a second window via AppKit; marked text is cancelled, late callbacks are ignored,
    // held keys are cleared, and previously typed text and enabled flag persist.
    [view setMarkedText:@"ni" selectedRange:NSMakeRange(0, 2) replacementRange:NSMakeRange(NSNotFound, 0)];
    assert([view hasMarkedText]);
    assert(bpn_window_ime_preedit_len(h) == 2u);

    uint64_t h2 = bpn_window_open((const uint8_t *)"Secondary", 9, 240, 180);
    assert(h2);
    BpnWindow *win2 = (BpnWindow *)h2;
    [win2 makeKeyAndOrderFront:nil];
    waitForKeyWindow(h2, win2);
    pollVisible(h);
    assert(bpn_window_is_focused(h) == 0u);
    assert(![view hasMarkedText]);
    assert(bpn_window_ime_preedit_len(h) == 0u);
    assert(bpn_window_is_text_input_enabled(h) == 1u);
    assert(bpn_window_keys_mask(h) == 0u);

    // Late callbacks while unfocused must be ignored.
    [view setMarkedText:@"late" selectedRange:NSMakeRange(0, 4) replacementRange:NSMakeRange(NSNotFound, 0)];
    [view insertText:@"late" replacementRange:NSMakeRange(NSNotFound, 0)];
    assert(![view hasMarkedText]);
    assert(bpn_window_ime_preedit_len(h) == 0u);
    assert(bpn_window_ime_commit_len(h) == 0u);
    assert(bpn_window_text_len(h) == 1u);
    assert(bpn_window_poll_text(h, ch_buf, sizeof(ch_buf)) == 1u && ch_buf[0] == 'a');

    // Restore focus to win, create real IME commit + unread text + active preedit while holding W,
    // then disable text input and verify all three buffers clear while W stays held.
    [win makeKeyAndOrderFront:nil];
    waitForKeyWindow(h, win);
    assert(bpn_window_is_focused(h) == 1u);

    postKey(win, NSEventTypeKeyDown, @"w", 13, NO);
    pollVisible(h);
    [win cancelMarkedText];
    while (bpn_window_poll_text(h, drain_buf, sizeof(drain_buf)) > 0u) {}
    while (bpn_window_poll_ime_commit(h, drain_buf, sizeof(drain_buf)) > 0u) {}
    [view insertText:@"w" replacementRange:NSMakeRange(NSNotFound, 0)];
    assert(bpn_window_text_len(h) == 1u);
    [view setMarkedText:@"ni" selectedRange:NSMakeRange(0, 2) replacementRange:NSMakeRange(NSNotFound, 0)];
    [view insertText:@"日" replacementRange:NSMakeRange(NSNotFound, 0)];
    assert(bpn_window_ime_commit_len(h) == 3u);
    [view setMarkedText:@"ko" selectedRange:NSMakeRange(0, 2) replacementRange:NSMakeRange(NSNotFound, 0)];
    assert(bpn_window_ime_preedit_len(h) == 2u);

    bpn_window_set_text_input_enabled(h, 0u);
    assert(bpn_window_is_text_input_enabled(h) == 0u);
    assert(![view hasMarkedText]);
    assert(bpn_window_text_len(h) == 0u);
    assert(bpn_window_ime_preedit_len(h) == 0u);
    assert(bpn_window_ime_commit_len(h) == 0u);
    assert((bpn_window_keys_mask(h) & (1ull << 0)) == (1ull << 0));

    bpn_window_close(h2);
    bpn_window_close(h);
    puts("macOS text input gating and Press-and-Hold guard passed");
}

@interface BpnFakeTouch : NSObject {
@private
    id<NSObject, NSCopying> _identity;
    NSPoint _normalizedPosition;
    NSTouchPhase _phase;
}
- (instancetype)initWithIdentity:(id<NSObject, NSCopying>)identity
              normalizedPosition:(NSPoint)pos
                           phase:(NSTouchPhase)phase;
- (id<NSObject, NSCopying>)identity;
- (NSPoint)normalizedPosition;
- (NSTouchPhase)phase;
@end

@implementation BpnFakeTouch
- (instancetype)initWithIdentity:(id<NSObject, NSCopying>)identity
              normalizedPosition:(NSPoint)pos
                           phase:(NSTouchPhase)phase {
    self = [super init];
    if (self) {
        _identity = [identity retain];
        _normalizedPosition = pos;
        _phase = phase;
    }
    return self;
}
- (void)dealloc {
    [_identity release];
    [super dealloc];
}
- (id<NSObject, NSCopying>)identity { return _identity; }
- (NSPoint)normalizedPosition { return _normalizedPosition; }
- (NSTouchPhase)phase { return _phase; }
@end

@interface BpnFakeTouchEvent : NSObject {
@private
    NSSet *_touches;
}
- (instancetype)initWithTouches:(NSSet *)touches;
- (NSSet<NSTouch *> *)touchesMatchingPhase:(NSTouchPhase)phase inView:(NSView *)view;
@end

@implementation BpnFakeTouchEvent
- (instancetype)initWithTouches:(NSSet *)touches {
    self = [super init];
    if (self) {
        _touches = [touches retain];
    }
    return self;
}
- (void)dealloc {
    [_touches release];
    [super dealloc];
}
- (NSSet<NSTouch *> *)touchesMatchingPhase:(NSTouchPhase)phase inView:(NSView *)view {
    (void)phase;
    (void)view;
    return (NSSet<NSTouch *> *)_touches;
}
@end

static void testMultiWindowRoutingAndTouchPixels(void) {
    assert(bpnLiveWindow(nil) == nil);
    uint64_t handles[10] = {0};
    for (int i = 0; i < 10; i++) {
        handles[i] = bpn_window_open((const uint8_t *)"Multi", 5, 320, 240);
        assert(handles[i] != 0ull);
    }

    uint64_t h10 = handles[9];
    BpnWindow *win10 = (BpnWindow *)h10;
    assert(bpnLiveWindow(win10) == win10);
    assert(bpnLiveWindow((NSWindow *)handles[0]) == (BpnWindow *)handles[0]);

    [win10 makeKeyAndOrderFront:nil];
    waitForKeyWindow(h10, win10);
    pollVisible(h10);

    // 10th window (past old BPN_MAX_WINDOWS = 8) still receives text, key, and touch input.
    bpn_window_set_text_input_enabled(h10, 1u);
    BpnMetalView *view10 = (BpnMetalView *)win10.contentView;
    [view10 insertText:@"9" replacementRange:NSMakeRange(NSNotFound, 0)];
    uint8_t ch[8] = {0};
    assert(bpn_window_poll_text(h10, ch, sizeof(ch)) == 1u && ch[0] == '9');
    bpn_window_set_text_input_enabled(h10, 0u);

    key(win10, NSEventTypeKeyDown);
    pollVisible(h10);
    assert(bpn_window_keys_mask(h10) == 1ull);
    key(win10, NSEventTypeKeyUp);
    pollVisible(h10);
    assert(bpn_window_keys_mask(h10) == 0ull);

    uint32_t w10 = bpn_window_width(h10);
    uint32_t h10_px = bpn_window_height(h10);
    assert(w10 > 0u && h10_px > 0u);

    NSNumber *tidObj = @42;
    BpnFakeTouch *tBegan = [[[BpnFakeTouch alloc] initWithIdentity:tidObj
        normalizedPosition:NSMakePoint(0.25, 0.75) phase:NSTouchPhaseBegan] autorelease];
    BpnFakeTouchEvent *evBegan = [[[BpnFakeTouchEvent alloc] initWithTouches:[NSSet setWithObject:tBegan]] autorelease];
    [view10 touchesBeganWithEvent:(NSEvent *)(id)evBegan];
    [win10 commitPendingFrame];

    assert(bpn_window_touch_count(h10) == 1u);
    float td[4] = {0};
    uint64_t tid = bpn_window_touch_get(h10, 0u, td, 4u);
    assert(tid != 0ull);
    assert(fabsf(td[0] - (float)w10 * 0.25f) < 0.5f);
    assert(fabsf(td[1] - (float)h10_px * 0.25f) < 0.5f);
    assert(td[3] == 0.0f);

    // Top-left (0, 1) and bottom-right (1, 0) in normalized Cocoa trackpad coordinates.
    BpnFakeTouch *tTopLeft = [[[BpnFakeTouch alloc] initWithIdentity:tidObj
        normalizedPosition:NSMakePoint(0.0, 1.0) phase:NSTouchPhaseMoved] autorelease];
    BpnFakeTouchEvent *evMove = [[[BpnFakeTouchEvent alloc] initWithTouches:[NSSet setWithObject:tTopLeft]] autorelease];
    [view10 touchesMovedWithEvent:(NSEvent *)(id)evMove];
    [win10 commitPendingFrame];
    assert(bpn_window_touch_get(h10, 0u, td, 4u) == tid);
    assert(fabsf(td[0]) < 0.5f && fabsf(td[1]) < 0.5f && td[3] == 1.0f);

    BpnFakeTouch *tBotRight = [[[BpnFakeTouch alloc] initWithIdentity:tidObj
        normalizedPosition:NSMakePoint(1.0, 0.0) phase:NSTouchPhaseEnded] autorelease];
    BpnFakeTouchEvent *evEnd = [[[BpnFakeTouchEvent alloc] initWithTouches:[NSSet setWithObject:tBotRight]] autorelease];
    [view10 touchesEndedWithEvent:(NSEvent *)(id)evEnd];
    [win10 commitPendingFrame];
    assert(bpn_window_touch_get(h10, 0u, td, 4u) == tid);
    assert(fabsf(td[0] - (float)w10) < 0.5f && fabsf(td[1] - (float)h10_px) < 0.5f && td[3] == 2.0f);

    // Closed windows must be rejected by bpnLiveWindow and ignore late view callbacks.
    bpn_window_set_text_input_enabled(h10, 1u);
    [win10 close];
    assert(bpnLiveWindow(win10) == nil);
    [view10 insertText:@"x" replacementRange:NSMakeRange(NSNotFound, 0)];
    assert(bpn_window_text_len(h10) == 0u);
    [view10 touchesBeganWithEvent:(NSEvent *)(id)evBegan];
    [win10 commitPendingFrame];
    assert(bpn_window_touch_count(h10) == 0u);

    for (int i = 0; i < 10; i++) {
        bpn_window_close(handles[i]);
    }
    puts("macOS >8 window routing and backing-pixel touch conversion passed");
}

static void mouse(NSWindow *window, NSEventType type) {
    NSSize size = window.contentView.bounds.size;
    [NSApp postEvent:[NSEvent mouseEventWithType:type location:NSMakePoint(size.width/4, size.height*0.75)
        modifierFlags:0 timestamp:0 windowNumber:window.windowNumber context:nil eventNumber:0
        clickCount:1 pressure:1] atStart:NO];
}

int main(void) {
    @autoreleasepool {
        uint64_t handle = bpn_window_open((const uint8_t *)"Bloody test", 11, 800, 480);
        assert(handle);
        NSWindow *window = (NSWindow *)handle;
        pollVisible(handle);
        uint64_t dev = bgn_init(0);
        assert(dev);
        uint64_t layer = bpn_window_metal_layer(handle);
        assert(layer && bgn_attach_surface(dev, 3, layer, 0, bpn_window_width(handle), bpn_window_height(handle)));
        present(dev);
        [window setContentSize:NSMakeSize(504, 301)];
        pollVisible(handle);
        assert(bpn_window_resized(handle));
        uint32_t w = bpn_window_width(handle), h = bpn_window_height(handle);
        assert(w == 504 * window.backingScaleFactor && h == 301 * window.backingScaleFactor);
        assert(CGSizeEqualToSize(((CAMetalLayer *)layer).drawableSize, CGSizeMake(w, h)));
        assert(bgn_configure_surface(dev, w, h, bgn_surface_format(dev), 1, 0x0013ULL));
        present(dev);
        key(window, NSEventTypeKeyDown);
        mouse(window, NSEventTypeLeftMouseDown);
        pollVisible(handle);
        assert(!bpn_window_resized(handle));
        assert(bpn_window_keys_mask(handle) == 1);
        assert(bpn_window_mouse_buttons(handle) == 1);
        assert(fabsf(bpn_window_mouse_x(handle) - (float)w * 0.25f) < 0.5f);
        assert(fabsf(bpn_window_mouse_y(handle) - (float)h * 0.25f) < 0.5f);
        key(window, NSEventTypeKeyUp);
        mouse(window, NSEventTypeLeftMouseUp);
        pollVisible(handle);
        assert(!bpn_window_keys_mask(handle) && !bpn_window_mouse_buttons(handle));
        [window orderOut:nil];
        for (int i = 0; i < 100 && bpn_window_poll(handle) != 2; i++) usleep(10000);
        assert(bpn_window_poll(handle) == 2);
        [window orderFrontRegardless];
        pollVisible(handle);
        present(dev);
        [window performClose:nil];
        assert(bpn_window_poll(handle) == 1);
        bgn_shutdown(dev);
        bpn_window_close(handle);
        printf("Metal resize %ux%u, input, hide, restore and close passed\n", w, h);

        testTextInputGating();
        testMultiWindowRoutingAndTouchPixels();

        // A silent voice expires only if the hardware callback runs the mixer.
        uint64_t audio = ban_init(1);
        assert(audio && ban_has_hardware(audio));
        assert(ban_play_bus(audio, 1, 220, 0, 0, 0.10f, 0, 0));
        assert(ban_active_voices(audio) == 1);
        for (int i = 0; i < 200 && ban_active_voices(audio); i++) usleep(10000);
        assert(!ban_active_voices(audio));
        ban_shutdown(audio);
        puts("Audio Queue callback and shutdown passed");
    }
}
