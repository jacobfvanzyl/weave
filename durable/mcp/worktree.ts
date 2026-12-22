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
export const worktreeRun = publication.extend({
  request: publication.shape.request.describe("Public request from weave projects run . --origin ORIGIN."),
  computer: z
    .string()
    .regex(/^[a-zA-Z0-9_.-]{1,128}$/)
    .describe("Exact Computer from weave_computers."),
  command: z
    .string()
    .min(1)
    .max(11000)
    .refine((s) => !!s.trim() && s.isWellFormed() && !s.includes("\0"))
    .refine((s) => new TextEncoder().encode(JSON.stringify(s)).length <= 11002)
    .describe("Non-interactive shell command at the Working Tree root. No file contents or credentials."),
});
export type WorktreeRun = z.infer<typeof worktreeRun>;
export type Publication = z.infer<typeof publication> | WorktreeRun;
export type Publisher = Pick<ComputeGrant, "id" | "version">;
export type Permit = Publisher & { expiresAt: number };
export type Authorize = (input: Publication) => Promise<Record<string, unknown>>;

export function mayPublish(grant: ComputeGrant) {
  const { read, edit } = fileAccess(grant);
  return grant.state === "active" && !!grant.personal && read && edit;
}

export function mayRun(grant: ComputeGrant) {
  const permissions = grant.policy.permissions;
  return mayPublish(grant) && permissions.includes("run") && permissions.includes("inspect");
}

export function mayDirect(grant: ComputeGrant) {
  const p = grant.policy;
  return !!(
    mayRun(grant) &&
    !grant.signInUntil &&
    p.automatic &&
    p.trustShared &&
    p.allowMetered &&
    p.permissions.includes("logs") &&
    p.permissions.includes("stop")
  );
}

export function runGuide(origin: string) {
  return (
    "For direct sync with a configured Computer, check compute list then run compute exec NAME --here -- PROGRAM [ARG...] locally. This needs no hosted tree. For a hosted copy of a Git checkout use weave_worktree_run. Select only an available Computer from weave_computers. Run `weave projects run . --origin " +
    origin +
    "` at the checkout root (or use $HOME/.local/bin/weave). Call weave_worktree_run with its public request, computer and command. " +
    "Then run `weave projects run . --request REQUEST` there. This syncs the worktree, runs once and syncs published edits back, even on failure. " +
    "Tracked working bytes and previous outputs sync. Other untracked files, .git and private paths stay local. Review git status and git diff. " +
    "Never also call weave_exec. Check weave_worktree_status with that request while the helper runs. Active transfers renew automatically. " +
    "Resume with the same request after interruption. If expired, renew only the original command. " +
    "On conflict, retain both versions and ask before choosing a side."
  );
}

export function publishGuide(origin: string) {
  return (
    "For a local Git checkout, run `weave projects publish . --origin " +
    origin +
    "` at its root. If needed use $HOME/.local/bin/weave. This selects tracked files including local changes. Untracked files stay local. " +
    "Pass the public request to weave_publish, then run `weave projects publish . --request REQUEST` there. " +
    "Check weave_worktree_status with that request. Active transfers renew automatically. Resume with the same request. " +
    "Use the returned tree and revision in weave_exec. Repeat after local edits. This is one-way, on demand."
  );
}
