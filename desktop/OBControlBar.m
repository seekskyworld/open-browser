#import "OBLocalization.h"
#import "OBControlBar.h"
#import <CoreGraphics/CoreGraphics.h>
#import <sys/sysctl.h>

@interface OBPanel : NSPanel
@end
@implementation OBPanel
- (BOOL)canBecomeKeyWindow { return NO; }
- (BOOL)canBecomeMainWindow { return NO; }
@end

@interface OBBarButton : NSButton
@property(copy) NSDictionary *binding;
@property(copy) NSDictionary *pressedBinding;
@end
@implementation OBBarButton
- (BOOL)acceptsFirstResponder { return NO; }
- (BOOL)acceptsFirstMouse:(NSEvent *)event { return YES; }
- (void)mouseDown:(NSEvent *)event {
    self.pressedBinding = self.binding;
    [super mouseDown:event];
    self.pressedBinding = nil;
}
@end

// Reserve the button's place in the stack without making the label panel interactive.
@interface OBButtonSlot : NSView
@property(weak) NSButton *button;
@end
@implementation OBButtonSlot
- (NSSize)intrinsicContentSize {
    NSSize size = self.button.intrinsicContentSize;
    return NSMakeSize(ceil(size.width), ceil(size.height));
}
@end

static BOOL IsChildOfService(pid_t pid, pid_t servicePID) {
    for (int i = 0; i < 8 && pid > 1; i++) {
        if (pid == servicePID) return YES;
        struct kinfo_proc info = {0};
        size_t size = sizeof(info);
        int mib[] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, pid};
        if (sysctl(mib, 4, &info, &size, NULL, 0) < 0 || size != sizeof(info)) return NO;
        pid = info.kp_eproc.e_ppid;
    }
    return NO;
}

// WindowServer and chrome.windows both express these bounds in desktop points,
// measured from the top left of the primary display.
static BOOL FrontWindowMatches(pid_t pid, CGRect expected) {
    NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
    for (NSDictionary *info in windows) {
        if ([info[(id)kCGWindowOwnerPID] intValue] != pid || [info[(id)kCGWindowLayer] integerValue] != 0) continue;
        CGRect bounds;
        if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)info[(id)kCGWindowBounds], &bounds)) continue;
        return fabs(bounds.origin.x - expected.origin.x) <= 3 && fabs(bounds.origin.y - expected.origin.y) <= 3 &&
               fabs(bounds.size.width - expected.size.width) <= 3 && fabs(bounds.size.height - expected.size.height) <= 3;
    }
    return NO;
}

static NSString *Text(id value) { return [value isKindOfClass:NSString.class] ? value : @""; }

@interface OBControlBar ()
@property(strong) OBPanel *panel;
@property(strong) NSArray<OBPanel *> *controls;
@property(strong) NSArray<OBButtonSlot *> *slots;
@property(strong) NSTextField *agent, *status;
@property(strong) OBBarButton *button, *delivery;
@property(strong) NSView *dot;
@property(copy) NSDictionary *bar, *pending;
@property(copy) NSString *rootPrefix;
@property(copy) void (^send)(NSDictionary *);
@property pid_t servicePID;
@property(strong) NSTimer *timer;
@end

