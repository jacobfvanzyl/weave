// Linked only into mac-zoom.ts's disposable test app. Drive its own NSApplication,
// never the system keyboard. Let WebKit and AppKit decide who handles a shortcut.
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

static WKWebView *web;
static NSArray *steps;
static NSUInteger current;
static NSString *measure;
static NSString *scenario;

static void after(double seconds, dispatch_block_t block) {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, seconds * NSEC_PER_SEC), dispatch_get_main_queue(), block);
}

static void fail(NSString *message) {
    fprintf(stderr, "Mac zoom check at step %lu: %s\n", (unsigned long)current, message.UTF8String);
    exit(1);
}

static void record(NSDictionary *row) {
    NSData *json = [NSJSONSerialization dataWithJSONObject:row options:0 error:nil];
    if (!json) fail(@"Unserializable measurement");
    fwrite(json.bytes, 1, json.length, stdout);
    puts("");
    fflush(stdout);
}

static WKWebView *findWebView(NSView *view) {
    if ([view isKindOfClass:WKWebView.class]) return (WKWebView *)view;
    for (NSView *child in view.subviews) {
        WKWebView *found = findWebView(child);
        if (found) return found;
    }
    return nil;
}

static NSArray *items(NSMenu *menu) {
    NSMutableArray *list = [NSMutableArray array];
    for (NSMenuItem *item in menu.itemArray) {
        if (item.hidden || item.separatorItem) continue;
        NSEventModifierFlags flags = item.keyEquivalentModifierMask;
        [list addObject:@{
            @"title":item.title, @"key":item.keyEquivalent, @"enabled":@(item.enabled),
            @"cmd":@((flags & NSEventModifierFlagCommand) != 0),
            @"alt":@((flags & NSEventModifierFlagOption) != 0),
            @"shift":@((flags & NSEventModifierFlagShift) != 0)
        }];
    }
    return list;
}

static void advance(void);

static void observe(NSDictionary *step, int attempts) {
    [web evaluateJavaScript:measure completionHandler:^(NSDictionary *page, NSError *error) {
        if (error || ![page isKindOfClass:NSDictionary.class]) fail(error.description ?: @"No page geometry");
        // A menu event travels through Rust and the page before the next WebKit layout.
        double scale = web.pageZoom;
        if (attempts && (fabs(scale - pow(1.2, [step[@"step"] intValue] / 2.0)) > 0.00001 ||
                         fabs([page[@"width"] doubleValue] * scale - web.bounds.size.width) > 2)) {
            after(0.1, ^{ observe(step, attempts - 1); });
            return;
        }
        NSButton *button = [web.window standardWindowButton:NSWindowZoomButton];
        NSRect frame = [web convertRect:button.bounds fromView:button];
        record(@{
            @"id":step[@"id"], @"page":page, @"scale":@(scale), @"points":@(web.bounds.size.width),
            @"backing":@(web.window.backingScaleFactor), @"lightsRight":@(NSMaxX(frame)),
            @"lightsCenter":@(NSMidY(frame))
        });
        if (![step[@"picture"] boolValue]) { advance(); return; }
        [web takeSnapshotWithConfiguration:nil completionHandler:^(NSImage *image, NSError *error) {
            if (error || !image) fail(error.description ?: @"No webview snapshot");
            CGImageRef ref = [image CGImageForProposedRect:NULL context:nil hints:nil];
            NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:ref];
            NSData *png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
            NSString *file = [NSString stringWithFormat:@"%@-%@.png", scenario, step[@"id"]];
            if (![png writeToFile:file atomically:YES]) fail(@"Could not save picture");
            advance();
        }];
    }];
}

static void press(NSDictionary *step) {
    NSEventModifierFlags flags = NSEventModifierFlagCommand;
    if ([step[@"shift"] boolValue]) flags |= NSEventModifierFlagShift;
    if ([step[@"alt"] boolValue]) flags |= NSEventModifierFlagOption;
    if ([step[@"pad"] boolValue]) flags |= NSEventModifierFlagNumericPad;
    for (NSNumber *type in @[@(NSEventTypeKeyDown), @(NSEventTypeKeyUp)]) {
        NSEvent *event = [NSEvent keyEventWithType:type.unsignedIntegerValue location:NSZeroPoint
            modifierFlags:flags timestamp:NSProcessInfo.processInfo.systemUptime
            windowNumber:web.window.windowNumber context:nil characters:step[@"character"] ?: step[@"key"]
            charactersIgnoringModifiers:step[@"key"] isARepeat:NO keyCode:[step[@"code"] intValue]];
        [NSApp sendEvent:event];
    }
}

static void advance(void) {
    if (current == steps.count) {
        after(0.4, ^{ [NSApp terminate:nil]; });
        return;
    }
    NSDictionary *step = steps[current++];
    if (step[@"menu"]) {
        NSMenu *menu = [NSApp.mainMenu itemWithTitle:step[@"menu"]].submenu;
        NSInteger index = [menu indexOfItemWithTitle:step[@"item"]];
        if (!menu || index < 0) fail(step[@"item"]);
        [menu performActionForItemAtIndex:index];
    } else if (step[@"key"]) {
        press(step);
    } else if (step[@"size"]) {
        NSArray *size = step[@"size"];
        [web.window setContentSize:NSMakeSize([size[0] doubleValue], [size[1] doubleValue])];
    } else if (step[@"focus"]) {
        NSString *script = [step[@"focus"] isEqual:@"terminal"]
            ? @"document.querySelector('[data-block=\"b-tests\"]').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));"
               "document.querySelector('[data-block=\"b-tests\"] textarea').focus()"
            : @"document.querySelector('textarea[aria-label=\"Message agent\"]').focus()";
        [web evaluateJavaScript:script completionHandler:^(id __unused result, NSError *error) {
            if (error) fail(error.description);
        }];
    }
    after(0.35, ^{ observe(step, 20); });
}

static void ready(void) {
    for (NSWindow *window in NSApp.windows) {
        web = findWebView(window.contentView);
        if (web) break;
    }
    NSMenu *bar = NSApp.mainMenu;
    NSMenu *view = [bar itemWithTitle:@"View"].submenu;
    if (!web.URL || ![view itemWithTitle:@"Zoom In"]) {
        after(0.15, ^{ ready(); });
        return;
    }
    if (![web.URL.query isEqual:[@"mock=" stringByAppendingString:scenario]]) fail(@"Expected a fixture");
    record(@{@"menus":[bar.itemArray valueForKey:@"title"], @"view":items(view),
             @"block":items([bar itemWithTitle:@"Block"].submenu), @"window":items([bar itemWithTitle:@"Window"].submenu)});
    [web.window makeKeyAndOrderFront:nil];
    after(1, ^{ advance(); });
}

__attribute__((constructor)) static void startObserver(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        scenario = NSProcessInfo.processInfo.environment[@"ZOOM_FIXTURE"];
        NSString *file = [scenario stringByAppendingString:@".json"];
        steps = [NSJSONSerialization JSONObjectWithData:[NSData dataWithContentsOfFile:file] options:0 error:nil];
        measure = [NSString stringWithContentsOfFile:@"measure.js" encoding:NSUTF8StringEncoding error:nil];
        if (!steps.count || !measure) fail(@"Missing check inputs");
        after(60, ^{ fail(@"Timed out waiting for the Mac window, menu or snapshot"); });
        ready();
    });
}
