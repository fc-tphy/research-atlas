// The chooser only receives Atlas-validated file URLs. No target app is accepted from the web UI.
#import <AppKit/AppKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import <poll.h>
#import <signal.h>
#import <unistd.h>

enum { Shared = 0, Cancelled = 2, Unavailable = 3, Failed = 4, Retained = 5, OpenFailed = 6, CopyFailed = 7 };

// Publish each file as a file, never as plain text or a generic web link.
// Consumers can read it repeatedly without loading entire PDFs into the pasteboard.
static BOOL WriteFiles(NSPasteboard *board, NSArray<NSURL *> *files) {
    NSMutableArray *items = [NSMutableArray arrayWithCapacity:files.count];
    for (NSURL *url in files) {
        if (!url.isFileURL || ![url checkResourceIsReachableAndReturnError:nil]) return NO;
        NSPasteboardItem *item = [NSPasteboardItem new];
        if (![item setString:url.absoluteString forType:NSPasteboardTypeFileURL]) return NO;
        [items addObject:item];
    }
    if (!items.count) return NO;
    [board clearContents];
    return [board writeObjects:items];
}

// Only a generation number or application PID crosses into this lightweight
// watcher. It never reads clipboard contents and never receives file paths.
// The inherited pipe holds the Python cleanup scope, not the HTTP request.
static int Watch(BOOL clipboard, NSInteger owner) {
    struct pollfd pipe = { STDOUT_FILENO, 0, 0 };
    for (;;) {
        @autoreleasepool {
            if (clipboard) {
                if (NSPasteboard.generalPasteboard.changeCount != owner) return 0;
            } else if (owner <= 0 || (kill((pid_t)owner, 0) < 0 && errno == ESRCH)) {
                return 0;
            }
        }
        int ready = poll(&pipe, 1, clipboard ? 1000 : 3000);
        if (ready > 0 || (ready < 0 && errno != EINTR)) return 0;
    }
}

static void KeepUntil(NSString *kind, NSInteger owner) {
    if (!getenv("ATLAS_STAGED_SHARE")) exit(Shared);
    NSTask *observer = [NSTask new];
    observer.executableURL = NSBundle.mainBundle.executableURL;
    observer.arguments = @[kind, @(owner).stringValue];
    observer.standardInput = NSFileHandle.fileHandleWithNullDevice;
    observer.standardOutput = NSFileHandle.fileHandleWithStandardOutput;
    observer.standardError = NSFileHandle.fileHandleWithNullDevice;
    if (![observer launchAndReturnError:nil]) exit(Failed);
    exit(Retained);
}

static BOOL SystemCopy(NSSharingService *service) {
    NSArray *names = @[@"Copy", @"拷贝", @"复制", @"拷貝", @"複製"];
    return [names containsObject:service.title] || [names containsObject:service.menuItemTitle];
}

@interface SharePicker : NSObject <NSApplicationDelegate, NSSharingServicePickerDelegate,
                                  NSSharingServiceDelegate>
@property(strong) NSPanel *anchor;
@property(strong) NSSharingServicePicker *picker;
@property(strong) NSSharingService *service;
@property(strong) NSSharingService *fileCopy;
@property(strong) NSSharingService *openIn;
@property(strong) NSArray<NSURL *> *files;
@property BOOL chinese;
@property BOOL handling;
@property BOOL staged;
@property(weak) NSView *host;
@property(copy) void (^completion)(int, NSString *, NSInteger);
@end

@implementation SharePicker

- (void)finish:(int)code {
    if (self.completion) self.completion(code, nil, 0);
#ifndef ATLAS_EMBEDDED
    else exit(code);
#endif
}

- (void)retainFor:(NSString *)kind owner:(NSInteger)owner {
    if (!self.staged) return [self finish:Shared];
    if (self.completion) self.completion(Retained, kind, owner);
#ifndef ATLAS_EMBEDDED
    else KeepUntil(kind, owner);
#endif
}

- (void)copyPickedFiles {
    self.handling = YES;
    NSPasteboard *board = NSPasteboard.generalPasteboard;
    if (!WriteFiles(board, self.files)) return [self finish:CopyFailed];
    [self retainFor:@"--clipboard" owner:board.changeCount];
}

