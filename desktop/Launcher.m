#import "OBLocalization.h"
#import <AppKit/AppKit.h>
#import <signal.h>
#import "OBControlBar.h"

// Chromium owns the window, menus and web input. The bundle launcher owns
// the local service lifetime and forwards Dock reopen events to its window.
@interface Launcher : NSObject <NSApplicationDelegate>
@property(strong) NSTask *service;
@property(strong) OBControlBar *bar;
@property(strong) NSFileHandle *input;
@property(strong) dispatch_queue_t writer;
@property BOOL ready;
@property BOOL pendingReopen;
@property BOOL quitting;
@property BOOL background;
@end

@implementation Launcher
- (void)applicationDidFinishLaunching:(NSNotification *)note {
#ifdef OB_SOURCE
    NSURL *app = [NSURL fileURLWithPath:NSFileManager.defaultManager.currentDirectoryPath isDirectory:YES];
    NSURL *node = [NSURL fileURLWithPath:NSProcessInfo.processInfo.arguments[1]];
    NSArray<NSString *> *args = NSProcessInfo.processInfo.arguments;
    // Older standalone source launchers only pass the Node executable.
    NSURL *engine = [NSURL fileURLWithPath:args.count > 2 ? args[2] : @"/Applications/open-browser.app/Contents/Resources/app/.open-browser/engine"];
    NSString *language = NSLocale.preferredLanguages.firstObject;
#else
    NSURL *resources = NSBundle.mainBundle.resourceURL;
    NSURL *app = [resources URLByAppendingPathComponent:@"app"];
    NSURL *node = [resources URLByAppendingPathComponent:@"node/bin/node"];
    NSURL *engine = [app URLByAppendingPathComponent:@".open-browser/engine"];
    NSString *language = NSBundle.mainBundle.preferredLocalizations.firstObject;
#endif
    self.service = [NSTask new];
    self.service.currentDirectoryURL = app;
    NSMutableDictionary *environment = [NSProcessInfo.processInfo.environment mutableCopy];
    environment[@"OPEN_BROWSER_SYSTEM_LOCALE"] = language ?: @"en";
    self.service.executableURL = node;
    __weak Launcher *owner = self;
    BOOL dev = [NSBundle.mainBundle.bundleIdentifier isEqual:@"local.open-browser.desktop-dev"];
    BOOL manual = (dev || [NSBundle.mainBundle.bundleIdentifier isEqual:@"local.open-browser.desktop"]) &&
        ([NSProcessInfo.processInfo.arguments containsObject:@"--manual"] ||
         (dev && (NSEvent.modifierFlags & NSEventModifierFlagOption)));
    if (manual) {
        // This launcher exits after handing an ordinary window to Chromium.
        // Never start the agent service or control bar for this profile.
        environment[@"OPEN_BROWSER_BUILD_PROFILE"] = dev ? @"dev" : @"stable";
        self.service.environment = environment;
        self.service.arguments = @[[app URLByAppendingPathComponent:@"manual-browser.mjs"].path, @"--manual"];
        self.service.terminationHandler = ^(NSTask *task) {
            dispatch_async(dispatch_get_main_queue(), ^{
                if (owner.quitting) { [NSApp replyToApplicationShouldTerminate:YES]; return; }
                if (task.terminationStatus != 0)
                    [owner showError:OBLocalizedString(@"Could not start the manual browser.")];
                [NSApp terminate:nil];
            });
        };
        NSError *error = nil;
        if (![self.service launchAndReturnError:&error]) {
            [self showError:error.localizedDescription];
            [NSApp terminate:nil];
        }
        return;
    }
    self.background = [environment[@"OPEN_BROWSER_BACKGROUND_START"] isEqualToString:@"1"];
    environment[@"OPEN_BROWSER_NATIVE_CDP"] = @"1";
    environment[@"OPEN_BROWSER_NATIVE_LIFECYCLE"] = @"1";
    self.service.environment = environment;
    self.service.arguments = @[[app URLByAppendingPathComponent:@"service.mjs"].path, @"--chromium", @"--desktop-bar"];
    NSPipe *output = [NSPipe pipe];
    self.service.standardOutput = output;
    NSPipe *input = [NSPipe pipe];
    self.service.standardInput = input;
    self.input = input.fileHandleForWriting;
    self.writer = dispatch_queue_create("open-browser.desktop.bar.write", DISPATCH_QUEUE_SERIAL);
    signal(SIGPIPE, SIG_IGN);
    self.service.terminationHandler = ^(NSTask *task) {
        dispatch_async(dispatch_get_main_queue(), ^{
            [owner.bar stop];
            owner.ready = NO;
            if (owner.quitting) { [NSApp replyToApplicationShouldTerminate:YES]; return; }
            if (task.terminationStatus != 0 && owner.background) exit(EXIT_FAILURE);
            if (task.terminationStatus != 0) [owner showError:OBLocalizedString(@"The local browser service exited. Check whether a service started from source is already running.")];
            [NSApp terminate:nil];
        });
    };
    NSError *error = nil;
    if (![self.service launchAndReturnError:&error]) {
        if (self.background) { NSLog(@"%@", error.localizedDescription); exit(EXIT_FAILURE); }
        [self showError:error.localizedDescription]; [NSApp terminate:nil]; return;
    }
    self.bar = [[OBControlBar alloc] initWithEngineRoot:engine
        servicePID:self.service.processIdentifier send:^(NSDictionary *event) { [owner sendEvent:event]; }];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        [owner readEvents:output.fileHandleForReading];
    });
}

