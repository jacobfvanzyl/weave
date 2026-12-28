import type { LiveState, Conversation, ConversationWatch, EntryId } from "@earendil-works/pi-durable";
import type { Body, Frame, Cursor, ResourceResult } from "../../protocol/thread/v2.ts";
import type { Change } from "./state.ts";
import type {
  Call,
  Inference,
  Operation,
  Receipt,
  Runtime,
  Send,
  Services,
  Snapshot,
  View,
} from "./types.ts";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Harness, ToolTask, type TaskId, type ToolTaskInput } from "@earendil-works/pi-durable";
import { ready, result, waitingTools } from "../waits.ts";
import { digest, project, protocol, validate, validCommand } from "./protocol.ts";
import { activate, admit, bind, checkReceipt, close, session, snapshot } from "./state.ts";
import { configure } from "./model.ts";
import { canonical } from "../../compute/canonical.ts";
import { capabilities } from "./templates.ts";
import { fileRead } from "./file-policy.ts";
import { catalog, finish, present, propose } from "./tools.ts";
import { checkedSource, displays, preview, render, saveDisplay, savedBody } from "./publications.ts";
import { reference, selectFiles, stored, Transfers, unavailable } from "./resources.ts";
import { threadChoices } from "./selection.ts";
import { reporter } from "./overview.ts";

const heartbeat = 60_000;
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));

export class Thread {
  #transfers = new WeakMap<object, Transfers>();
  #tail = Promise.resolve();
  #busy = false;
  #launch?: AbortController;
  #pinKey?: string;
  #stopping = false;
  #last?: Pick<Snapshot, "head">;
  #report?: ReturnType<typeof reporter>;
  #retryReport = false;
  private scope?: Runtime["scope"];
  private blocked: Runtime["grant"]["blocked"];
  private choices?: Runtime["grant"]["choices"];
  #revoke = () => {
    if (!this.#stopping) this.background(this.closeThread());
  };
  private threadId!: string;
  private services!: Services;
  private alarm!: Runtime["alarm"];
  private background!: Runtime["background"];
  private broadcast!: Send;
  private pi!: Harness;
  private root!: Conversation;
  private watch!: ConversationWatch;
  private resolveTemplate?: Runtime["resolveTemplate"];
  private related?: Runtime["related"];

