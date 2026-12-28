// Single-threaded main-loop macOS GameController + CoreHaptics backend.
// Callers must invoke all bpn_pad_* functions on the main thread (matching window_mac.m),
// with at most one active physical manager at a time. Only BpnMacRumble's private serial
// queue runs asynchronously for CoreHaptics playback and teardown.
#import <Foundation/Foundation.h>
#import <GameController/GameController.h>
#import <CoreHaptics/CoreHaptics.h>
#include <dispatch/dispatch.h>
#include <math.h>
#include <stdatomic.h>
#include <stdint.h>
#include <string.h>
#include "gamepad_native_internal.h"

typedef enum BpnMacHapticsMode {
    BPN_MAC_HAPTICS_NONE = 0,
    BPN_MAC_HAPTICS_DUAL_HANDLES = 1,
    BPN_MAC_HAPTICS_HANDLES = 2,
    BPN_MAC_HAPTICS_DEFAULT = 3
} BpnMacHapticsMode;

BpnMacHapticsMode bpn_pad_mac_select_haptics_mode(NSSet<GCHapticsLocality> *localities);
int bpn_pad_mac_is_nintendo_category(NSString *productCategory);
void bpn_pad_mac_read_extended(BpnPadSlot *s, GCExtendedGamepad *pad, int nintendo_swap);
void bpn_pad_mac_sync(BpnGamepadMgr *m, NSArray<GCController *> *controllers);
void bpn_pad_mac_rumble_plan(BpnMacHapticsMode mode,
                             float low,
                             float high,
                             uint32_t ms,
                             float *out_primary,
                             float *out_secondary,
                             uint32_t *out_ms,
                             int *out_is_stop);

static uint32_t g_mac_mgr_count = 0u;
static BOOL g_prev_bg_events = NO;

static GCControllerPlayerIndex bpn_mac_player_index_for_slot(int slot) {
    switch (slot) {
        case 0: return GCControllerPlayerIndex1;
        case 1: return GCControllerPlayerIndex2;
        case 2: return GCControllerPlayerIndex3;
        case 3: return GCControllerPlayerIndex4;
        default: return GCControllerPlayerIndexUnset;
    }
}

BpnMacHapticsMode bpn_pad_mac_select_haptics_mode(NSSet<GCHapticsLocality> *localities) {
    if (!localities || localities.count == 0u) return BPN_MAC_HAPTICS_NONE;
    if (@available(macOS 11.0, *)) {
        if ([localities containsObject:GCHapticsLocalityLeftHandle] &&
            [localities containsObject:GCHapticsLocalityRightHandle]) {
            return BPN_MAC_HAPTICS_DUAL_HANDLES;
        }
        if ([localities containsObject:GCHapticsLocalityHandles]) return BPN_MAC_HAPTICS_HANDLES;
        if ([localities containsObject:GCHapticsLocalityDefault]) return BPN_MAC_HAPTICS_DEFAULT;
    }
    return BPN_MAC_HAPTICS_NONE;
}

int bpn_pad_mac_is_nintendo_category(NSString *productCategory) {
    if (!productCategory) return 0;
    return ([productCategory isEqualToString:@"Switch Pro Controller"] ||
            [productCategory isEqualToString:@"Nintendo Switch Joy-Con (L/R)"]) ? 1 : 0;
}

void bpn_pad_mac_rumble_plan(BpnMacHapticsMode mode,
                             float low,
                             float high,
                             uint32_t ms,
                             float *out_primary,
                             float *out_secondary,
                             uint32_t *out_ms,
                             int *out_is_stop) {
    float c_low = bpn_clamp_unit_finite(low);
    float c_high = bpn_clamp_unit_finite(high);
    uint32_t clamped_ms = bpn_clamp_rumble_ms(ms);
    int is_stop = (clamped_ms == 0u || (c_low <= 0.0f && c_high <= 0.0f)) ? 1 : 0;
    float primary = 0.0f;
    float secondary = 0.0f;

    if (!is_stop) {
        if (mode == BPN_MAC_HAPTICS_DUAL_HANDLES) {
            primary = c_low;
            secondary = c_high;
        } else if (mode == BPN_MAC_HAPTICS_HANDLES || mode == BPN_MAC_HAPTICS_DEFAULT) {
            primary = fmaxf(c_low, c_high);
        } else {
            is_stop = 1;
            clamped_ms = 0u;
        }
    } else {
        clamped_ms = 0u;
    }

    if (out_primary) *out_primary = primary;
    if (out_secondary) *out_secondary = secondary;
    if (out_ms) *out_ms = clamped_ms;
    if (out_is_stop) *out_is_stop = is_stop;
}

