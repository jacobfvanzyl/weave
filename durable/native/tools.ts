import type { JsonObject } from "@earendil-works/pi-durable";
import type { Append, Call, Operation, PolicyState, Receipt, Service, Services } from "./types.ts";
import { bool, compile, int, obj, opt, str } from "@earendil-works/pi-schema";
import type { ChildCall } from "../../protocol/api/operations.ts";
import { catalog as operations, childMethods } from "../../protocol/api/operations.ts";
import { fileRead, relativePath } from "./file-policy.ts";
import { effective, eligible, selection as choose } from "./selection.ts";
import { displayTools, pageId } from "./publications.ts";
import { ask, result, unknown } from "../waits.ts";

const path = obj({ path: str() });
const basicFiles = (
  [
    ["list", "List a relative directory.", path],
    ["read", "Read a file.", path],
    ["search", "Search for literal text.", obj({ query: str() })],
    ["edit", "Replace a file at the current revision.", obj({ path: str(), text: str() })],
    ["diff", "Show the last change to a file.", path],
    ["history", "List file revisions.", path],
  ] as const
).map(([name, description, inputSchema]) => ({ name: "weave_" + name, description, inputSchema }));
const revision = opt(int({ minimum: 1 }));
const mutation = { path: str(), expectedRevision: revision };
const scopedFiles = (
  [
    ["list", "List a relative directory. Use . for the root.", obj({ path: str(), revision })],
    ["stat", "Inspect a path at the current or an earlier revision.", obj({ path: str(), revision })],
    [
      "read",
      "Read UTF-8 text. Optional offset and length count bytes.",
      obj({
        path: str(),
        revision,
        offset: opt(int({ minimum: 0 })),
        length: opt(int({ minimum: 1, maximum: 32768 })),
      }),
    ],
    ["glob", "Find paths by glob relative to a directory.", obj({ path: str(), pattern: str(), revision })],
    [
      "search",
      "Find literal text, optionally under a relative path.",
      obj({ query: str(), path: opt(str()), revision }),
    ],
    [
      "history",
      "Show recent changes to a file, optionally ending at a revision.",
      obj({ path: str(), revision }),
    ],
    [
      "diff",
      "Compare a file with an earlier revision. Defaults to the last change.",
      obj({ path: str(), from: revision, revision }),
    ],
    ["checkpoint", "Return the current immutable Working Tree revision.", obj({})],
    ["edit", "Create or replace a UTF-8 file.", obj({ ...mutation, text: str() })],
    ["patch", "Replace one unique exact text match.", obj({ ...mutation, oldText: str(), text: str() })],
    ["rename", "Move a path without overwriting the destination.", obj({ ...mutation, to: str() })],
    ["delete", "Remove a path from the Working Tree.", obj(mutation)],
    [
      "restore",
      "Restore one file's contents from an earlier revision.",
      obj({ ...mutation, revision: int({ minimum: 1 }) }),
    ],
  ] as const
).map(([name, description, inputSchema]) => ({ name: "weave_" + name, description, inputSchema }));
export const scopedFileNames = scopedFiles.map((tool) => tool.name);
const offset = opt(int({ minimum: 0 }));
const pagedFiles = scopedFiles.map((tool) => {
  const description = tool.description + " Continue with the returned offset.";
  switch (tool.name) {
    case "weave_list":
      return { ...tool, description, inputSchema: obj({ path: str(), revision, offset }) };
    case "weave_glob":
      return { ...tool, description, inputSchema: obj({ path: str(), pattern: str(), revision, offset }) };
    case "weave_search":
      return { ...tool, description, inputSchema: obj({ query: str(), path: opt(str()), revision, offset }) };
    case "weave_read":
      return {
        ...tool,
        description:
          description +
          " For shell output use path . with outputId and page (zero based). For skill metadata use path . with skillsOffset. For a Thread attachment use path . with attachmentId. format: text (UTF-8 byte offset), search (query, byte offset), bytes (base64), render (image, PDF page or animation frame). PDF pages and frames start at page 1.",
        inputSchema: obj({
          path: str(),
          revision,
          offset,
          length: opt(int({ minimum: 1 })),
          outputId: opt(str()),
          page: offset,
          skillsOffset: offset,
          attachmentId: opt(str()),
          format: opt(str()),
          query: opt(str()),
        }),
      };
    default:
      return tool;
  }
});
const fileTools = (services: Services) =>
  services.files.paging ? pagedFiles : services.files.pin ? scopedFiles : basicFiles;
