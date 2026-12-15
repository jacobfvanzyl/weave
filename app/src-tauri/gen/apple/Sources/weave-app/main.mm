#include "bindings/bindings.h"
#include "Push.h"
#include "SaveCopy.h"

// Capture.swift supplies the iPad surface and Rust supplies the .cpr writer.
using EncodeCapture = bool (*)(const uint8_t *, size_t, const char *);
extern "C" void weave_open_capture(EncodeCapture);
extern "C" void weave_capture_install(void (*)(EncodeCapture));

int main(int argc, char * argv[]) {
    @autoreleasepool {
        installPush();
        weave_save_install(showSaveCopy);
        weave_capture_install(weave_open_capture);
    }
    ffi::start_app();
    return 0;
}
