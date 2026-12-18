// PFS1 development objects and references. The R2 bucket is a single
// synthetic repository. Only a reserved Working Tree can address it.
import { Buffer } from "node:buffer";
import { decode, digest, encode, type BlobId, type DirectoryId, type Entry } from "@pandofs/contracts";
import { TreeError } from "@pandofs/contracts/sdk";
import { relativePath } from "../../durable/native/file-policy.ts";
import type { File } from "../../durable/cloud/checkout.ts";
import { generatedDirectory, privatePath } from "../paths.ts";

export function check(ok: unknown, reason = "invalid"): asserts ok {
  if (!ok) throw new TreeError(reason);
}
export function allowed(path: string) {
  return (
    relativePath(path) &&
    !!path &&
    path !== "." &&
    !privatePath(path) &&
    Buffer.byteLength(path) <= 512 &&
    !/[\p{Cc}]/u.test(path) &&
    path.split("/").length <= 12 &&
    path.split("/").every((part) => !generatedDirectory(part) && Buffer.byteLength(part) <= 200)
  );
}
const key = (kind: "blob" | "directory", hash: string) =>
  `v1/sha256/${kind}/${hash.slice(0, 2)}/${hash.slice(2)}`;
const fileLimit = 256 * 1024;
const totalLimit = 1024 * 1024;
const countLimit = 64;

type Folder = Map<string, Folder | File>;
function validate(files: File[]) {
  const aliases = new Map<string, string>();
  const top: Folder = new Map();
  let bytes = 0;
  check(files.length <= countLimit, "limit");
  for (const file of files) {
    const { path } = file;
    check(allowed(path), "forbidden");
    check(file.bytes instanceof Uint8Array && typeof file.executable === "boolean");
    bytes += file.bytes.byteLength;
    check(file.bytes.byteLength <= fileLimit && bytes <= totalLimit, "limit");
    let folder = top,
      relative = "";
    const words = path.split("/");
    for (const [i, word] of words.entries()) {
      relative += "/" + word;
      const folded = relative.normalize("NFD").toUpperCase();
      check((aliases.get(folded) ?? relative) === relative, "conflict");
      aliases.set(folded, relative);
      check(aliases.size <= countLimit * 2, "limit");
      const prior = folder.get(word);
      if (i === words.length - 1) {
        check(!prior, "conflict");
        folder.set(word, file);
      } else {
        check(!prior || prior instanceof Map, "conflict");
        const next = prior ?? new Map<string, Folder | File>();
        folder.set(word, next);
        folder = next;
      }
    }
  }
  return top;
}

export function objects(bucket: R2Bucket) {
  async function read(path: string, max: number) {
    const object = await bucket.get(path);
    if (!object) return;
    if (object.size > max) {
      await object.body.cancel();
      throw new TreeError("limit");
    }
    const data = Buffer.from(await object.arrayBuffer());
    check(data.length === object.size);
    return { data, etag: object.etag };
  }

  async function immutable(path: string, bytes: Buffer) {
    const written = await bucket.put(path, bytes, { onlyIf: new Headers({ "If-None-Match": "*" }) });
    if (!written) check((await read(path, bytes.length))?.data.equals(bytes), "conflict");
  }
  async function put<K extends "blob" | "directory">(kind: K, bytes: Buffer) {
    const id = digest(kind, bytes);
    await immutable(key(kind, id), bytes);
    return id;
  }
  async function get(kind: "blob" | "directory", id: BlobId | DirectoryId) {
    const object = await read(key(kind, id), fileLimit);
    check(object && digest(kind, object.data) === id);
    return object.data;
  }
  async function pack(files: File[]) {
    // Validate the entire input before putting the first object.
    async function folder(items: Folder): Promise<DirectoryId> {
      const entries: Entry[] = [];
      for (const [name, value] of items) {
        if (value instanceof Map) {
          entries.push({ name, kind: "directory", id: await folder(value) });
        } else {
          const id = await put("blob", Buffer.from(value.bytes));
          entries.push({
            name,
            kind: "file",
            id,
            size: BigInt(value.bytes.length),
            executable: value.executable,
          });
        }
      }
      entries.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
      return put("directory", encode(entries));
    }
    return folder(validate(files));
  }
  async function unpack(root: DirectoryId) {
    const files: File[] = [];
    const directories = new Map<string, DirectoryId>();
    let total = 0;
    async function walk(id: DirectoryId, prefix: string) {
      directories.set(prefix, id);
      for (const item of decode(await get("directory", id))) {
        const path = prefix ? prefix + "/" + item.name : item.name;
        check(allowed(path) && item.kind !== "link", "forbidden");
        check(files.length + directories.size <= countLimit * 2, "limit");
        if (item.kind === "directory") await walk(item.id, path);
        else {
          total += Number(item.size);
          check(item.size <= fileLimit && total <= totalLimit && files.length < countLimit, "limit");
          const bytes = await get("blob", item.id);
          check(BigInt(bytes.length) === item.size);
          files.push({ path, bytes, executable: item.executable });
        }
      }
    }
    await walk(root, "");
    validate(files);
    return { files, directories };
  }
  return { get, put, pack, unpack, read, immutable };
}
