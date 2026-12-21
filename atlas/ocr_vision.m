#import <AppKit/AppKit.h>
#import <Vision/Vision.h>
#import <PDFKit/PDFKit.h>
int main(int argc,const char **argv) {
 @autoreleasepool {
  if(argc!=3)return 2;
  NSImage *image;
  if (strcmp(argv[1], "-") == 0) {
    image = [[NSImage alloc] initWithData:[[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile]];
  } else {
  NSURL *url=[NSURL fileURLWithPath:[NSString stringWithUTF8String:argv[1]]];
  PDFDocument *doc=[[PDFDocument alloc] initWithURL:url];
  PDFPage *page=[doc pageAtIndex:(NSUInteger)strtoul(argv[2],NULL,10)]; if(!page)return 3;
  image=[page thumbnailOfSize:NSMakeSize(1500,1900) forBox:kPDFDisplayBoxCropBox];
  }
  CGImageRef pix=[image CGImageForProposedRect:NULL context:nil hints:nil];if(!pix)return 4;
  VNRecognizeTextRequest *request=[[VNRecognizeTextRequest alloc] init];
  request.recognitionLevel=VNRequestTextRecognitionLevelAccurate;
  request.recognitionLanguages=@[@"en-US",@"zh-Hans"];
  VNImageRequestHandler *handler=[[VNImageRequestHandler alloc] initWithCGImage:pix options:@{}];
  NSError *error=nil;if(![handler performRequests:@[request] error:&error])return 5;
  NSMutableArray *lines=[NSMutableArray array];for(VNRecognizedTextObservation *obs in request.results){
    VNRecognizedText *s=[obs topCandidates:1].firstObject;
    if(s) {
      CGRect b=obs.boundingBox;
      [lines addObject:@{@"text":s.string, @"box":@[@(CGRectGetMinX(b)),@(1-CGRectGetMaxY(b)),
                                                  @(CGRectGetMaxX(b)),@(1-CGRectGetMinY(b))]}];
    }
  }
  NSData *data=[NSJSONSerialization dataWithJSONObject:lines options:0 error:&error];
  if(!data)return 6; fwrite(data.bytes,1,data.length,stdout); return 0;
 }
}
