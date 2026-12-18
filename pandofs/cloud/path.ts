import { Buffer } from "node:buffer";
import { relativePath } from "../../durable/native/file-policy.ts";
import { generatedDirectory, privatePath } from "../paths.ts";

export function allowed(path: string) {
  return (
    relativePath(path) &&
    !!path &&
    path.isWellFormed() &&
    path !== "." &&
    !privatePath(path) &&
    Buffer.byteLength(path) <= 512 &&
    !/[\p{Cc}]/u.test(path) &&
    path.split("/").length <= 64 &&
    // A regular file can be called "build". Block generated directories
    // when traversing a path, including during import and publication.
    path
      .split("/")
      .every(
        (part, i, parts) =>
          (i === parts.length - 1 || !generatedDirectory(part)) && Buffer.byteLength(part) <= 255,
      )
  );
}