@implementation OBControlBar
- (instancetype)initWithEngineRoot:(NSURL *)root servicePID:(pid_t)pid send:(void (^)(NSDictionary *))send {
    if (!(self = [super init])) return nil;
    _servicePID = pid;
    _rootPrefix = [root.URLByResolvingSymlinksInPath.path stringByAppendingString:@"/"];
    _send = [send copy];
    _panel = [[OBPanel alloc] initWithContentRect:NSMakeRect(0, 0, 248, 42)
        styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel backing:NSBackingStoreBuffered defer:NO];
    _panel.title = OBLocalizedString(@"Open Browser control bar");
    _panel.floatingPanel = YES;
    _panel.level = NSFloatingWindowLevel;
    _panel.hidesOnDeactivate = NO;
    _panel.opaque = NO;
    _panel.backgroundColor = NSColor.clearColor;
    _panel.hasShadow = YES;
    // Returning nil from NSView hitTest still consumes the click in this
    // process. Let WindowServer route the entire passive surface through.
    _panel.ignoresMouseEvents = YES;
    _panel.releasedWhenClosed = NO;
    _panel.excludedFromWindowsMenu = YES;
    _panel.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary | NSWindowCollectionBehaviorIgnoresCycle;

    NSVisualEffectView *surface = [NSVisualEffectView new];
    surface.material = NSVisualEffectMaterialPopover;
    surface.state = NSVisualEffectStateActive;
    surface.wantsLayer = YES;
    surface.layer.cornerRadius = 13;
    surface.layer.masksToBounds = YES;
    _panel.contentView = surface;
    _dot = [NSView new];
    _dot.wantsLayer = YES;
    _dot.layer.cornerRadius = 4;
    [_dot.widthAnchor constraintEqualToConstant:8].active = YES;
    [_dot.heightAnchor constraintEqualToConstant:8].active = YES;
    _agent = [NSTextField labelWithString:@""];
    _agent.font = [NSFont systemFontOfSize:13 weight:NSFontWeightSemibold];
    _agent.lineBreakMode = NSLineBreakByTruncatingTail;
    [_agent setContentCompressionResistancePriority:NSLayoutPriorityDefaultLow forOrientation:NSLayoutConstraintOrientationHorizontal];
    _status = [NSTextField labelWithString:@""];
    _status.font = [NSFont systemFontOfSize:12];
    _status.textColor = NSColor.secondaryLabelColor;
    _button = [OBBarButton buttonWithTitle:OBLocalizedString(@"Take over") target:self action:@selector(click:)];
    _button.bezelStyle = NSBezelStyleRounded;
    _button.controlSize = NSControlSizeSmall;
    _button.focusRingType = NSFocusRingTypeNone;
    _delivery = [OBBarButton buttonWithTitle:OBLocalizedString(@"Finish") target:self action:@selector(click:)];
    _delivery.bezelStyle = NSBezelStyleRounded;
    _delivery.controlSize = NSControlSizeSmall;
    _delivery.toolTip = OBLocalizedString(@"Finish this agent task and keep its open pages");
    _slots = @[[OBButtonSlot new], [OBButtonSlot new]];
    _slots[0].button = _button;
    _slots[1].button = _delivery;
    NSMutableArray *controls = [NSMutableArray array];
    for (OBBarButton *button in @[_button, _delivery]) {
        OBPanel *control = [[OBPanel alloc] initWithContentRect:NSMakeRect(0, 0, 90, 24)
            styleMask:_panel.styleMask backing:NSBackingStoreBuffered defer:NO];
        control.opaque = NO;
        control.backgroundColor = NSColor.clearColor;
        control.hasShadow = NO;
        control.hidesOnDeactivate = NO;
        control.releasedWhenClosed = NO;
        control.excludedFromWindowsMenu = YES;
        control.collectionBehavior = _panel.collectionBehavior;
        control.level = _panel.level;
        control.contentView = button;
        [controls addObject:control];
    }
    _controls = [controls copy];
    NSStackView *row = [NSStackView stackViewWithViews:@[_dot, _agent, _status, _slots[0], _slots[1]]];
    row.spacing = 8;
    row.alignment = NSLayoutAttributeCenterY;
    row.translatesAutoresizingMaskIntoConstraints = NO;
    [surface addSubview:row];
    [NSLayoutConstraint activateConstraints:@[
        [row.leadingAnchor constraintEqualToAnchor:surface.leadingAnchor constant:13],
        [row.trailingAnchor constraintEqualToAnchor:surface.trailingAnchor constant:-10],
        [row.centerYAnchor constraintEqualToAnchor:surface.centerYAnchor]
    ]];
    NSNotificationCenter *events = NSWorkspace.sharedWorkspace.notificationCenter;
    [events addObserver:self selector:@selector(frontChanged:) name:NSWorkspaceDidActivateApplicationNotification object:nil];
    [events addObserver:self selector:@selector(frontChanged:) name:NSWorkspaceActiveSpaceDidChangeNotification object:nil];
    return self;
}

- (void)frontChanged:(NSNotification *)note { [self place]; }

