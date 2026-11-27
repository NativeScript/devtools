#import "CoreSimShim.h"

#import <dlfcn.h>
#import <objc/message.h>
#import <objc/runtime.h>

#if !__has_feature(objc_arc)
#error "CoreSimShim requires ARC"
#endif

// Private CoreSimulator API, checked against Xcode 26.3 (CoreSimulator 1051.17.8, iOS 26.3 runtime).
// Selector names follow idb's reverse-engineered headers (PrivateHeaders/CoreSimulator and
// PrivateHeaders/CoreSimDeviceIO). Everything below `SimDevice.io` is a ROCKRemoteProxy: KVC on
// those raises NSUnknownKeyException, so they are only ever messaged directly.

NSErrorDomain const SCErrorDomain = @"SimCaptureErrorDomain";

static NSString *const kCoreSimulatorPath =
    @"/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator";

// SimDeviceState: 0 Creating, 1 Shutdown, 2 Booting, 3 Booted, 4 ShuttingDown.
static const unsigned long long kSimDeviceStateBooted = 3;

// iOS exposes its main display as displayClass 0; other display ports (class 1, external
// displays) either vend no surface or a secondary one.
static const unsigned short kMainDisplayClass = 0;

static NSError *SCError(SCErrorCode code, NSString *format, ...) NS_FORMAT_FUNCTION(2, 3);
static NSError *SCError(SCErrorCode code, NSString *format, ...) {
  va_list args;
  va_start(args, format);
  NSString *message = [[NSString alloc] initWithFormat:format arguments:args];
  va_end(args);
  return [NSError errorWithDomain:SCErrorDomain code:code userInfo:@{NSLocalizedDescriptionKey : message}];
}

static BOOL SCResponds(id _Nullable target, NSString *selector, NSString *what, NSError **error) {
  if (target && [target respondsToSelector:NSSelectorFromString(selector)]) {
    return YES;
  }
  if (error) {
    *error = SCError(SCErrorPrivateAPIMissing,
                     @"CoreSimulator API missing: %@ does not respond to -%@ (unsupported Xcode version?)",
                     what, selector);
  }
  return NO;
}

static id _Nullable SCSendObject(id target, NSString *selector) {
  return ((id (*)(id, SEL))objc_msgSend)(target, NSSelectorFromString(selector));
}

@interface SCSimDisplay ()
@property (nonatomic, strong) id device;
@property (nonatomic, strong) id descriptor;
@property (nonatomic, copy, readwrite) NSString *deviceName;
@property (nonatomic, readwrite) double screenScale;
@property (nonatomic, copy, readwrite, nullable) NSString *callbackStyle;
@property (nonatomic, strong, nullable) NSUUID *callbackToken;
@end

@implementation SCSimDisplay

+ (nullable instancetype)displayForDeviceUDID:(NSString *)udid
                                 developerDir:(NSString *)developerDir
                                        error:(NSError **)error {
  @try {
    return [self locateWithUDID:udid developerDir:developerDir error:error];
  } @catch (id exception) {
    if (error) {
      *error = SCError(SCErrorObjCException, @"CoreSimulator raised while locating the display: %@", exception);
    }
    return nil;
  }
}

