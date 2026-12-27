// AppKit coordinates in points throughout. Secondary displays can be above
// or to the left of the built-in screen and can have a different pixel scale.
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <objc/runtime.h>

static BOOL AtlasNearTop(NSPoint point, NSScreen *screen) {
    NSRect frame = screen.frame;
    // A secondary menu bar can be hidden until the screen becomes active.
    CGFloat top = MIN(NSMaxY(screen.visibleFrame), NSMaxY(frame) - NSStatusBar.systemStatusBar.thickness);
    return point.x >= NSMinX(frame) && point.x < NSMaxX(frame) &&
           point.y < NSMaxY(frame) + 1 && point.y >= top - 5;
}

static NSNumber *AtlasDisplayID(NSScreen *screen) {
    return screen.deviceDescription[@"NSScreenNumber"];
}

static NSScreen *AtlasScreenAt(NSPoint point) {
    // At the seam of two vertically stacked screens, y == maxY is on the
    // upper display. Only accept an inclusive edge at the outside boundary.
    for (NSScreen *s in NSScreen.screens) if (NSPointInRect(point, s.frame)) return s;
    for (NSScreen *s in NSScreen.screens) if (AtlasNearTop(point, s)) return s;
    return nil;
}

static BOOL AtlasFills(NSRect frame, NSRect target) {
    // The Dock can shrink by a few points as an app joins it.
    return fabs(NSMinX(frame) - NSMinX(target)) <= 4 && fabs(NSMaxX(frame) - NSMaxX(target)) <= 4 &&
           fabs(NSMinY(frame) - NSMinY(target)) <= 4 && fabs(NSMaxY(frame) - NSMaxY(target)) <= 4;
}

// AppKit can keep the pre-drag origin even though WindowServer is drawing
// the window entirely on another display. Query just our own window number.
// Quartz reports points from the upper left of the menu-bar display.
static NSRect AtlasPresentedFrame(NSWindow *window) {
    if (window.windowNumber <= 0 || NSScreen.screens.count < 2) return NSZeroRect;
    NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(
        kCGWindowListOptionIncludingWindow, (CGWindowID)window.windowNumber));
    NSDictionary *info = windows.firstObject;
    NSDictionary *bounds = info[(__bridge NSString *)kCGWindowBounds];
    CGRect rect;
    if (!bounds || ![info[(__bridge NSString *)kCGWindowIsOnscreen] boolValue] ||
        !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bounds, &rect))
        return NSZeroRect;
    // Ignore scaled window thumbnails and intermediate animation frames.
    if (fabs(rect.size.width - NSWidth(window.frame)) > 1 ||
        fabs(rect.size.height - NSHeight(window.frame)) > 1) return NSZeroRect;
    rect.origin.y = NSMaxY(NSScreen.screens.firstObject.frame) - CGRectGetMaxY(rect);
    return NSRectFromCGRect(rect);
}

static NSScreen *AtlasPresentedScreen(NSRect rect) {
    if (NSIsEmptyRect(rect)) return nil;
    for (NSScreen *screen in NSScreen.screens) {
        NSRect overlap = NSIntersectionRect(rect, screen.frame);
        if (NSWidth(overlap)*NSHeight(overlap) > NSWidth(rect)*NSHeight(rect)*0.5)
            return screen;
    }
    return nil;
}

// Use the display actually presenting Atlas, including a window whose
// AppKit frame hasn't caught up yet. Transfer neither parentage nor focus.
static void AtlasPlaceSiteWindow(NSWindow *window, NSWindow *anchor) {
    if (!window || !anchor || window == anchor || window.visible) return;
    NSScreen *screen = AtlasPresentedScreen(AtlasPresentedFrame(anchor)) ?: anchor.screen;
    if (!screen) return;
    NSRect area = screen.visibleFrame, frame = window.frame;
    if (NSIsEmptyRect(area) || NSContainsRect(area, frame)) return;
    frame.size.width = MIN(NSWidth(frame), NSWidth(area));
    frame.size.height = MIN(NSHeight(frame), NSHeight(area));
    frame.origin = NSMakePoint(floor(NSMidX(area) - NSWidth(frame)/2),
                               floor(NSMidY(area) - NSHeight(frame)/2));
    [window setFrame:frame display:NO animate:NO];
}

