// Only ?mock=desktop imports this. Exercise WebCodecs, the wire format and the real player without
// a Mac, Screen Recording access, or images of anyone’s work. There is no fallback in a live stream.
import { HOST_PROTOCOL, type ScreenWindow } from '@/host/protocol';

type Size = { width: number; height: number };

function picture(windows: ScreenWindow[], typed: string, { width, height }: Size, tiled: boolean) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const pen = canvas.getContext('2d');
  if (!pen) return;
  pen.save();
  pen.scale(width / 1280, height / 800);
  const sky = pen.createLinearGradient(250, 0, 870, 800);
  sky.addColorStop(0, '#172141');
  sky.addColorStop(.6, '#554d92');
  sky.addColorStop(1, '#d397ad');
  pen.fillStyle = sky;
  pen.fillRect(0, 0, 1280, 800);
  for (const [index, color] of ['#8e92d5', '#60649f', '#383e77', '#23284d'].entries()) {
    pen.beginPath();
    pen.moveTo(0, 290 + index * 106);
    pen.bezierCurveTo(330, 170 + index * 140, 640, 920 - index * 56, 1280, 425 + index * 106);
    pen.lineTo(1280, 800);
    pen.lineTo(0, 800);
    pen.fillStyle = color;
    pen.fill();
  }
  pen.restore();
  const extent = Math.max(400, ...windows.map((win) => win.app === 'Calculator' ? 376 : 740)) + (windows.length - 1) * 236;
  const scale = Math.min(width / (extent + 115), height / (738 + windows.length * 36));
  pen.fillStyle = '#eeefff';
  pen.font = `500 ${Math.max(14, Math.min(28, width / 24, height / 14))}px system-ui`;
  pen.fillText('Simulated desktop', 24, Math.min(45, height * .08));
  const columns = width > height ? windows.length : 1;
  const rows = columns === 1 ? windows.length : 1;
  for (const [index, win] of windows.entries()) {
    const calc = win.app === 'Calculator';
    const wide = calc ? 376 : 740;
    pen.save();
    const offset = index - (windows.length - 1) / 2;
    if (tiled) {
      const w = width / columns;
      const h = (height - 58) / rows;
      const fit = Math.min((w - 26) / wide, (h - 26) / 538);
      pen.translate(w * (index % columns + 0.5), 58 + h * (Math.floor(index / columns) + 0.5));
      pen.scale(fit, fit);
      pen.translate(-wide / 2, -269);
    } else {
      pen.translate(width / 2, height / 2);
      pen.scale(scale, scale);
      pen.translate(-wide / 2 + offset * 236, -269 + offset * 36);
    }
    pen.shadowColor = '#10102999';
    pen.shadowBlur = 48;
    pen.shadowOffsetY = 15;
    pen.fillStyle = calc ? '#20212e' : '#fffdf9';
    pen.beginPath();
    pen.roundRect(0, 0, wide, 538, 28);
    pen.fill();
    pen.shadowColor = 'transparent';
    for (const [i, color] of ['#ff6961', '#ffc15a', '#56c783'].entries()) {
      pen.fillStyle = color;
      pen.beginPath();
      pen.arc(30 + 26 * i, 30, 8, 0, 2 * Math.PI);
      pen.fill();
    }
    pen.fillStyle = calc ? '#eff0f7' : '#565664';
    pen.textAlign = 'center';
    pen.fillText(win.app, wide / 2, 38);
    if (calc) {
      pen.font = '400 62px system-ui';
      pen.textAlign = 'right';
      pen.fillText(typed.slice(-8) || '42', wide - 32, 140, wide - 64);
      pen.font = '500 32px system-ui';
      pen.textAlign = 'center';
      for (const [i, key] of [...'789÷456×123−0.=+'].entries()) {
        const x = 56 + (i % 4) * 88;
        const y = 208 + Math.floor(i / 4) * 88;
        pen.fillStyle = i % 4 === 3 ? '#ef8b39' : '#414351';
        pen.beginPath();
        pen.arc(x, y, 38, 0, 2 * Math.PI);
        pen.fill();
        pen.fillStyle = '#fff';
        pen.fillText(key, x, y + 12);
      }
    } else {
      pen.textAlign = 'left';
      pen.fillStyle = '#23232e';
      pen.font = 'bold 44px system-ui';
      pen.fillText(win.title, 48, 145);
      pen.font = '32px system-ui';
      const lines = win.app === 'Notes' ? ['Milk', 'Coffee', 'Oats'] : ['Session guide', 'Working with Blocks', 'Starting a new worktree'];
      [...lines, typed].forEach((line, i) => pen.fillText(line, 48, 227 + i * 66, wide - 96));
    }
    pen.restore();
  }
  return canvas;
}

/** Encode an independent picture for each change in the scripted stream. */
export async function demoFrame(windows: ScreenWindow[], typed: string, { width, height }: Size, tiled: boolean, deliver: (data: string | ArrayBuffer) => void) {
  const canvas = picture(windows, typed, { width, height }, tiled);
  if (!canvas) return;
  const encoder = new VideoEncoder({
    error: () => {},
    output: (chunk, metadata) => {
      const config = metadata?.decoderConfig;
      const desc = config?.description;
      if (!config || !desc) return;
      const bytes = ArrayBuffer.isView(desc) ? new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength) : new Uint8Array(desc);
      const description = btoa(String.fromCharCode(...bytes));
      deliver(JSON.stringify({ format: { codec: config.codec, width, height, description } }));
      const wire = HOST_PROTOCOL.screenStream;
      const data = new Uint8Array(wire.frameHeader + chunk.byteLength);
      data[0] = wire.frame;
      data[1] = wire.keyframe;
      new DataView(data.buffer).setBigUint64(2, BigInt(chunk.timestamp));
      chunk.copyTo(data.subarray(wire.frameHeader));
      deliver(data.buffer);
    },
  });
  const frame = new VideoFrame(canvas, { timestamp: Math.floor(performance.now() * 1000) });
  try {
    encoder.configure({ codec: 'avc1.4D0028', width, height, bitrate: 7_000_000, framerate: 24, latencyMode: 'realtime', avc: { format: 'avc' } });
    encoder.encode(frame, { keyFrame: true });
    await encoder.flush();
  } finally {
    frame.close();
    if (encoder.state !== 'closed') encoder.close();
  }
}