- (void)chooseApp {
    self.handling = YES;
    dispatch_async(dispatch_get_main_queue(), ^{
        [NSApp activateIgnoringOtherApps:YES];
        NSOpenPanel *panel = [NSOpenPanel openPanel];
        panel.title = self.chinese ? @"用其他应用打开" : @"Open With";
        panel.prompt = self.chinese ? @"打开" : @"Open";
        if (self.staged) {
            panel.message = self.chinese ? @"馆藏原件会以临时副本打开。要保留修改，请另存为新文件。" :
                @"Library originals open as temporary copies. Use Save As to keep changes.";
        } else {
            panel.message = self.chinese ? @"选择一个可以打开所选文件的应用。" :
                @"Choose an application that can open the selected files.";
        }
        panel.directoryURL = [NSURL fileURLWithPath:@"/Applications" isDirectory:YES];
        panel.allowedContentTypes = @[UTTypeApplicationBundle];
        panel.canChooseDirectories = NO;
        panel.canChooseFiles = YES;
        panel.canCreateDirectories = NO;
        panel.allowsMultipleSelection = NO;
        [panel beginWithCompletionHandler:^(NSModalResponse response) {
            if (response != NSModalResponseOK) return [self finish:Cancelled];
            NSURL *app = panel.URL;
            if (!app.isFileURL || ![app.pathExtension.lowercaseString isEqualToString:@"app"])
                return [self finish:OpenFailed];
            [NSWorkspace.sharedWorkspace openURLs:self.files withApplicationAtURL:app
                                   configuration:NSWorkspaceOpenConfiguration.configuration
                               completionHandler:^(NSRunningApplication *running, NSError *error) {
                if (error || running.processIdentifier <= 0) return [self finish:OpenFailed];
                [self retainFor:@"--application" owner:running.processIdentifier];
            }];
        }];
    });
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    [NSApp activateIgnoringOtherApps:YES];
    dispatch_async(dispatch_get_main_queue(), ^{
        NSPoint cursor = NSEvent.mouseLocation;
        NSView *view = self.host;
        NSRect target;
        if (view && view.window) {
            NSPoint point = [view convertPoint:view.window.mouseLocationOutsideOfEventStream fromView:nil];
            target = NSMakeRect(MAX(0, MIN(point.x, NSWidth(view.bounds) - 2)),
                                MAX(0, MIN(point.y, NSHeight(view.bounds) - 2)), 2, 2);
        } else {
            self.anchor = [[NSPanel alloc] initWithContentRect:NSMakeRect(cursor.x, cursor.y, 2, 2)
                styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
            self.anchor.opaque = NO;
            self.anchor.hasShadow = NO;
            self.anchor.backgroundColor = NSColor.clearColor;
            self.anchor.collectionBehavior = NSWindowCollectionBehaviorMoveToActiveSpace |
                                             NSWindowCollectionBehaviorFullScreenAuxiliary;
            [self.anchor orderFrontRegardless];
            view = self.anchor.contentView;
            target = view.bounds;
        }
        __weak SharePicker *weakSelf = self;
        NSString *label = self.chinese ? @"复制文件" : (self.files.count > 1 ? @"Copy Files" : @"Copy File");
        self.fileCopy = [[NSSharingService alloc] initWithTitle:label
            image:[NSImage imageWithSystemSymbolName:@"doc.on.doc" accessibilityDescription:label]
            alternateImage:nil handler:^{ [weakSelf copyPickedFiles]; }];
        label = self.chinese ? @"用其他应用打开…" : @"Open With…";
        self.openIn = [[NSSharingService alloc] initWithTitle:label
            image:[NSImage imageWithSystemSymbolName:@"arrow.up.forward.app" accessibilityDescription:label]
            alternateImage:nil handler:^{ [weakSelf chooseApp]; }];
        self.picker = [[NSSharingServicePicker alloc] initWithItems:self.files];
        self.picker.delegate = self;
        [self.picker showRelativeToRect:target
                                 ofView:view preferredEdge:NSMinYEdge];
    });
}

- (NSArray<NSSharingService *> *)sharingServicePicker:(NSSharingServicePicker *)picker
                              sharingServicesForItems:(NSArray *)items
                              proposedSharingServices:(NSArray<NSSharingService *> *)services {
    NSMutableArray *result = [NSMutableArray arrayWithObjects:self.fileCopy, self.openIn, nil];
    for (NSSharingService *service in services) {
        if (![result containsObject:service] && !SystemCopy(service)) [result addObject:service];
    }
    return result;
}

- (id<NSSharingServiceDelegate>)sharingServicePicker:(NSSharingServicePicker *)picker
                          delegateForSharingService:(NSSharingService *)service {
    return self;
}

- (void)sharingServicePicker:(NSSharingServicePicker *)picker
     didChooseSharingService:(NSSharingService *)service {
    if (self.handling) return;
    if (!service) return [self finish:Cancelled];
    self.service = service;
    if (SystemCopy(service)) [self copyPickedFiles];
    self.handling = service == self.fileCopy || service == self.openIn;
}

- (void)sharingService:(NSSharingService *)service didShareItems:(NSArray *)items {
    if (!self.handling) [self finish:Shared];
}

- (void)sharingService:(NSSharingService *)service didFailToShareItems:(NSArray *)items
                 error:(NSError *)error {
    [self finish:[error.domain isEqualToString:NSCocoaErrorDomain] && error.code == NSUserCancelledError
         ? Cancelled : Failed];
}
@end

#ifndef ATLAS_EMBEDDED
int main(int argc, const char **argv) {
    @autoreleasepool {
        if (argc == 3 && (!strcmp(argv[1], "--clipboard") || !strcmp(argv[1], "--application")))
            return Watch(!strcmp(argv[1], "--clipboard"), atoll(argv[2]));
        if (argc != 1) return Failed;
        NSData *data = [NSFileHandle.fileHandleWithStandardInput readDataToEndOfFile];
        NSArray *paths = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
        if (![paths isKindOfClass:NSArray.class] || !paths.count) return Unavailable;
        NSMutableArray<NSURL *> *files = [NSMutableArray arrayWithCapacity:paths.count];
        for (NSString *path in paths) {
            if (![path isKindOfClass:NSString.class] || !path.isAbsolutePath) return Failed;
            [files addObject:[NSURL fileURLWithPath:path]];
        }
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        __attribute__((objc_precise_lifetime)) SharePicker *delegate = [SharePicker new];
        delegate.files = files;
        delegate.staged = getenv("ATLAS_STAGED_SHARE") != NULL;
        delegate.chinese = [NSProcessInfo.processInfo.environment[@"ATLAS_SHARE_LANGUAGE"] isEqualToString:@"zh"];
        NSApp.delegate = delegate;
        [NSApp run];
        return Cancelled;
    }
}

#endif
