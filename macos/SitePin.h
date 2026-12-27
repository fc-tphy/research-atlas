// A website cannot draw over or invoke this control. Its lifetime and
// floating level belong to one native window, independent of navigation.
#import <AppKit/AppKit.h>

// Loading and network errors can precede the first web document. Keep the
// message out of the page and never take mouse events away from its controls.
@interface AtlasSiteHint : NSTextField
@end
@implementation AtlasSiteHint
- (NSView *)hitTest:(NSPoint)point { return nil; }
@end

@interface AtlasSitePin : NSTitlebarAccessoryViewController
@property(nonatomic, weak) NSWindow *host;
@property(nonatomic, strong) NSButton *button;
@property(nonatomic, strong) NSButton *reloadButton;
@property(nonatomic, weak) AtlasSiteHint *hint;
@property(nonatomic) BOOL chinese;
@property(nonatomic, copy) void (^onPress)(BOOL reload);
@property(nonatomic, copy) void (^onClose)(void);
@end

@implementation AtlasSitePin
- (void)loadView {
    NSView *bar = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 68, 22)];
    self.reloadButton = [NSButton buttonWithImage:[NSImage imageWithSystemSymbolName:@"arrow.clockwise" accessibilityDescription:nil]
                                           target:self action:@selector(press:)];
    self.reloadButton.identifier = @"atlas-site-reload";
    self.reloadButton.frame = NSMakeRect(0, 0, 30, 22);
    self.reloadButton.autoresizingMask = NSViewMinYMargin | NSViewMaxYMargin;
    self.reloadButton.bordered = NO;
    self.reloadButton.imagePosition = NSImageOnly;
    self.reloadButton.contentTintColor = NSColor.secondaryLabelColor;
    [bar addSubview:self.reloadButton];
    self.button = [NSButton buttonWithImage:[NSImage imageWithSystemSymbolName:@"pin" accessibilityDescription:nil]
                                     target:self action:@selector(press:)];
    self.button.identifier = @"atlas-site-pin";
    self.button.frame = NSMakeRect(30, 0, 30, 22);
    self.button.autoresizingMask = NSViewMinYMargin | NSViewMaxYMargin;
    self.button.bordered = NO;
    self.button.imagePosition = NSImageOnly;
    [bar addSubview:self.button];
    self.view = bar;
}

- (void)refresh {
    self.reloadButton.toolTip = self.chinese ? @"重新加载网页" : @"Reload website";
    [self.reloadButton setAccessibilityLabel:self.reloadButton.toolTip];
    BOOL pinned = self.host.level == NSFloatingWindowLevel;
    NSString *label = self.chinese ? (pinned ? @"取消置顶" : @"置顶此网页窗口")
                                   : (pinned ? @"Unpin website window" : @"Keep website window on top");
    NSImage *icon = [NSImage imageWithSystemSymbolName:pinned ? @"pin.fill" : @"pin"
                              accessibilityDescription:label];
    self.button.image = [icon imageWithSymbolConfiguration:
        [NSImageSymbolConfiguration configurationWithPointSize:13 weight:NSFontWeightMedium]];
    self.button.contentTintColor = pinned ? NSColor.controlAccentColor : NSColor.secondaryLabelColor;
    self.button.toolTip = label;
    [self.button setAccessibilityLabel:label];
}

- (void)press:(id)sender {
    if (self.onPress) self.onPress(sender == self.reloadButton);
}

- (void)showHint:(NSString *)message {
    [self.hint removeFromSuperview];
    NSView *content = self.host.contentView;
    if (!message.length || !content) return;
    AtlasSiteHint *hint = [AtlasSiteHint labelWithString:message];
    hint.alignment = NSTextAlignmentCenter;
    hint.textColor = [NSColor colorWithWhite:0.35 alpha:1];
    hint.backgroundColor = [NSColor colorWithWhite:0.97 alpha:1];
    hint.drawsBackground = YES;
    hint.lineBreakMode = NSLineBreakByTruncatingTail;
    hint.frame = NSMakeRect(20, floor(NSMidY(content.bounds) - 12), NSWidth(content.bounds) - 40, 24);
    hint.autoresizingMask = NSViewWidthSizable | NSViewMinYMargin | NSViewMaxYMargin;
    [content addSubview:hint positioned:NSWindowAbove relativeTo:nil];
    self.hint = hint;
}

- (void)windowWillClose:(NSNotification *)note {
    [self.hint removeFromSuperview];
    self.onPress = nil;
    if (self.onClose) self.onClose();
    self.onClose = nil;
}
@end

static AtlasSitePin *AtlasInstallSitePin(NSWindow *window, BOOL chinese) {
    AtlasSitePin *pin = nil;
    for (NSTitlebarAccessoryViewController *item in window.titlebarAccessoryViewControllers) {
        if ([item isKindOfClass:AtlasSitePin.class]) {
            pin = (AtlasSitePin *)item;
            break;
        }
    }
    if (!pin) {
        pin = [[AtlasSitePin alloc] init];
        pin.host = window;
        pin.layoutAttribute = NSLayoutAttributeRight;
        [window addTitlebarAccessoryViewController:pin];
        [NSNotificationCenter.defaultCenter addObserver:pin selector:@selector(windowWillClose:)
            name:NSWindowWillCloseNotification object:window];
    }
    pin.chinese = chinese;
    [pin refresh];
    return pin;
}