void bpn_pad_mac_read_extended(BpnPadSlot *s, GCExtendedGamepad *pad, int nintendo_swap) {
    if (!s) return;
    if (!pad) {
        s->buttons = 0u;
        s->lx = s->ly = s->rx = s->ry = s->lt = s->rt = 0.0f;
        return;
    }

    uint32_t buttons = 0u;
    if (nintendo_swap) {
        if (pad.buttonB.isPressed) buttons |= BPN_PAD_SOUTH;
        if (pad.buttonA.isPressed) buttons |= BPN_PAD_EAST;
        if (pad.buttonY.isPressed) buttons |= BPN_PAD_WEST;
        if (pad.buttonX.isPressed) buttons |= BPN_PAD_NORTH;
    } else {
        if (pad.buttonA.isPressed) buttons |= BPN_PAD_SOUTH;
        if (pad.buttonB.isPressed) buttons |= BPN_PAD_EAST;
        if (pad.buttonX.isPressed) buttons |= BPN_PAD_WEST;
        if (pad.buttonY.isPressed) buttons |= BPN_PAD_NORTH;
    }

    if (pad.leftShoulder.isPressed) buttons |= BPN_PAD_LB;
    if (pad.rightShoulder.isPressed) buttons |= BPN_PAD_RB;
    if (pad.buttonOptions.isPressed) buttons |= BPN_PAD_SELECT;
    if (pad.buttonMenu.isPressed) buttons |= BPN_PAD_START;
    if (pad.leftThumbstickButton.isPressed) buttons |= BPN_PAD_LSTICK;
    if (pad.rightThumbstickButton.isPressed) buttons |= BPN_PAD_RSTICK;

    if (pad.dpad.up.isPressed) buttons |= BPN_PAD_DPAD_UP;
    if (pad.dpad.down.isPressed) buttons |= BPN_PAD_DPAD_DOWN;
    if (pad.dpad.left.isPressed) buttons |= BPN_PAD_DPAD_LEFT;
    if (pad.dpad.right.isPressed) buttons |= BPN_PAD_DPAD_RIGHT;

    s->buttons = buttons;
    s->lx = bpn_clamp_signed_finite(pad.leftThumbstick.xAxis.value);
    s->ly = bpn_negate_axis(bpn_clamp_signed_finite(pad.leftThumbstick.yAxis.value));
    s->rx = bpn_clamp_signed_finite(pad.rightThumbstick.xAxis.value);
    s->ry = bpn_negate_axis(bpn_clamp_signed_finite(pad.rightThumbstick.yAxis.value));
    s->lt = bpn_clamp_unit_finite(pad.leftTrigger.value);
    s->rt = bpn_clamp_unit_finite(pad.rightTrigger.value);
}

static GCExtendedGamepad *bpn_mac_capture_extended(GCController *ctrl) {
    if (!ctrl) return nil;
    GCController *snapshot = [ctrl capture];
    if (snapshot != nil && snapshot.extendedGamepad != nil) {
        return snapshot.extendedGamepad;
    }
    return ctrl.extendedGamepad;
}

@interface BpnMacRumble : NSObject {
@private
    dispatch_queue_t _queue;
    BpnMacHapticsMode _mode;
    CHHapticEngine *_primaryEngine;
    CHHapticEngine *_secondaryEngine;
    id<CHHapticPatternPlayer> _primaryPlayer;
    id<CHHapticPatternPlayer> _secondaryPlayer;
    BOOL _primaryStarted;
    BOOL _secondaryStarted;
    uint64_t _primaryEngineGen;
    uint64_t _secondaryEngineGen;
    _Atomic uint64_t _seq;
    _Atomic int _invalidated;
}
- (instancetype)initWithHaptics:(GCDeviceHaptics *)haptics mode:(BpnMacHapticsMode)mode;
- (BOOL)playLow:(float)low high:(float)high durationMs:(uint32_t)durationMs;
- (void)stopAsync;
- (void)invalidateAndTeardown;
@end

