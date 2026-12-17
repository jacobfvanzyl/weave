import { isDeepStrictEqual } from "node:util";
import type { Capabilities, Computer, Execution, Size } from "../../protocol/compute/index.ts";

export type Placement = Pick<Execution, "tree" | "profile" | "environment" | "access"> & {
  computer: Computer;
};

export function checkSize(size: Size) {
  if (![size.rows, size.columns].every((n) => Number.isSafeInteger(n) && n > 0))
    throw Error("Invalid terminal size");
}

export function supports(have: Capabilities, need: Partial<Capabilities>) {
  return (
    (!need.os || need.os === have.os) &&
    (!need.arch || need.arch === have.arch) &&
    (!need.tools || need.tools.every((tool) => have.tools.includes(tool))) &&
    (!need.hardware || need.hardware.every((device) => have.hardware?.includes(device)))
  );
}

export function validate(request: Execution, m: Placement) {
  const { directory, program, profile } = request;
  if (
    !request.key ||
    (request.limitMs !== undefined && (!Number.isSafeInteger(request.limitMs) || request.limitMs < 1)) ||
    !request.tree ||
    !profile.trust ||
    !Number.isSafeInteger(request.revision) ||
    request.revision < 0 ||
    directory.startsWith("/") ||
    directory.includes("\\") ||
    directory.includes("\0") ||
    directory.split("/").includes("..")
  )
    throw Error("Invalid execution target");
  if (program.mode === "terminal") checkSize(program.size);
  if (
    m.computer.id !== request.computer ||
    m.tree !== request.tree ||
    m.access !== request.access ||
    (request.access !== undefined && program.mode !== "command") ||
    !isDeepStrictEqual(m.environment, request.environment) ||
    !isDeepStrictEqual(m.profile, profile)
  )
    throw Error("Incompatible placement");
  if (!supports(m.computer.capabilities, profile.requires)) throw Error("Missing capability");
}
