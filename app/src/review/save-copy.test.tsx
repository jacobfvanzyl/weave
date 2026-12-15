import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { SaveCopy } from './file-contents';

afterEach(() => vi.unstubAllGlobals());

it.each(['mac', 'ios'])('offers the %s save picker for the displayed bytes only after a click', async (device) => {
  const user = userEvent.setup();
  vi.stubGlobal('isTauri', true);
  vi.stubGlobal('__WEAVE_DEVICE__', device);
  const invoke = vi.fn().mockRejectedValueOnce(new Error('file:///private/secret')).mockResolvedValue(undefined);
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
  const bytes = new Uint8Array([0, 10, 255, 8]);
  const file = Object.assign(new File([bytes], 'café #1.zip'), { arrayBuffer: async () => bytes.buffer });
  render(<SaveCopy file={file} url="blob:fixture" />);
  expect(invoke).not.toHaveBeenCalled();
  expect(screen.queryByRole('link')).toBeNull();
  const save = screen.getByRole('button', { name: 'Save copy' });
  await user.click(save);
  expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t save this copy.');
  expect(document.body).not.toHaveTextContent('secret');
  expect(invoke).toHaveBeenCalledWith('save_copy', bytes, { headers: { 'x-weave-name': 'caf%C3%A9%20%231.zip' } });
  await user.click(save);
  await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole('alert')).toBeNull();
});
