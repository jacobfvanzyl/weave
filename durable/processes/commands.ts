import type { ProcessInfo, CommandInfo } from "../../protocol/thread/v2.ts";
export const computerOnly = { id: "computer-only", name: "Computer only" } as const;
export function commandInfo(info: ProcessInfo): CommandInfo {
  const {
    id,
    name,
    computer,
    tree,
    revision,
    published,
    mode,
    state,
    exitCode,
    createdAt,
    startedAt,
    deadline,
    controller,
    epoch,
    detail,
  } = info;
  const files = tree !== computerOnly.id;
  return {
    id,
    name,
    computer,
    tree: files ? tree : null,
    revision: files ? revision : null,
    published: files ? published : null,
    pty: mode === "terminal",
    state,
    exitCode,
    createdAt,
    startedAt,
    deadline,
    controller,
    epoch,
    detail,
  };
}
