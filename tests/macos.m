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
uint32_t bgn_submit(uint64_t, uint64_t);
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