@implementation BpnMacRumble

- (instancetype)initWithHaptics:(GCDeviceHaptics *)haptics mode:(BpnMacHapticsMode)mode {
    self = [super init];
    if (!self) return nil;
    if (!haptics || mode == BPN_MAC_HAPTICS_NONE) {
        [self release];
        return nil;
    }

    CHHapticEngine *primary = nil;
    CHHapticEngine *secondary = nil;
    if (@available(macOS 11.0, *)) {
        switch (mode) {
            case BPN_MAC_HAPTICS_DUAL_HANDLES:
                primary = [haptics createEngineWithLocality:GCHapticsLocalityLeftHandle];
                secondary = [haptics createEngineWithLocality:GCHapticsLocalityRightHandle];
                break;
            case BPN_MAC_HAPTICS_HANDLES:
                primary = [haptics createEngineWithLocality:GCHapticsLocalityHandles];
                break;
            case BPN_MAC_HAPTICS_DEFAULT:
                primary = [haptics createEngineWithLocality:GCHapticsLocalityDefault];
                break;
            default:
                break;
        }
    }
    if (!primary || (mode == BPN_MAC_HAPTICS_DUAL_HANDLES && !secondary)) {
        [self release];
        return nil;
    }

    _queue = dispatch_queue_create("bloody.gamepad.haptics", DISPATCH_QUEUE_SERIAL);
    if (!_queue) {
        [self release];
        return nil;
    }

    _mode = mode;
    atomic_init(&_seq, 0ull);
    atomic_init(&_invalidated, 0);
    _primaryEngine = [primary retain];
    _primaryEngine.playsHapticsOnly = YES;
    if (secondary) {
        _secondaryEngine = [secondary retain];
        _secondaryEngine.playsHapticsOnly = YES;
    }
    return self;
}

- (void)handleEngineInterruptedPrimary:(BOOL)isPrimary generation:(uint64_t)gen {
    if (atomic_load(&_invalidated)) return;
    dispatch_async(_queue, ^{
        @autoreleasepool {
            if (atomic_load(&self->_invalidated)) return;
            if (isPrimary) {
                if (gen != self->_primaryEngineGen) return;
                [self->_primaryPlayer release];
                self->_primaryPlayer = nil;
                self->_primaryStarted = NO;
            } else {
                if (gen != self->_secondaryEngineGen) return;
                [self->_secondaryPlayer release];
                self->_secondaryPlayer = nil;
                self->_secondaryStarted = NO;
            }
        }
    });
}

- (BOOL)startEngineOnQueue:(CHHapticEngine *)engine
                 isPrimary:(BOOL)isPrimary
                   started:(BOOL *)startedFlag
                 engineGen:(uint64_t *)engineGen {
    uint64_t gen = *engineGen + 1ull;
    *engineGen = gen;

    // Bind the start generation into the handlers so delayed callbacks from older
    // runs cannot clear a newer start. invalidateAndTeardown replaces both with
    // noncapturing no-op blocks on _queue to break the retain cycle.
    engine.stoppedHandler = ^(CHHapticEngineStoppedReason reason) {
        (void)reason;
        [self handleEngineInterruptedPrimary:isPrimary generation:gen];
    };
    engine.resetHandler = ^{
        [self handleEngineInterruptedPrimary:isPrimary generation:gen];
    };

    NSError *err = nil;
    if (![engine startAndReturnError:&err]) {
        *startedFlag = NO;
        return NO;
    }
    *startedFlag = YES;
    return YES;
}

- (void)stopPlayersOnQueue {
    if (_primaryPlayer) {
        NSError *err = nil;
        [_primaryPlayer stopAtTime:CHHapticTimeImmediate error:&err];
        [_primaryPlayer release];
        _primaryPlayer = nil;
    }
    if (_secondaryPlayer) {
        NSError *err = nil;
        [_secondaryPlayer stopAtTime:CHHapticTimeImmediate error:&err];
        [_secondaryPlayer release];
        _secondaryPlayer = nil;
    }
}