@interface AtlasWorkspaceWindow : NSObject
@property (nonatomic, weak) NSWindow *window;
@property (nonatomic, weak) NSTimer *drag;
@property (nonatomic) NSRect restoreFrame;
@property (nonatomic) NSRect startFrame;
@property (nonatomic) NSPoint startPointer;
@property (nonatomic) BOOL trackingTitle;
@property (nonatomic) BOOL draggedTitle;
@property (nonatomic, strong) id mouseObserver;
@property (nonatomic) BOOL refreshPending;
@property (nonatomic) NSTimeInterval lastCheck;
@property (nonatomic) BOOL checkingFrame;
@property (nonatomic) NSUInteger checkSerial;
@property (nonatomic) BOOL heldTitle;
@property (nonatomic, copy) NSNumber *edgeDisplay;
@property (nonatomic) NSTimeInterval edgeTime;
@property (nonatomic) NSUInteger placement;
@property (nonatomic, copy) NSNumber *inputDisplay;
@property (nonatomic) BOOL reconnectInput;
@property (nonatomic, weak) NSTextInputContext *movingInput;
- (instancetype)initWithWindow:(NSWindow *)window;
- (void)fillScreen:(NSScreen *)screen toggle:(BOOL)toggle;
- (void)finishMoveAt:(NSPoint)point;
- (NSScreen *)presentedScreen;
- (BOOL)handleTitleClick:(NSEvent *)event atPoint:(NSPoint)point;
@end

@implementation AtlasWorkspaceWindow

- (instancetype)initWithWindow:(NSWindow *)window {
    if ((self = [super init])) {
        _window = window;
        _inputDisplay = AtlasDisplayID(window.screen);
        NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
        // A trackpad or forwarded drag can be delivered as a complete series
        // of events even though the global button state is already "up".
        // Keep the actual release point, independent of the later window origin.
        __weak AtlasWorkspaceWindow *weakSelf = self;
        self.mouseObserver = [NSEvent addLocalMonitorForEventsMatchingMask:
            NSEventMaskLeftMouseDown | NSEventMaskLeftMouseDragged | NSEventMaskLeftMouseUp | NSEventMaskKeyDown
            handler:^NSEvent *(NSEvent *event) {
                AtlasWorkspaceWindow *owner = weakSelf;
                NSWindow *w = owner.window;
                if (!w || w != event.window) return event;
                if (event.type == NSEventTypeKeyDown) {
                    // First input after a pause, including keyboard-only focus.
                    // No key data is read and no event is ever consumed.
                    if (!owner.trackingTitle && event.timestamp - owner.lastCheck > 1.5) {
                        owner.lastCheck = event.timestamp;
                        [owner checkFrame];
                        [owner updateInput];
                    }
                } else if (event.type == NSEventTypeLeftMouseDown) {
                    [owner stopMove:nil];
                    if (event.locationInWindow.y >= NSMaxY(w.contentLayoutRect) && owner.canFill) {
                        // Title-bar controls must not begin a drag or trigger double-click zoom.
                        for (NSTitlebarAccessoryViewController *accessory in w.titlebarAccessoryViewControllers) {
                            NSView *view = accessory.view;
                            if (view.window == w && NSPointInRect([view convertPoint:event.locationInWindow fromView:nil], view.bounds))
                                return event;
                        }
                        // AppKit's default zoom selects the screen with most of the
                        // window. A second click after dragging belongs to the
                        // display under the pointer, even before didChangeScreen.
                        if ([owner handleTitleClick:event atPoint:NSEvent.mouseLocation]) return nil;
                        owner.trackingTitle = YES;
                        owner.startPointer = [w convertPointToScreen:event.locationInWindow];
                        owner.startFrame = w.frame;
                        [owner beginMove:nil];
                    } else if (owner.reconnectInput) [owner refreshInput:nil];
                } else if (owner.trackingTitle) {
                    if (event.type == NSEventTypeLeftMouseDragged) {
                        owner.draggedTitle = YES;
                    } else if (owner.draggedTitle || owner.drag) {
                        NSPoint release = owner.heldTitle ? NSEvent.mouseLocation :
                            [w convertPointToScreen:event.locationInWindow];
                        [owner finishMoveAt:release];
                    } else {
                        [owner stopMove:nil];
                    }
                } else if (event.type == NSEventTypeLeftMouseUp && event.timestamp - owner.lastCheck > 0.5) {
                    owner.lastCheck = event.timestamp;
                    dispatch_async(dispatch_get_main_queue(), ^{ [weakSelf checkFrame]; });
                }
                return event;
            }];
        [center addObserver:self selector:@selector(beginMove:) name:NSWindowWillMoveNotification object:window];
        [center addObserver:self selector:@selector(stopMove:) name:NSWindowWillCloseNotification object:window];
        for (NSString *name in @[NSWindowDidBecomeKeyNotification, NSWindowDidBecomeMainNotification,
                 NSWindowDidMoveNotification, NSWindowDidResizeNotification,
                 NSWindowDidChangeScreenNotification, NSWindowDidChangeBackingPropertiesNotification,
                 NSWindowDidEndLiveResizeNotification, NSWindowDidEnterFullScreenNotification,
                 NSWindowDidExitFullScreenNotification]) {
            [center addObserver:self selector:@selector(refreshInput:) name:name object:window];
        }
    }
    return self;
}