- (BOOL)frontMatches:(CGRect)bounds {
    NSRunningApplication *front = NSWorkspace.sharedWorkspace.frontmostApplication;
#ifdef OB_SOURCE
    // Source Dev can also run against the installed Stable engine.
    BOOL dev = [self.rootPrefix hasSuffix:@"/open-browser-dev.app/Contents/Resources/app/.open-browser/engine/"];
#else
    BOOL dev = [NSBundle.mainBundle.bundleIdentifier isEqual:@"local.open-browser.desktop-dev"];
#endif
    NSString *engineID = dev ? @"local.open-browser-dev.chromium" : @"local.open-browser.chromium";
    if (![front.bundleIdentifier isEqual:engineID] || front.hidden) return NO;
    NSString *path = front.executableURL.URLByResolvingSymlinksInPath.path;
    NSString *suffix = dev ? @"/open-browser-dev.app/Contents/MacOS/open-browser" : @"/open-browser.app/Contents/MacOS/open-browser";
    return [path hasPrefix:self.rootPrefix] && [path hasSuffix:suffix] &&
           IsChildOfService(front.processIdentifier, self.servicePID) && FrontWindowMatches(front.processIdentifier, bounds);
}

- (void)hidePanels {
    for (OBPanel *window in self.controls) {
        if (window.parentWindow) [self.panel removeChildWindow:window];
        [window orderOut:nil];
    }
    [self.panel orderOut:nil];
}

- (void)layoutButtons {
    [self.panel.contentView layoutSubtreeIfNeeded];
    for (NSUInteger i = 0; i < self.controls.count; i++) {
        OBPanel *window = self.controls[i];
        NSView *slot = self.slots[i];
        NSRect rect = [slot convertRect:slot.bounds toView:nil];
        rect = NSIntersectionRect(rect, self.panel.contentView.bounds);
        if (NSIsEmptyRect(rect)) { [window orderOut:nil]; continue; }
        NSRect frame = [self.panel convertRectToScreen:rect];
        if (!NSEqualRects(frame, window.frame)) [window setFrame:frame display:YES];
        if (self.panel.visible && !window.parentWindow) [self.panel addChildWindow:window ordered:NSWindowAbove];
        if (self.panel.visible && !window.visible) [window orderFrontRegardless];
    }
}

- (void)place {
    if (!self.bar) return;
    CGRect bounds = CGRectMake([self.bar[@"left"] doubleValue], [self.bar[@"top"] doubleValue],
                               [self.bar[@"width"] doubleValue], [self.bar[@"height"] doubleValue]);
    CGFloat viewport = MIN([self.bar[@"viewportWidth"] doubleValue], bounds.size.width);
    if (![self frontMatches:bounds] || viewport < 150 || bounds.size.height < 120) { [self hidePanels]; return; }
    CGFloat textWidth = ceil(MIN(160, self.agent.intrinsicContentSize.width) + self.status.intrinsicContentSize.width +
                             self.button.intrinsicContentSize.width + self.delivery.intrinsicContentSize.width + 66);
    CGFloat width = MIN(viewport - 12, MAX(175, textWidth));
    NSScreen *primary = NSScreen.screens.firstObject;
    if (!primary) { [self hidePanels]; return; }
    NSRect frame = NSMakeRect(round(CGRectGetMaxX(bounds) - viewport/2 - width/2),
                              round(NSMaxY(primary.frame) - CGRectGetMaxY(bounds) + 16), width, 40);
    if (!NSEqualRects(self.panel.frame, frame)) [self.panel setFrame:frame display:YES];
    if (!self.panel.visible) [self.panel orderFrontRegardless];
    [self layoutButtons];
}

