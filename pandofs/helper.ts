import { spawn } from "node:child_process";

// Both helpers take structured requests over private pipes. Keep native
// diagnostics (which may contain local paths) out of application errors.
export function invoke<T>(
  binary: string,
  args: string[],
  request: object,
  message: string,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ["pipe", "pipe", "ignore"], signal });
    const failed = () => reject(Error(message));
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.once("error", failed);
    child.stdin.on("error", failed);
    child.once("close", (code) => {
      if (code !== 0) return failed();
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString()));
      } catch {
        failed();
      }
    });
    child.stdin.end(JSON.stringify(request));
  });
}
