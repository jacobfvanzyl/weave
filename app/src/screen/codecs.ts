// What this web view decodes, for a screen stream's `Open` (WVE-236): HEVC, then H.264, as far as
// `VideoDecoder.isConfigSupported` says. WebCodecs video came to Safari in 16.4, HEVC in 17.4.
import type { ScreenCodec } from '@/host/protocol';

/** As much of `VideoDecoder` as finding out takes. */
export type DecoderSupport = {
  isConfigSupported(config: { codec: string; codedWidth?: number; codedHeight?: number; optimizeForLatency?: boolean }): Promise<{ supported?: boolean }>;
};

/** A codec string of each family, at a level a window of a large display needs. */
export const PROBES: Record<ScreenCodec, string> = {
  hevc: 'hvc1.1.6.L153.B0',
  h264: 'avc1.640033',
};

const PREFERRED: ScreenCodec[] = ['hevc', 'h264'];

/** The families `support` decodes, preferred first; none without WebCodecs. */
export async function decodableCodecs(support: DecoderSupport | undefined): Promise<ScreenCodec[]> {
  if (!support) return [];
  const found = await Promise.all(PREFERRED.map(async (codec) => {
    try {
      const { supported } = await support.isConfigSupported({ codec: PROBES[codec], codedWidth: 1920, codedHeight: 1080, optimizeForLatency: true });
      return supported === true;
    } catch {
      return false;
    }
  }));
  return PREFERRED.filter((_, at) => found[at]);
}

let known: Promise<ScreenCodec[]> | undefined;

/** What this web view decodes, found out once. */
export const webViewCodecs = (): Promise<ScreenCodec[]> => {
  known ??= decodableCodecs((globalThis as { VideoDecoder?: DecoderSupport }).VideoDecoder);
  return known;
};
