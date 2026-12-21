// One shot, stdin to stdout. No file access to a user's originals.
// The caller can use the original when either framework is unavailable.
#import <Foundation/Foundation.h>
#import <CoreImage/CoreImage.h>
#import <Vision/Vision.h>
#import <ImageIO/ImageIO.h>
#import <CoreMedia/CoreMedia.h>
#if __has_include(<VideoToolbox/VTFrameProcessor_LowLatencySuperResolutionScaler.h>)
#import <VideoToolbox/VTFrameProcessor.h>
#import <VideoToolbox/VTFrameProcessor_LowLatencySuperResolutionScaler.h>

static CVPixelBufferRef buffer(NSDictionary *attrs) {
    CVPixelBufferRef pixels = NULL;
    CVPixelBufferCreate(NULL, [attrs[(__bridge NSString *)kCVPixelBufferWidthKey] unsignedIntegerValue],
        [attrs[(__bridge NSString *)kCVPixelBufferHeightKey] unsignedIntegerValue],
        [attrs[(__bridge NSString *)kCVPixelBufferPixelFormatTypeKey] unsignedIntValue],
        (__bridge CFDictionaryRef)attrs, &pixels);
    return pixels;
}

static CIImage *enlarge(CIImage *source, CIContext *context, CGColorSpaceRef space) API_AVAILABLE(macos(26.0)) {
    int w = (int)source.extent.size.width, h = (int)source.extent.size.height;
    int paddedW = (w+3)&~3, paddedH = (h+3)&~3;
    Class scaler = VTLowLatencySuperResolutionScalerConfiguration.class;
    if (![scaler isSupported]) return nil;
    NSArray<NSNumber *> *factors = [scaler supportedScaleFactorsForFrameWidth:paddedW frameHeight:paddedH];
    float scale = 1;
    for (NSNumber *factor in factors) {
        float value = factor.floatValue;
        if (value > scale && value <= 2 && paddedW*value <= 4096 && paddedH*value <= 4096) scale = value;
    }
    if (scale <= 1) return nil;
    VTLowLatencySuperResolutionScalerConfiguration *config =
        [[scaler alloc] initWithFrameWidth:paddedW frameHeight:paddedH scaleFactor:scale];
    CVPixelBufferRef input = buffer(config.sourcePixelBufferAttributes);
    CVPixelBufferRef output = buffer(config.destinationPixelBufferAttributes);
    VTFrameProcessor *engine = [VTFrameProcessor new];
    CIImage *result = nil;
    NSError *err = nil;
    if (input && output && [engine startSessionWithConfiguration:config error:&err]) {
        [context render:source.imageByClampingToExtent toCVPixelBuffer:input
                 bounds:CGRectMake(0,0,paddedW,paddedH) colorSpace:space];
        VTFrameProcessorFrame *src = [[VTFrameProcessorFrame alloc] initWithBuffer:input presentationTimeStamp:kCMTimeZero];
        VTFrameProcessorFrame *dst = [[VTFrameProcessorFrame alloc] initWithBuffer:output presentationTimeStamp:kCMTimeZero];
        if (src && dst) {
            VTLowLatencySuperResolutionScalerParameters *params =
                [[VTLowLatencySuperResolutionScalerParameters alloc] initWithSourceFrame:src destinationFrame:dst];
            if (params && [engine processWithParameters:params error:&err]) {
                result = [[CIImage imageWithCVPixelBuffer:output] imageByCroppingToRect:CGRectMake(0,0,w*scale,h*scale)];
            }
        }
        [engine endSession];
    }
    if (input) CVPixelBufferRelease(input);
    if (output) CVPixelBufferRelease(output);
    return result;
}
#endif

static CIImage *foreground(CGImageRef image) {
#if __MAC_OS_X_VERSION_MAX_ALLOWED >= 140000
    if (@available(macOS 14.0,*)) {
        VNImageRequestHandler *handler = [[VNImageRequestHandler alloc] initWithCGImage:image options:@{}];
        VNGenerateForegroundInstanceMaskRequest *request = [VNGenerateForegroundInstanceMaskRequest new];
        NSError *err = nil;
        if (![handler performRequests:@[request] error:&err]) return nil;
        VNInstanceMaskObservation *mask = request.results.firstObject;
        if (!mask.allInstances.count) return nil;
        CVPixelBufferRef masked = [mask generateMaskedImageOfInstances:mask.allInstances fromRequestHandler:handler
                                              croppedToInstancesExtent:NO error:&err];
        if (!masked) return nil;
        CIImage *result = [CIImage imageWithCVPixelBuffer:masked];
        CVPixelBufferRelease(masked);
        return result;
    }
#endif
    return nil;
}

