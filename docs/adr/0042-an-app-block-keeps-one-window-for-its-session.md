---
status: accepted
date: 2026-12-13
---

# An App Block keeps one window for its Session

The person wants a Safari window beside a thread in one worktree and a second Safari
window in another. A phone can show only one Block at a time. Returning a window to the
Mac every time the person reads a reply undoes the arrangement.

An **App Block** keeps one particular window on a display of its own for as long as the
assignment is live. Each window has one owner, the Session containing its Block. The
owner can be a Bot's Session. Moving the Block in the layout preserves the assignment.
Choosing an assigned window in another Session goes to its Block. To change Sessions,
the person releases that window and chooses it in the other Session.

The helper keeps only placement while nobody is looking. A device that chose this
window can resume viewing the same assignment when returning to it. A new device
must ask to view. Control always requires an explicit action and ends on loss of
focus or disconnection. Closing the Block, replacing it, closing its tab or ending its
Session returns the window to the Mac, even when another device was viewing it.
The application stays open.

## Consequences

- This amends ADR 0031 in one place. The Host reads the identity of an App Block to
  check an explicit selection and to release it after a saved layout change. Saving
  a layout alone cannot start a move, capture or input session. The person picks a
  live window on the Host connection and the client saves the Block before requesting
  the move. A conflicting or cancelled edit must leave no orphaned assignment.
- An assignment joins the Host, directory, Block id, macOS window number, owner PID
  and a fresh random binding to a live helper. The binding is public. The helper also
  retains the native Accessibility window and display identity. A title and app name
  are labels for the picker and saved search. They cannot restore an assignment.
  The work index never lists other open windows on the Mac.
- ADR 0040 still applies to temporary Screens and the shared Virtual Desktop. An App
  Block uses the same transport and permissions, with a ScreenCaptureKit filter for
  just its window. On the same Mac a native layer draws shared IOSurfaces. Remote
  viewers and local fallback use encoded video. Parked windows have no capture,
  encoder, surface service or input session.
- The display uses the Mac's current login and the private CGVirtualDisplay API.
  macOS can move other windows, limits how many displays fit and may change this API.
  Weave never substitutes a physical display. Locking the Mac, losing access, losing
  the window or display, or restarting the helper can end an assignment. The helper
  attempts to restore the original frame. A saved Block then needs a fresh choice,
  even if the Mac has reused a window number or reopened a document.

See [the window-management research](../research/app-windows-in-weave-sessions.md)
and [the Host protocol](../specs/wve-85-host-protocol.md) for WVE-276.
