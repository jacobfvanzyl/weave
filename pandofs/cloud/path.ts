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
    path.split("/").length <= 12 &&
    path.split("/").every((part) => !generatedDirectory(part) && Buffer.byteLength(part) <= 200)
  );
}
