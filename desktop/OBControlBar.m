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

// A borderless child window needs the entire bezel, including the part
// outside AppKit's alignment rectangle.
static NSSize ButtonSize(NSButton *button) {
    NSSize size = button.intrinsicContentSize;
    NSRect frame = [button frameForAlignmentRect:(NSRect){NSZeroPoint, size}];
    return NSMakeSize(ceil(MAX(frame.size.width, button.cell.cellSize.width)) + 8,
                      MAX(24, ceil(frame.size.height)));
}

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
static BOOL WindowListMatches(NSArray *windows, pid_t pid, CGRect expected) {
    for (NSDictionary *info in windows) {
        if ([info[(id)kCGWindowOwnerPID] intValue] != pid || [info[(id)kCGWindowLayer] integerValue] != 0) continue;
        CGRect bounds;
        if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)info[(id)kCGWindowBounds], &bounds)) continue;
        // Chromium places a short URL preview above the window on link hover.
        // Skip it, but never search behind another full browser window.
        if (bounds.size.height < 120) continue;
        return fabs(bounds.origin.x - expected.origin.x) <= 3 && fabs(bounds.origin.y - expected.origin.y) <= 3 &&
               fabs(bounds.size.width - expected.size.width) <= 3 && fabs(bounds.size.height - expected.size.height) <= 3;
    }
    return NO;
}

static BOOL FrontWindowMatches(pid_t pid, CGRect expected) {
    NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
    return WindowListMatches(windows, pid, expected);
}

static NSString *Text(id value) { return [value isKindOfClass:NSString.class] ? value : @""; }

@interface OBControlBar ()
@property(strong) OBPanel *panel;
@property(strong) NSArray<OBPanel *> *controls;
@property(strong) OBBarButton *toggle;
@property(copy) NSString *collapsedPage;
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

    _agent = [NSTextField labelWithString:@""];
    _agent.font = [NSFont systemFontOfSize:13 weight:NSFontWeightSemibold];
    _agent.lineBreakMode = NSLineBreakByTruncatingTail;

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
    _toggle = [OBBarButton buttonWithTitle:@"" target:self action:@selector(toggleBar:)];
    _toggle.bordered = NO;
    _toggle.imagePosition = NSImageOnly;
    _status.lineBreakMode = NSLineBreakByTruncatingTail;
    for (NSView *view in @[_dot, _agent, _status]) [surface addSubview:view];
    NSMutableArray *controls = [NSMutableArray array];
    for (OBBarButton *button in @[_button, _delivery, _toggle]) {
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
    NSNotificationCenter *events = NSWorkspace.sharedWorkspace.notificationCenter;
    [events addObserver:self selector:@selector(frontChanged:) name:NSWorkspaceDidActivateApplicationNotification object:nil];
    [events addObserver:self selector:@selector(frontChanged:) name:NSWorkspaceActiveSpaceDidChangeNotification object:nil];
    return self;
}

- (void)frontChanged:(NSNotification *)note { [self place]; }

