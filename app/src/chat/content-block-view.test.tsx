import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { coalesceContentBlocks, ContentBlocksView } from './content-block-view';
import { PhotoDraft } from './image-gallery';
import { OpenFile } from '@/review/file-target';
import { FileViewer } from '@/review/file-viewer';

const photo = (uri: string) => ({ type: 'image', mimeType: 'image/png', data: 'AA==', uri } as const);
const text = (text: string) => ({ type: 'text', text } as const);

it('opens explicit file resources through this Thread and keeps web resources behind confirmation', async () => {
  const user = userEvent.setup();
  const open = vi.fn();
  render(<OpenFile.Provider value={open}><ContentBlocksView blocks={[
    { type: 'resource_link', name: 'Changes', uri: 'file:///work/My%20Project/a.ts#L7-L9' },
    { type: 'resource_link', name: 'Manual', uri: 'https://example.org/manual.pdf' },
  ]} /></OpenFile.Provider>);
  expect(open).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Changes' }));
  expect(open).toHaveBeenCalledWith(expect.objectContaining({
    path: '/work/My Project/a.ts', location: ':7–9', destination: 'file:///work/My%20Project/a.ts#L7-L9',
  }), expect.any(HTMLElement));
  await user.click(screen.getByRole('link', { name: 'Manual' }));
  expect(await screen.findByRole('alertdialog')).toHaveTextContent('example.org');
  expect(open).toHaveBeenCalledTimes(1);
});

it('offers only the displayed original in the reply gallery, including after navigation', async () => {
  const user = userEvent.setup();
  const image = (name: string) => ({ ...photo(name), data: btoa('\x89PNG\r\n\x1a\n' + name) });
  render(<ContentBlocksView blocks={[image('left.png'), image('right.png')]} />);
  expect(screen.queryByText('Save copy')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Show left.png' }));
  const save = () => screen.findByRole('link', { name: 'Save copy' });
  expect(await save()).toHaveAttribute('download', 'left.png');
  const previous = (await save()).getAttribute('href');
  await user.keyboard('{ArrowRight}');
  expect(await save()).toHaveAttribute('download', 'right.png');
  expect((await save()).getAttribute('href')).not.toBe(previous);
});

it('plays only inline bytes, pauses media outside the transcript and leaves unsupported attachments downloadable', async () => {
  let observe!: (entries: Pick<IntersectionObserverEntry, 'isIntersecting'>[]) => void;
  const stop = vi.fn();
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: typeof observe) { observe = callback; }
    observe() {}
    disconnect = stop;
  });
  const capture = vi.spyOn(URL, 'revokeObjectURL');
  try {
    const clip = { uri: 'https://untrusted.invalid/clip.mp4', mimeType: 'video/mp4', blob: btoa('\x00\x00\x00\x1cftypisom') };
    const archive = { uri: 'file:///p/archive.bin', mimeType: 'application/octet-stream', blob: btoa('\x00\x00x') };
    const { unmount } = render(<ContentBlocksView blocks={[
      { type: 'resource', resource: clip },
      { type: 'resource', resource: archive },
      { type: 'resource', resource: { ...clip, blob: '!!!', uri: 'file:///p/broken.mp4' } },
    ]} />);
    const video = await screen.findByLabelText<HTMLVideoElement>('clip.mp4');
    expect(screen.getByText('video/mp4 · 12 B')).toBeVisible();
    expect(screen.getByText('application/octet-stream · 3 B')).toBeVisible();
    expect(video).toHaveAttribute('controls');
    expect(video.autoplay).toBe(false);
    expect(video.src).toMatch(/^blob:/);
    expect(document.querySelector('[src^="https://"]')).toBeNull();
    const pause = vi.spyOn(video, 'pause');
    observe([{ isIntersecting: false }]);
    expect(pause).toHaveBeenCalled();
    expect(screen.getAllByRole('link', { name: 'Save copy' }).map((link) => link.getAttribute('download'))).toEqual(['clip.mp4', 'archive.bin']);
    expect(screen.getByText(/invalid attachment/i)).toBeVisible();
    const src = video.src;
    unmount();
    expect(capture).toHaveBeenCalledWith(src);
    expect(stop).toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    capture.mockRestore();
  }
});

