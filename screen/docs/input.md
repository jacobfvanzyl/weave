# Input and focus

Paths are relative to screen/ unless marked as repository commands.

## Input

`InputPoster.swift` posts each event to the window's app with `CGEvent.postToPid`, never to the
system's event stream (no `.cghidEventTap`, no `CGWarpMouseCursorPosition`): the person's pointer
doesn't move, the window isn't raised, the app doesn't become the front app, and the person's
keyboard stays where it was. Measured on macOS 27.2 against a test window (an `NSTextView`, a
custom view, a WebKit view), Chrome (a profile of its own) and the same windows on a virtual
display; with the test window in front, behind another app's window, and its app not active:

| Method | Reaches the window | Notes |
| --- | --- | --- |
| `CGEvent` to the pid, location only | no | arrives with no window; AppKit drops it |
| + `mouseEventWindowUnderMousePointer` fields | no | the same |
| + the window number (field 51) | yes, at its corner | AppKit takes the point in the window from a field of its own |
| an `NSEvent` made for the window's number, as its `cgEvent` | yes, at the point | used for every event here |
| scroll: that event retyped `.scrollWheel` | yes, active or not | |
| keys and text: `NSEvent.keyEvent` for the window | yes, active or not | to its first responder |
| clicks in an inactive app | only in views that take a first click | `NSTextView` and WebKit drop it: it would make the window key; Chrome's pages take it |
| `appKitDefined` `applicationActivated` to the pid, then a press outside the frame | every click, drag, double click, right click | AppKit's own state: front app, menu bar and keyboard stay the person's |
| `AXUIElementCopyElementAtPosition` | no | finds what is on top there, nothing for a covered window |
| `AXUIElementPostKeyboardEvent` | no | says success, nothing arrives (it may go to the front app; not used again) |
| SkyLight's make-key record (`SLPSPostEventRecordTo`, as window managers use it) | no | the test app quit, twice; private API, not used |

So:

- **Every event is made as an `NSEvent`** for the window's number and turned into a `CGEvent`.
  AppKit's conversion turns the location it is given into the window's from its top left against
  a height it chooses (the main display's); `mouseEvent` reads that back from a probe event
  rather than assume it, and an event that doesn't come out where asked turns input off with an
  `input` EVENT rather than click somewhere else. The event's global location is then the
  window-relative point, which AppKit, WebKit and Chrome ignore in favour of the window's.
- **Before a press, a key or text** the app is told it is active (`applicationActivated`, posted
  to it alone) and the window is made its key window by a press 40 points outside its frame,
  which no view takes. Do this once per activation, since Accessibility can't say whether a window is key
  in an app only AppKit thinks active (the window's `AXFocused` stays false; the app's
  `AXFocusedWindow` names the window it last had). An app that is the person's front app is left
  active, and its window made key only when `AXFocusedWindow` names another.
- **The app is told it is inactive again** 0.25 s after the Block loses focus, 5 s after the last
  input while it doesn't hold focus, and when the capture stops (`applicationDeactivated`), never
  when the person has made it the front app meanwhile (`GetFrontProcess`, which answers for now;
  the workspace's answer needs a run loop). AppKit handles activation ahead of input already
  waiting, so a deactivation sent at once overtook a key sent just before it (measured); hence
  the delay. While a Block holds focus its window's app thinks itself active: it draws its window
  as active, and a WebKit page keeps its focused field.
- **Text** goes a character at a time, each a key down and up carrying it. A character a US
  keyboard types comes with that key's code (and shift), so an app that reads the key, as a
  terminal does, sees the one that types it; any other comes with key code 0 and its own
  characters. A line break is Return and a tab Tab. Keys by `code` take their characters from the
  person's keyboard layout.
- **Scroll** is continuous (pixel) scrolling, sub-point remainders carried to the next.
- **Permission.** Check `AXIsProcessTrusted()` and `CGPreflightPostEventAccess()` before posting.
  Without permission, `{"type":"input","available":false,"reason"}` indicates input is
  dropped; the capture goes on. Run from a terminal, it is the terminal's grant.
- **What doesn't work:** a covered Chrome window renders nothing, so its scroll waits until it's
  shown. Single-window captures omit menus and popovers that have separate windows. A whole
  desktop can show them. Input to menus and popovers is unsupported. Apps that read only HID events (games, Blender) were not
  tried, and are reported elsewhere not to take posted events. A terminal (Ghostty, an instance of
  its own) opened no window when started in the background, so a terminal was not tried; an
  `NSTextView` stands for an editor.
