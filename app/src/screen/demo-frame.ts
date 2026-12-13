// The desktop fixture runs on the viewing device. A viewer needs a decoder only.
// iOS simulators in particular may expose VideoDecoder without a usable VideoEncoder.
// Send a small description of each synthetic picture to the fixture's decoder. The
// separate ui-video check exercises the Mac encoder and the real WebCodecs decoder.
import { HOST_PROTOCOL, type ScreenWindow } from '@/host/protocol';
import type { DecoderFactory } from './player';

type Size = { width: number; height: number };

type Layout = { windows: Pick<ScreenWindow, 'app' | 'id'>[]; size: Size; tiled: boolean };

/** Draw and select simulated windows from the same rectangles, including after a rotation. */
function frames({ windows, size: { width, height }, tiled }: Layout) {
  const columns = width > height ? windows.length : 1;
  const rows = columns === 1 ? windows.length : 1;
  const widths = windows.map((win) => win.app === 'Calculator' ? 376 : 740);
  const extent = Math.max(400, ...widths) + (windows.length - 1) * 236;
  return widths.map((wide, index) => {
    const w = width / columns;
    const h = (height - 58) / rows;
    const offset = index - (windows.length - 1) / 2;
    const scale = tiled ? Math.min((w - 26) / wide, (h - 26) / 538)
      : Math.min(width / (extent + 115), height / (738 + windows.length * 36));
    const cx = tiled ? w * (index % columns + 0.5) : width / 2 + offset * 236 * scale;
    const cy = tiled ? 58 + h * (Math.floor(index / columns) + 0.5) : height / 2 + offset * 36 * scale;
    return { wide, scale, x: cx - wide / 2 * scale, y: cy - 269 * scale };
  });
}

export function demoWindowAt(layout: Layout, point: { x: number; y: number }) {
  const px = point.x * layout.size.width;
  const py = point.y * layout.size.height;
  const placed = frames(layout);
  for (let i = placed.length - 1; i >= 0; i--) {
    const { x, y, wide, scale } = placed[i];
    if (px >= x && py >= y && px < x + wide * scale && py < y + 538 * scale) return layout.windows[i].id;
  }
}

function picture(scene: Scene) {
  const { windows, size: { width, height } } = scene;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const pen = canvas.getContext('2d');
  if (!pen) return;
  if (scene.appWindow && windows[0]) {
    const { app, title, id } = windows[0];
    const scale = Math.min(width / 530, height / 378, 2);
    const w = width / scale;
    pen.scale(scale, scale);
    pen.fillStyle = '#171923';
    pen.fillRect(0, 0, w, height / scale);
    pen.fillStyle = '#282936';
    pen.fillRect(0, 0, w, 46);
    for (const [i, color] of ['#fd6b68', '#f6be56', '#62c787'].entries()) {
      pen.fillStyle = color;
      pen.beginPath();
      pen.arc(18 + 17 * i, 23, 5.5, 0, 2 * Math.PI);
      pen.fill();
    }
    pen.fillStyle = '#373945';
    pen.beginPath();
    pen.roundRect(w * .23, 9, w * .54, 28, 8);
    pen.fill();
    pen.fillStyle = '#d9d9eb';
    pen.font = '500 13px system-ui';
    pen.textAlign = 'center';
    pen.fillText(app === 'Safari' ? 'weave.test' : app, w / 2, 28);
    pen.textAlign = 'left';
    const x = Math.max(32, (w - 560) / 2);
    pen.fillStyle = '#aaabca';
    pen.fillText(`Simulated ${app} window`, x, 88);
    pen.font = '600 30px system-ui';
    pen.fillStyle = '#f5f4ff';
    pen.fillText(title || app, x, 136);
    pen.font = '500 16px system-ui';
    const topics = app === 'Notes' ? ['Milk', 'Coffee', 'Oats'] : ['Working with Blocks', 'Keeping a window with a Session', 'Switching between devices'];
    for (const [i, label] of topics.entries()) {
      pen.fillStyle = '#2c3040';
      pen.fillRect(x, 162 + 49 * i, w - 2 * x, 1);
      pen.fillStyle = '#baa9ff';
      pen.fillText(`0${i + 1}`, x, 193 + 49 * i);
      pen.fillStyle = '#e1e3f4';
      pen.fillText(label, x + 44, 193 + 49 * i);
    }
    pen.fillText(scene.typed[id] ?? '', x, 338);
    return canvas;
  }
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
  pen.fillStyle = '#eeefff';
  pen.font = `500 ${Math.max(14, Math.min(28, width / 24, height / 14))}px system-ui`;
  pen.fillText('Simulated desktop', 24, Math.min(45, height * .08));
  const placed = frames(scene);
  for (const [index, win] of windows.entries()) {
    const calc = win.app === 'Calculator';
    const typed = scene.typed[win.id] ?? '';
    const { wide, scale, x, y } = placed[index];
    pen.save();
    pen.translate(x, y);
    pen.scale(scale, scale);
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

/** This packet stays in the scripted socket. No live connection uses the demo decoder. */
type Scene = { appWindow?: boolean; windows: ScreenWindow[]; typed: Record<number, string>; size: Size; tiled: boolean };

export function demoFrame(scene: Scene, deliver: (data: string | ArrayBuffer) => void) {
  const wire = HOST_PROTOCOL.screenStream;
  const content = new TextEncoder().encode(JSON.stringify(scene));
  const data = new Uint8Array(wire.frameHeader + content.length);
  data[0] = wire.frame;
  data[1] = wire.keyframe;
  new DataView(data.buffer).setBigUint64(2, BigInt(Math.floor(performance.now() * 1000)));
  data.set(content, wire.frameHeader);
  deliver(JSON.stringify({ format: { codec: 'demo', ...scene.size, description: '' } }));
  deliver(data.buffer);
}

export const demoDecoder: DecoderFactory<VideoFrame> = ({ output }) => ({
  configure(format) {
    if (format.codec !== 'demo') throw new Error('Expected a simulated desktop.');
  },
  decode({ data, timestamp }) {
    const scene: Scene = JSON.parse(new TextDecoder().decode(data));
    const canvas = picture(scene);
    if (!canvas) throw new Error('The simulated desktop needs a drawing context.');
    output(new VideoFrame(canvas, { timestamp }));
  },
  queueSize: 0,
  reset() {},
  close() {},
});
