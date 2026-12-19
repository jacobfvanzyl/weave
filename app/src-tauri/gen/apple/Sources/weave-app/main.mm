#include "bindings/bindings.h"
#include "Push.h"
#include "SaveCopy.h"

// Capture.swift supplies the iPad surface and Rust supplies the .cpr writer.
using SaveCapture = int64_t (*)(const uint8_t *, size_t);
extern "C" void weave_open_capture(SaveCapture, const uint8_t *, size_t);
extern "C" void weave_capture_install(void (*)(SaveCapture, const uint8_t *, size_t));

int main(int argc, char * argv[]) {
    @autoreleasepool {
        installPush();
        weave_save_install(showSaveCopy);
        weave_download_install(showDownload);
        weave_capture_install(weave_open_capture);
    }
    ffi::start_app();
    return 0;
}