const shell = {
  name: "weave_shell",
  description: "Run a shell command in the selected working tree.",
  inputSchema: obj({ command: str() }),
};
const namedTools = [
  {
    name: "weave_computers",
    description: "List available Computer IDs and the Working Tree for this Thread. No Computer is started.",
    inputSchema: obj({}),
  },
  {
    name: "weave_exec",
    description:
      "Run a shell command on the exact named Computer. Omit tree for private machine storage. For project work pass the tree from weave_computers. Use pty for a Terminal. Long commands return an ID for weave_api compute.status, compute.wait, compute.output, compute.input, compute.resize and compute.stop.",
    inputSchema: obj({ computer: str(), command: str(), tree: opt(str()), revision, pty: opt(bool()) }),
  },
  {
    name: "weave_attachments",
    description: "List verified Working Tree attachments for this Thread.",
    inputSchema: obj({}),
  },
  {
    name: "weave_attach",
    description: "Synchronize this Thread's tree on the named Computer without running a command.",
    inputSchema: obj({ computer: str(), tree: str(), revision }),
  },
  {
    name: "weave_detach",
    description: "Detach this Thread's idle Working Tree. Its files stay in Weave.",
    inputSchema: obj({ computer: str(), tree: str() }),
  },
];
export const computeToolNames = namedTools.map((t) => t.name);
const launchTools = [
  {
    name: "weave_shell",
    description:
      "Run a fresh command in the shared working directory. Set background to true to return a Process ID and keep it running after the turn. Use weave_api for process.logs and process.stop.",
    inputSchema: obj({ command: str(), background: opt(bool()), name: opt(str()) }),
  },
  {
    name: "weave_terminal",
    description:
      "Open a persistent interactive Terminal. Optional shell is bash, sh or zsh. Use weave_api to inspect and send input only while you hold control.",
    inputSchema: obj({ shell: opt(str()), name: opt(str()) }),
  },
];

const api = {
  name: "weave_api",
  description:
    "Discover operations with api.list. Supply method and args. Only direct children are controllable. Use thread.inspect to obtain the generation before prompt or cancel. Changes require approval.",
  inputSchema: obj({
    method: str(),
    args: opt(
      obj({
        key: opt(str()),
        template: opt(str()),
        threadId: opt(str()),
        generation: opt(str()),
        text: opt(str()),
        turnId: opt(str()),
        id: opt(str()),
        epoch: opt(int()),
        cursor: opt(int()),
        before: opt(int()),
        waitMs: opt(int()),
        computer: opt(str()),
        screen: opt(bool()),
        columns: opt(int()),
        rows: opt(int()),
        hours: opt(int()),
        keepAlive: opt(bool()),
      }),
    ),
  }),
};

const validators = new Map<string, { check: (input: unknown) => boolean }>(
  operations("parent")
    .filter((op) => childMethods.some((name) => op.name === name))
    .map((op) => [op.name, compile(op.input)]),
);
// Resolve from the committed Thread context. The model never supplies
// a caller, parent ID or credential. Revalidate persisted calls on recovery.
export function childCall(args: JsonObject): ChildCall | undefined {
  const { method, args: input = {} } = args;
  if (Object.keys(args).some((k) => k !== "method" && k !== "args") || typeof method !== "string") return;
  if (validators.get(method)?.check(input)) return { method, args: input } as ChildCall;
}

function apiCall(s: PolicyState, c: Call, services: Services, append: Append) {
  const { args, callId } = c;
  const child = childCall(args);
  if (services.children && child) {
    const { method } = child;
    c.service = "children";
    c.target = { grant: s.generation, ...(s.template ? { template: s.template.id } : {}) };
    c.key = s.generation + "/" + callId;
    if (method === "thread.create" || method === "thread.prompt" || method === "thread.cancel")
      c.requestId = callId;
    // Show only the explicitly validated operation. Include the exact
    // prompt / turn and incarnation that the person would authorize.
    append({
      kind: "toolProposed",
      tool: c.name,
      callId,
      summary: method + " " + JSON.stringify(child.args),
      ...(c.requestId ? { approvalId: callId } : {}),
    });
    return;
  }
  const visible = operations(
    services.children ? "parent" : "agent",
    !!services.processes && !services.processes.named,
  );
  if (services.processes?.named) {
    const controls = ["commands", "status", "wait", "output", "input", "resize", "stop", "extend"];
    visible.push(
      ...operations("person").filter(
        (op) => controls.includes(op.name.replace(/^compute\./, "")) && op.name.startsWith("compute."),
      ),
    );
  }
  const noArgs =
    Object.keys(args).length === 1 ||
    (Object.keys(args).length === 2 &&
      args.args &&
      typeof args.args === "object" &&
      Object.keys(args.args).length === 0);
  if (noArgs && args.method === "api.list") c.reply = result(JSON.stringify(visible));
  else if (noArgs && args.method === "whoami")
    c.reply = result(
      JSON.stringify({ caller: "agent", threadId: s.threadId, turnId: s.turn?.id, home: s.home }),
    );
  else if (child?.method === "thread.list") c.reply = result(JSON.stringify({ threadIds: [s.threadId] }));
  else c.reply = result("Operation unavailable", true);
  append({ kind: "toolProposed", tool: c.name, callId, summary: "Read Weave context" });
  append({ kind: "toolEnded", callId, outcome: c.reply.isError ? "failed" : "succeeded", content: [] });
}

