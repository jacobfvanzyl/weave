#include "bindings/bindings.h"
#include "Push.h"

int main(int argc, char * argv[]) {
    @autoreleasepool {
        installPush();
    }
    ffi::start_app();
    return 0;
}
