import type { Readable, Writable } from "node:stream";
import type { Access } from "./grants.ts";

export type Pack = "upload-pack" | "receive-pack";

// The broker authenticates to the single repository named in the Grant.
// A peer carries Git protocol bytes only. Headers, stderr, credentials and
// remote URLs with userinfo have no path back to the command.
export type GitPeer = {
  input: Writable;
  output: Readable;
  // Resolve after a complete response. Reject if the outcome is unknown.
  acknowledged: Promise<void>;
  close(): void;
};
export type GitBroker = (access: Access, pack: Pack, signal: AbortSignal) => Promise<GitPeer>;

function canonical(repository: string) {
  // No userinfo, query, fragment, port, shell syntax, escapes, dot segments
  // or alternate spelling of the same URL. Git's rewrite is a literal prefix.
  if (
    typeof repository !== "string" ||
    repository.length > 2048 ||
    !/^https:\/\/[a-z0-9.-]+(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)+\.git$/.test(repository)
  )
    return false;
  try {
    const url = new URL(repository);
    return (
      url.href === repository &&
      url.hostname.split(".").every((label) => label && !label.startsWith("-") && !label.endsWith("-"))
    );
  } catch {
    return false;
  }
}

// Constructed by trusted placement code. A shell cannot request another
// broker, account, repository or permission through argv or protocol bytes.
export function gitAccess(caller: string, access: Access, brokers: ReadonlyMap<string, GitBroker>) {
  const { grant, connection, reference } = access;
  const permission = grant.permission;
  if (
    permission.kind !== "git" ||
    grant.caller !== caller ||
    !permission.tree ||
    !permission.computer ||
    !canonical(permission.repository) ||
    typeof permission.push !== "boolean"
  )
    throw Error("Invalid Git Grant");
  const { repository, tree, computer, push } = permission;
  const broker = brokers.get(connection.broker);
  return Object.freeze({
    caller,
    reference,
    tree,
    computer,
    repository,
    description: "Git " + (push ? "fetch and push " : "fetch only ") + repository,
    active: () => !!broker && access.active(),
    async open(pack: Pack, signal: AbortSignal) {
      if (
        !broker ||
        !access.active() ||
        signal.aborted ||
        (pack !== "upload-pack" && !(push && pack === "receive-pack"))
      )
        throw Error("Git access denied");
      return broker(access, pack, signal);
    },
  });
}

export type GitAccess = ReturnType<typeof gitAccess>;
