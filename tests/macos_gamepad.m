// Windowless macOS GameController and CoreHaptics unit tests.
// Uses bpn_pad_init_synthetic() + bpn_pad_mac_sync() so real host controllers are never touched.
#import <Foundation/Foundation.h>
#import <GameController/GameController.h>
#import <CoreHaptics/CoreHaptics.h>
#include <assert.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include "../pkg/platform_native/csrc/gamepad_native_internal.h"

typedef enum BpnMacHapticsMode {
    BPN_MAC_HAPTICS_NONE = 0,
    BPN_MAC_HAPTICS_DUAL_HANDLES = 1,
    BPN_MAC_HAPTICS_HANDLES = 2,
    BPN_MAC_HAPTICS_DEFAULT = 3
} BpnMacHapticsMode;

extern BpnMacHapticsMode bpn_pad_mac_select_haptics_mode(NSSet<GCHapticsLocality> *localities);
extern int bpn_pad_mac_is_nintendo_category(NSString *productCategory);
extern void bpn_pad_mac_read_extended(BpnPadSlot *s, GCExtendedGamepad *pad, int nintendo_swap);
extern void bpn_pad_mac_sync(BpnGamepadMgr *m, NSArray<GCController *> *controllers);
extern void bpn_pad_mac_rumble_plan(BpnMacHapticsMode mode,
                                    float low,
                                    float high,
                                    uint32_t ms,
                                    float *out_primary,
                                    float *out_secondary,
                                    uint32_t *out_ms,
                                    int *out_is_stop);

extern uint64_t bpn_pad_init_synthetic(void);
extern void bpn_pad_shutdown(uint64_t mgr_h);
extern uint32_t bpn_pad_connected(uint64_t mgr_h, uint32_t slot);
extern uint32_t bpn_pad_buttons(uint64_t mgr_h, uint32_t slot);
extern float bpn_pad_axis(uint64_t mgr_h, uint32_t slot, uint32_t axis_idx);
extern uint64_t bpn_pad_snapshot(uint64_t mgr_h, uint32_t slot, float *out_axes, size_t out_len);
extern uint32_t bpn_pad_rumble(uint64_t mgr_h, uint32_t slot, float low_freq, float high_freq, uint32_t duration_ms);
extern void bpn_pad_inject_evdev(uint64_t mgr_h, uint32_t slot, uint32_t connected,
                                 uint32_t ev_type, uint32_t ev_code, int32_t ev_value);

static int nearf(float a, float b) {
    return fabsf(a - b) < 1e-5f;
}

static void assertSingleButton(GCExtendedGamepad *pad, GCControllerButtonInput *btn,
                               int nintendo_swap, uint32_t expected_bit) {
    assert(btn != nil);
    BpnPadSlot slot;
    memset(&slot, 0, sizeof(slot));
    [btn setValue:1.0f];
    bpn_pad_mac_read_extended(&slot, pad, nintendo_swap);
    assert(slot.buttons == expected_bit);
    [btn setValue:0.0f];
    bpn_pad_mac_read_extended(&slot, pad, nintendo_swap);
    assert(slot.buttons == 0u);
}

@interface BpnNoOptionalControlsProxy : NSObject {
@private
    GCExtendedGamepad *_inner;
}
- (instancetype)initWithGamepad:(GCExtendedGamepad *)inner;
@end

@implementation BpnNoOptionalControlsProxy
- (instancetype)initWithGamepad:(GCExtendedGamepad *)inner {
    self = [super init];
    if (self) _inner = [inner retain];
    return self;
}
- (void)dealloc {
    [_inner release];
    [super dealloc];
}
- (GCControllerButtonInput *)buttonOptions { return nil; }
- (GCControllerButtonInput *)leftThumbstickButton { return nil; }
- (GCControllerButtonInput *)rightThumbstickButton { return nil; }
- (id)forwardingTargetForSelector:(SEL)aSelector { return _inner; }
@end

