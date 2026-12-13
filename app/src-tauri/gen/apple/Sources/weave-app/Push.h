// APNs in Weave's iOS process. Tauri's local notification plugin ignores
// UNPushNotificationTrigger. Keep one delegate from before launch, including
// the interval before the web view can receive events.
#pragma once

#import <UIKit/UIKit.h>
#import <UserNotifications/UserNotifications.h>
#import <objc/runtime.h>

extern "C" void weave_push_install(void (*check)(bool));
extern "C" void weave_check_push(bool ask);
extern "C" void weave_push_received(const char *status, const char *environment,
                                    const char *token, const char *item);

static NSString *pushEnvironment() {
    NSString *value = [NSBundle.mainBundle objectForInfoDictionaryKey:@"WeavePushEnvironment"];
    return [value isEqual:@"sandbox"] || [value isEqual:@"production"] ? value : nil;
}

static void reportPush(NSString *status, NSString *token) {
    weave_push_received(status.UTF8String, pushEnvironment().UTF8String, token.UTF8String, nullptr);
}

static void registered(id, SEL, UIApplication *, NSData *token) {
    NSMutableString *hex = [NSMutableString stringWithCapacity:token.length * 2];
    const auto *bytes = static_cast<const unsigned char *>(token.bytes);
    for (NSUInteger i = 0; i < token.length; ++i) [hex appendFormat:@"%02x", bytes[i]];
    // A late token must not reverse a change to notification permission.
    [UNUserNotificationCenter.currentNotificationCenter getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
        if (settings.authorizationStatus == UNAuthorizationStatusAuthorized ||
            settings.authorizationStatus == UNAuthorizationStatusProvisional) {
            reportPush(@"registered", hex);
        } else {
            reportPush(@"denied", nil);
        }
    }];
}

static void failedRegistration(id, SEL, UIApplication *, NSError *) {
    reportPush(@"failed", nil);
}

@interface WeavePush : NSObject <UNUserNotificationCenterDelegate>
@end

@implementation WeavePush
- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       didReceiveNotificationResponse:(UNNotificationResponse *)response
       withCompletionHandler:(void (^)(void))done {
    UNNotificationRequest *request = response.notification.request;
    if ([request.trigger isKindOfClass:UNPushNotificationTrigger.class] &&
        [response.actionIdentifier isEqual:UNNotificationDefaultActionIdentifier]) {
        id item = request.content.userInfo[@"item"];
        if ([item isKindOfClass:NSString.class] && [item length] <= 128) {
            weave_push_received(nullptr, nullptr, nullptr, [item UTF8String]);
        }
    }
    done();
}

// A focused app already shows the live inbox.
- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
       withCompletionHandler:(void (^)(UNNotificationPresentationOptions))done {
    done(UNNotificationPresentationOptionNone);
}
@end

static void installPush() {
    if (!pushEnvironment()) return;
    static WeavePush *delegate = [WeavePush new];
    UNUserNotificationCenter.currentNotificationCenter.delegate = delegate;
    weave_push_install(weave_check_push);
}

// Called from Tauri on startup, resume, or an explicit request in Settings.
// Install only the two missing UIKit callbacks on Tao's runtime AppDelegate.
// Never replace its other methods or install a second application delegate.
extern "C" void weave_check_push(bool ask) {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!pushEnvironment()) {
            reportPush(@"unavailable", nil);
            return;
        }
        UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
        [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
            dispatch_async(dispatch_get_main_queue(), ^{
                switch (settings.authorizationStatus) {
                    case UNAuthorizationStatusNotDetermined:
                        if (ask) {
                            [center requestAuthorizationWithOptions:UNAuthorizationOptionAlert | UNAuthorizationOptionSound
                                completionHandler:^(BOOL granted, NSError *error) {
                                    if (error) reportPush(@"failed", nil);
                                    else weave_check_push(false);
                                }];
                        } else reportPush(@"available", nil);
                        break;
                    case UNAuthorizationStatusAuthorized:
                    case UNAuthorizationStatusProvisional: {
                        UIApplication *app = UIApplication.sharedApplication;
                        Class cls = [app.delegate class];
                        SEL success = @selector(application:didRegisterForRemoteNotificationsWithDeviceToken:);
                        SEL failure = @selector(application:didFailToRegisterForRemoteNotificationsWithError:);
                        class_addMethod(cls, success, (IMP)registered, "v@:@@");
                        class_addMethod(cls, failure, (IMP)failedRegistration, "v@:@@");
                        if (!cls || class_getMethodImplementation(cls, success) != (IMP)registered ||
                            class_getMethodImplementation(cls, failure) != (IMP)failedRegistration) {
                            reportPush(@"failed", nil);
                            break;
                        }
                        [app registerForRemoteNotifications];
                        break;
                    }
                    default:
                        reportPush(@"denied", nil);
                        break;
                }
            });
        }];
    });
}