- (void)update:(NSDictionary *)bar {
    if (![bar isKindOfClass:NSDictionary.class] || !Text(bar[@"workspaceId"]).length ||
        !Text(bar[@"pageId"]).length || !Text(bar[@"controlGeneration"]).length ||
        ![@[@"human", @"agent", @"transferring"] containsObject:Text(bar[@"mode"])]) bar = nil;
    for (NSString *key in @[@"windowId", @"left", @"top", @"width", @"height", @"viewportWidth"]) {
        if (![bar[key] isKindOfClass:NSNumber.class] || !isfinite([bar[key] doubleValue])) { bar = nil; break; }
    }
    self.bar = bar;
    self.panel.title = OBLocalizedString(@"Open Browser control bar");
    self.delivery.title = OBLocalizedString(@"Finish");
    self.delivery.toolTip = OBLocalizedString(@"Finish this agent task and keep its open pages");
    if (!bar) {
        self.pending = nil;
        self.button.binding = nil;
        [self.timer invalidate]; self.timer = nil;
        [self hidePanels];
        return;
    }
    NSMutableDictionary *binding = [NSMutableDictionary dictionaryWithObject:@"desktop.bar.click" forKey:@"event"];
    for (NSString *key in @[@"workspaceId", @"pageId", @"windowId", @"controlGeneration", @"mode"]) binding[key] = bar[key];
    self.button.binding = binding;
    NSMutableDictionary *delivery = [binding mutableCopy];
    delivery[@"action"] = @"delivery";
    self.delivery.binding = delivery;
    if (![self.pending isEqual:binding]) self.pending = nil;
    BOOL human = [bar[@"mode"] isEqual:@"human"], transferring = [bar[@"mode"] isEqual:@"transferring"];
    NSDictionary *states = @{@"actionability":OBLocalizedString(@"Checking target"), @"dispatching":OBLocalizedString(@"Dispatching"), @"waiting":OBLocalizedString(@"Waiting for page"), @"verifying":OBLocalizedString(@"Checking result"), @"dispatched":OBLocalizedString(@"Dispatched"), @"running":OBLocalizedString(@"Running"), @"queued":OBLocalizedString(@"Queued"), @"idle":OBLocalizedString(@"Idle"), @"completed":OBLocalizedString(@"Completed"),
        @"needs_credential":OBLocalizedString(@"Waiting for credentials"), @"needs_human_verification":OBLocalizedString(@"Human verification required"), @"failed":OBLocalizedString(@"Failed"), @"cancelled":OBLocalizedString(@"Cancelled"), @"outcome_unknown":OBLocalizedString(@"Unverified")};
    self.agent.stringValue = Text(bar[@"agentName"]).length ? bar[@"agentName"] : @"Agent";
    self.agent.toolTip = self.agent.stringValue;
    self.status.stringValue = transferring ? OBLocalizedString(@"Transferring") : human ? OBLocalizedString(@"Human in control") : states[Text(bar[@"phase"])] ?: OBLocalizedString(@"Idle");
    self.button.bezelColor = !human && !transferring && [bar[@"inputBlocked"] boolValue] ? NSColor.systemOrangeColor : nil;
    self.button.title = human ? OBLocalizedString(@"Return to agent") : OBLocalizedString(@"Take over");
    self.delivery.enabled = !transferring;
    self.button.enabled = !transferring && !self.pending;
    for (NSUInteger i = 0; i < self.controls.count; i++) {
        OBBarButton *button = (OBBarButton *)self.controls[i].contentView;
        self.controls[i].ignoresMouseEvents = !button.enabled;
        [self.slots[i] invalidateIntrinsicContentSize];
    }
    NSColor *color = transferring ? NSColor.systemOrangeColor : human ? NSColor.systemGreenColor : NSColor.systemBlueColor;
    self.dot.layer.backgroundColor = color.CGColor;
    if (!self.timer) {
        __weak typeof(self) owner = self;
        self.timer = [NSTimer scheduledTimerWithTimeInterval:0.35 repeats:YES block:^(NSTimer *timer) { [owner place]; }];
    }
    [self place];
}

- (void)click:(OBBarButton *)button {
    [self place];
    NSDictionary *binding = button.pressedBinding ?: button.binding;
    if (!binding || !button.enabled || !self.panel.visible || ![binding isEqual:button.binding]) return;
    self.pending = binding;
    button.enabled = NO;
    button.window.ignoresMouseEvents = YES;
    self.send(binding);
    __weak typeof(self) owner = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 3*NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (owner.pending == binding) { owner.pending = nil; [owner update:owner.bar]; }
    });
}

- (void)stop {
    [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:self];
    [self update:nil];
}
@end
