// See include/SurfacePort.h.

#include "SurfacePort.h"

#include <servers/bootstrap.h>
#include <string.h>

typedef struct {
  wsp_surface_message message;
  mach_msg_max_trailer_t trailer;
} wsp_surface_received;

typedef struct {
  wsp_subscribe_message message;
  mach_msg_max_trailer_t trailer;
} wsp_subscribe_received;

kern_return_t wsp_check_in(const char *name, mach_port_t *service) {
  return bootstrap_check_in(bootstrap_port, name, service);
}

kern_return_t wsp_next_subscriber(mach_port_t service, mach_port_t *subscriber) {
  for (;;) {
    wsp_subscribe_received in;
    memset(&in, 0, sizeof in);
    kern_return_t kr = mach_msg(&in.message.header, MACH_RCV_MSG, 0, sizeof in, service, MACH_MSG_TIMEOUT_NONE, MACH_PORT_NULL);
    if (kr == MACH_RCV_TOO_LARGE) continue;
    if (kr != KERN_SUCCESS) return kr;
    if (in.message.header.msgh_id == WSP_SUBSCRIBE && (in.message.header.msgh_bits & MACH_MSGH_BITS_COMPLEX) &&
        in.message.body.msgh_descriptor_count == 1 && in.message.port.type == MACH_MSG_PORT_DESCRIPTOR &&
        MACH_PORT_VALID(in.message.port.name)) {
      *subscriber = in.message.port.name;
      return KERN_SUCCESS;
    }
    mach_msg_destroy(&in.message.header);
  }
}

kern_return_t wsp_send_surface(mach_port_t subscriber, IOSurfaceRef surface, uint64_t sequence, uint64_t captured) {
  mach_port_t port = IOSurfaceCreateMachPort(surface);
  if (!MACH_PORT_VALID(port)) return KERN_FAILURE;
  wsp_surface_message out;
  memset(&out, 0, sizeof out);
  out.header.msgh_bits = MACH_MSGH_BITS_SET(MACH_MSG_TYPE_COPY_SEND, 0, 0, MACH_MSGH_BITS_COMPLEX);
  out.header.msgh_size = sizeof out;
  out.header.msgh_remote_port = subscriber;
  out.header.msgh_id = WSP_SURFACE;
  out.body.msgh_descriptor_count = 1;
  out.port.name = port;
  out.port.disposition = MACH_MSG_TYPE_MOVE_SEND;
  out.port.type = MACH_MSG_PORT_DESCRIPTOR;
  out.sequence = sequence;
  out.captured = captured;
  kern_return_t kr = mach_msg(&out.header, MACH_SEND_MSG | MACH_SEND_TIMEOUT, sizeof out, 0, MACH_PORT_NULL, 0, MACH_PORT_NULL);
  // Not sent: the right is still ours (a pseudo-receive error would have consumed it, but those
  // aren't returned without MACH_SEND_NOTIFY).
  if (kr != KERN_SUCCESS) mach_port_deallocate(mach_task_self(), port);
  return kr;
}

void wsp_release(mach_port_t port) {
  if (MACH_PORT_VALID(port)) mach_port_deallocate(mach_task_self(), port);
}

void wsp_destroy(mach_port_t port) {
  if (MACH_PORT_VALID(port)) mach_port_mod_refs(mach_task_self(), port, MACH_PORT_RIGHT_RECEIVE, -1);
}

kern_return_t wsp_subscribe(const char *name, mach_port_t *receive) {
  mach_port_t service = MACH_PORT_NULL;
  kern_return_t kr = bootstrap_look_up(bootstrap_port, name, &service);
  if (kr != KERN_SUCCESS) return kr;
  mach_port_t mine = MACH_PORT_NULL;
  kr = mach_port_allocate(mach_task_self(), MACH_PORT_RIGHT_RECEIVE, &mine);
  if (kr != KERN_SUCCESS) {
    mach_port_deallocate(mach_task_self(), service);
    return kr;
  }
  wsp_subscribe_message out;
  memset(&out, 0, sizeof out);
  out.header.msgh_bits = MACH_MSGH_BITS_SET(MACH_MSG_TYPE_COPY_SEND, 0, 0, MACH_MSGH_BITS_COMPLEX);
  out.header.msgh_size = sizeof out;
  out.header.msgh_remote_port = service;
  out.header.msgh_id = WSP_SUBSCRIBE;
  out.body.msgh_descriptor_count = 1;
  out.port.name = mine;
  out.port.disposition = MACH_MSG_TYPE_MAKE_SEND;
  out.port.type = MACH_MSG_PORT_DESCRIPTOR;
  kr = mach_msg(&out.header, MACH_SEND_MSG | MACH_SEND_TIMEOUT, sizeof out, 0, MACH_PORT_NULL, 1000, MACH_PORT_NULL);
  mach_port_deallocate(mach_task_self(), service);
  if (kr != KERN_SUCCESS) {
    wsp_destroy(mine);
    return kr;
  }
  *receive = mine;
  return KERN_SUCCESS;
}

kern_return_t wsp_next_surface(mach_port_t receive, uint32_t timeout_ms, IOSurfaceRef *surface, uint64_t *sequence, uint64_t *captured) {
  for (;;) {
    wsp_surface_received in;
    memset(&in, 0, sizeof in);
    kern_return_t kr = mach_msg(&in.message.header, MACH_RCV_MSG | MACH_RCV_TIMEOUT, 0, sizeof in, receive, timeout_ms, MACH_PORT_NULL);
    if (kr == MACH_RCV_TOO_LARGE) continue;
    if (kr != KERN_SUCCESS) return kr;
    if (in.message.header.msgh_id != WSP_SURFACE || !(in.message.header.msgh_bits & MACH_MSGH_BITS_COMPLEX) ||
        in.message.body.msgh_descriptor_count != 1 || in.message.port.type != MACH_MSG_PORT_DESCRIPTOR) {
      mach_msg_destroy(&in.message.header);
      continue;
    }
    IOSurfaceRef found = IOSurfaceLookupFromMachPort(in.message.port.name);
    mach_port_deallocate(mach_task_self(), in.message.port.name);
    if (!found) continue;
    *surface = found;
    *sequence = in.message.sequence;
    *captured = in.message.captured;
    return KERN_SUCCESS;
  }
}
