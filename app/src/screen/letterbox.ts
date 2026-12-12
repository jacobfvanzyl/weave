// Where a window's picture sits in its Block (WVE-236): as large as fits, its aspect kept, centred,
// and never larger than one device pixel to each of its own, which the Host never exceeds either.

export type Size = { width: number; height: number };
export type Placed = { left: number; top: number; width: number; height: number };

/**
 * The picture of `frame` pixels in a box of `box` CSS pixels, at `ratio` device pixels to the CSS
 * pixel: as CSS pixels from the box's corner. Nothing to place gives an empty rectangle.
 */
export function letterbox(box: Size, frame: Size, ratio = 1): Placed {
  if (box.width <= 0 || box.height <= 0 || frame.width <= 0 || frame.height <= 0 || ratio <= 0) {
    return { left: 0, top: 0, width: 0, height: 0 };
  }
  const scale = Math.min(box.width / frame.width, box.height / frame.height, 1 / ratio);
  const width = frame.width * scale;
  const height = frame.height * scale;
  return { left: (box.width - width) / 2, top: (box.height - height) / 2, width, height };
}

/** A box of CSS pixels as whole device pixels, at least one each way: the size a stream asks for. */
export const devicePixels = (box: Size, ratio: number): Size => ({
  width: Math.max(1, Math.round(box.width * ratio)),
  height: Math.max(1, Math.round(box.height * ratio)),
});
