// Surfaces from weave-screen to the weave app on the same Mac, without a copy (WVE-236, the local
// path). The helper checks in a Mach service by name; the app looks it up and subscribes with a
// receive right of its own; the helper then sends each captured frame's IOSurface to every
// subscriber as a Mach port. The app's core in `app/src-tauri/src/layers.rs` speaks the same
// messages: change both together.

#ifndef WEAVE_SURFACE_PORT_H
#define WEAVE_SURFACE_PORT_H

#include <IOSurface/IOSurfaceRef.h>
#include <mach/mach.h>
#include <stdint.h>

/// `msgh_id` of a subscribe message: one port descriptor, the subscriber's send right.
#define WSP_SUBSCRIBE 0x77737562u
/// `msgh_id` of a surface message: one port descriptor (the surface's port, from
/// `IOSurfaceCreateMachPort`), then the frame's sequence number and its capture time.
#define WSP_SURFACE 0x77737266u

typedef struct {
  mach_msg_header_t header;
  mach_msg_body_t body;
  mach_msg_port_descriptor_t port;
  /// Counts up from 1 for each frame the helper captured; a gap is frames this subscriber missed.
  uint64_t sequence;
  /// When it was captured, in microseconds of the host clock (`mach_absolute_time`'s).
  uint64_t captured;
} wsp_surface_message;

typedef struct {
  mach_msg_header_t header;
  mach_msg_body_t body;
  mach_msg_port_descriptor_t port;
} wsp_subscribe_message;

/// Checks in `name` with launchd, a service only this process receives on.
kern_return_t wsp_check_in(const char *name, mach_port_t *service);

/// Waits for a subscriber on `service`: its send right. Messages that aren't a subscription are
/// dropped. Returns when `service` is destroyed too, with an error.
kern_return_t wsp_next_subscriber(mach_port_t service, mach_port_t *subscriber);

/// Sends `surface` to `subscriber` without waiting: a subscriber whose queue is full misses it
/// (`MACH_SEND_TIMED_OUT`), and one that's gone answers `MACH_SEND_INVALID_DEST`.
kern_return_t wsp_send_surface(mach_port_t subscriber, IOSurfaceRef surface, uint64_t sequence, uint64_t captured);

/// Gives up a send right.
void wsp_release(mach_port_t port);

/// Destroys a receive right, which wakes `wsp_next_subscriber`.
void wsp_destroy(mach_port_t port);

// The app's side, for tests and the developer's probe.

/// Looks up `name` and subscribes: `receive` is where the surfaces come.
kern_return_t wsp_subscribe(const char *name, mach_port_t *receive);

/// The next surface on `receive`, waiting up to `timeout_ms`; the caller releases it.
kern_return_t wsp_next_surface(mach_port_t receive, uint32_t timeout_ms, IOSurfaceRef *surface, uint64_t *sequence, uint64_t *captured);

#endif
