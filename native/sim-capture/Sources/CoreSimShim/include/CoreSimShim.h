#import <Foundation/Foundation.h>
#import <IOSurface/IOSurfaceObjC.h>

NS_ASSUME_NONNULL_BEGIN

extern NSErrorDomain const SCErrorDomain;

typedef NS_ERROR_ENUM(SCErrorDomain, SCErrorCode) {
  SCErrorFrameworkMissing = 1,
  SCErrorPrivateAPIMissing = 2,
  SCErrorDeviceNotFound = 3,
  SCErrorDeviceNotBooted = 4,
  SCErrorFramebufferNotFound = 5,
  SCErrorObjCException = 6,
};

/// The main display of one booted simulator, read through CoreSimulator's private IO ports.
/// Every call into CoreSimulator is selector-checked and exception-guarded; failures surface as
/// NSError, never as a raised exception.
@interface SCSimDisplay : NSObject

+ (nullable instancetype)displayForDeviceUDID:(NSString *)udid
                                 developerDir:(NSString *)developerDir
                                        error:(NSError **)error;

@property (nonatomic, readonly, copy) NSString *deviceName;
/// `SimDeviceType.mainScreenScale`, e.g. 3 for an iPhone 16 Pro.
@property (nonatomic, readonly) double screenScale;
/// Which callback API was installed: "SimScreen" or "legacy". Nil until started.
@property (nonatomic, readonly, copy, nullable) NSString *callbackStyle;

/// Re-reads `SimDevice.state`; NO once the device leaves the Booted state.
- (BOOL)isBooted;

/// The display's current framebuffer surface (an IPC round trip; cache the result).
- (nullable IOSurface *)currentFramebufferSurface;

/// Installs the frame and surface-change callbacks, delivered on `queue`. The render server blocks
/// until each callback returns, so they must stay trivial.
- (BOOL)startWithQueue:(dispatch_queue_t)queue
                 frame:(void (^)(void))frame
        surfaceChanged:(void (^)(IOSurface *_Nullable surface))surfaceChanged
                 error:(NSError **)error;

- (void)stop;

@end

NS_ASSUME_NONNULL_END
