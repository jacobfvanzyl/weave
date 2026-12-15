// The Files picker exports a disposable copy. The web view never sees the chosen URL.
#pragma once

#import <UIKit/UIKit.h>
#import <objc/runtime.h>

extern "C" void weave_save_install(bool (*show)(const char *, const uint8_t *, size_t));

// Keep the temporary file alive for the picker, including while a provider copies it.
@interface WeaveExport : NSObject
@property(nonatomic, strong) NSURL *folder;
@end

@implementation WeaveExport
- (void)dealloc {
    [NSFileManager.defaultManager removeItemAtURL:_folder error:nil];
}
@end

static bool showSaveCopy(const char *suggestion, const uint8_t *bytes, size_t length) {
    UIViewController *presenter = nil;
    for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
        if (scene.activationState != UISceneActivationStateForegroundActive ||
            ![scene isKindOfClass:UIWindowScene.class]) continue;
        presenter = ((UIWindowScene *)scene).keyWindow.rootViewController;
        if (presenter) break;
    }
    if (!presenter || presenter.presentedViewController) return false;
    NSString *name = [NSString stringWithUTF8String:suggestion];
    if (name.length == 0 || ![name.lastPathComponent isEqualToString:name]) return false;
    NSFileManager *files = NSFileManager.defaultManager;
    NSURL *folder = [files.temporaryDirectory URLByAppendingPathComponent:NSUUID.UUID.UUIDString isDirectory:YES];
    if (![files createDirectoryAtURL:folder withIntermediateDirectories:NO attributes:nil error:nil]) return false;
    WeaveExport *exported = [WeaveExport new];
    exported.folder = folder;
    NSURL *item = [folder URLByAppendingPathComponent:name isDirectory:NO];
    NSData *data = [NSData dataWithBytes:bytes length:length];
    if (![data writeToURL:item options:NSDataWritingFileProtectionComplete | NSDataWritingWithoutOverwriting error:nil]) return false;
    UIDocumentPickerViewController *picker = [[UIDocumentPickerViewController alloc]
        initForExportingURLs:@[item] asCopy:YES];
    static char exportKey;
    objc_setAssociatedObject(picker, &exportKey, exported, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    [presenter presentViewController:picker animated:YES completion:nil];
    return true;
}
