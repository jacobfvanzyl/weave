// The model sees a public request digest. Only the helper beside the Git
// checkout holds the matching random proof. No path, file, OAuth token or
// paired device key ever passes through the tool.
import { z } from "zod";
import type { ComputeGrant } from "../../protocol/thread/v2.ts";
import { fileAccess } from "./files.ts";

export const publication = z.strictObject({
  request: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .describe("Public request from weave projects publish."),
  name: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .regex(/^[\p{L}\p{N} _.-]+$/u)
    .optional()
    .describe("Optional Project label on first publish. No paths or Git URLs."),
});
export type Publication = z.infer<typeof publication>;
export type Publisher = Pick<ComputeGrant, "id" | "version">;
export type Permit = Publisher & { expiresAt: number };
export type Authorize = (input: Publication) => Promise<Record<string, unknown>>;

export function mayPublish(grant: ComputeGrant) {
  const { read, edit } = fileAccess(grant);
  return grant.state === "active" && !!grant.personal && read && edit;
}

export function publishGuide(origin: string) {
  return (
    "For a local Git checkout, run `weave projects publish . --origin " +
    origin +
    "` at its root. If needed use $HOME/.local/bin/weave. This selects tracked files including local changes. Untracked files stay local. " +
    "Pass the public request to weave_publish, then run `weave projects publish . --request REQUEST` there. " +
    "Use the returned tree and revision in weave_exec. Repeat after local edits. This is one-way, on demand."
  );
}