- (void)sendEvent:(NSDictionary *)event {
    if (!self.ready || self.quitting || !self.service.running) return;
    NSMutableData *line = [[NSJSONSerialization dataWithJSONObject:event options:0 error:NULL] mutableCopy];
    if (!line) return;
    [line appendBytes:"\n" length:1];
    dispatch_async(self.writer, ^{ [self.input writeData:line error:NULL]; });
}

- (void)readEvents:(NSFileHandle *)handle {
    NSMutableData *line = [NSMutableData data];
    BOOL skip = NO;
    for (;;) @autoreleasepool {
        NSData *chunk = handle.availableData;
        if (!chunk.length) return;
        const uint8_t *start = chunk.bytes, *end = start + chunk.length;
        while (start < end) {
            const uint8_t *newline = memchr(start, '\n', end - start);
            NSUInteger count = (newline ?: end) - start;
            if (!skip && line.length + count <= 65536) [line appendBytes:start length:count];
            else skip = YES;
            if (!newline) break;
            if (!skip) {
                id message = [NSJSONSerialization JSONObjectWithData:line options:0 error:NULL];
                BOOL ready = [line isEqualToData:[@"open-browser ready" dataUsingEncoding:NSUTF8StringEncoding]];
                dispatch_async(dispatch_get_main_queue(), ^{
                    if (!self.service.running || self.quitting) return;
                    NSDictionary *event = [message isKindOfClass:NSDictionary.class] ? message : nil;
                    if (ready || [event[@"ready"] isEqual:@YES]) {
                        self.ready = YES;
                        if (self.pendingReopen) {
                            self.pendingReopen = NO;
                            [self sendEvent:@{@"event":@"desktop.open"}];
                        }
                    }
                    if ([event[@"event"] isEqual:@"desktop.open.failed"])
                        [self showError:OBLocalizedString(@"Could not open the browser window.")];
                    if ([event[@"event"] isEqual:@"desktop.bar"]) {
                        NSString *language = [event[@"locale"] isEqual:@"zh-CN"] ? @"zh-Hans" : @"en";
                        [NSUserDefaults.standardUserDefaults registerDefaults:@{@"OpenBrowserServiceLanguage":language}];
                        [self.bar update:event[@"bar"]];
                    }
                });
            }
            [line setLength:0]; skip = NO;
            start = newline + 1;
        }
    }
}
- (void)showError:(NSString *)message {
    NSAlert *alert = [NSAlert new];
    alert.messageText = @"open-browser";
    alert.informativeText = message;
    [NSApp activateIgnoringOtherApps:YES];
    [alert runModal];
}
- (BOOL)applicationShouldHandleReopen:(NSApplication *)app hasVisibleWindows:(BOOL)flag {
    if (self.ready) [self sendEvent:@{@"event":@"desktop.open"}];
    else self.pendingReopen = YES;
    return YES;
}
- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)app {
    if (!self.service.running) return NSTerminateNow;
    self.quitting = YES;
    [self.bar stop];
    [self.service terminate];
    return NSTerminateLater;
}
@end

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        NSApplication *app = [NSApplication sharedApplication];
        [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
        __attribute__((objc_precise_lifetime)) Launcher *delegate = [Launcher new];
        app.delegate = delegate;
        [app run];
    }
    return 0;
}