- (void)playEngine:(CHHapticEngine *)engine
         isPrimary:(BOOL)isPrimary
           started:(BOOL *)startedFlag
         engineGen:(uint64_t *)engineGen
        playerSlot:(id<CHHapticPatternPlayer> *)playerSlot
         intensity:(float)intensity
       durationSec:(NSTimeInterval)durationSec
            reqSeq:(uint64_t)reqSeq {
    if (!engine || intensity <= 0.0f || durationSec <= 0.0) return;

    CHHapticEventParameter *param =
        [[CHHapticEventParameter alloc] initWithParameterID:CHHapticEventParameterIDHapticIntensity
                                                      value:intensity];
    if (!param) return;
    CHHapticEvent *event =
        [[CHHapticEvent alloc] initWithEventType:CHHapticEventTypeHapticContinuous
                                      parameters:@[param]
                                    relativeTime:0.0
                                        duration:durationSec];
    [param release];
    if (!event) return;

    NSError *patErr = nil;
    CHHapticPattern *pattern =
        [[CHHapticPattern alloc] initWithEvents:@[event] parameters:@[] error:&patErr];
    [event release];
    if (!pattern) return;

    for (int attempt = 0; attempt < 2; ++attempt) {
        BOOL startedFresh = NO;
        if (!*startedFlag) {
            if (![self startEngineOnQueue:engine isPrimary:isPrimary started:startedFlag engineGen:engineGen]) {
                break;
            }
            startedFresh = YES;
        }
        if (atomic_load(&_invalidated) || atomic_load(&_seq) != reqSeq) break;

        NSError *playerErr = nil;
        id<CHHapticPatternPlayer> player = [engine createPlayerWithPattern:pattern error:&playerErr];
        if (!player) {
            *startedFlag = NO;
            if (startedFresh) break;
            continue;
        }
        if (atomic_load(&_invalidated) || atomic_load(&_seq) != reqSeq) break;

        [*playerSlot release];
        *playerSlot = [player retain];

        NSError *playErr = nil;
        if ([*playerSlot startAtTime:CHHapticTimeImmediate error:&playErr]) break;

        [*playerSlot release];
        *playerSlot = nil;
        *startedFlag = NO;
        if (startedFresh) break;
    }

    [pattern release];
}

- (BOOL)playLow:(float)low high:(float)high durationMs:(uint32_t)durationMs {
    if (atomic_load(&_invalidated)) return NO;
    float primary = 0.0f, secondary = 0.0f;
    uint32_t clampedMs = 0u;
    int isStop = 0;
    bpn_pad_mac_rumble_plan(_mode, low, high, durationMs, &primary, &secondary, &clampedMs, &isStop);
    if (isStop) {
        [self stopAsync];
        return YES;
    }

    uint64_t reqSeq = atomic_fetch_add(&_seq, 1ull) + 1ull;
    NSTimeInterval durationSec = (NSTimeInterval)clampedMs / 1000.0;
    BpnMacHapticsMode mode = _mode;

    dispatch_async(_queue, ^{
        @autoreleasepool {
            if (atomic_load(&self->_invalidated) || atomic_load(&self->_seq) != reqSeq) return;
            [self stopPlayersOnQueue];
            [self playEngine:self->_primaryEngine
                   isPrimary:YES
                     started:&self->_primaryStarted
                   engineGen:&self->_primaryEngineGen
                  playerSlot:&self->_primaryPlayer
                   intensity:primary
                 durationSec:durationSec
                      reqSeq:reqSeq];
            if (mode == BPN_MAC_HAPTICS_DUAL_HANDLES) {
                [self playEngine:self->_secondaryEngine
                       isPrimary:NO
                         started:&self->_secondaryStarted
                       engineGen:&self->_secondaryEngineGen
                      playerSlot:&self->_secondaryPlayer
                       intensity:secondary
                     durationSec:durationSec
                          reqSeq:reqSeq];
            }
        }
    });
    return YES;
}

- (void)stopAsync {
    if (atomic_load(&_invalidated)) return;
    uint64_t stopSeq = atomic_fetch_add(&_seq, 1ull) + 1ull;
    dispatch_async(_queue, ^{
        @autoreleasepool {
            if (atomic_load(&self->_invalidated) || atomic_load(&self->_seq) != stopSeq) return;
            [self stopPlayersOnQueue];
        }
    });
}

