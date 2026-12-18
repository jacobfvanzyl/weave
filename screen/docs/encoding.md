# Encoding, back-pressure and measurements

Paths are relative to screen/ unless marked as repository commands.

## Low overhead, and how

- **Only changed frames are encoded.** ScreenCaptureKit delivers a frame when the window changes;
  a frame whose `SCStreamFrameInfo.status` is idle, blank or suspended never reaches the encoder.
  There is no timer re-encoding frames and no periodic keyframe: `MaxKeyFrameInterval` is
  `Int32.max` and `MaxKeyFrameIntervalDuration` 0, so keyframes come at the start, on request,
  after a format change and after back-pressure drops.
- **What a still window still costs.** Measured on macOS 27.2: ScreenCaptureKit sends about a
  second of frames at the full rate when a stream starts (and so after each resize), then, for a
  window that doesn't change, a pair of frames about once a second marked complete with the whole
  window dirty and pixel-identical to the last. Each pair is encoded as two deltas of about 200
  bytes. Telling them apart would mean reading every frame's pixels, which costs more in motion
  than it saves at rest, so they are encoded.
- **Zero copy.** The capture's IOSurface-backed `CVPixelBuffer` goes to
  `VTCompressionSessionEncodeFrame` as it came: no copy and no conversion on the CPU. The capture
  is 4:2:0 biplanar (`420v`), Apple's advice for encoding, so the conversion from the window
  server's BGRA happens once, on the GPU, inside ScreenCaptureKit.
- **Colour.** Video range, chosen over full range because every decoder, WebCodecs among them,
  reads it the same way. ScreenCaptureKit converts to sRGB with the BT.709 matrix; the encoder
  signals BT.709 primaries and matrix, the sRGB transfer (`iec61966-2-1`) and video range, which
  `ffprobe` reads back from the bitstream. (VideoToolbox's decoder tags its output with a 709
  transfer regardless, so `verify` shows that.)
- **Scaling in hardware.** `SCStreamConfiguration.width`/`height` are the output size, with
  `scalesToFit` and `preservesAspectRatio`, so ScreenCaptureKit scales; nothing scales after.
  `captureResolution` is `.best` when the output is the window's full pixel size.
- **Hardware encoder only.** `RequireHardwareAcceleratedVideoEncoder`, checked again with
  `UsingHardwareAcceleratedVideoEncoder`; when there is none, an `error` EVENT and exit 1, never
  software. Real time, `AllowFrameReordering` off (no B-frames), HEVC Main or H.264 High, and
  `EnableLowLatencyRateControl` asked for first, with a session made without it if VideoToolbox
  refuses (macOS 27.2 grants it for both codecs). No `DataRateLimits`: under low-latency rate
  control a hard byte window drops frames (Sunshine's finding).
- **One frame in flight.** A frame goes into VideoToolbox only when the last came back; one that
  arrives meanwhile waits in a one-slot mailbox where a newer frame replaces it. At most three
  capture surfaces are held (in the encoder, waiting, and the last one kept for keyframe requests),
  and `queueDepth` is 5, so the pool always has two to deliver into.
- **Stalled encoding.** Each admitted frame has five seconds to return. One delayed check
  runs outside the encoder queue and follows the current frame's deadline. Replacing a
  waiting frame cannot extend it. If the deadline expires, the helper revokes buffered
  frames, stops that capture and releases control. A still picture has no deadline.
  Teardown queues disposal of the hardware session without waiting for a stuck driver.
- **Window lifetime.** The window's size comes with
  each frame (`contentRect` over `contentScale`, and `scaleFactor`); its title is read from the
  window server at most once a second, after a frame. When a window closes,
  ScreenCaptureKit on macOS 27.2 neither stops the stream nor sends a stopped frame (measured), and
  without Accessibility there's no notification of a closed window. So a timer asks the window
  server about that one window every two seconds, with a second's leeway. When the window's app
  quits, the stream does end at once and `closed` follows within a frame's time. A window that
  is only ordered out (hidden, not destroyed) still exists, and isn't reported closed: its stream
  goes quiet.
- **`minimumFrameInterval`** is `1/fps`.
- **Back-pressure.** At most two FRAMEs wait to be written. One that finds them both waiting is
  dropped, and then every delta until a keyframe. The keyframe is asked for once the queue has
  drained, so it isn't dropped behind the backlog (Sill's rule, "drop frames before queuing them").
  The pipe's own kernel buffer (up to 64 KB on macOS) sits outside this and holds about a second
  of a 1280×864 stream in motion, so the Host should read stdout promptly. FORMAT and EVENT frames
  are never dropped.

## What it costs, measured

On this MacBook Air (Apple silicon, macOS 27.2), with a test window, `--stats`:

- **Still**, 1280×864 HEVC: 1 to 4 frames a second (the pairs above), ~200 bytes each, 2 to 7 ms
  of this process's CPU a second (under 1 % of a core), and about 19 ms a second in its
  `VTEncoderXPCService`. A real app's window (Linear, 2270×1518) behaved the same.
- **60 fps motion**, 1280×864 HEVC: 57 to 58 fps encoded, 6 to 10 ms per encode, 110 to 150 ms of
  CPU a second in this process (about 2 ms a frame), plus 80 to 90 ms a second in the
  `VTEncoderXPCService` instance VideoToolbox starts for it. Capture alone is about 33 ms a
  second; encoding adds about 1 ms of user and 1 ms of system time a frame in this process, in
  VideoToolbox's client (an XPC message and a Mach port for the surface per frame). Low-latency
  and standard rate control cost the same. H.264 costs the same.
- **60 fps motion, 2940×1846 HEVC** (a 1470×923-point window at 2x): 57 to 58 fps, 17 ms per
  encode, and the same CPU as at 1280×864: the per-frame cost doesn't grow with the picture, as
  nothing touches the pixels on the CPU. Boxed to 1280×802, 8 to 12 ms per encode. With one frame
  in flight, an encode near 17 ms is the ceiling for 60 fps.
- WindowServer's CPU rose by roughly 80 ms a second while a 60 fps window was captured, against
  the same window uncaptured; the whole machine's other work makes this a rough figure.
- The first second of any stream costs more (about 120 ms of CPU): process start, ScreenCaptureKit
  setup, the encoder session, and the start burst above.