- (void)dealloc {
    if (_mouseObserver) [NSEvent removeMonitor:_mouseObserver];
    [_drag invalidate];
}

- (NSTextInputContext *)workspaceInput {
    NSWindow *window = self.window;
    if (!window.isKeyWindow) return nil;
    NSTextInputContext *input = NSTextInputContext.currentInputContext;
    NSView *client = (NSView *)input.client;
    if (![client isKindOfClass:NSView.class] || client.window != window) return nil;
    return input;
}

- (void)updateInput {
    NSWindow *window = self.window;
    NSNumber *display = AtlasDisplayID(window.screen);
    if (display && ![display isEqual:self.inputDisplay]) {
        self.inputDisplay = display;
        self.reconnectInput = YES;
    }
    NSTextInputContext *input = self.workspaceInput;
    if (!input) return;
    // The system input service can keep the previous display's candidate
    // panel even after Chromium is returning the new screen-space caret.
    // Rebind the *active* client once after crossing displays. Never commit
    // marked text, move focus to a different field, or touch another window.
    if (self.reconnectInput && !self.drag && !window.inLiveResize &&
        (id)input.client == window.firstResponder && ![input.client hasMarkedText]) {
        self.reconnectInput = NO;
        [input deactivate];
        [input activate];
    }
    [input invalidateCharacterCoordinates];
    if (@available(macOS 15.4, *)) [input textInputClientDidUpdateSelection];
}

- (void)refreshInput:(NSNotification *)notification {
    // Some system-managed tiling gestures deliver only a resize. Only repair
    // an oversized wrong-screen tile when both its dimensions and the drop
    // point identify the other display. Normal resizes are left alone.
    if ([notification.name isEqual:NSWindowDidResizeNotification] ||
        [notification.name isEqual:NSWindowDidEndLiveResizeNotification]) {
        NSWindow *w = self.window;
        NSRect frame = w.frame;
        if (!self.trackingTitle && !self.checkingFrame && w.isKeyWindow && w.screen &&
            !(w.styleMask & NSWindowStyleMaskFullScreen) &&
            (NSWidth(frame) > NSWidth(w.screen.frame) || NSHeight(frame) > NSHeight(w.screen.frame))) {
            NSPoint pointer = NSEvent.mouseLocation;
            NSScreen *destination = AtlasScreenAt(pointer);
            if (destination && destination != w.screen && AtlasNearTop(pointer, destination) &&
                fabs(NSWidth(frame) - NSWidth(destination.visibleFrame)) <= 4 &&
                fabs(NSHeight(frame) - NSHeight(destination.visibleFrame)) <= 4)
                [self settleOn:destination restore:NSZeroRect];
        }
    }
    if (notification && !self.drag && !self.checkingFrame && !self.window.inLiveResize)
        [self scheduleFrameCheck];
    if (self.refreshPending || self.drag || self.window.inLiveResize) return;
    self.refreshPending = YES;
    dispatch_async(dispatch_get_main_queue(), ^{
        self.refreshPending = NO;
        [self updateInput];
    });
}

- (BOOL)handleTitleClick:(NSEvent *)event atPoint:(NSPoint)point {
    NSWindow *window = self.window;
    if (event.clickCount != 2 || event.window != window || !self.canFill ||
        event.modifierFlags & (NSEventModifierFlagControl | NSEventModifierFlagCommand |
                               NSEventModifierFlagOption | NSEventModifierFlagShift)) return NO;
    NSPoint local = event.locationInWindow;
    if (local.y < NSMaxY(window.contentLayoutRect)) return NO;
    // Keep traffic lights, title-bar accessories and resize edges native.
    NSView *frame = window.contentView.superview;
    NSPoint hit = [frame convertPoint:local fromView:nil];
    if (!frame || !NSPointInRect(hit, NSInsetRect(frame.bounds, 3, 3))) return NO;
    for (NSView *v = [frame hitTest:hit]; v && v != frame; v = v.superview) {
        if ([v isKindOfClass:NSControl.class] && ![v isKindOfClass:NSTextField.class]) return NO;
        if ([v isKindOfClass:NSTextField.class] && [(NSTextField *)v isEditable]) return NO;
    }
    NSScreen *destination = AtlasScreenAt(point);
    if (!destination) return NO;
    [self stopMove:nil];
    [self fillScreen:destination toggle:YES];
    return YES; // consume this double-click so AppKit never zooms a second time
}