- (void)invalidateAndTeardown {
    if (atomic_exchange(&_invalidated, 1) != 0) return;
    (void)atomic_fetch_add(&_seq, 1ull);
    dispatch_async(_queue, ^{
        @autoreleasepool {
            [self stopPlayersOnQueue];
            self->_primaryEngineGen++;
            if (self->_primaryEngine) {
                self->_primaryEngine.stoppedHandler = ^(CHHapticEngineStoppedReason reason) {
                    (void)reason;
                };
                self->_primaryEngine.resetHandler = ^{};
                [self->_primaryEngine stopWithCompletionHandler:nil];
                [self->_primaryEngine release];
                self->_primaryEngine = nil;
            }
            self->_primaryStarted = NO;
            self->_secondaryEngineGen++;
            if (self->_secondaryEngine) {
                self->_secondaryEngine.stoppedHandler = ^(CHHapticEngineStoppedReason reason) {
                    (void)reason;
                };
                self->_secondaryEngine.resetHandler = ^{};
                [self->_secondaryEngine stopWithCompletionHandler:nil];
                [self->_secondaryEngine release];
                self->_secondaryEngine = nil;
            }
            self->_secondaryStarted = NO;
        }
    });
}

- (void)dealloc {
    [_primaryPlayer release];
    [_secondaryPlayer release];
    [_primaryEngine release];
    [_secondaryEngine release];
    if (_queue) {
        dispatch_release(_queue);
        _queue = NULL;
    }
    [super dealloc];
}

@end

@interface BpnMacPadSlot : NSObject {
@private
    GCController *_controller;
    BpnMacRumble *_rumble;
    GCControllerButtonInput *_savedOptionsButton;
    GCControllerButtonInput *_savedMenuButton;
    NSInteger _savedOptionsGestureState;
    NSInteger _savedMenuGestureState;
    GCControllerPlayerIndex _savedPlayerIndex;
    BOOL _hasSavedOptionsGesture;
    BOOL _hasSavedMenuGesture;
    int _isNintendo;
    BpnMacHapticsMode _hapticsMode;
}
@property (nonatomic, retain) GCController *controller;
@property (nonatomic, retain) BpnMacRumble *rumble;
@property (nonatomic, retain) GCControllerButtonInput *savedOptionsButton;
@property (nonatomic, retain) GCControllerButtonInput *savedMenuButton;
@property (nonatomic, assign) NSInteger savedOptionsGestureState;
@property (nonatomic, assign) NSInteger savedMenuGestureState;
@property (nonatomic, assign) GCControllerPlayerIndex savedPlayerIndex;
@property (nonatomic, assign) BOOL hasSavedOptionsGesture;
@property (nonatomic, assign) BOOL hasSavedMenuGesture;
@property (nonatomic, assign) int isNintendo;
@property (nonatomic, assign) BpnMacHapticsMode hapticsMode;
@end

@implementation BpnMacPadSlot
@synthesize controller = _controller;
@synthesize rumble = _rumble;
@synthesize savedOptionsButton = _savedOptionsButton;
@synthesize savedMenuButton = _savedMenuButton;
@synthesize savedOptionsGestureState = _savedOptionsGestureState;
@synthesize savedMenuGestureState = _savedMenuGestureState;
@synthesize savedPlayerIndex = _savedPlayerIndex;
@synthesize hasSavedOptionsGesture = _hasSavedOptionsGesture;
@synthesize hasSavedMenuGesture = _hasSavedMenuGesture;
@synthesize isNintendo = _isNintendo;
@synthesize hapticsMode = _hapticsMode;

- (void)dealloc {
    [_rumble invalidateAndTeardown];
    [_rumble release];
    [_savedOptionsButton release];
    [_savedMenuButton release];
    [_controller release];
    [super dealloc];
}
@end

