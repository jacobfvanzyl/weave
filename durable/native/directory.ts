import type { DirectoryReply, DirectoryRequest, TemplateVersion } from "../../protocol/thread/v2.ts";
import type { Atomic, Options, Sql } from "./types.ts";
import { DirectoryError, templates, commandKey, type Allow } from "./templates.ts";
import { overview } from "./overview.ts";

export type Parent = { threadId: string; generation: string };
export type Reservation = {
  id: string;
  parent: string;
  generation: string;
  instructions: string | null;
  template?: TemplateVersion;
  projectId?: string;
};

type Promotion = Extract<DirectoryRequest, { kind: "turnIntoBot" }>;
type Inspect = (id: string) => Promise<{ active: string | null } | null>;

// A Bot created by name has instructions in Pi's initial agent. A personal
// Thread can acquire them later, without replacing the root or its history.
export function botOptions(row: Reservation, standing: NonNullable<Options["standing"]>) {
  if (!row.parent && row.generation === "") return { standing };
  return { instructions: row.instructions ?? undefined };
}

// One durable reservation ledger for Node and Durable Objects. Immutable
// creation choices live here. Subsequent policy changes live only in Pi.
export function openDirectory(
  sql: Sql,
  atomic: Atomic,
  objectId: (id: string) => string,
  allow: Allow,
  personal: Allow = allow,
  threadLimit = 4096,
) {
  const versions = templates(sql);
  sql(`CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY, object_id TEXT UNIQUE NOT NULL, parent TEXT NOT NULL,
    generation TEXT NOT NULL, request TEXT NOT NULL, UNIQUE(parent,generation,request))`);
  sql(`CREATE TABLE IF NOT EXISTS named_threads (
    thread_id TEXT PRIMARY KEY REFERENCES threads(id), name TEXT UNIQUE COLLATE NOCASE NOT NULL,
    instructions TEXT NOT NULL)`);
  sql(`CREATE TABLE IF NOT EXISTS bot_promotions (
    request TEXT PRIMARY KEY, thread_id TEXT UNIQUE NOT NULL REFERENCES named_threads(thread_id),
    active TEXT)`);
  sql(`CREATE TABLE IF NOT EXISTS creation_templates (
    id TEXT PRIMARY KEY REFERENCES threads(id), template TEXT NOT NULL)`);
  sql(`CREATE TABLE IF NOT EXISTS creation_projects (
    id TEXT PRIMARY KEY REFERENCES threads(id), project TEXT NOT NULL)`);
  const index = overview(sql);

  function lookup(object: string): Reservation | null {
    const [row] = sql(
      `SELECT t.id,parent,generation,instructions,template,project FROM threads t
      LEFT JOIN creation_projects p ON p.id=t.id
      LEFT JOIN named_threads ON thread_id=t.id LEFT JOIN creation_templates c ON c.id=t.id
      WHERE object_id=?`,
      object,
    );
    if (!row) return null;
    const template = row.template ? versions.get(String(row.template)) : undefined;
    if (row.template && !template) throw new DirectoryError("Missing Template");
    return {
      id: String(row.id),
      parent: String(row.parent),
      generation: String(row.generation),
      instructions: row.instructions === null ? null : String(row.instructions),
      template,
      ...(row.project ? { projectId: String(row.project) } : {}),
    };
  }
  function list(parent?: Parent) {
    const rows = parent
      ? sql(
          "SELECT id FROM threads WHERE parent=? AND generation=? ORDER BY rowid",
          parent.threadId,
          parent.generation,
        )
      : sql("SELECT id FROM threads ORDER BY rowid");
    return rows.map((row) => String(row.id));
  }
  function resolve(id: string, clientTools: string[] = []) {
    return eligible(versions.get(id), clientTools);
  }
  function eligible(version: TemplateVersion | undefined, clientTools: string[]) {
    if (!version) return;
    const { definition } = version;
    // Only the Application installer can supply Client capabilities. A
    // regular personal Thread cannot resolve a Template that requires them.
    const tools = definition.tools.filter((t) => !clientTools.includes(t));
    return allow({ ...definition, tools }) ? version : undefined;
  }
  // Personal placements may offer tools that are unavailable to children
  // and dedicated Applications. Check before reserving an immutable ID.
  function resolvePersonal(id: string) {
    const v = versions.get(id);
    return v && personal(v.definition) ? v : undefined;
  }
  function reserve(
    key: string,
    parent: string,
    scope: string,
    template?: string | null,
    clients?: string[],
    project?: string,
  ) {
    if (!commandKey.safeParse(key).success) throw new DirectoryError("Invalid creation key");
    const args = [parent, scope, key];
    const [prior] = sql(
      `SELECT t.id,template,project FROM threads t LEFT JOIN creation_templates c ON t.id=c.id
      LEFT JOIN creation_projects p ON p.id=t.id
      WHERE parent=? AND generation=? AND request=?`,
      ...args,
    );
    if (prior) {
      if (prior.template !== (template ?? null) || prior.project !== (project ?? null))
        throw new DirectoryError("Creation key conflict");
      return String(prior.id);
    }
    if (template != null) {
      const owner = !parent && (scope === "" || scope === "bot");
      if (!(owner ? resolvePersonal(template) : resolve(template, clients)))
        throw new DirectoryError("Template requirements unavailable");
    }
    if (Number.isFinite(threadLimit) && Number(sql("SELECT COUNT(*) AS n FROM threads")[0].n) >= threadLimit)
      throw new DirectoryError("Directory full");
    const suffix = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(15))))
      .replaceAll("+", "-")
      .replaceAll("/", "_");
    const id = "wt-d_" + suffix;
    sql("INSERT INTO threads VALUES(?,?,?,?,?)", id, objectId(id), ...args);
    index.reserve(id);
    if (project) sql("INSERT INTO creation_projects VALUES(?,?)", id, project);
    if (template) sql("INSERT INTO creation_templates VALUES(?,?)", id, template);
    return id;
  }
  function create(key: string, parent?: Parent, template?: string | null) {
    return atomic(() => reserve(key, parent?.threadId ?? "", parent?.generation ?? "", template));
  }
  function validateBot(name: string, instructions: string) {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(name) || /^wt-/i.test(name))
      throw new DirectoryError(
        "Use a Bot name of up to 48 letters, digits, underscores or hyphens, starting with a letter. The wt- prefix is reserved.",
      );
    if (instructions.length > 2048)
      throw new DirectoryError("Bot instructions are limited to 2048 characters.");
  }
  function bot(key: string, name: string, instructions: string, template?: string | null) {
    validateBot(name, instructions);
    return atomic(() => {
      const threadId = reserve(key, "", "bot", template);
      const [prior] = sql("SELECT name,instructions FROM named_threads WHERE thread_id=?", threadId);
      if (prior) {
        if (prior.name !== name || prior.instructions !== instructions)
          throw new DirectoryError("Bot creation key conflict.");
      } else {
        if (sql("SELECT 1 FROM named_threads WHERE name=?", name).length)
          throw new DirectoryError("Bot name already reserved.");
        sql("INSERT INTO named_threads VALUES(?,?,?)", threadId, name, instructions);
      }
      return { threadId, name };
    });
  }

  function standing(id: string, turn: string) {
    const [row] = sql(
      `SELECT instructions FROM bot_promotions p JOIN named_threads n USING(thread_id)
        WHERE thread_id=? AND (active IS NULL OR active<>?)`,
      id,
      turn,
    );
    return row ? String(row.instructions) : null;
  }

  // No pending name reservation across the call to Pi. Look up an accepted
  // key first so a dropped reply can be recovered even after a later close.
  function prior(input: Promotion): DirectoryReply | undefined {
    const { threadId, key, name, instructions } = input;
    const [row] = sql(
      "SELECT thread_id,name,instructions FROM bot_promotions JOIN named_threads USING(thread_id) WHERE request=?",
      key,
    );
    if (row) {
      if (row.thread_id !== threadId || row.name !== name || row.instructions !== instructions)
        throw new DirectoryError("Bot promotion key conflict.");
      return { kind: "bot", key, bot: { threadId, name } };
    }
    if (!sql("SELECT 1 FROM threads WHERE id=? AND parent='' AND generation=''", threadId).length)
      throw new DirectoryError("Choose an open personal Thread.");
    if (sql("SELECT 1 FROM named_threads WHERE thread_id=?", threadId).length)
      throw new DirectoryError("This Thread is already a Bot.");
    if (sql("SELECT 1 FROM named_threads WHERE name=?", name).length)
      throw new DirectoryError("Bot name already reserved.");
  }

  async function promote(input: Promotion, inspect: Inspect): Promise<DirectoryReply> {
    try {
      const { threadId, key, name, instructions } = input;
      if (
        Object.keys(input).length !== 5 ||
        typeof threadId !== "string" ||
        !commandKey.safeParse(key).success ||
        typeof name !== "string" ||
        typeof instructions !== "string"
      )
        throw new DirectoryError("Invalid Bot request.");
      validateBot(name, instructions);
      const receipt = prior(input);
      if (receipt) return receipt;
      const point = await inspect(threadId);
      return atomic(() => {
        // Another device may have closed or named it while we waited.
        const accepted = prior(input);
        if (accepted) return accepted;
        if (
          !point ||
          sql(
            "SELECT 1 FROM thread_overview WHERE id=? AND json_extract(summary,'$.activity')='closed'",
            threadId,
          ).length
        )
          throw new DirectoryError("Choose an open personal Thread.");
        sql("INSERT INTO named_threads VALUES(?,?,?)", threadId, name, instructions);
        sql("INSERT INTO bot_promotions VALUES(?,?,?)", key, threadId, point.active);
        index.hideTitle(threadId);
        return { kind: "bot", key, bot: { threadId, name } };
      });
    } catch (error) {
      return {
        kind: "error",
        message:
          error instanceof DirectoryError
            ? error.message
            : "Could not confirm the Bot. Retry with the same key.",
      };
    }
  }

  function handle(input: DirectoryRequest, processes = false): DirectoryReply {
    const fields = Object.keys(input).length;
    try {
      switch (input.kind) {
        case "features":
          if (fields === 1)
            return {
              kind: "features",
              features: [
                "resourceChoicesV1",
                "overviewV1",
                "turnIntoBotV1",
                ...(processes ? ["processListV1"] : []),
              ],
            };
          break;
        case "overview":
          if (
            fields === 2 &&
            (input.before === null || (Number.isSafeInteger(input.before) && input.before > 0))
          )
            return index.page(input.before);
          break;
        case "list":
          if (fields === 1) return { kind: "list", threadIds: list() };
          break;
        case "bots":
          if (fields === 1)
            return {
              kind: "bots",
              bots: sql("SELECT thread_id AS threadId,name FROM named_threads ORDER BY name").map((row) => ({
                threadId: String(row.threadId),
                name: String(row.name),
              })),
            };
          break;
        case "createBot":
          if (
            fields === ("template" in input ? 5 : 4) &&
            typeof input.instructions === "string" &&
            typeof input.name === "string" &&
            typeof input.key === "string"
          )
            return {
              kind: "bot",
              key: input.key,
              bot: bot(input.key, input.name, input.instructions, input.template),
            };
          break;
        case "run":
        case "create":
          if (
            fields === (input.kind === "create" && "template" in input ? 3 : 2) &&
            typeof input.key === "string"
          )
            return {
              kind: "created",
              key: input.key,
              threadId: atomic(() =>
                reserve(
                  input.key,
                  "",
                  input.kind === "run" ? "run" : "",
                  input.kind === "create" ? input.template : undefined,
                ),
              ),
            };
          break;
        case "templates":
          if (fields === 1) return { kind: "templates", refs: versions.list() };
          break;
        case "template": {
          const version = fields === 2 && versions.get(input.template);
          if (!version) throw new DirectoryError("Unknown Template revision");
          return { kind: "template", version };
        }
        case "publishTemplate":
          return { kind: "template", version: atomic(() => versions.save(input)) };
      }
    } catch (error) {
      return {
        kind: "error",
        message: error instanceof DirectoryError ? error.message : "Invalid directory request",
      };
    }
    throw new DirectoryError("Invalid directory request");
  }
  return {
    // Called inside the transaction recording a dedicated Application Thread.
    // Never separate the reservation from its original owner and grant.
    reserveApplication(key: string, scope: string, template: string, parent?: Parent, clients?: string[]) {
      return reserve(key, parent?.threadId ?? "", parent?.generation ?? "app/" + scope, template, clients);
    },
    // The enclosing transaction also records this tree's identity and
    // request receipt. It may not yield to an initialization call.
    reserveTree(key: string, tree: string, template?: string | null) {
      return reserve(key, "", "", template, undefined, tree);
    },
    createInProject(key: string, project: string, template?: string | null) {
      return atomic(() => reserve(key, "", "", template, undefined, project));
    },
    projectLinks: () =>
      sql("SELECT id,project FROM creation_projects ORDER BY rowid").map((r) => ({
        threadId: String(r.id),
        project: String(r.project),
      })),
    lookup,
    list,
    report: index.report,
    standing,
    promote,
    create,
    handle,
    resolve,
    resolvePersonal,
    eligible,
    versions,
    owns: (threadId: string) => !!sql("SELECT 1 FROM threads WHERE id=?", threadId).length,
  };
}
