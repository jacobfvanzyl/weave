import { isAbsolute, resolve } from "node:path";

// Only trusted supervisors receive a store descriptor. Use PandoFS's
// development-only S3 transport, including its fixed test credentials.
export type Repository = string | Readonly<{ moto: string; bucket: string }>;

export function storeSpec(repository: Repository): string {
  if (typeof repository === "string") {
    if (!isAbsolute(repository) || resolve(repository) !== repository || repository.includes("\0"))
      throw Error("Expected an absolute repository path");
    return repository;
  }
  const { moto, bucket } = repository;
  const endpoint = typeof moto === "string" && /^127\.0\.0\.1:([1-9]\d{0,4})$/.exec(moto);
  if (
    !endpoint ||
    Number(endpoint[1]) > 65535 ||
    typeof bucket !== "string" ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
    Object.keys(repository).some((key) => key !== "moto" && key !== "bucket")
  )
    throw Error("Expected a loopback S3 fixture and dedicated bucket");
  return JSON.stringify({ moto, bucket });
}
