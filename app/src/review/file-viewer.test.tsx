import { useContext } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { HOST_PROTOCOL, type PreviewFileResponse } from '@/host/protocol';
import { reference } from '@/markdown/file-reference';
import { FileViewer } from './file-viewer';
import { OpenFile } from './file-target';

const meta = { path: '/home/note.txt', revision: 'v1', outside: true, size: 6 };
function Link() {
  const open = useContext(OpenFile);
  return <button onClick={(event) => open?.(reference('../note.txt')!, event.currentTarget)}>Open note</button>;
}
const show = (preview: () => Promise<PreviewFileResponse>) =>
  render(<FileViewer host="Lab" online preview={preview}><Link /></FileViewer>);

it('closes a file when its Working Tree changes without moving the surrounding composer or reading the new tree', async () => {
  const initial = vi.fn(async () => meta);
  const changed = vi.fn(async () => meta);
  const panel = (scope: string, preview: typeof initial) =>
    <FileViewer host="Working Tree" online scope={scope} preview={preview}><Link /><textarea aria-label="Draft" /></FileViewer>;
  const { rerender } = render(panel('first', initial));
  const draft = screen.getByRole('textbox');
  await userEvent.setup().click(screen.getByText('Open note'));
  await screen.findByRole('dialog');
  expect(initial).toHaveBeenCalledOnce();
  rerender(panel('second', changed));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(changed).not.toHaveBeenCalled();
  expect(screen.getByRole('textbox')).toBe(draft);
});

it('renders supplied Markdown on request, leaves HTML inert and offers an explicit download for unsupported bytes', async () => {
  const user = userEvent.setup();
  const block = (path: string, text: string) => {
    const info = { ...meta, path, size: text.length, outside: false };
    show(vi.fn().mockResolvedValueOnce({ ...info, ticket: 'read' }).mockResolvedValueOnce({ ...info, data: btoa(text) }));
  };
  block('/project/report.md', '# Hello\n\n![remote](https://invalid.test/picture.png)');
  await user.click(screen.getByText('Open note'));
  expect(await screen.findByRole('region', { name: 'File contents' })).toHaveTextContent('# Hello');
  const wrap = screen.getByRole('button', { name: 'Wrap lines' });
  expect(wrap).toHaveAttribute('aria-pressed', 'true');
  await user.click(wrap);
  expect(wrap).toHaveAttribute('aria-pressed', 'false');
  await user.click(screen.getByRole('button', { name: 'Rendered' }));
  expect(await screen.findByRole('heading', { name: 'Hello' })).toBeVisible();
  expect(document.querySelector('img')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Source' }));
  expect(screen.getByRole('button', { name: 'Wrap lines' })).toHaveAttribute('aria-pressed', 'false');
  expect(screen.getByRole('searchbox', { name: 'Find in file' })).toBeVisible();
  await user.keyboard('{Escape}');
  block('/project/page.html', '<img src="https://invalid.test"><script>alert(1)</script>');
  await user.click(screen.getAllByText('Open note').at(-1)!);
  expect(await screen.findByRole('region', { name: 'File contents' })).toHaveTextContent('<script>');
  expect(screen.queryByRole('button', { name: 'Rendered' })).toBeNull();
  expect(document.querySelector('img, iframe')).toBeNull();
  await user.keyboard('{Escape}');
  block('/project/data.zip', 'PK\u0000\u0003');
  await user.click(screen.getAllByText('Open note').at(-1)!);
  expect(await screen.findByText(/no.*preview/i)).toBeVisible();
  expect(await screen.findByRole('link', { name: 'Save copy' })).toHaveAttribute('download', 'data.zip');
});

describe('Host files', () => {
  it('confirms a resolved path again after expiry and removes a replaced file when returning to the window', async () => {
    const user = userEvent.setup();
    const preview = vi.fn()
      .mockResolvedValueOnce({ ...meta, ticket: 'old' })
      .mockRejectedValueOnce(new Error('The preview expired.'))
      .mockResolvedValueOnce({ ...meta, ticket: 'new' })
      .mockResolvedValueOnce({ ...meta, data: btoa('secret') })
      .mockResolvedValueOnce({ ...meta, revision: 'v2', ticket: 'replaced' });
    show(preview);
    await user.click(screen.getByText('Open note'));
    expect(await screen.findByText(meta.path)).toBeVisible();
    expect(preview).toHaveBeenCalledTimes(1);
    await user.click(screen.getByText('Open this file once'));
    expect(await screen.findByRole('alert')).toHaveTextContent('expired');
    await user.click(screen.getByText('Retry'));
    expect(await screen.findByText(meta.path)).toBeVisible();
    expect(preview).toHaveBeenCalledTimes(3);
    await user.click(screen.getByText('Open this file once'));
    expect(await screen.findByText('secret')).toBeVisible();
    expect(preview).toHaveBeenLastCalledWith('../note.txt', { ticket: 'new', allowOutside: true });
    fireEvent(window, new Event('focus'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/changed/i);
    expect(screen.queryByText('secret')).toBeNull();
    expect(preview).toHaveBeenCalledTimes(5);
  });

  it('stops between chunks, ignores a late completion and never requests an oversized file', async () => {
    const user = userEvent.setup();
    const large = { ...meta, outside: false, size: HOST_PROTOCOL.files.previewChunkBytes + 1 };
    const part = Promise.withResolvers<PreviewFileResponse>();
    const preview = vi.fn().mockResolvedValueOnce({ ...large, ticket: 'first' }).mockReturnValueOnce(part.promise)
      .mockResolvedValueOnce({ ...large, size: HOST_PROTOCOL.files.maxPreviewBytes + 1 });
    show(preview);
    await user.click(screen.getByText('Open note'));
    await waitFor(() => expect(preview).toHaveBeenCalledTimes(2));
    await user.click(screen.getByText('Cancel'));
    await act(async () => part.resolve({ ...large, data: btoa('a'.repeat(large.size - 1)), ticket: 'next' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('cancelled');
    expect(preview).toHaveBeenCalledTimes(2);
    await user.click(screen.getByText('Retry'));
    expect(await screen.findByText(/preview limit/)).toBeVisible();
    expect(preview).toHaveBeenCalledTimes(3);
  });
});
