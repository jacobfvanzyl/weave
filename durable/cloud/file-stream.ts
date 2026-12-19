// Internal RPC from the Tree to the Dispatcher or Compute. Only the
// production adapter imports the private PandoFS service.
export type FileRequest = { project?: string; path: string; revision?: string; offset: number };
export type FileStream = {
  base: { revision: number; revisionId: string };
  path: string;
  revision: string;
  id: string;
  size: number;
  executable: boolean;
  offset: number;
  length: number;
  body: ReadableStream<Uint8Array>;
};
export type FileFailure = 400 | 403 | 404 | 416 | 429 | 503;
export type OpenFile = (request: FileRequest) => Promise<FileStream | FileFailure>;

// Workerd can split RPC into 4 KiB fragments. Fill one consumer-sized buffer
// in the runtime. Reading the next block waits for the current consumer and
// the final block is withheld until clean EOF. Early return cancels upstream.
export async function* fileBlocks(file: FileStream, blockSize: number) {
  const reader = file.body.getReader({ mode: "byob" });
  // Node uses the standard min option. Workers exposes readAtLeast.
  const read: (view: Uint8Array, options: { min: number }) => Promise<ReadableStreamReadResult<Uint8Array>> =
    reader.read.bind(reader);
  try {
    let left = file.length;
    while (left > 0) {
      const n = Math.min(left, blockSize);
      const bytes = new Uint8Array(n);
      const { value, done } =
        typeof reader.readAtLeast === "function"
          ? await reader.readAtLeast(n, bytes)
          : await read(bytes, { min: n });
      if (done || value.byteLength !== n) throw Error("Truncated file stream");
      left -= n;
      if (!left && !(await reader.read(new Uint8Array(1))).done) throw Error("Unexpected file data");
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