export function catalog(services: Services) {
  return [
    ...fileTools(services),
    ...(services.displays ? displayTools(services) : []),
    ...(services.processes?.named
      ? namedTools
      : services.processes
        ? launchTools
        : services.compute
          ? [shell]
          : []),
    api,
    ...(services.mcp?.tools ?? []),
    ...(services.client?.tools ?? []),
  ];
}

// The private target is a versioned grant reference, never a credential.
// Selection runs once. All later phases, including reconciliation and
// publication, receive that same value, independent of the current home.
export function propose(s: PolicyState, append: Append, c: Call, services: Services) {
  const { name, args, callId } = c;
  const refuse = (message: string) => {
    c.reply = result(message, true);
  };
  const requirements = s.template?.definition;
  if (requirements && !requirements.tools.includes(name)) return refuse("Tool outside this Template");
  const selection = () => effective(s, services);
  const home = s.selected ? null : s.home;
  if (services.processes?.named && computeToolNames.includes(name)) {
    const context = selection();
    if (!context || ((s.selected || home) && !context.compute))
      return refuse("Compute is unavailable for this Thread.");
    const options = eligible(s, services).filter(
      (o) => o.computer && o.tree === context.tree && (!context.computer || o.computer === context.computer),
    );
    const lookup = name === "weave_computers" || name === "weave_attachments";
    const option = options.find((o) => o.computer === args.computer);
    if (
      !lookup &&
      (!option || (args.tree != null && args.tree !== context.tree) || (args.revision != null && !args.tree))
    )
      return refuse("Use a permitted named Computer and the current Working Tree from weave_computers.");
    const minimum = s.revisions?.find((r) => r.tree === args.tree)?.revision;
    c.service = "processes";
    c.key = s.generation + "/" + callId;
    c.target = {
      ...(option ? choose(option) : context),
      home: null,
      offered: options.map((o) => o.computer!),
      ...(minimum != null ? { revision: minimum } : {}),
    };
    c.pinning = true;
    return;
  }
  if (
    requirements &&
    (name === shell.name ||
      name === "weave_terminal" ||
      (name === api.name && typeof args.method === "string" && args.method.startsWith("process.")))
  ) {
    const target = selection();
    if (
      (requirements.compute && requirements.compute !== target?.compute) ||
      (requirements.environment && requirements.environment !== target?.environment)
    )
      return refuse("Template requirements unavailable");
  }
  if (
    services.processes &&
    ((!services.processes.named && launchTools.some((t) => t.name === name)) ||
      (name === api.name &&
        typeof args.method === "string" &&
        args.method.startsWith(services.processes.named ? "compute." : "process.")))
  ) {
    const context = selection();
    if (!context || ((s.selected || home) && !context.compute && name !== api.name))
      return refuse("Compute unavailable");
    c.service = "processes";
    c.key = s.generation + "/" + callId;
    const revision = s.revisions?.find((r) => r.tree === context.tree)?.revision;
    c.target = { ...context, home, ...(revision != null ? { revision } : {}) };
    c.pinning = true;
    return;
  }
  if (name === api.name) return apiCall(s, c, services, append);
  if (name === ask.name) {
    if (typeof args.question !== "string" || !args.question) return refuse("Empty question");
    c.requestId = callId;
    append({ kind: "question", requestId: callId, question: args.question });
    return;
  }
  if (services.displays && displayTools(services).some((t) => t.name === name)) {
    c.service = "displays";
    c.key = s.generation + "/" + callId;
    if (args.path !== undefined) {
      const context = selection();
      if (
        !context?.tree ||
        !services.files.resource ||
        !services.files.pin ||
        !relativePath(args.path) ||
        !args.path ||
        (requirements && !requirements.tools.includes("weave_read"))
      )
        return refuse("Working Tree access unavailable");
      const bound = services.files.resolve({
        ...context,
        name: "weave_read",
        args: { path: args.path },
        home,
        key: c.key,
      });
      if (!bound) return refuse("Working Tree access unavailable");
      c.target = bound;
      c.pinning = true;
    } else {
      c.target = {};
      present(c as Operation, services.displays, append);
    }
    return;
  }
  if (name.startsWith("client_")) {
    const service = services.client;
    const target = service?.resolve({ name, args, home: null });
    if (!service || !target) return refuse("Client tool unavailable");
    c.service = "client";
    c.key = s.generation + "/" + callId;
    c.target = target;
    present(c as Operation, service, append);
    return;
  }
  const file = fileTools(services).some((f) => f.name === name);
  c.service = file ? "files" : name === shell.name ? "compute" : "mcp";
  const service = services[c.service];
  if (file && [args.path, args.to].some((p) => p !== undefined && !relativePath(p)))
    return refuse("Use a path inside the working tree");
  if (!service) return refuse("Tool unavailable");
  const context = selection();
  if (c.service !== "mcp" && !context?.tree) return refuse("Select a working tree first");
  if (c.service === "compute" && !context?.compute) return refuse("Select a compute policy first");
  const minimumRevision = s.revisions?.find((r) => r.tree === context?.tree)?.revision;
  const key = s.generation + "/" + callId;
  const target = service.resolve({
    home,
    ...context,
    name,
    args,
    minimumRevision,
    ...(c.service === "compute" ? { key } : {}),
  });
  if (!target) return refuse("Target unavailable");
  const pin = file ? services.files.pin : c.service === "compute" && services.compute?.pin;
  if (c.service !== "mcp" && (target.tree !== context?.tree || (!pin && target.revision == null)))
    return refuse("Invalid working tree binding");
  c.target = target;
  c.key = key;
  if (pin) {
    c.pinning = true;
    return;
  }
  present(c as Operation, service, append, services.preapproved);
}