+ (nullable instancetype)locateWithUDID:(NSString *)udidString
                           developerDir:(NSString *)developerDir
                                  error:(NSError **)error {
  NSUUID *udid = [[NSUUID alloc] initWithUUIDString:udidString];
  if (!udid) {
    if (error) *error = SCError(SCErrorDeviceNotFound, @"'%@' is not a valid simulator UDID", udidString);
    return nil;
  }

  if (!dlopen(kCoreSimulatorPath.fileSystemRepresentation, RTLD_NOW | RTLD_GLOBAL)) {
    if (error) *error = SCError(SCErrorFrameworkMissing, @"Could not load %@: %s", kCoreSimulatorPath, dlerror());
    return nil;
  }

  Class contextClass = NSClassFromString(@"SimServiceContext");
  if (!contextClass) {
    if (error) *error = SCError(SCErrorPrivateAPIMissing, @"CoreSimulator API missing: class SimServiceContext");
    return nil;
  }
  if (!SCResponds(contextClass, @"sharedServiceContextForDeveloperDir:error:", @"SimServiceContext", error)) return nil;
  NSError *innerError = nil;
  id context = ((id (*)(id, SEL, id, NSError **))objc_msgSend)(
      contextClass, NSSelectorFromString(@"sharedServiceContextForDeveloperDir:error:"), developerDir, &innerError);
  if (!context) {
    if (error) *error = SCError(SCErrorFrameworkMissing, @"No CoreSimulator service context for %@: %@", developerDir, innerError.localizedDescription);
    return nil;
  }

  if (!SCResponds(context, @"defaultDeviceSetWithError:", @"SimServiceContext", error)) return nil;
  id deviceSet = ((id (*)(id, SEL, NSError **))objc_msgSend)(context, NSSelectorFromString(@"defaultDeviceSetWithError:"), &innerError);
  if (!deviceSet) {
    if (error) *error = SCError(SCErrorFrameworkMissing, @"No default simulator device set: %@", innerError.localizedDescription);
    return nil;
  }

  if (!SCResponds(deviceSet, @"devicesByUDID", @"SimDeviceSet", error)) return nil;
  NSDictionary *devices = SCSendObject(deviceSet, @"devicesByUDID");
  id device = [devices isKindOfClass:NSDictionary.class] ? devices[udid] : nil;
  if (!device) {
    if (error) *error = SCError(SCErrorDeviceNotFound, @"No simulator with UDID %@ in the default device set", udidString);
    return nil;
  }

  for (NSString *selector in @[ @"state", @"stateString", @"name", @"deviceType", @"io" ]) {
    if (!SCResponds(device, selector, @"SimDevice", error)) return nil;
  }
  NSString *name = SCSendObject(device, @"name") ?: udidString;
  unsigned long long state = ((unsigned long long (*)(id, SEL))objc_msgSend)(device, NSSelectorFromString(@"state"));
  if (state != kSimDeviceStateBooted) {
    if (error) *error = SCError(SCErrorDeviceNotBooted, @"Simulator %@ (%@) is not booted (state: %@)", name, udidString, SCSendObject(device, @"stateString"));
    return nil;
  }

  id deviceType = SCSendObject(device, @"deviceType");
  if (!SCResponds(deviceType, @"mainScreenScale", @"SimDeviceType", error)) return nil;
  float scale = ((float (*)(id, SEL))objc_msgSend)(deviceType, NSSelectorFromString(@"mainScreenScale"));

  id io = SCSendObject(device, @"io");
  if (!SCResponds(io, @"ioPorts", @"SimDevice.io", error)) return nil;
  NSArray *ports = SCSendObject(io, @"ioPorts");

  id descriptor = [self mainDisplayDescriptorInPorts:ports error:error];
  if (!descriptor) return nil;

  SCSimDisplay *display = [[self alloc] init];
  display.device = device;
  display.descriptor = descriptor;
  display.deviceName = name;
  display.screenScale = scale > 0 ? scale : 0;
  return display;
}

+ (nullable id)mainDisplayDescriptorInPorts:(NSArray *)ports error:(NSError **)error {
  Protocol *renderable = NSProtocolFromString(@"SimDisplayIOSurfaceRenderable");
  if (!renderable) {
    if (error) *error = SCError(SCErrorPrivateAPIMissing, @"CoreSimulator API missing: protocol SimDisplayIOSurfaceRenderable");
    return nil;
  }
  NSUInteger displays = 0;
  for (id port in ports) {
    if (![port respondsToSelector:NSSelectorFromString(@"descriptor")]) continue;
    id descriptor = SCSendObject(port, @"descriptor");
    if (![descriptor conformsToProtocol:renderable]) continue;
    displays++;
    if (![descriptor respondsToSelector:NSSelectorFromString(@"state")]) continue;
    id state = SCSendObject(descriptor, @"state");
    if (![state respondsToSelector:NSSelectorFromString(@"displayClass")]) continue;
    unsigned short displayClass = ((unsigned short (*)(id, SEL))objc_msgSend)(state, NSSelectorFromString(@"displayClass"));
    if (displayClass != kMainDisplayClass) continue;
    if (!SCResponds(descriptor, @"framebufferSurface", @"SimDisplayIOSurfaceRenderable", error)) return nil;
    return descriptor;
  }
  if (error) {
    *error = SCError(SCErrorFramebufferNotFound,
                     @"No main display framebuffer among %lu IO ports (%lu renderable displays)",
                     (unsigned long)ports.count, (unsigned long)displays);
  }
  return nil;
}