static GCController *makeTaggedSnapshot(uint32_t tagIndex) {
    GCController *ctrl = [GCController controllerWithExtendedGamepad];
    assert(ctrl != nil && ctrl.extendedGamepad != nil);
    ctrl.playerIndex = GCControllerPlayerIndexUnset;
    GCExtendedGamepad *pad = ctrl.extendedGamepad;
    switch (tagIndex) {
        case 0u: [pad.buttonA setValue:1.0f]; break;
        case 1u: [pad.buttonB setValue:1.0f]; break;
        case 2u: [pad.buttonX setValue:1.0f]; break;
        case 3u: [pad.buttonY setValue:1.0f]; break;
        case 4u: [pad.leftShoulder setValue:1.0f]; break;
        default: break;
    }
    return ctrl;
}

static void testMappingAndNormalization(void) {
    GCController *ctrl = [GCController controllerWithExtendedGamepad];
    assert(ctrl != nil && ctrl.extendedGamepad != nil);
    GCExtendedGamepad *pad = ctrl.extendedGamepad;

    assertSingleButton(pad, pad.buttonA, 0, BPN_PAD_SOUTH);
    assertSingleButton(pad, pad.buttonB, 0, BPN_PAD_EAST);
    assertSingleButton(pad, pad.buttonX, 0, BPN_PAD_WEST);
    assertSingleButton(pad, pad.buttonY, 0, BPN_PAD_NORTH);
    assertSingleButton(pad, pad.leftShoulder, 0, BPN_PAD_LB);
    assertSingleButton(pad, pad.rightShoulder, 0, BPN_PAD_RB);
    assertSingleButton(pad, pad.buttonMenu, 0, BPN_PAD_START);
    if (pad.buttonOptions) assertSingleButton(pad, pad.buttonOptions, 0, BPN_PAD_SELECT);
    if (pad.leftThumbstickButton) assertSingleButton(pad, pad.leftThumbstickButton, 0, BPN_PAD_LSTICK);
    if (pad.rightThumbstickButton) assertSingleButton(pad, pad.rightThumbstickButton, 0, BPN_PAD_RSTICK);

    // Absent optional controls contribute zero cleanly.
    BpnNoOptionalControlsProxy *proxy = [[BpnNoOptionalControlsProxy alloc] initWithGamepad:pad];
    BpnPadSlot slot;
    memset(&slot, 0, sizeof(slot));
    [pad.buttonA setValue:1.0f];
    bpn_pad_mac_read_extended(&slot, (GCExtendedGamepad *)proxy, 0);
    assert(slot.buttons == BPN_PAD_SOUTH);
    [pad.buttonA setValue:0.0f];
    [proxy release];

    // D-pad cardinal and diagonal states.
    [pad.dpad setValueForXAxis:1.0f yAxis:1.0f];
    bpn_pad_mac_read_extended(&slot, pad, 0);
    assert(slot.buttons == (BPN_PAD_DPAD_UP | BPN_PAD_DPAD_RIGHT));
    [pad.dpad setValueForXAxis:-1.0f yAxis:-1.0f];
    bpn_pad_mac_read_extended(&slot, pad, 0);
    assert(slot.buttons == (BPN_PAD_DPAD_DOWN | BPN_PAD_DPAD_LEFT));
    [pad.dpad setValueForXAxis:0.0f yAxis:0.0f];

    // Stick axes: +Y up maps to -1.0f; center stays +0.0f (never -0.0f).
    [pad.leftThumbstick setValueForXAxis:0.5f yAxis:1.0f];
    [pad.rightThumbstick setValueForXAxis:-1.0f yAxis:-0.25f];
    [pad.leftTrigger setValue:0.625f];
    [pad.rightTrigger setValue:1.0f];
    bpn_pad_mac_read_extended(&slot, pad, 0);
    assert(nearf(slot.lx, 0.5f) && nearf(slot.ly, -1.0f));
    assert(nearf(slot.rx, -1.0f) && nearf(slot.ry, 0.25f));
    assert(nearf(slot.lt, 0.625f) && nearf(slot.rt, 1.0f));

    [pad.leftThumbstick setValueForXAxis:0.0f yAxis:0.0f];
    [pad.rightThumbstick setValueForXAxis:0.0f yAxis:0.0f];
    [pad.leftTrigger setValue:0.0f];
    [pad.rightTrigger setValue:0.0f];
    bpn_pad_mac_read_extended(&slot, pad, 0);
    assert(slot.buttons == 0u && slot.lx == 0.0f && slot.ly == 0.0f && slot.rx == 0.0f && slot.ry == 0.0f);
    assert(signbit(slot.lx) == 0 && signbit(slot.ly) == 0 && signbit(slot.rx) == 0 && signbit(slot.ry) == 0);

    // Nintendo swap and exact productCategory matching.
    assertSingleButton(pad, pad.buttonB, 1, BPN_PAD_SOUTH);
    assertSingleButton(pad, pad.buttonA, 1, BPN_PAD_EAST);
    assertSingleButton(pad, pad.buttonY, 1, BPN_PAD_WEST);
    assertSingleButton(pad, pad.buttonX, 1, BPN_PAD_NORTH);
    assert(bpn_pad_mac_is_nintendo_category(@"Switch Pro Controller") == 1);
    assert(bpn_pad_mac_is_nintendo_category(@"Nintendo Switch Joy-Con (L/R)") == 1);
    assert(bpn_pad_mac_is_nintendo_category(nil) == 0);
    assert(bpn_pad_mac_is_nintendo_category(@"DualSense") == 0);
    assert(bpn_pad_mac_is_nintendo_category(@"Switch Pro Controller 2") == 0);

    puts("macOS gamepad mapping, -0.0 normalization, and Nintendo swap passed");
}

