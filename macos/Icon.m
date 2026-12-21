// The compass mark is drawn at each macOS icon size.
#import <AppKit/AppKit.h>
static NSColor *rgb(int c) {
    return [NSColor colorWithSRGBRed:(c>>16)/255. green:((c>>8)&255)/255. blue:(c&255)/255. alpha:1];
}
static void triangle(NSPoint a, NSPoint b, NSPoint c, int color) {
    NSBezierPath *p = [NSBezierPath bezierPath];
    [p moveToPoint:a]; [p lineToPoint:b]; [p lineToPoint:c]; [p closePath];
    [rgb(color) setFill]; [p fill];
}
int main(int argc, const char **argv) {
    @autoreleasepool {
        for (int d = 16; d <= 512; d*=2) {
            if (d == 64) continue;
            for (int r=1;r<=2;r++) {
                int n=d*r;
                NSBitmapImageRep *bitmap=[[NSBitmapImageRep alloc] initWithBitmapDataPlanes:NULL
                    pixelsWide:n pixelsHigh:n bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO
                    colorSpaceName:NSCalibratedRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
                [NSGraphicsContext saveGraphicsState];
                NSGraphicsContext.currentContext=[NSGraphicsContext graphicsContextWithBitmapImageRep:bitmap];
                NSAffineTransform *scale=[NSAffineTransform transform]; [scale scaleBy:n/1024.]; [scale concat];
                NSBezierPath *tile=[NSBezierPath bezierPathWithRoundedRect:NSMakeRect(100,100,824,824) xRadius:184 yRadius:184];
                NSGradient *g=[[NSGradient alloc] initWithStartingColor:rgb(0x142947) endingColor:rgb(0x316B83)];
                [g drawInBezierPath:tile angle:62];
                [rgb(0xDCF6FC) setStroke];
                NSBezierPath *circle=[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(216,216,592,592)];
                circle.lineWidth=43; [circle stroke];
                NSAffineTransform *turn=[NSAffineTransform transform]; [turn translateXBy:512 yBy:512]; [turn rotateByDegrees:-35]; [turn concat];
                NSPoint l=NSMakePoint(-110,0), b=NSMakePoint(0,-258), h=NSMakePoint(110,0), t=NSMakePoint(0,258), c=NSZeroPoint;
                triangle(l,c,t,0xffffff); triangle(c,h,t,0xb6eaff); triangle(l,c,b,0x57B9B6); triangle(c,h,b,0x7DE7D3);
                [rgb(0x173555) setFill]; [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(-47,-47,94,94)] fill];
                [NSGraphicsContext restoreGraphicsState];
                NSString *filename=[NSString stringWithFormat:@"%s/icon_%dx%d%@.png",argv[1],d,d,r==1?@"":@"@2x"];
                [[bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}] writeToFile:filename atomically:YES];
            }
        }
    }
}