- (BOOL)isBooted {
  @try {
    return ((unsigned long long (*)(id, SEL))objc_msgSend)(self.device, NSSelectorFromString(@"state")) == kSimDeviceStateBooted;
  } @catch (id exception) {
    return NO;
  }
}

- (nullable IOSurface *)currentFramebufferSurface {
  @try {
    id surface = SCSendObject(self.descriptor, @"framebufferSurface");
    return [surface isKindOfClass:IOSurface.class] ? surface : nil;
  } @catch (id exception) {
    return nil;
  }
}

- (BOOL)startWithQueue:(dispatch_queue_t)queue
                 frame:(void (^)(void))frame
        surfaceChanged:(void (^)(IOSurface *_Nullable))surfaceChanged
                 error:(NSError **)error {
  NSUUID *token = [NSUUID UUID];
  self.callbackToken = token;
  void (^surfaceBlock)(id) = ^(id surface) {
    surfaceChanged([surface isKindOfClass:IOSurface.class] ? surface : nil);
  };

  BOOL forceLegacy = getenv("SIM_CAPTURE_LEGACY_CALLBACKS") != NULL;
  NSString *screenSelector = @"registerScreenCallbacksWithUUID:callbackQueue:frameCallback:surfacesChangedCallback:propertiesChangedCallback:";
  if (!forceLegacy && [self.descriptor respondsToSelector:NSSelectorFromString(screenSelector)]) {
    @try {
      // surfacesChangedCallback's second argument is the notch-masked surface, which is ignored.
      ((void (*)(id, SEL, id, id, id, id, id))objc_msgSend)(
          self.descriptor, NSSelectorFromString(screenSelector), token, queue,
          ^{ frame(); },
          ^(id framebuffer, id masked) { surfaceBlock(framebuffer); },
          ^(id properties) {});
      self.callbackStyle = @"SimScreen";
      return YES;
    } @catch (id exception) {
      [self stop];
      self.callbackToken = token;
    }
  }

  // Pre-SimScreen CoreSimulator: callbacks arrive on the framework's own threads, so hop to `queue`.
  NSString *surfacesSelector = @"registerCallbackWithUUID:ioSurfacesChangeCallback:";
  NSString *damageSelector = @"registerCallbackWithUUID:damageRectanglesCallback:";
  if (!SCResponds(self.descriptor, surfacesSelector, @"SimDisplayIOSurfaceRenderable", error)) return NO;
  if (!SCResponds(self.descriptor, damageSelector, @"SimDisplayRenderable", error)) return NO;
  @try {
    ((void (*)(id, SEL, id, id))objc_msgSend)(self.descriptor, NSSelectorFromString(surfacesSelector), token,
                                              ^(id surface) { dispatch_async(queue, ^{ surfaceBlock(surface); }); });
    ((void (*)(id, SEL, id, id))objc_msgSend)(self.descriptor, NSSelectorFromString(damageSelector), token,
                                              ^(NSArray *rects) { dispatch_async(queue, ^{ frame(); }); });
    self.callbackStyle = @"legacy";
    return YES;
  } @catch (id exception) {
    [self stop];
    if (error) *error = SCError(SCErrorObjCException, @"Registering framebuffer callbacks raised: %@", exception);
    return NO;
  }
}

- (void)stop {
  NSUUID *token = self.callbackToken;
  if (!token) return;
  self.callbackToken = nil;
  for (NSString *selector in @[
         @"unregisterScreenCallbacksWithUUID:", @"unregisterIOSurfacesChangeCallbackWithUUID:",
         @"unregisterDamageRectanglesCallbackWithUUID:"
       ]) {
    @try {
      if ([self.descriptor respondsToSelector:NSSelectorFromString(selector)]) {
        ((void (*)(id, SEL, id))objc_msgSend)(self.descriptor, NSSelectorFromString(selector), token);
      }
    } @catch (id exception) {
    }
  }
}

@end