- (BOOL)frontMatches:(CGRect)bounds {
    NSRunningApplication *front = NSWorkspace.sharedWorkspace.frontmostApplication;
#ifdef OB_SOURCE
    BOOL dev = [NSProcessInfo.processInfo.environment[@"OPEN_BROWSER_BUILD_PROFILE"] isEqual:@"dev"];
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

- (void)toggleBar:(id)sender {
    self.collapsedPage = self.collapsedPage ? nil : self.bar[@"pageId"];
    [self place];
}

- (void)positionButton:(OBBarButton *)button rect:(NSRect)rect {
    NSWindow *window = button.window;
    if (NSIsEmptyRect(rect)) {
        if (window.parentWindow) [self.panel removeChildWindow:window];
        [window orderOut:nil];
        return;
    }
    NSRect frame = [self.panel convertRectToScreen:rect];
    if (!NSEqualRects(frame, window.frame)) [window setFrame:frame display:YES];
}

// Reserve full-size actions first. Drop labels before wrapping the actions
// in very narrow windows. The passive space between buttons stays clickable.
- (void)layoutInBounds:(CGRect)bounds viewport:(CGFloat)viewport screenTop:(CGFloat)top {
    BOOL collapsed = [self.collapsedPage isEqual:self.bar[@"pageId"]];
    NSSize action = ButtonSize(self.button), finish = ButtonSize(self.delivery);
    CGFloat available = viewport - 12;
    CGFloat actions = action.width + finish.width + 8;
    CGFloat trailing = 40; // toggle and margins
    BOOL wrap = !collapsed && 6 + actions + trailing > available;
    CGFloat agent = MIN(160, ceil(self.agent.intrinsicContentSize.width));
    CGFloat status = ceil(self.status.intrinsicContentSize.width);
    CGFloat space = available - actions - trailing - 36;
    if (space < status + 32) status = 0;
    agent = MIN(agent, space - (status ? status + 8 : 0));
    BOOL labels = !collapsed && !wrap && agent >= 24;
    CGFloat start = labels ? 36 + agent + (status ? status + 8 : 0) : 6;
    CGFloat width = collapsed ? 36 : wrap ? MAX(action.width, finish.width + 32) + 12 : start + actions + trailing;
    CGFloat height = wrap ? 72 : 40;
    NSRect frame = NSMakeRect(round(CGRectGetMaxX(bounds) - viewport/2 - width/2),
                              round(top - CGRectGetMaxY(bounds) + 16), width, height);
    if (!NSEqualRects(self.panel.frame, frame)) [self.panel setFrame:frame display:YES];
    self.dot.hidden = self.agent.hidden = !labels;
    self.status.hidden = !labels || !status;
    if (labels) {
        self.dot.frame = NSMakeRect(10,16,8,8);
        self.agent.frame = NSMakeRect(24, floor((40-self.agent.intrinsicContentSize.height)/2), agent, self.agent.intrinsicContentSize.height);
        self.status.frame = NSMakeRect(32+agent, floor((40-self.status.intrinsicContentSize.height)/2), status, self.status.intrinsicContentSize.height);
    }
    NSString *label = collapsed ? OBLocalizedString(@"Expand control bar") : OBLocalizedString(@"Collapse control bar");
    if (![self.toggle.toolTip isEqual:label]) {
        self.toggle.toolTip = label;
        self.toggle.accessibilityLabel = label;
        self.toggle.image = [NSImage imageWithSystemSymbolName:collapsed ? @"chevron.up" : @"chevron.down" accessibilityDescription:label];
    }
    [self positionButton:self.button rect:collapsed ? NSZeroRect :
        NSMakeRect(start, floor((wrap ? 54 : 20) - action.height/2), action.width, action.height)];
    [self positionButton:self.delivery rect:collapsed ? NSZeroRect :
        NSMakeRect(wrap ? 6 : start + action.width + 8, floor((wrap ? 18 : 20) - finish.height/2), finish.width, finish.height)];
    [self positionButton:self.toggle rect:NSMakeRect(width-32, wrap ? 4 : 6, 28, 28)];
}

- (void)place {
    if (!self.bar) return;
    CGRect bounds = CGRectMake([self.bar[@"left"] doubleValue], [self.bar[@"top"] doubleValue],
                               [self.bar[@"width"] doubleValue], [self.bar[@"height"] doubleValue]);
    CGFloat viewport = MIN([self.bar[@"viewportWidth"] doubleValue], bounds.size.width);
    if (![self frontMatches:bounds] || viewport < 150 || bounds.size.height < 120) { [self hidePanels]; return; }
    NSScreen *primary = NSScreen.screens.firstObject;
    if (!primary) { [self hidePanels]; return; }
    [self layoutInBounds:bounds viewport:viewport screenTop:NSMaxY(primary.frame)];
    if (!self.panel.visible) [self.panel orderFrontRegardless];
    for (OBPanel *window in self.controls) {
        if (self.collapsedPage && window != self.toggle.window) continue;
        if (!window.parentWindow) [self.panel addChildWindow:window ordered:NSWindowAbove];
        if (!window.visible) [window orderFrontRegardless];
    }
}

- (void)update:(NSDictionary *)bar {
    if (![bar isKindOfClass:NSDictionary.class] || !Text(bar[@"workspaceId"]).length ||
        !Text(bar[@"pageId"]).length || !Text(bar[@"controlGeneration"]).length ||
        ![@[@"human", @"agent", @"transferring"] containsObject:Text(bar[@"mode"])]) bar = nil;
    for (NSString *key in @[@"windowId", @"left", @"top", @"width", @"height", @"viewportWidth"]) {
        if (![bar[key] isKindOfClass:NSNumber.class] || !isfinite([bar[key] doubleValue])) { bar = nil; break; }
    }
    if (bar && ![self.collapsedPage isEqual:bar[@"pageId"]]) self.collapsedPage = nil;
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
    self.button.title = human ? OBLocalizedString(@"Hand back to agent") : OBLocalizedString(@"Take over");
    self.delivery.enabled = !transferring;
    self.button.enabled = !transferring && !self.pending;
    for (OBBarButton *button in @[self.button, self.delivery]) button.window.ignoresMouseEvents = !button.enabled;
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
