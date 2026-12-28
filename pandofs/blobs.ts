// The PFS1 blob namespace is independent of a Working Tree. Names and
// admission belong to the caller. Never use a digest as an access token.
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  createReadStream,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

export type BlobRef = { digest: string; bytes: number };

export function blobs(root: string) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = lstatSync(root);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || dir.mode & 0o077)
    throw Error("Private blob directory required");
  function path(id: string) {
    if (!/^[0-9a-f]{64}$/.test(id)) throw Error("Invalid blob reference");
    return join(root, "v1/sha256/blob", id.slice(0, 2), id.slice(2));
  }
  function stage() {
    const temp = join(root, ".upload-" + randomUUID());
    const hash = createHash("sha256");
    let fd = openSync(temp, "wx", 0o600),
      bytes = 0;
    let removed = false;
    function discard() {
      if (fd >= 0) closeSync(fd);
      fd = -1;
      if (!removed) unlinkSync(temp);
      removed = true;
    }
    return {
      temp,
      discard,
      write(data: Uint8Array) {
        if (writeSync(fd, data) !== data.length) throw Error("Incomplete blob write");
        hash.update(data);
        bytes += data.length;
      },
      finish() {
        fsyncSync(fd);
        closeSync(fd);
        fd = -1;
        const ref = { digest: hash.digest("hex"), bytes };
        return {
          ref,
          publish() {
            const leaf = path(ref.digest);
            mkdirSync(join(leaf, ".."), { recursive: true, mode: 0o700 });
            try {
              linkSync(temp, leaf);
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
              const existing = lstatSync(leaf);
              if (!existing.isFile() || existing.size !== ref.bytes) throw Error("Invalid existing blob");
            }
            const directory = openSync(join(leaf, ".."), "r");
            try {
              fsyncSync(directory);
            } finally {
              closeSync(directory);
            }
          },
        };
      },
    };
  }

  const verified = new Map<string, string>();
  async function verify(ref: BlobRef, signal?: AbortSignal) {
    const file = path(ref.digest);
    const stat = lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.size !== BigInt(ref.bytes)) throw Error("Missing blob");
    const identity = [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join("/");
    if (verified.get(file) !== identity) {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
      if (hash.digest("hex") !== ref.digest) throw Error("Damaged blob");
      verified.set(file, identity);
    }
    return file;
  }
  function range(file: string, offset: number, length: number) {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const buffer = Buffer.alloc(length);
      return buffer.subarray(0, readSync(fd, buffer, 0, length, offset));
    } finally {
      closeSync(fd);
    }
  }
  return { stage, verify, range };
}
