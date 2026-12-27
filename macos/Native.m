// Compiled into the app main process only. File URLs come from the private
// backend channel after Atlas has validated the selection and revisions.
#define ATLAS_EMBEDDED 1
#import "../atlas/share_picker.m"
#import <node_api.h>
#import "WorkspaceWindow.h"
#import "SitePin.h"
#import "Icon.m"

static SharePicker *activePicker;

static napi_value JSString(napi_env env, NSString *s) {
    napi_value value;
    napi_create_string_utf8(env, s.UTF8String, NAPI_AUTO_LENGTH, &value);
    return value;
}

static void deliver(napi_env env, napi_value callback, void *context, void *data) {
    NSString *result = (__bridge_transfer NSString *)data;
    if (!env || !callback) return;
    napi_value receiver, argument = JSString(env, result);
    napi_get_undefined(env, &receiver);
    napi_call_function(env, receiver, callback, 1, &argument, NULL);
}

static napi_value share(napi_env env, napi_callback_info info) {
    size_t count = 3, length = 0;
    napi_value args[3];
    napi_get_cb_info(env, info, &count, args, NULL, NULL);
    void *pointer = NULL;
    if (count != 3 || activePicker || !NSThread.isMainThread ||
        napi_get_buffer_info(env, args[0], &pointer, &length) != napi_ok || length != sizeof(NSView *)) {
        napi_throw_error(env, NULL, "No available sharing window");
        return NULL;
    }
    NSView *view = (__bridge NSView *)*(void **)pointer;
    if (!view.window || napi_get_value_string_utf8(env, args[1], NULL, 0, &length) != napi_ok) {
        napi_throw_error(env, NULL, "Invalid sharing request");
        return NULL;
    }
    NSMutableData *json = [NSMutableData dataWithLength:length+1];
    napi_get_value_string_utf8(env, args[1], json.mutableBytes, length+1, NULL);
    json.length = length;
    NSDictionary *request = [NSJSONSerialization JSONObjectWithData:json options:0 error:NULL];
    NSMutableArray *urls = [NSMutableArray new];
    for (NSString *path in request[@"paths"]) {
        if (!path.isAbsolutePath || ![NSFileManager.defaultManager fileExistsAtPath:path]) {
            napi_throw_error(env, NULL, "Unavailable file");
            return NULL;
        }
        [urls addObject:[NSURL fileURLWithPath:path]];
    }
    napi_threadsafe_function done;
    if (!urls.count || napi_create_threadsafe_function(env, args[2], NULL, JSString(env, @"AtlasShare"),
          0, 1, NULL, NULL, NULL, deliver, &done) != napi_ok) {
        napi_throw_error(env, NULL, "Sharing could not start");
        return NULL;
    }
    SharePicker *picker = [SharePicker new];
    activePicker = picker;
    picker.host = view;
    picker.files = urls;
    picker.staged = [request[@"temporary"] boolValue];
    picker.chinese = [request[@"language"] isEqualToString:@"zh"];
    __weak SharePicker *weak = picker;
    picker.completion = ^(int code, NSString *watch, NSInteger owner) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (!activePicker || activePicker != weak) return;
            NSData *encoded = [NSJSONSerialization dataWithJSONObject:@{
                @"code": @(code), @"watch": watch ?: @"", @"owner": @(owner)
            } options:0 error:NULL];
            NSString *value = [[NSString alloc] initWithData:encoded encoding:NSUTF8StringEncoding];
            activePicker.picker.delegate = nil;
            activePicker.completion = nil;
            activePicker = nil;
            void *data = (__bridge_retained void *)value;
            if (napi_call_threadsafe_function(done, data, napi_tsfn_nonblocking) != napi_ok) CFRelease(data);
            napi_release_threadsafe_function(done, napi_tsfn_release);
        });
    };
    [picker applicationDidFinishLaunching:[NSNotification notificationWithName:NSApplicationDidFinishLaunchingNotification object:NSApp]];
    napi_value result;
    napi_get_undefined(env, &result);
    return result;
}

static napi_value fonts(napi_env env, napi_callback_info info) {
    NSArray *names = NSFontManager.sharedFontManager.availableFontFamilies;
    napi_value array;
    napi_create_array_with_length(env, names.count, &array);
    for (NSUInteger i=0; i<names.count; i++)
        napi_set_element(env, array, (uint32_t)i, JSString(env, names[i]));
    return array;
}