static void testSlotsVacancyAndTakeover(void) {
    uint64_t mgr_h = bpn_pad_init_synthetic();
    assert(mgr_h != 0ull);
    BpnGamepadMgr *m = (BpnGamepadMgr *)(uintptr_t)mgr_h;

    GCController *c0 = makeTaggedSnapshot(0u);
    GCController *c1 = makeTaggedSnapshot(1u);
    GCController *c2 = makeTaggedSnapshot(2u);
    GCController *c3 = makeTaggedSnapshot(3u);
    GCController *c4 = makeTaggedSnapshot(4u);

    c0.playerIndex = GCControllerPlayerIndex3;
    if (@available(macOS 11.0, *)) {
        if (c0.extendedGamepad.buttonOptions) {
            c0.extendedGamepad.buttonOptions.preferredSystemGestureState = GCSystemGestureStateEnabled;
        }
        if (c0.extendedGamepad.buttonMenu) {
            c0.extendedGamepad.buttonMenu.preferredSystemGestureState = GCSystemGestureStateEnabled;
        }
        if (c0.extendedGamepad.buttonHome) {
            c0.extendedGamepad.buttonHome.preferredSystemGestureState = GCSystemGestureStateEnabled;
        }
    }

    // Slot stability across array reorder + gesture/playerIndex management.
    bpn_pad_mac_sync(m, @[c0, c1]);
    assert(bpn_pad_connected(mgr_h, 0u) == 1u && bpn_pad_buttons(mgr_h, 0u) == BPN_PAD_SOUTH);
    assert(bpn_pad_connected(mgr_h, 1u) == 1u && bpn_pad_buttons(mgr_h, 1u) == BPN_PAD_EAST);
    assert(c0.playerIndex == GCControllerPlayerIndex1 && c1.playerIndex == GCControllerPlayerIndex2);
    if (@available(macOS 11.0, *)) {
        if (c0.extendedGamepad.buttonOptions) {
            assert(c0.extendedGamepad.buttonOptions.preferredSystemGestureState == GCSystemGestureStateDisabled);
        }
        if (c0.extendedGamepad.buttonMenu) {
            assert(c0.extendedGamepad.buttonMenu.preferredSystemGestureState == GCSystemGestureStateDisabled);
        }
        if (c0.extendedGamepad.buttonHome) {
            assert(c0.extendedGamepad.buttonHome.preferredSystemGestureState == GCSystemGestureStateEnabled);
        }
    }

    bpn_pad_mac_sync(m, @[c1, c0]);
    assert(bpn_pad_buttons(mgr_h, 0u) == BPN_PAD_SOUTH && bpn_pad_buttons(mgr_h, 1u) == BPN_PAD_EAST);

    // Disconnect c0 restores initial playerIndex and Options/Menu gestures; c2 takes already-free slot 2.
    bpn_pad_mac_sync(m, @[c1, c2]);
    assert(bpn_pad_connected(mgr_h, 0u) == 0u);
    assert(bpn_pad_connected(mgr_h, 1u) == 1u && bpn_pad_buttons(mgr_h, 1u) == BPN_PAD_EAST);
    assert(bpn_pad_connected(mgr_h, 2u) == 1u && bpn_pad_buttons(mgr_h, 2u) == BPN_PAD_WEST);
    assert(c0.playerIndex == GCControllerPlayerIndex3);
    if (@available(macOS 11.0, *)) {
        if (c0.extendedGamepad.buttonOptions) {
            assert(c0.extendedGamepad.buttonOptions.preferredSystemGestureState == GCSystemGestureStateEnabled);
        }
        if (c0.extendedGamepad.buttonMenu) {
            assert(c0.extendedGamepad.buttonMenu.preferredSystemGestureState == GCSystemGestureStateEnabled);
        }
    }

    // 5th-controller 1-poll vacancy gap.
    bpn_pad_mac_sync(m, @[]);
    bpn_pad_mac_sync(m, @[c0, c1, c2, c3, c4]);
    assert(c4.playerIndex == GCControllerPlayerIndexUnset);
    bpn_pad_mac_sync(m, @[c1, c2, c3, c4]);
    assert(bpn_pad_connected(mgr_h, 0u) == 0u && c4.playerIndex == GCControllerPlayerIndexUnset);
    bpn_pad_mac_sync(m, @[c1, c2, c3, c4]);
    assert(bpn_pad_connected(mgr_h, 0u) == 1u && bpn_pad_buttons(mgr_h, 0u) == BPN_PAD_LB);
    assert(c4.playerIndex == GCControllerPlayerIndex1);

    // Synthetic takeover and synthetic disconnect 1-poll vacancy gap.
    bpn_pad_mac_sync(m, @[]);
    bpn_pad_mac_sync(m, @[c0]);
    bpn_pad_inject_evdev(mgr_h, 0u, 1u, 1u, 304u, 1);
    assert(c0.playerIndex == GCControllerPlayerIndex3);
    bpn_pad_mac_sync(m, @[c0]);
    assert(bpn_pad_buttons(mgr_h, 0u) == BPN_PAD_SOUTH && bpn_pad_buttons(mgr_h, 1u) == BPN_PAD_SOUTH);
    assert(c0.playerIndex == GCControllerPlayerIndex2);

    bpn_pad_inject_evdev(mgr_h, 0u, 0u, 0u, 0u, 0);
    bpn_pad_mac_sync(m, @[]);
    bpn_pad_inject_evdev(mgr_h, 0u, 1u, 1u, 304u, 1);
    bpn_pad_mac_sync(m, @[c1, c2, c3, c4]);
    bpn_pad_inject_evdev(mgr_h, 0u, 0u, 0u, 0u, 0);
    bpn_pad_mac_sync(m, @[c1, c2, c3, c4]);
    assert(bpn_pad_connected(mgr_h, 0u) == 0u);
    bpn_pad_mac_sync(m, @[c1, c2, c3, c4]);
    assert(bpn_pad_connected(mgr_h, 0u) == 1u && bpn_pad_buttons(mgr_h, 0u) == BPN_PAD_LB);

    // Snapshot FFI and unsupported rumble on snapshot controller.
    float axes[6] = { -1.0f, -1.0f, -1.0f, -1.0f, -1.0f, -1.0f };
    uint64_t packed = bpn_pad_snapshot(mgr_h, 0u, axes, 6u);
    assert((packed >> 32) == 1ull && (uint32_t)(packed & 0xFFFFFFFFull) == BPN_PAD_LB);
    assert(bpn_pad_axis(mgr_h, 0u, 0u) == 0.0f && axes[0] == 0.0f);
    assert(bpn_pad_rumble(mgr_h, 0u, 0.8f, 0.5f, 500u) == 0u);

    bpn_pad_shutdown(mgr_h);
    assert(c4.playerIndex == GCControllerPlayerIndexUnset);
    puts("macOS gamepad slot stability, vacancy gap, and synthetic takeover passed");
}

