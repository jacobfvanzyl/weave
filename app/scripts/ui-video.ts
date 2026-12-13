// Optional real WebCodecs check for the synthetic encoder output from OffscreenTests.swift.
// The Host forwards each FORMAT as JSON and each FRAME as its kind followed by its payload.
import { webViewCodecs } from '../src/screen/codecs';
import { parseFrame } from '../src/screen/frame';
import { ScreenPlayer } from '../src/screen/player';
import { webCodecsDecoder } from '../src/screen/webcodecs';

async function play(bytes: Uint8Array) {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('Canvas rendering is unavailable.');
  const pixels: number[][] = [];
  const corners: number[][][] = [];
  let received: (() => void) | undefined;
  let retry: (() => void) | undefined;
  let failure: Error | undefined;
  const player = new ScreenPlayer({
    decoder: webCodecsDecoder,
    draw(picture) {
      canvas.width = picture.displayWidth;
      canvas.height = picture.displayHeight;
      context.drawImage(picture, 0, 0);
      const rgba = context.getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data;
      pixels.push([canvas.width, canvas.height, ...rgba]);
      // The helper draws each patch one eighth of the image in from the corner.
      corners.push([[1, 1], [7, 1], [1, 7], [7, 7]].map(([x, y]) =>
        Array.from(context.getImageData(canvas.width * x / 8, canvas.height * y / 8, 1, 1).data)));
      received?.();
    },
    askKeyframe() { retry?.(); },
    failed(message) { failure = new Error(message); received?.(); },
  });

  const view = new DataView(bytes.buffer);
  try {
    for (let offset = 0; offset < bytes.length;) {
      const kind = view.getUint8(offset);
      const start = offset + 5;
      offset = start + view.getUint32(offset + 1);
      if (offset > bytes.length) throw new Error('Truncated helper record.');
      if (kind === 1) {
        player.format(JSON.parse(new TextDecoder().decode(bytes.subarray(start, offset))));
      } else {
        const message = bytes.slice(start - 1, offset);
        message[0] = kind;
        const frame = parseFrame(message);
        if (!frame?.keyframe) throw new Error('Expected a keyframe from the synthetic display.');
        // Each render must complete before a resize. On a hardware decoder refusal the
        // player asks for a new keyframe. Replay the current one as a still desktop would.
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('Timed out waiting for WebCodecs.')), 5_000);
          received = () => { clearTimeout(timeout); resolve(); };
          retry = () => queueMicrotask(() => player.frame(frame));
          player.frame(frame);
        });
        received = retry = undefined;
      }
      if (failure) throw failure;
    }
    return { pixels, corners, retries: player.counts.keyframesAsked };
  } finally {
    player.close();
  }
}

/** Calls to fetch here are answered from local fixtures by ui-check.ts. */
export async function checkVideo() {
  const results = [];
  for (const codec of await webViewCodecs()) {
    const file = await fetch('/' + codec + '.bin');
    if (!file.ok) throw new Error('Could not load the synthetic ' + codec + ' stream.');
    results.push({ codec, ...await play(new Uint8Array(await file.arrayBuffer())) });
  }
  return results;
}