  static async open(options: Runtime) {
    const thread = new Thread();
    thread.related = options.related;
    const { storage, grant, placement, services, sql, alarm, background, broadcast, threadId } = options;
    if (options.resumeAfter) thread.#last = { head: options.resumeAfter };
    thread.blocked = grant.blocked;
    const model = configure(grant, placement);
    if (grant.choices) {
      if (
        placement !== "local" ||
        options.scope ||
        options.resolveTemplate ||
        (grant.brokered !== "local" && grant.settings.billing !== "none")
      )
        throw Error("Model selection unavailable for this grant");
      thread.choices = grant.choices;
    }
    if (options.instructions) model.agent.instructions += "\n\n" + options.instructions;
    const tools = { ...(await services(sql, options.atomic, threadId)) };
    const { scope } = options;
    if (scope) {
      thread.scope = scope;
      // Personal attachments must never leak into a dedicated Agent.
      tools.defaults = { ...scope.selection };
      tools.session = () => null;
    }
    delete tools.displays;
    if (!scope) tools.displays = displays(tools);
    for (const service of [tools.mcp, tools.compute, tools.client]) {
      if (service?.caller !== undefined && service.caller !== threadId) throw Error("Wrong service caller");
    }
    Object.assign(thread, { threadId, services: tools, alarm, background, broadcast });
    const descriptions = catalog(tools);
    if (new Set(descriptions.map((t) => t.name)).size !== descriptions.length)
      throw Error("Tool name collision");
    const accepts = capabilities(
      grant.settings,
      ["weave_wait_until", "weave_ask", ...descriptions.map((t) => t.name)],
      tools.defaults ?? { compute: options.resources?.compute, environment: options.resources?.environment },
    );
    if (options.resolveTemplate)
      thread.resolveTemplate = async (id) => {
        const candidate = await options.resolveTemplate!(id);
        // A Durable Object RPC result can carry a disposal symbol. Persist only JSON.
        return candidate?.id === id && accepts(candidate.definition) ? copy(candidate) : undefined;
      };
    const registry = waitingTools(
      descriptions,
      async (task, name, args, api, ctx) => {
        await api.commit(
          (tx) =>
            session(tx, thread.root, async (s, pi) => {
              const { append } = pi;
              if (!s.turn || s.turn.cancel || s.turn.call) return;
              const call: Call = { task, name, args, callId: String(task) };
              if (scope && !scope.allows(name)) call.reply = result("Tool unavailable", true);
              else if (name === "weave_read" && args.attachmentId !== undefined && tools.attachments) {
                const ref =
                  !scope &&
                  (!s.template || s.template.definition.tools.includes(name)) &&
                  typeof args.attachmentId === "string" &&
                  (await reference(pi, args.attachmentId));
                if (!ref) call.reply = result("Attachment unavailable in this Thread", true);
                else {
                  call.target = { attachment: ref };
                  call.key = s.generation + "/" + call.callId;
                  call.service = "files";
                  append({
                    kind: "toolProposed",
                    tool: name,
                    callId: call.callId,
                    summary: "Read attachment " + ref.name,
                  });
                }
              } else {
                if (
                  (name === render || name === preview) &&
                  !args.path &&
                  !args.html &&
                  args.sha256 &&
                  tools.preview &&
                  tools.displays
                ) {
                  const html = await checkedSource(pi, args.sha256);
                  if (html) call.args = { ...args, html };
                }
                propose(s, append, call, tools);
              }
              s.turn.call = call;
            }),
          ctx,
        );
      },
      () =>
        thread.#edit(
          (s) =>
            !!s.turn &&
            !s.closed &&
            !s.turn.cancel &&
            (!scope || scope.allows("weave_wait_until")) &&
            (!s.template || s.template.definition.tools.includes("weave_wait_until")),
        ),
    );
    const advance = () => {
      if (thread.root && !thread.#stopping) background(thread.#serial(() => thread.#advance()));
    };
    thread.pi = await Harness.open(
      storage,
      {
        registry,
        models: model.install(
          async () => {
            const reservation = await thread.#edit((s) => {
              const limits = s.template?.definition ?? s.settings;
              if (
                !s.turn ||
                (scope && !scope.active()) ||
                s.closed ||
                s.turn.cancel ||
                (limits.requests !== null && s.turn.spent >= limits.requests)
              )
                return false as const;
              if (scope) {
                if (limits.tokens === null || limits.requests === null)
                  throw Error("Application budget required");
                // Reserve before the request, even when a crash loses the
                // provider response. Never refund an uncertain attempt.
                if (!scope.reserve(Math.floor(limits.tokens / limits.requests))) {
                  s.turn.allowanceExhausted = true;
                  return false as const;
                }
              }
              s.turn.spent++;
              s.reserved = (s.reserved ?? 0) + 1;
              return {
                template: s.template ? copy(s.template.definition) : undefined,
                turnId: s.turn.id,
                first: s.turn.spent === 1,
                inference: s.inference ? copy(s.inference.current) : undefined,
                standing: tools.files.paging
                  ? s.standing?.replace("Commands have 180 seconds. Check exit status.", "Check exit status.")
                  : s.standing,
              };
            });
            if (!reservation || !reservation.first || reservation.standing !== undefined || !options.standing)
              return reservation;
            // Never change the prompt halfway through a turn, including a
            // parked tool, recovery or a steer. Once active the binding is
            // immutable. It grants no tools or permissions.
            const standing = await options.standing(reservation.turnId);
            if (standing === null) return reservation;
            return thread.#edit((s) => {
              if (s.closed || s.application || s.turn?.id !== reservation.turnId || s.turn.cancel)
                return false as const;
              s.standing = standing;
              return { ...reservation, standing };
            });
          },
          (name) =>
            (!scope || scope.allows(name)) &&
            (!name.startsWith("client_") || tools.client?.available(name) === true) &&
            (!name.startsWith("mcp_") || tools.mcp?.available(name) === true),
          scope,
        ),
        settings: {
          toolExecution: "sequential",
          steeringMode: "all",
          afterFailedRun: "continue",
          retry: { enabled: false },
          // Summaries use the active turn's budget. Never let a background
          // summary charge a later turn or outlive its permission to send.
          compaction: { backgroundTokens: 0 },
        },
        onWake: advance,
      },
      context,
    );
    thread.root = await thread.pi.root(context, { agent: model.agent });
    if (options.report)
      thread.#report = reporter(thread.root, options.report, !!scope || options.instructions !== undefined);
    await thread.#edit(async (s, { tx, root }) => {
      const first = !s.generation;
      bind(s, threadId, model.binding, grant.legacyBudget);
      if (s.inference && !thread.choices) throw Error("Missing model selection grant");
      if (thread.choices && !s.inference) {
        const level = model.binding.thinkingLevel;
        if (level === "off" || level === "minimal") throw Error("Invalid initial effort");
        s.inference = { revision: 0, current: { model: model.binding.model.modelId, effort: level } };
      }
      if (first && scope) {
        if (!options.initialTemplate) throw Error("Application Template required");
        s.application = scope.ref;
      }
      if (canonical(s.application ?? null) !== canonical(scope?.ref ?? null))
        throw Error("Application identity changed");
      if (first && options.initialTemplate) {
        if (!accepts(options.initialTemplate.definition)) throw Error("Template unavailable");
        s.template = options.initialTemplate;
        await tx.appendEntry(root.id, { kind: "weave.template", data: { from: null, to: s.template.id } });
      }
    });
    thread.watch = await thread.root.watch(context, { min: 1 });
    thread.watch.start(async (call) => {
      if (
        call.kind === "value" &&
        (call.value.docs["pi.live"] as LiveState | undefined)?.generation?.message &&
        !thread.#stopping
      )
        background(
          thread.#serial(async () => {
            await thread.#publish();
          }),
        );
    });
    scope?.signal.addEventListener("abort", thread.#revoke, { once: true });
    if (scope && !scope.active()) await thread.closeThread();
    await thread.wake();
    return thread;
  }

  #serial<T>(fn: () => Promise<T>) {
    const value = this.#tail.then(fn);
    this.#tail = value.then(
      () => {},
      () => {},
    );
    return value;
  }

  #edit<T>(change: Change<T>) {
    return this.pi.commit((tx) => session(tx, this.root, change), context);
  }

  wake() {
    return this.#serial(async () => {
      await this.alarm(Date.now() + heartbeat);
      this.pi.resume();
      await this.#advance();
    });
  }

  // A trusted Dispatcher can save this point before a trigger submission
  // and recover its receipt without replaying unrelated earlier history.
  position() {
    return this.#serial(async () => (await this.#publish()).head);
  }

  // Private owner management. A delayed picker cannot overwrite another
  // viewer's selection or change a replacement conversation.
  async modelOptions() {
    if (!this.choices) throw Error("No model choices");
    const models = await this.choices();
    return this.#serial(() =>
      this.#edit((s) => ({
        generation: s.generation,
        ...copy(s.inference!),
        models,
      })),
    );
  }

  async chooseModel(generation: string, revision: number, choice: Inference) {
    const models = await this.choices?.();
    if (!models?.some((m) => m.model === choice.model && m.efforts.includes(choice.effort)))
      throw Error("Unavailable selection");
    return this.#serial(() =>
      this.#edit(async (s, { tx, root }) => {
        const prefs = s.inference;
        if (
          !prefs ||
          s.closed ||
          this.#stopping ||
          s.generation !== generation ||
          prefs.revision !== revision
        )
          throw Error("Stale model selection");
        if (!s.turn) await activate(tx, root, s, choice);
        else if (prefs.current.model === choice.model && prefs.current.effort === choice.effort)
          delete prefs.next;
        else prefs.next = choice;
        prefs.revision++;
        return copy(prefs);
      }),
    );
  }

  usage() {
    return this.#serial(async () => ({
      ...(await this.#edit((s) => ({
        reserved: s.reserved ?? 0,
        ...(s.inference ? { inference: copy(s.inference) } : {}),
        turn: s.turn
          ? {
              id: s.turn.id,
              ...(s.settings.requests === null
                ? { spent: s.turn.spent }
                : { remaining: (s.template?.definition.requests ?? s.settings.requests) - s.turn.spent }),
            }
          : null,
      }))),
      models: (await this.pi.usage(context)).models,
    }));
  }

  receipt(generation: string, key: string, hash: string) {
    return this.#serial(() =>
      this.pi.commit((tx) => checkReceipt(tx, this.root, generation, key, hash), context),
    );
  }

  // Resolve only a public proposal or a saved edit in this conversation.
  // Private owner reads never expose the rest of the model message or task.
  inspectOperation({ generation, entryId }: Cursor) {
    return this.#serial(() =>
      this.#edit(async (s, pi) => {
        if (generation !== s.generation || s.closed) return null;
        const entry = await pi.tx.entry(entryId as EntryId);
        if (!entry || entry.conversationId !== pi.root.id) return null;
        const item = project(entry);
        if (item?.kind === "toolEnded" && item.edit) {
          const result = await stored(pi, { kind: "edit", entryId });
          return result.kind === "edit"
            ? result
            : { kind: "pagedEdit" as const, callId: item.callId, path: item.edit };
        }
        if (item?.kind !== "toolProposed" || item.tool !== "weave_shell") return null;
        const shell = { kind: "shell" as const, callId: item.callId };
        const task = await pi.tx.task(Number(item.callId) as TaskId);
        if (task?.kind !== ToolTask.definition.name || task.conversationId !== pi.root.id) return shell;
        const input = task.input as ToolTaskInput;
        if (input.kind !== "model") return shell;
        const source = await pi.tx.entry(input.assistant);
        if (source?.conversationId !== pi.root.id) return shell;
        const message = source.model?.[0];
        if (message?.role !== "assistant") return shell;
        const part = message.content.find((p) => p.type === "toolCall" && p.id === input.callId);
        if (
          part?.type !== "toolCall" ||
          part.name !== item.tool ||
          typeof part.arguments.command !== "string"
        )
          return shell;
        return { ...shell, command: part.arguments.command };
      }),
    );
  }

  // For the private local owner only. Never add raw arguments to the
  // public projection, nor resolve an answer against "whatever is pending".
  reviewOperation(requestId: string) {
    return this.#serial(() =>
      this.#edit((s) => {
        const c = s.turn?.call;
        if (
          !requestId ||
          c?.requestId !== requestId ||
          c.answer ||
          s.turn?.cancel ||
          (c.service !== "files" && c.service !== "compute")
        )
          return;
        return copy({ tool: c.name, args: c.args, revision: c.target?.revision });
      }),
    );
  }

  fileTarget() {
    return this.#serial(() => this.#edit((s) => selectFiles(s, this.services)?.tree ?? null));
  }
  promotionPoint() {
    return this.#serial(() =>
      this.#edit((s) => (s.application || s.closed ? null : { active: s.turn?.id ?? null })),
    );
  }

  #frame(body: Body): Frame {
    return { protocol, threadId: this.threadId, body };
  }

  async #history(after: number, head: Cursor, send: Send) {
    let cursor;
    if (after >= head.entryId) return;
    do {
      const page = await this.root.entries(
        { order: "ascending", minEntryId: (after + 1) as EntryId, maxEntryId: head.entryId as EntryId },
        64,
        cursor,
        context,
      );
      for (const entry of page.items) {
        const item = project(entry);
        if (item)
          send(
            this.#frame({ kind: "entry", cursor: { generation: head.generation, entryId: entry.id }, item }),
          );
      }
      cursor = page.next;
    } while (cursor);
  }

  // The watermark and the replacement view come from the same Pi commit.
  // The separate directory summary can never supply a replay cursor.
  async #publish() {
    const { state, question, selectedTree } = await this.pi.commit((tx) => snapshot(tx, this.root), context);
    if (JSON.stringify(this.#last) !== JSON.stringify(state)) {
      if (this.#last?.head.generation === state.head.generation)
        await this.#history(this.#last.head.entryId, state.head, this.broadcast);
      this.broadcast(this.#frame(state));
      this.#last = state;
    }
    if (this.#report) {
      try {
        await this.#report(
          state,
          question,
          state.closed ? null : (selectedTree ?? this.services.defaults?.tree),
        );
        this.#retryReport = false;
      } catch {
        // Reconcile on the next wake. A missing index must not abort
        // execution, withdraw an approval or change a command receipt.
        this.#retryReport = true;
      }
    }
    return state;
  }

  async receive(frame: unknown, view: View, queuedOnly = false) {
    const read = await this.#serial(async () => {
      const b = validate(frame, this.threadId, view, view.owner ? this.services.ownerFrameSize : undefined);
      if (b.kind === "attach") {
        view.attach(false);
        const state = await this.#publish();
        const { head } = state;
        if (b.after && (b.after.generation !== head.generation || b.after.entryId > head.entryId))
          return void view.send(this.#frame({ kind: "resetRequired", head }));
        await this.#history(b.after?.entryId ?? 0, head, (f) => view.send(f));
        view.send(this.#frame(state));
        view.attach(true);
        return;
      }
      const connection = view.connection ?? view;
      let transfers = this.#transfers.get(connection);
      if (!transfers && view.owner) {
        transfers = new Transfers(this.scope ? undefined : this.services.attachments?.open(view.signal));
        this.#transfers.set(connection, transfers);
      }
      if (b.kind === "resource") {
        const { key, generation, action } = b;
        const reply = (result: ResourceResult) =>
          void view.send(this.#frame({ kind: "resourceResult", key, result }));
        if (this.scope || !transfers || generation !== this.#last?.head.generation) return reply(unavailable);
        if (action.kind === "resources") {
          await this.services.refreshResources?.();
          const choices = await this.#edit((s) => threadChoices(s, this.services, action.tree)).catch(
            () => null,
          );
          return reply(choices ? { kind: "resources", choices } : unavailable);
        }
        if (action.kind === "related") {
          try {
            const links = await this.related?.(generation);
            return reply(links ? { kind: "related", ...links } : unavailable);
          } catch {
            return reply(unavailable);
          }
        }
        if (action.kind === "upload") {
          const open = await this.#edit((s) => !s.closed);
          if (!open) return reply(unavailable);
          // The private viewer serializes its own frames. Keep image decoding
          // off the Thread queue so another viewer can steer or cancel.
          const upload = transfers.upload(action);
          if (!(upload instanceof Promise)) return reply(upload);
          return async () => {
            const result = await upload.catch(() => unavailable);
            if (view.attached && view.owner && !this.#stopping) reply(result);
          };
        }
        if ("entryId" in action) {
          const record = await this.#edit((_, pi) => stored(pi, action)).catch(() => unavailable);
          if (record.kind !== "original") return reply(record);
          const store = this.services.attachments;
          if (!store) return reply(unavailable);
          return async () => {
            const result = await store
              .original(record.ref, record.offset, view.signal)
              .catch(() => unavailable);
            if (view.attached && view.owner && !this.#stopping && generation === this.#last?.head.generation)
              reply(result);
          };
        }
        const files = transfers;
        const select = () =>
          this.#edit(async (s) => {
            if (action.expected != null) {
              const current = await threadChoices(s, this.services).catch(() => null);
              if (current?.revision !== action.expected) return null;
            }
            return selectFiles(s, this.services);
          });
        const target = await select();
        if (!target) return reply(unavailable);
        // Fetch without blocking commands or delivery to another viewer.
        // Recheck the selection and grant after I/O, before releasing bytes.
        return async () => {
          const result = await files.files(this.services.files, target, action).catch(() => unavailable);
          await this.#serial(async () => {
            if (this.#stopping || !view.attached) return;
            const current = await select();
            reply(view.owner && current && canonical(target) === canonical(current) ? result : unavailable);
          });
        };
      }
      await this.alarm(Date.now() + heartbeat);
      const hash = await digest(b);
      if (view.owner && b.kind === "manage" && b.change.kind === "useResources")
        await this.services.refreshResources?.();
      const version =
        view.owner && b.kind === "manage" && b.change.kind === "useTemplate"
          ? await this.resolveTemplate?.(b.change.template)
          : undefined;
      // Check before entering the Pi transaction. Retries still resolve the
      // original receipt, and a blocked grant never prevents cancellation.
      const submitting =
        b.kind === "command" && validCommand(b) && (b.action.kind === "submit" || b.action.kind === "steer");
      const blocked =
        submitting &&
        (typeof this.blocked === "function" ? await this.blocked().catch(() => true) : this.blocked);
      const receipt = await this.#edit((s, pi) => {
        if (this.scope && !this.scope.active()) close(s, pi);
        return admit(
          s,
          pi,
          b,
          hash,
          view.owner ? this.services : undefined,
          version,
          transfers,
          blocked,
          queuedOnly,
        );
      });
      if (
        receipt.kind === "accepted" &&
        b.kind === "command" &&
        validCommand(b) &&
        (b.action.kind === "submit" || b.action.kind === "steer")
      )
        transfers?.clear(b.action.prompt.filter((p) => p.kind === "attachment"));
      view.send(this.#frame(receipt));
      await this.#advance();
    });
    await read?.();
  }

  setHome(home: string | null) {
    return this.#serial(async () => {
      await this.#edit((s) => {
        if (s.application || s.closed || (home !== null && !this.services.session(home)))
          throw Error("Unavailable Session");
        s.home = home;
      });
      await this.#publish();
    });
  }

  grantTree(tree: string | null) {
    return this.#serial(() =>
      this.#edit((s) => {
        if (s.closed || s.application) throw Error("Thread unavailable");
        s.tree = tree;
      }),
    );
  }

  sessionEnded(id: string) {
    return this.#serial(async () => {
      await this.#edit((s) => {
        if (s.home === id) s.home = null;
      });
      await this.#publish();
    });
  }

  closeThread() {
    return this.#serial(async () => {
      await this.alarm(Date.now() + heartbeat);
      await this.#edit(close);
      await this.#advance();
    });
  }

  async shutdown() {
    this.#stopping = true;
    this.scope?.signal.removeEventListener("abort", this.#revoke);
    await this.watch.stop();
    await this.#tail;
    await this.pi.close(context);
  }

  async #advance() {
    if (this.#stopping) return;
    const step = await this.#edit(async (s, pi) => {
      const { tx, live, inbox } = pi;
      if (this.scope && !this.scope.active()) close(s, pi);
      const t = s.turn;
      if (!t) return inbox.items.length ? { resume: true } : {};
      const c = t.call;
      // Let an already started operation settle on its pinned target.
      if (t.cancel && !(c?.started && !c.reply)) return { abort: live.run!.taskId };
      if (!c || (c.requestId && !c.answer)) return {};
      if ((await tx.task(c.task))?.state.status !== "sleeping") return {};
      if (c.pinning) return { pin: copy(c as Operation) };
      let reply = c.reply;
      if (!reply && c.answer?.kind === "text") reply = result(c.answer.text);
      if (!reply && c.answer?.kind === "decision" && !c.answer.allow)
        reply = result("Permission denied", true);
      if (!reply) {
        if (!c.service || !c.key || !c.target) throw Error("Unbound tool");
        return { dispatch: copy(c as Operation), retry: c.retry, cancelled: !!t.cancel };
      }
      await tx.signal(c.task, ready, "result", JSON.stringify(reply));
      delete t.call;
      return { signal: true };
    });
    if (step.abort) await this.pi.abortTask(step.abort, context);
    // An abort can leave retained follow-ups in an idle Pi inbox.
    if (step.resume) await this.root.submit({ type: "continue" }, context);
    if (step.signal) this.pi.resume();
    if (step.pin && this.#pinKey !== step.pin.key) this.#pin(step.pin);
    if (step.dispatch) await this.#dispatch(step.dispatch, step.cancelled);
    await this.#publish();
    const { active, at } = this.pi.wake();
    const when = Math.min(
      active || this.#busy || step.pin || this.#retryReport ? Date.now() + heartbeat : Infinity,
      at ?? Infinity,
      this.#busy ? Infinity : (step.retry ?? Infinity),
    );
    await this.alarm(Number.isFinite(when) ? when : null);
  }

  // This read can be repeated after eviction. The tree, directory and
  // grant are already durable. Never reselect from the current Session.
  #pin(c: Operation) {
    this.#pinKey = c.key;
    const files = this.services.files;
    const work = async () => {
      const processes = c.service === "processes" ? this.services.processes : undefined;
      const preview = await processes?.preview(c).catch(() => undefined);
      const service = c.service === "compute" ? this.services.compute : files;
      const binding = processes ? undefined : await service?.pin?.(c.target).catch(() => undefined);
      await this.#serial(async () => {
        if (this.#stopping || this.#pinKey !== c.key) return;
        this.#pinKey = undefined;
        await this.#edit((s, { append }) => {
          const saved = s.turn?.call;
          if (!saved?.pinning || saved.key !== c.key || s.turn?.cancel) return;
          delete saved.pinning;
          if (c.service === "processes") {
            if (!processes || !preview) {
              saved.reply = result(
                "Command or permission unavailable. Check the named Computer, tree revision and input controller.",
                true,
              );
              return;
            }
            saved.target = {
              home: c.target.home ?? null,
              tree: preview.tree ?? null,
              process: preview,
              ...(preview.revision != null ? { revision: preview.revision } : {}),
            };
            present(saved as Operation, processes, append);
            return;
          }
          const minimum = s.revisions?.find((r) => r.tree === c.target.tree)?.revision;
          if (
            !binding ||
            !Number.isSafeInteger(binding.revision) ||
            binding.revision < (minimum ?? 1) ||
            !binding.revisionId
          ) {
            saved.reply = result("Working Tree revision unavailable", true);
            return;
          }
          const expected = saved.args.expectedRevision ?? minimum;
          if (
            c.service !== "displays" &&
            !fileRead(saved.name) &&
            expected != null &&
            expected !== binding.revision
          ) {
            saved.reply = result("Working Tree changed. Read the current revision before editing.", true);
            return;
          }
          saved.target = { ...saved.target, revision: binding.revision, revisionId: binding.revisionId };
          present(
            saved as Operation,
            c.service === "displays" ? this.services.displays! : service!,
            append,
            this.services.preapproved,
          );
        });
        await this.#advance();
      });
    };
    this.background(work());
  }

  // Never hold the command queue across provider I/O. Persist start before
  // dispatch and a command receipt before publishing its changes. After
  // eviction only reconciliation or publication can run, never start again.
  async #dispatch(c: Operation, cancelled: boolean) {
    if (cancelled) this.#launch?.abort();
    if (this.#busy || ((!cancelled || c.service !== "client") && (c.retry ?? 0) > Date.now())) return;
    const service = this.services[c.service];
    const phase = c.publication ? "publish" : c.started ? "reconcile" : "start";
    if (!c.started) {
      await this.#edit((s, { append }) => {
        s.turn!.call!.started = true;
        const processId = c.target.process?.id;
        append({ kind: "toolStarted", callId: c.callId, ...(processId ? { processId } : {}) });
      });
    }
    this.#busy = true;
    if (
      (c.target.attachment ||
        c.service === "compute" ||
        c.service === "processes" ||
        c.service === "client") &&
      phase !== "publish"
    ) {
      this.#launch = new AbortController();
      if (cancelled) this.#launch.abort();
    }
    const work = async () => {
      let receipt: Receipt | null | undefined;
      try {
        if (c.target.attachment) {
          if (!this.services.attachments || this.scope || c.name !== "weave_read" || c.service !== "files")
            receipt = { state: "failed", text: "Attachment grant unavailable" };
          else
            receipt = await this.services.attachments.read(c.target.attachment, c.args, this.#launch?.signal);
        } else if (
          phase === "start" &&
          ((await service?.authorized(c)) !== true || (this.scope && !this.scope.allows(c.name)))
        )
          receipt = { state: "failed", text: "Original grant unavailable" };
        else receipt = await service?.[phase]?.(c, this.#launch?.signal);
      } catch {
        if (phase === "publish") receipt = { state: "retry" };
      }
      await this.#serial(async () => {
        this.#busy = false;
        this.#launch = undefined;
        if (this.#stopping) return;
        await this.#edit(async (s, pi) => {
          const { append } = pi;
          if (receipt?.state === "retry") {
            s.turn!.call!.retry = Date.now() + 1000;
            return;
          }
          delete s.turn!.call!.retry;
          if (this.scope && !this.scope.active() && receipt?.state !== "publish") {
            close(s, pi);
            if (receipt) receipt = { state: receipt.state };
          }
          if (c.service === "displays" && receipt) {
            receipt = s.turn?.cancel || s.closed ? { state: "cancelled" } : await saveDisplay(pi, receipt);
          }
          if (c.service === "files" && receipt?.state === "succeeded" && receipt.edit) {
            const saved = await pi.tx.doc(savedBody, pi.root.id, "edit/" + c.callId, null);
            saved.body = JSON.stringify(receipt.edit);
          }
          finish(s, append, receipt);
        });
        await this.#advance();
      });
    };
    this.background(work());
  }
}
