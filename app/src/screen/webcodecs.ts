// The player's decoder, WebCodecs' `VideoDecoder` (WVE-236): hardware preferred, tuned for latency.
// A decoder that failed is closed for good, so starting over makes a new one; one that refused to
// prefer hardware starts over without the preference.
import type { Decoder, DecoderFactory } from './player';

export const webCodecsDecoder: DecoderFactory<VideoFrame> = ({ output, error }) => {
  let hardware = true;
  const make = () => new VideoDecoder({
    output,
    error: (cause) => {
      // Chromium can report an unsupported hardware configuration as OperationError even
      // when the codec probe succeeded. Retry with the same policy as the capability probe.
      if (cause.name === 'NotSupportedError' || cause.name === 'OperationError') hardware = false;
      error(cause);
    },
  });
  let decoder = make();
  const decoding: Decoder = {
    configure({ codec, width, height, description }) {
      const config = {
        codec,
        codedWidth: width,
        codedHeight: height,
        description,
        optimizeForLatency: true,
      };
      try {
        decoder.configure({ ...config, hardwareAcceleration: hardware ? 'prefer-hardware' : 'no-preference' });
      } catch (cause) {
        if (!hardware) throw cause;
        hardware = false;
        if (decoder.state === 'closed') decoder = make();
        decoder.configure({ ...config, hardwareAcceleration: 'no-preference' });
      }
    },
    decode({ keyframe, timestamp, data }) {
      decoder.decode(new EncodedVideoChunk({ type: keyframe ? 'key' : 'delta', timestamp, data }));
    },
    get queueSize() {
      return decoder.decodeQueueSize;
    },
    reset() {
      if (decoder.state === 'closed') decoder = make();
      else decoder.reset();
    },
    close() {
      if (decoder.state !== 'closed') decoder.close();
    },
  };
  return decoding;
};

/** Whether this web view has WebCodecs' video decoder at all. */
export const hasVideoDecoder = () => typeof (globalThis as { VideoDecoder?: unknown }).VideoDecoder === 'function';
