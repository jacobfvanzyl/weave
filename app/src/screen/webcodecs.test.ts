import { afterEach, describe, expect, it, vi } from 'vitest';
import { webCodecsDecoder } from './webcodecs';

afterEach(() => vi.unstubAllGlobals());

describe('the WebCodecs screen decoder', () => {
  it.each(['OperationError', 'NotSupportedError', 'synchronous'])('retries a rejected hardware preference (%s) with automatic decoding', (failure) => {
    const preferences: unknown[] = [];
    vi.stubGlobal('VideoDecoder', class {
      readonly handlers: VideoDecoderInit;
      state = 'unconfigured';
      constructor(handlers: VideoDecoderInit) { this.handlers = handlers; }
      configure(config: VideoDecoderConfig) {
        preferences.push(config.hardwareAcceleration);
        if (config.hardwareAcceleration === 'prefer-hardware') {
          this.state = 'closed';
          if (failure === 'synchronous') throw new Error('Hardware unavailable');
          this.handlers.error(new DOMException('Unsupported configuration', failure));
          return;
        }
        this.state = 'configured';
      }
      reset() { this.state = 'unconfigured'; }
      close() { this.state = 'closed'; }
    });
    const format = { codec: 'avc1.4D0028', width: 1280, height: 800, description: new Uint8Array([1, 2, 3]) };
    const error = vi.fn();
    const decoder = webCodecsDecoder({ output: vi.fn(), error });
    decoder.configure(format);
    if (failure !== 'synchronous') {
      expect(error).toHaveBeenCalledOnce();
      decoder.reset();
      decoder.configure(format);
    }
    expect(preferences).toEqual(['prefer-hardware', 'no-preference']);
    decoder.close();
  });
});