it.each(['reply', 'file'])('marks up a %s copy and returns to the draft with the original intact', async (origin) => {
  const user = userEvent.setup();
  const attach = vi.fn();
  const context = {
    canvas: { width: 640, height: 480 },
    drawImage: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(),
    strokeText: vi.fn(), fillText: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(),
  };
  const canvas = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
  const blob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done) => done(new Blob(['marked'], { type: 'image/png' })));
  try {
    const original = photo('frame.png');
    const info = { path: '/work/frame.png', size: 8, revision: 'rev1', outside: false };
    const preview = vi.fn().mockResolvedValueOnce({ ...info, ticket: 'read' })
      .mockResolvedValueOnce({ ...info, data: btoa('\x89PNG\r\n\x1a\n') });
    render(<PhotoDraft.Provider value={attach}><FileViewer online host="Lab" preview={preview}>
      <ContentBlocksView blocks={origin === 'reply' ? [original] : [{ type: 'resource_link', name: 'Frame', uri: 'frame.png' }]} />
    </FileViewer></PhotoDraft.Provider>);
    if (origin === 'file') await user.click(screen.getByRole('button', { name: 'Frame' }));
    await user.click(await screen.findByRole('button', { name: 'Show frame.png' }));
    const dialog = within(screen.getAllByRole('dialog').at(-1)!);
    const image = dialog.getByRole('img', { name: 'frame.png' });
    Object.defineProperties(image, { naturalWidth: { value: 640 }, naturalHeight: { value: 480 } });
    fireEvent.load(image);
    await user.click(dialog.getByRole('button', { name: 'Mark up' }));
    const surface = dialog.getByLabelText('Image markup');
    surface.focus();
    await user.keyboard('{Enter}{ArrowRight}{ArrowDown}{Enter}');
    await user.click(dialog.getByRole('button', { name: 'Blue' }));
    await user.type(dialog.getByRole('textbox', { name: 'Label' }), 'Here');
    surface.focus();
    await user.keyboard('{ArrowRight}{Enter}');
    expect(context.fillText).toHaveBeenCalledWith('Here', expect.any(Number), expect.any(Number));
    expect(context.lineTo).toHaveBeenCalled();
    expect(attach).not.toHaveBeenCalled();
    await user.click(dialog.getByRole('button', { name: 'Add to draft' }));
    await waitFor(() => expect(attach).toHaveBeenCalledTimes(1));
    const copy = attach.mock.calls[0][0] as File;
    expect(copy.name).toBe('frame-marked.png');
    expect(copy.type).toBe('image/png');
    expect(original).toEqual(photo('frame.png'));
    expect(screen.queryByRole('dialog')).toBeNull();
  } finally {
    blob.mockRestore();
    canvas.mockRestore();
  }
});

it('preserves authored positions on stream and replay and navigates only adjacent pictures', async () => {
  const user = userEvent.setup();
  const blocks = [text('First'), photo('a.png'), photo('b.png'), text('Next'), photo('c.png')];
  const { container, rerender } = render(<ContentBlocksView isStreaming blocks={blocks.slice(0, 3)} />);
  const order = () => [...container.firstElementChild!.children].map((node) =>
    node.querySelector('button')?.getAttribute('aria-label') ?? node.textContent);
  expect(order()).toEqual(['First', 'Show a.png']);
  rerender(<ContentBlocksView blocks={blocks} />);
  expect(order()).toEqual(['First', 'Show a.png', 'Next', 'Show c.png']);
  expect(screen.getByRole('img', { name: 'a.png' })).toHaveClass('object-contain');
  const opener = screen.getByRole('button', { name: 'Show a.png' });
  await user.click(opener);
  const gallery = within(await screen.findByRole('dialog', { name: 'a.png' }));
  expect(gallery.getByText('1 of 2')).toBeVisible();
  await user.keyboard('{ArrowRight}');
  const image = await gallery.findByRole('img', { name: 'b.png' });
  await user.click(gallery.getByRole('button', { name: 'Zoom in' }));
  expect(gallery.getByText(/125%/)).toBeVisible();
  fireEvent.error(image);
  expect(gallery.getByRole('alert')).toHaveTextContent('b.png');
  await user.click(gallery.getByRole('button', { name: 'Previous image' }));
  expect(await gallery.findByRole('img', { name: 'a.png' })).toBeVisible();
  await user.keyboard('{Escape}');
  await waitFor(() => expect(opener).toHaveFocus());
  rerender(<ContentBlocksView blocks={blocks} prompt />);
  expect(order()).toEqual(['First', 'Next', 'Show a.png']);
  rerender(<ContentBlocksView blocks={[photo('only.png')]} />);
  expect(screen.getByRole('button', { name: 'Show only.png' })).toBeVisible();
});

describe('coalesceContentBlocks', () => {
  it('joins adjacent streamed text while preserving rich-content boundaries', () => {
    expect(coalesceContentBlocks([
      { type: 'text', text: 'A **streamed' },
      { type: 'text', text: ' message**' },
      { type: 'image', mimeType: 'image/png', data: 'AA==' },
      { type: 'text', text: 'After' },
      { type: 'text', text: ' image' },
    ])).toEqual([
      { type: 'text', text: 'A **streamed message**' },
      { type: 'image', mimeType: 'image/png', data: 'AA==' },
      { type: 'text', text: 'After image' },
    ]);
  });
});