- (NSScreen *)presentedScreen {
    return AtlasPresentedScreen(AtlasPresentedFrame(self.window)) ?: self.window.screen;
}

- (void)checkFrame {
    NSWindow *window = self.window;
    if (self.trackingTitle || self.checkingFrame || !self.canFill || !window.isKeyWindow ||
        !window.isOnActiveSpace || (NSEvent.pressedMouseButtons & 1)) return;
    NSRect actual = AtlasPresentedFrame(window);
    NSScreen *screen = AtlasPresentedScreen(actual);
    if (!screen || [AtlasDisplayID(screen) isEqual:AtlasDisplayID(window.screen)] ||
        AtlasFills(window.frame, actual)) return;
    NSTextInputContext *input = self.workspaceInput;
    if ([input.client hasMarkedText]) return;
    // The user has already moved the window. Commit its displayed origin
    // before AppKit positions a candidate panel or sizes a new native tile.
    self.checkingFrame = YES;
    [self placeFrame:actual];
    self.checkingFrame = NO;
    self.reconnectInput = YES;
    [self refreshInput:nil];
}

- (void)scheduleFrameCheck {
    NSUInteger serial = ++self.checkSerial;
    __weak AtlasWorkspaceWindow *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 320 * NSEC_PER_MSEC),
                   dispatch_get_main_queue(), ^{
        AtlasWorkspaceWindow *owner = weakSelf;
        if (owner && owner.checkSerial == serial) [owner checkFrame];
    });
}

- (BOOL)canFill {
    NSWindow *window = self.window;
    return window.isVisible && !window.isMiniaturized && !window.inLiveResize && !window.attachedSheet &&
           !(window.styleMask & NSWindowStyleMaskFullScreen);
}

// A native tile animation can complete after the mouse-up and overwrite
// just the origin. Keep the requested display ID for this gesture only.
- (void)placeFrame:(NSRect)target {
    NSWindow *window = self.window;
    if (AtlasFills(window.frame, target)) return;
    [window setFrame:target display:YES animate:NO];
    if (!AtlasFills(window.frame, target)) {
        [window setFrameTopLeftPoint:NSMakePoint(NSMinX(target), NSMaxY(target))];
    }
}

- (void)settleOn:(NSScreen *)screen restore:(NSRect)restore {
    NSNumber *display = AtlasDisplayID(screen);
    if (!display) return;
    NSUInteger serial = ++self.placement;
    __weak AtlasWorkspaceWindow *weakSelf = self;
    // Check after AppKit's move loop and again after system tiling settles.
    // No polling while idle. A new gesture or an unplug cancels the request.
    for (NSNumber *ms in @[@0, @110, @360, @650]) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, ms.longLongValue * NSEC_PER_MSEC),
                       dispatch_get_main_queue(), ^{
            AtlasWorkspaceWindow *owner = weakSelf;
            if (!owner || owner.placement != serial) return;
            if (!owner.window.visible ||
                owner.window.miniaturized || owner.window.styleMask & NSWindowStyleMaskFullScreen) {
                owner.placement++;
                return;
            }
            if (!owner.canFill || (NSEvent.pressedMouseButtons & 1)) return;
            for (NSScreen *s in NSScreen.screens) {
                if (![display isEqual:AtlasDisplayID(s)]) continue;
                NSRect frame = NSIsEmptyRect(restore) ? s.visibleFrame : restore;
                owner.checkingFrame = YES;
                [owner placeFrame:frame];
                owner.checkingFrame = NO;
                [owner refreshInput:nil];
                return;
            }
            owner.placement++;
        });
    }
}

