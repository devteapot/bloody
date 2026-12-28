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
uint32_t bgn_configure_surface(uint64_t, uint32_t, uint32_t, uint32_t, uint32_t);
uint64_t bgn_acquire_swapchain(uint64_t);
uint64_t bgn_begin_encoder(uint64_t);
uint64_t bgn_begin_render(uint64_t, const uint8_t *, size_t,
                          uint32_t, uint64_t, uint32_t, uint32_t, float);
uint64_t bgn_end_render(uint64_t);
uint64_t bgn_finish_encoder(uint64_t);
uint64_t bgn_submit(uint64_t, uint64_t);
uint32_t bgn_present_swapchain(uint64_t);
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
    uint64_t pass = bgn_begin_render(bgn_begin_encoder(dev), att, sizeof(att), 0, 0, 0, 0, 1.0f);
    assert(pass);
    assert(bgn_submit(dev, bgn_finish_encoder(bgn_end_render(pass))));
    assert(bgn_present_swapchain(dev));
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
        assert(bgn_configure_surface(dev, w, h, bgn_surface_format(dev), 1));
        present(dev);
        key(window, NSEventTypeKeyDown);
        mouse(window, NSEventTypeLeftMouseDown);
        pollVisible(handle);
        assert(!bpn_window_resized(handle));
        assert(bpn_window_keys_mask(handle) == 1);
        assert(bpn_window_mouse_buttons(handle) == 1);
        assert(fabsf(bpn_window_mouse_x(handle) + 0.5f) < 0.01f);
        assert(fabsf(bpn_window_mouse_y(handle) - 0.5f) < 0.01f);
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