export function present(
  c: Operation,
  service: Service,
  append: Append,
  preapproved?: Services["preapproved"],
) {
  const { name, callId } = c;
  const covered = (c.service === "files" || c.service === "compute") && preapproved?.(c) === true;
  if (
    c.service === "client"
      ? c.target.approval
      : c.service === "processes"
        ? c.target.process?.confirm
        : c.service !== "displays" && (c.service !== "files" || !fileRead(name)) && !covered
  )
    c.requestId = callId;
  append({
    kind: "toolProposed",
    tool: name,
    callId,
    summary: service.describe(c),
    ...(c.requestId ? { approvalId: c.requestId } : {}),
  });
}

export function finish(s: PolicyState, append: Append, receipt?: Receipt | null) {
  const c = s.turn!.call as Operation;
  if (receipt?.state === "publish") {
    c.publication = receipt;
    return;
  }
  const outcome =
    receipt && (receipt.state === "failed" || receipt.state === "succeeded" || receipt.state === "cancelled")
      ? receipt.state
      : "unknown";
  const display = c.service === "displays" && outcome === "succeeded" ? receipt : undefined;
  const visual = display?.page?.visual;
  const media = display?.media;
  const edit =
    c.service === "files" && outcome === "succeeded"
      ? (receipt?.edit?.path ?? receipt?.pagedEdit)
      : undefined;
  append({
    kind: "toolEnded",
    callId: c.callId,
    outcome,
    content: visual
      ? [
          { kind: "text", text: visual.text },
          { kind: "attachment", id: pageId(visual), mediaType: "text/html" },
        ]
      : media
        ? [
            { kind: "text", text: media.alt },
            { kind: "attachment", id: media.attachment.id, mediaType: media.attachment.mediaType },
          ]
        : [],
    ...(visual ? { visual } : {}),
    ...(media ? { media: media.attachment } : {}),
    ...(edit ? { edit } : {}),
  });
  // Even when an external mutation is unconfirmed, the final publication
  // of local edits can have a verified revision.
  const tree = c.target.tree;
  if (tree && receipt?.revision != null) {
    const revisions = s.revisions ?? [];
    const seen = revisions.find((r) => r.tree === tree);
    if (!seen || seen.revision < receipt.revision)
      s.revisions = revisions.filter((r) => r.tree !== tree).concat({ tree, revision: receipt.revision });
  }
  if (outcome === "unknown" || !receipt) {
    s.turn!.uncertain = true;
    c.reply = unknown("Operation outcome unknown. Do not repeat this call.");
  } else {
    c.reply = result(receipt.text || outcome, outcome !== "succeeded", receipt.preview?.png);
  }
}