static void testRumbleHelpers(void) {
    assert(bpn_pad_mac_select_haptics_mode(nil) == BPN_MAC_HAPTICS_NONE);
    assert(bpn_pad_mac_select_haptics_mode([NSSet set]) == BPN_MAC_HAPTICS_NONE);
    if (@available(macOS 11.0, *)) {
        assert(bpn_pad_mac_select_haptics_mode([NSSet setWithObjects:
            GCHapticsLocalityLeftHandle, GCHapticsLocalityRightHandle, GCHapticsLocalityHandles, nil]) ==
            BPN_MAC_HAPTICS_DUAL_HANDLES);
        assert(bpn_pad_mac_select_haptics_mode([NSSet setWithObjects:
            GCHapticsLocalityLeftHandle, GCHapticsLocalityHandles, GCHapticsLocalityDefault, nil]) ==
            BPN_MAC_HAPTICS_HANDLES);
        assert(bpn_pad_mac_select_haptics_mode([NSSet setWithObject:GCHapticsLocalityDefault]) ==
            BPN_MAC_HAPTICS_DEFAULT);
        assert(bpn_pad_mac_select_haptics_mode([NSSet setWithObjects:
            GCHapticsLocalityTriggers, GCHapticsLocalityLeftTrigger, nil]) == BPN_MAC_HAPTICS_NONE);
    }

    float p = 0.0f, s = 0.0f;
    uint32_t ms = 0u;
    int stop = 0;

    bpn_pad_mac_rumble_plan(BPN_MAC_HAPTICS_DUAL_HANDLES, 0.3f, 0.9f, 500u, &p, &s, &ms, &stop);
    assert(nearf(p, 0.3f) && nearf(s, 0.9f) && ms == 500u && stop == 0);

    bpn_pad_mac_rumble_plan(BPN_MAC_HAPTICS_HANDLES, 0.3f, 0.9f, 60000u, &p, &s, &ms, &stop);
    assert(nearf(p, 0.9f) && nearf(s, 0.0f) && ms == BPN_RUMBLE_MAX_MS && stop == 0);

    bpn_pad_mac_rumble_plan(BPN_MAC_HAPTICS_DUAL_HANDLES, (float)NAN, -1.0f, 500u, &p, &s, &ms, &stop);
    assert(p == 0.0f && s == 0.0f && ms == 0u && stop == 1);

    bpn_pad_mac_rumble_plan(BPN_MAC_HAPTICS_DUAL_HANDLES, 1.0f, 1.0f, 0u, &p, &s, &ms, &stop);
    assert(p == 0.0f && s == 0.0f && ms == 0u && stop == 1);

    puts("macOS gamepad haptics helpers passed");
}

int main(void) {
    @autoreleasepool {
        testMappingAndNormalization();
        testSlotsVacancyAndTakeover();
        testRumbleHelpers();
        puts("All macOS gamepad tests passed");
    }
    return 0;
}