// Main-process only. No renderer IPC or permission to monitor other windows.
static NSWindow *AtlasWindowHandle(napi_env env, napi_value value) {
    void *pointer = NULL;
    size_t length = 0;
    bool buffer = false;
    if (napi_is_buffer(env, value, &buffer) != napi_ok || !buffer ||
        napi_get_buffer_info(env, value, &pointer, &length) != napi_ok || length != sizeof(NSView *)) return nil;
    return ((__bridge NSView *)*(void **)pointer).window;
}

static napi_value sitePin(napi_env env, napi_callback_info info) {
    size_t count = 3;
    napi_value args[3], result;
    napi_get_cb_info(env, info, &count, args, NULL, NULL);
    NSWindow *window = count && NSThread.isMainThread ? AtlasWindowHandle(env, args[0]) : nil;
    bool chinese = false;
    if (!window || count < 2 || napi_get_value_bool(env, args[1], &chinese) != napi_ok) {
        napi_throw_error(env, NULL, "Invalid website window or language");
        return NULL;
    }
    AtlasSitePin *pin = AtlasInstallSitePin(window, chinese);
    if (count > 2 && !pin.onPress) {
        // Hand the click back to Electron's main loop. Updating NSWindow.level
        // alone leaves BrowserWindow's always-on-top state out of sync.
        napi_threadsafe_function click;
        if (napi_create_threadsafe_function(env, args[2], NULL, JSString(env, @"AtlasSitePin"),
                0, 1, NULL, NULL, NULL, deliver, &click) != napi_ok) {
            napi_throw_error(env, NULL, "Could not attach website pin");
            return NULL;
        }
        napi_unref_threadsafe_function(env, click);
        pin.onPress = ^(BOOL reload) {
            void *action = (__bridge_retained void *)(reload ? @"reload" : @"pin");
            if (napi_call_threadsafe_function(click, action, napi_tsfn_nonblocking) != napi_ok)
                CFRelease(action);
        };
        pin.onClose = ^{ napi_release_threadsafe_function(click, napi_tsfn_release); };
    }
    napi_get_undefined(env, &result);
    return result;
}

static napi_value siteHint(napi_env env, napi_callback_info info) {
    size_t count = 2;
    napi_value args[2], result;
    napi_get_cb_info(env, info, &count, args, NULL, NULL);
    NSWindow *window = count && NSThread.isMainThread ? AtlasWindowHandle(env, args[0]) : nil;
    char text[512];
    if (window && count == 2 && napi_get_value_string_utf8(env, args[1], text, sizeof(text), NULL) == napi_ok) {
        for (NSTitlebarAccessoryViewController *item in window.titlebarAccessoryViewControllers)
            if ([item isKindOfClass:AtlasSitePin.class])
                [(AtlasSitePin *)item showHint:[NSString stringWithUTF8String:text]];
    }
    napi_get_undefined(env, &result);
    return result;
}

static napi_value setupWindow(napi_env env, napi_callback_info info) {
    size_t count = 3;
    napi_value args[3], result;
    napi_get_cb_info(env, info, &count, args, NULL, NULL);
    NSWindow *window = count && NSThread.isMainThread ? AtlasWindowHandle(env, args[0]) : nil;
    if (!window) {
        napi_throw_error(env, NULL, "Invalid workspace window");
        return NULL;
    }
    static char key;
    AtlasWorkspaceWindow *owner = objc_getAssociatedObject(window, &key);
    if (!owner) {
        if (count > 2) AtlasPlaceSiteWindow(window, AtlasWindowHandle(env,args[2]));
        owner = [[AtlasWorkspaceWindow alloc] initWithWindow:window];
        objc_setAssociatedObject(window, &key, owner, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    }
    bool toggle = false;
    if (count > 1 && napi_get_value_bool(env, args[1], &toggle) == napi_ok && toggle)
        [owner fillScreen:owner.presentedScreen toggle:YES];
    napi_get_undefined(env, &result);
    return result;
}

static napi_value init(napi_env env, napi_value exports) {
    napi_property_descriptor api[] = {
        {"setAppIcon", NULL, AtlasSetIcon, NULL, NULL, NULL, napi_default, NULL},
        {"setupWindow", NULL, setupWindow, NULL, NULL, NULL, napi_default, NULL},
        {"sitePin", NULL, sitePin, NULL, NULL, NULL, napi_default, NULL},
        {"siteHint", NULL, siteHint, NULL, NULL, NULL, napi_default, NULL},
        {"share", NULL, share, NULL, NULL, NULL, napi_default, NULL},
        {"fonts", NULL, fonts, NULL, NULL, NULL, napi_default, NULL}
    };
    napi_define_properties(env, exports, sizeof(api)/sizeof(api[0]), api);
    return exports;
}
NAPI_MODULE(atlas_mac, init)
