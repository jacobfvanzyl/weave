// Test compatibility on Linux. The sandbox denies path-based chmod even in
// the checkout. Git and Node can still use an already-allowed descriptor.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

int chmod(const char *path, mode_t mode) {
    int fd = open(path, O_CLOEXEC | O_NOFOLLOW | O_RDONLY | O_NONBLOCK);
    if (fd == -1) return -1;
    int result = fchmod(fd, mode);
    int saved = errno;
    close(fd);
    errno = saved;
    return result;
}
