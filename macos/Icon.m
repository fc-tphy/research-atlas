#import <AppKit/AppKit.h>
#import <node_api.h>

// Only the two signed bundle resources may become the running app's Dock icon.
static napi_value AtlasSetIcon(napi_env env, napi_callback_info info) {
    size_t count = 1;
    napi_value argument, result;
    bool night = false;
    if (napi_get_cb_info(env, info, &count, &argument, NULL, NULL) != napi_ok ||
        count != 1 || napi_get_value_bool(env, argument, &night) != napi_ok ||
        !NSThread.isMainThread || !NSApp) {
        napi_throw_error(env, NULL, "Invalid application icon request");
        return NULL;
    }
    static NSImage *icons[2];
    if (!icons[night]) {
        NSString *name = night ? @"AtlasNight" : @"Atlas";
        NSURL *url = [NSBundle.mainBundle URLForResource:name withExtension:@"icns"];
        NSImage *image = url ? [[NSImage alloc] initWithContentsOfURL:url] : nil;
        if (!image.isValid) {
            napi_throw_error(env, NULL, "Application icon unavailable");
            return NULL;
        }
        icons[night] = image;
    }
    NSApp.applicationIconImage = icons[night];
    napi_get_boolean(env, NSApp.applicationIconImage.isValid, &result);
    return result;
}