- (void)fillScreen:(NSScreen *)screen toggle:(BOOL)toggle {
    if (!screen || !self.canFill) return;
    NSWindow *window = self.window;
    NSRect frame = AtlasPresentedFrame(window), target = screen.visibleFrame;
    if (NSIsEmptyRect(frame)) frame = window.frame;
    if (AtlasFills(frame, target)) {
        if (!toggle) return;
        // Restore inside this screen even if the drag started elsewhere.
        NSRect saved = self.restoreFrame;
        if (NSIsEmptyRect(saved) || AtlasFills(saved, target) ||
            NSWidth(saved) >= NSWidth(target) || NSHeight(saved) >= NSHeight(target)) {
            saved = NSInsetRect(target, NSWidth(target)*.08, NSHeight(target)*.08);
        }
        saved.origin.x = MIN(MAX(NSMinX(saved), NSMinX(target)), NSMaxX(target)-NSWidth(saved));
        saved.origin.y = MIN(MAX(NSMinY(saved), NSMinY(target)), NSMaxY(target)-NSHeight(saved));
        target = saved;
    } else {
        self.restoreFrame = frame;
    }
    [self settleOn:screen restore:AtlasFills(target, screen.visibleFrame) ? NSZeroRect : target];
    [self placeFrame:target];
    [self refreshInput:nil];
}

- (void)stopMove:(NSNotification *)notification {
    self.placement++;
    self.checkSerial++;
    self.trackingTitle = NO;
    self.draggedTitle = NO;
    self.heldTitle = NO;
    self.edgeDisplay = nil;
    [self.drag invalidate];
    self.drag = nil;
    NSTextInputContext *input = self.movingInput;
    self.movingInput = nil;
    if (input) {
        [input invalidateCharacterCoordinates];
        if (@available(macOS 14.0, *)) [input textInputClientDidEndScrollingOrZooming];
    }
}

- (void)finishMoveAt:(NSPoint)point {
    NSScreen *destination = AtlasScreenAt(point);
    if (!destination || !AtlasNearTop(point, destination)) {
        destination = nil;
        // The cursor may already have left the edge by the time the native
        // move loop returns. Only use the final sample of this same gesture.
        if (self.edgeDisplay && NSProcessInfo.processInfo.systemUptime - self.edgeTime < .12) {
            for (NSScreen *s in NSScreen.screens)
                if ([self.edgeDisplay isEqual:AtlasDisplayID(s)]) destination = s;
        }
    }
    [self stopMove:nil];
    [self refreshInput:nil];
    [self scheduleFrameCheck];
    if (hypot(point.x - self.startPointer.x, point.y - self.startPointer.y) < 3 &&
        NSEqualRects(self.window.frame, self.startFrame)) return;
    if (!destination) return;
    if (!NSIsEmptyRect(self.startFrame) && !AtlasFills(self.startFrame, destination.visibleFrame))
        self.restoreFrame = self.startFrame;
    [self settleOn:destination restore:NSZeroRect];
}

- (void)beginMove:(NSNotification *)notification {
    // WindowServer owns the title-bar tracking loop. A local mouse-up monitor
    // can miss the release. Sample only during a move of this one window.
    if (self.drag || !(NSEvent.pressedMouseButtons & 1) || !self.canFill) return;
    self.placement++;
    self.heldTitle = YES;
    // During a real title-bar drag, the global cursor stays in the physical
    // coordinate space, independent of AppKit's cached window origin.
    self.startPointer = NSEvent.mouseLocation;
    if (!self.trackingTitle) {
        self.startFrame = self.window.frame;
        self.trackingTitle = YES;
    }
    self.movingInput = self.workspaceInput;
    if (@available(macOS 14.0, *)) [self.movingInput textInputClientWillStartScrollingOrZooming];
    __weak AtlasWorkspaceWindow *weakSelf = self;
    NSTimer *timer = [NSTimer timerWithTimeInterval:0.035 repeats:YES block:^(NSTimer *tick) {
        AtlasWorkspaceWindow *owner = weakSelf;
        if (!owner || !owner.window.isVisible) { [owner stopMove:nil]; [tick invalidate]; return; }
        NSPoint point = NSEvent.mouseLocation;
        if (NSEvent.pressedMouseButtons & 1) {
            NSScreen *screen = AtlasScreenAt(point);
            owner.edgeDisplay = screen && AtlasNearTop(point, screen) ? AtlasDisplayID(screen) : nil;
            owner.edgeTime = NSProcessInfo.processInfo.systemUptime;
            return;
        }
        [owner finishMoveAt:point];
    }];
    self.drag = timer;
    [NSRunLoop.mainRunLoop addTimer:timer forMode:NSRunLoopCommonModes];
}

@end
