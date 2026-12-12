---
status: accepted
date: 2026-12-12
---

# A Screen Block shows a window or a dedicated Virtual Desktop on its Host

A Session can show the code an agent is editing and the terminal that runs it. To see the running app
in the same place from an iPad, the person also needs the Mac's window. WVE-236 tried that path with
one window per capture. WVE-276 adds Sill's other use case, a separate desktop for several windows
and their sheets, menus and popovers.

A Screen is a view. Its Block belongs in the Session's layout (ADR 0031). The apps on the Mac keep
running when a Block closes. The only state a second device needs from the layout is what the person
chose to view. Permission to control it, a live stream ticket and the location of a local video
buffer stay out of the document.

The display is extra space in the same macOS login. Anything that macOS puts on it can be
visible to its viewers. It provides no separate login or data isolation. Opening a saved Session
does not start capture. Each device must choose to open the view. Agents get no screen or input
access from this decision.

The Host owns capture. One optional helper on macOS runs the display event loop and all captures.
In WVE-236, exiting a second helper interrupted every stream from the first. Keeping it separate
also confines the private display API to one process. The Mac draws its own frames from shared
surfaces. A paired client reaches the Host through the Dispatcher (ADR 0030), using a single-use
ticket and hardware-encoded video. This keeps a single pairing, revocation and routing path.

## Boundaries

- A window can stay in place or move to a display sized for it. In either case the stream shows
  that window alone. A Virtual Desktop shares one dedicated display per Mac across its viewers,
  as Weave serves one person (ADR 0035). It can begin empty. The person brings windows to it.
- The helper checks the identity of the display it created. On failure, lock or loss of the display,
  capture stops. Substituting another display could reveal personal windows on the physical desktop.
- Viewing, moving windows and sending input are distinct operations. Viewing needs Screen Recording.
  Moving a window or controlling it also needs Accessibility. Control is opt-in on the viewing device,
  scoped to the chosen window or managed windows on the dedicated display and lost on disconnect.
- Only on request, a live desktop viewer can ask for a private, short-lived list of eligible,
  signed Mac apps that are not running. The viewer confirms one choice. The helper accepts a
  single-use selection, never a path, arguments or a command. It checks the bundle again
  before opening it and only moves a single identifiable new window. Ambiguity leaves the
  person to choose the window. There is no automatic retry or persistent index of Mac apps.
- A second desktop viewer joins the first one's desktop. Closing one view leaves the others alone.
  When the last view ends, the helper returns the windows it moved and releases the display.
  Closing a Block never quits the viewed application.
- Permission checks use the same long-lived helper. Listing and viewing do not prompt.
  Only a local explicit request via `weave screens permissions --request` can ask macOS.
  A missing grant leaves the Block available with instructions for the person at the Mac.
- The existing Sill installation, its pairing and its permissions remain independent. Weave neither
  connects directly to a Sill server nor opens a second remote entry point on the Mac.
