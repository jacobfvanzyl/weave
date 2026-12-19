// The Files picker exports a disposable copy. The web view never sees the chosen URL.
#pragma once

#import <UIKit/UIKit.h>
#import <objc/runtime.h>

extern "C" void weave_save_install(bool (*show)(const char *, const uint8_t *, size_t));
extern "C" void weave_download_install(bool (*show)(const char *, const char *));

// Keep the temporary file alive for the picker, including while a provider copies it.
@interface WeaveExport : NSObject
@property(nonatomic, strong) NSURL *folder;
@end

@implementation WeaveExport
- (void)dealloc {
    [NSFileManager.defaultManager removeItemAtURL:_folder error:nil];
}
@end

static bool presentCopy(const char *suggestion, const uint8_t *bytes, size_t length, const char *source) {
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
    if (source) {
        // Only the native downloader supplies this verified temporary file.
        // Hand it to the picker in the same app temporary directory.
        NSURL *from = [NSURL fileURLWithPath:[NSString stringWithUTF8String:source]];
        if (![files moveItemAtURL:from toURL:item error:nil] ||
            ![files setAttributes:@{NSFileProtectionKey: NSFileProtectionComplete}
                      ofItemAtPath:item.path error:nil]) return false;
    } else {
        NSData *data = [NSData dataWithBytes:bytes length:length];
        if (![data writeToURL:item options:NSDataWritingFileProtectionComplete | NSDataWritingWithoutOverwriting error:nil]) return false;
    }
    UIDocumentPickerViewController *picker = [[UIDocumentPickerViewController alloc]
        initForExportingURLs:@[item] asCopy:YES];
    static char exportKey;
    objc_setAssociatedObject(picker, &exportKey, exported, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    [presenter presentViewController:picker animated:YES completion:nil];
    return true;
}

static bool showSaveCopy(const char *suggestion, const uint8_t *bytes, size_t length) {
    return presentCopy(suggestion, bytes, length, nullptr);
}

static bool showDownload(const char *suggestion, const char *source) {
    return presentCopy(suggestion, nullptr, 0, source);
}