// Decode and scale outside the long-lived service. The decoder's full-size
// working buffers go away with this process, even for images with wide gamut.
static int preview(CGImageSourceRef source, int width, int height) {
    if (CGImageSourceGetCount(source) != 1) return 6;
    NSDictionary *info = CFBridgingRelease(CGImageSourceCopyPropertiesAtIndex(source, 0, NULL));
    double w = [info[(id)kCGImagePropertyPixelWidth] doubleValue];
    double h = [info[(id)kCGImagePropertyPixelHeight] doubleValue];
    int orientation = [info[(id)kCGImagePropertyOrientation] intValue];
    if (w < 1 || h < 1 || w * h > 48000000) return 6;
    double scale = orientation >= 5 ? MAX(width/h, height/w) : MAX(width/w, height/h);
    if (scale >= 0.95 || scale <= 0) return 6;
    NSDictionary *options = @{(id)kCGImageSourceCreateThumbnailFromImageAlways:@YES,
                              (id)kCGImageSourceCreateThumbnailWithTransform:@YES,
                              (id)kCGImageSourceThumbnailMaxPixelSize:@(ceil(MAX(w,h) * scale))};
    CGImageRef image = CGImageSourceCreateThumbnailAtIndex(source, 0, (__bridge CFDictionaryRef)options);
    if (!image) return 3;
    NSMutableData *data = [NSMutableData data];
    CGImageDestinationRef target = CGImageDestinationCreateWithData(
        (__bridge CFMutableDataRef)data, CFSTR("public.png"), 1, NULL);
    if (target) CGImageDestinationAddImage(target, image, NULL);
    CGImageRelease(image);
    if (!target) return 5;
    BOOL done = CGImageDestinationFinalize(target);
    CFRelease(target);
    if (!done || !data.length) return 5;
    return fwrite(data.bytes, 1, data.length, stdout) == data.length ? 0 : 5;
}

int main(int argc, char **argv) {
    @autoreleasepool {
        BOOL thumbnail = argc == 4 && !strcmp(argv[1], "preview");
        if (argc != 3 && !thumbnail) return 1;
        NSData *bytes = [[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile];
        CGImageSourceRef source = CGImageSourceCreateWithData((__bridge CFDataRef)bytes, NULL);
        if (!source) return 2;
        if (thumbnail) {
            int status = preview(source, atoi(argv[2]), atoi(argv[3]));
            CFRelease(source);
            return status;
        }
        NSDictionary *options = @{(id)kCGImageSourceCreateThumbnailFromImageAlways:@YES,
                                  (id)kCGImageSourceCreateThumbnailWithTransform:@YES,
                                  (id)kCGImageSourceThumbnailMaxPixelSize:@4096};
        CGImageRef image = CGImageSourceCreateThumbnailAtIndex(source,0,(__bridge CFDictionaryRef)options);
        CFRelease(source);
        if (!image) return 3;
        CIContext *context = [CIContext contextWithOptions:@{kCIContextCacheIntermediates:@NO}];
        CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
        CIImage *original = [CIImage imageWithCGImage:image];
        CIImage *mask = atoi(argv[1]) ? foreground(image) : nil;
        CIImage *scaled = nil;
#if __has_include(<VideoToolbox/VTFrameProcessor_LowLatencySuperResolutionScaler.h>)
        if (atoi(argv[2])) {
            if (@available(macOS 26.0,*)) scaled = enlarge(original,context,space);
        }
#endif
        CGImageRelease(image);
        if (!mask && !scaled) {
            CGColorSpaceRelease(space);
            return 4;
        }
        CIImage *result = mask;
        if (scaled) {
            CGFloat factor = scaled.extent.size.width / original.extent.size.width;
            CIImage *alpha = [(mask ?: original) imageByApplyingTransform:CGAffineTransformMakeScale(factor,factor)];
            result = [scaled imageByApplyingFilter:@"CIBlendWithAlphaMask" withInputParameters:@{
                kCIInputBackgroundImageKey: [[CIImage imageWithColor:CIColor.clearColor] imageByCroppingToRect:scaled.extent],
                kCIInputMaskImageKey:alpha}];
        }
        NSData *png = [context PNGRepresentationOfImage:result format:kCIFormatRGBA8 colorSpace:space options:@{}];
        CGColorSpaceRelease(space);
        if (!png.length) return 5;
        putchar(mask ? '1' : '0');
        putchar(scaled ? '1' : '0');
        fwrite(png.bytes,1,png.length,stdout);
    }
    return 0;
}
