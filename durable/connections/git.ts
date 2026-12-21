import type { Access } from "./grants.ts";
import type { GitPeer, Pack, GitAccess } from "../../compute/contract/git.ts";
export type { GitPeer, Pack, GitAccess } from "../../compute/contract/git.ts";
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
export function gitAccess(caller: string, access: Access, brokers: ReadonlyMap<string, GitBroker>): GitAccess {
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