void bpn_pad_mac_release_slot(BpnPadSlot *s) {
    @autoreleasepool {
        if (!s || !s->mac_slot) return;
        BpnMacPadSlot *slotObj = (BpnMacPadSlot *)s->mac_slot;
        s->mac_slot = NULL;
        s->has_rumble = 0;

        if (slotObj.rumble) {
            [slotObj.rumble invalidateAndTeardown];
            slotObj.rumble = nil;
        }
        if ([NSThread isMainThread]) {
            if (@available(macOS 11.0, *)) {
                if (slotObj.hasSavedOptionsGesture && slotObj.savedOptionsButton) {
                    slotObj.savedOptionsButton.preferredSystemGestureState =
                        (GCSystemGestureState)slotObj.savedOptionsGestureState;
                }
                if (slotObj.hasSavedMenuGesture && slotObj.savedMenuButton) {
                    slotObj.savedMenuButton.preferredSystemGestureState =
                        (GCSystemGestureState)slotObj.savedMenuGestureState;
                }
            }
            if (slotObj.controller) {
                slotObj.controller.playerIndex = slotObj.savedPlayerIndex;
            }
        }
        [slotObj release];
    }
}

void bpn_pad_mac_sync(BpnGamepadMgr *m, NSArray<GCController *> *controllers) {
    if (!m || ![NSThread isMainThread]) return;
    @autoreleasepool {
        uint32_t blocked_mask = m->pending_vacated_mask;
        m->pending_vacated_mask = 0u;

        // Pass 1: disconnect absent or non-extended controllers.
        for (int i = 0; i < BPN_MAX_PADS; ++i) {
            BpnPadSlot *s = &m->slots[i];
            if (s->synthetic || s->mac_slot == NULL) continue;
            BpnMacPadSlot *slotObj = (BpnMacPadSlot *)s->mac_slot;
            GCController *bound = slotObj.controller;
            BOOL stillPresent = NO;
            if (bound != nil && bound.extendedGamepad != nil && controllers != nil) {
                for (GCController *c in controllers) {
                    if (c == bound) {
                        stillPresent = YES;
                        break;
                    }
                }
            }
            if (!stillPresent) {
                bpn_pad_mac_release_slot(s);
                s->connected = 0;
                s->buttons = 0u;
                s->lx = s->ly = s->rx = s->ry = s->lt = s->rt = 0.0f;
                blocked_mask |= (1u << i);
            }
        }

        // Pass 2: assign newly discovered extended controllers to lowest free non-blocked slots.
        for (GCController *ctrl in controllers) {
            if (ctrl == nil || ctrl.extendedGamepad == nil) continue;
            BOOL alreadyAssigned = NO;
            int freeSlot = -1;
            for (int i = 0; i < BPN_MAX_PADS; ++i) {
                BpnPadSlot *s = &m->slots[i];
                if (!s->synthetic && s->mac_slot != NULL) {
                    if (((BpnMacPadSlot *)s->mac_slot).controller == ctrl) {
                        alreadyAssigned = YES;
                        break;
                    }
                } else if (freeSlot < 0 && !s->connected && !s->synthetic &&
                           ((blocked_mask & (1u << i)) == 0u)) {
                    freeSlot = i;
                }
            }
            if (alreadyAssigned) continue;
            if (freeSlot < 0) break;

            BpnMacPadSlot *slotObj = [[BpnMacPadSlot alloc] init];
            if (!slotObj) break;
            slotObj.controller = ctrl;
            slotObj.savedPlayerIndex = ctrl.playerIndex;
            slotObj.isNintendo = bpn_pad_mac_is_nintendo_category(ctrl.productCategory);
            ctrl.playerIndex = bpn_mac_player_index_for_slot(freeSlot);

            if (@available(macOS 11.0, *)) {
                GCExtendedGamepad *pad = ctrl.extendedGamepad;
                if (pad.buttonOptions) {
                    slotObj.savedOptionsButton = pad.buttonOptions;
                    slotObj.savedOptionsGestureState = (NSInteger)pad.buttonOptions.preferredSystemGestureState;
                    slotObj.hasSavedOptionsGesture = YES;
                    pad.buttonOptions.preferredSystemGestureState = GCSystemGestureStateDisabled;
                }
                if (pad.buttonMenu) {
                    slotObj.savedMenuButton = pad.buttonMenu;
                    slotObj.savedMenuGestureState = (NSInteger)pad.buttonMenu.preferredSystemGestureState;
                    slotObj.hasSavedMenuGesture = YES;
                    pad.buttonMenu.preferredSystemGestureState = GCSystemGestureStateDisabled;
                }
                if (ctrl.haptics != nil) {
                    slotObj.hapticsMode = bpn_pad_mac_select_haptics_mode(ctrl.haptics.supportedLocalities);
                }
            }

            BpnPadSlot *s = &m->slots[freeSlot];
            bpn_pad_mac_read_extended(s, bpn_mac_capture_extended(ctrl), slotObj.isNintendo);
            s->mac_slot = (void *)slotObj;
            s->has_rumble = (slotObj.hapticsMode != BPN_MAC_HAPTICS_NONE) ? 1 : 0;
            s->connected = 1;
        }

        // Pass 3: coherently sample all connected physical slots.
        for (int i = 0; i < BPN_MAX_PADS; ++i) {
            BpnPadSlot *s = &m->slots[i];
            if (!s->synthetic && s->mac_slot != NULL) {
                BpnMacPadSlot *slotObj = (BpnMacPadSlot *)s->mac_slot;
                bpn_pad_mac_read_extended(s, bpn_mac_capture_extended(slotObj.controller), slotObj.isNintendo);
            }
        }
    }
}

void bpn_pad_mac_init(BpnGamepadMgr *m) {
    @autoreleasepool {
        if (!m || ![NSThread isMainThread]) return;
        if (g_mac_mgr_count == 0u) {
            if (@available(macOS 11.3, *)) {
                g_prev_bg_events = GCController.shouldMonitorBackgroundEvents;
                GCController.shouldMonitorBackgroundEvents = YES;
            }
        }
        g_mac_mgr_count++;
        m->mac_initialized = 1;
        bpn_pad_mac_sync(m, [GCController controllers]);
    }
}

void bpn_pad_mac_poll(BpnGamepadMgr *m) {
    @autoreleasepool {
        if (!m || ![NSThread isMainThread]) return;
        bpn_pad_mac_sync(m, [GCController controllers]);
    }
}

void bpn_pad_mac_shutdown(BpnGamepadMgr *m) {
    @autoreleasepool {
        if (!m) return;
        for (int i = 0; i < BPN_MAX_PADS; ++i) {
            bpn_pad_mac_release_slot(&m->slots[i]);
        }
        if (m->mac_initialized && [NSThread isMainThread]) {
            m->mac_initialized = 0;
            if (g_mac_mgr_count > 0u) {
                g_mac_mgr_count--;
                if (g_mac_mgr_count == 0u) {
                    if (@available(macOS 11.3, *)) {
                        GCController.shouldMonitorBackgroundEvents = g_prev_bg_events;
                    }
                }
            }
        }
    }
}

uint32_t bpn_pad_mac_rumble(BpnPadSlot *s, float low_freq, float high_freq, uint32_t duration_ms) {
    @autoreleasepool {
        if (!s || !s->connected || s->synthetic || !s->has_rumble || !s->mac_slot) return 0u;
        BpnMacPadSlot *slotObj = (BpnMacPadSlot *)s->mac_slot;
        GCController *ctrl = slotObj.controller;
        BpnMacHapticsMode mode = slotObj.hapticsMode;
        if (!ctrl || mode == BPN_MAC_HAPTICS_NONE) {
            s->has_rumble = 0;
            return 0u;
        }

        uint32_t clamped_ms = 0u;
        int is_stop = 0;
        bpn_pad_mac_rumble_plan(mode, low_freq, high_freq, duration_ms, NULL, NULL, &clamped_ms, &is_stop);
        if (is_stop) {
            if (slotObj.rumble) [slotObj.rumble stopAsync];
            return 1u;
        }

        if (!slotObj.rumble) {
            GCDeviceHaptics *haptics = nil;
            if (@available(macOS 11.0, *)) haptics = ctrl.haptics;
            if (!haptics) {
                slotObj.hapticsMode = BPN_MAC_HAPTICS_NONE;
                s->has_rumble = 0;
                return 0u;
            }
            BpnMacRumble *rumble = [[BpnMacRumble alloc] initWithHaptics:haptics mode:mode];
            if (!rumble) return 0u;
            slotObj.rumble = rumble;
            [rumble release];
        }

        return [slotObj.rumble playLow:low_freq high:high_freq durationMs:clamped_ms] ? 1u : 0u;
    }
}
