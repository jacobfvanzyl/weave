import { ownerFrameSize } from "./settings.ts";
import { fingerprint } from "../../compute/canonical.ts";
import type { Action } from "../../protocol/thread/v2.ts";
import { Transcript, type Request, type State } from "../ag-ui/transcript.ts";
import type { Client, Listing, PickedFile } from "./client.ts";
import type { Inference, InferenceState } from "../native/types.ts";
import { History, type Tool } from "./history.ts";

// Both a terminal and a graphical Block can host this attachment. A route
// supplies one authenticated connection at a time. Only reads are retried.
export type Port = Pick<
  Client,
  | "done"
  | "close"
  | "attach"
  | "receipt"
  | "command"
  | "review"
  | "inspect"
  | "usage"
  | "status"
  | "list"
  | "modelOptions"
  | "chooseModel"
> &
  Partial<Pick<Client, "upload">>;
export type ModelOptions = Awaited<ReturnType<Port["modelOptions"]>>;
export type Route = { owner: string; open(signal?: AbortSignal): Promise<Port> };
export type Mode = "send" | "steer" | "queue";
type Target = { generation: string; turn: string | null; mode: Mode };
type Proof = {
  generation: string;
  key: string;
  hash: string;
  slot: "message" | "answer" | "control";
  sentText?: string;
};
export type Draft = {
  file?: PickedFile; // legacy single-file draft
  files?: PickedFile[];
  message?: Target & { text: string };
  answer?: { id: string; text: string };
  pending?: Proof;
};
export type ImageReader = () => Promise<Uint8Array | null | undefined>;

// A native clipboard request can outlive Ctrl+C or a detached viewer.
// Abandon the wait immediately and ignore any late bytes.
function readImage(reader: ImageReader, signal: AbortSignal) {
  const stopped = Promise.withResolvers<never>();
  const stop = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  return Promise.race([reader(), stopped.promise]).finally(() => signal.removeEventListener("abort", stop));
}

export type DraftStore = {
  read(): Draft;
  write(value: Draft): void;
  close(): void;
  stage?(
    source: string | Uint8Array,
    signal: AbortSignal,
    progress: (done: number, total: number) => void,
  ): Promise<PickedFile>;
  part?(token: string, offset: number): string;
  discard?(token: string): void;
};
type Usage = Awaited<ReturnType<Port["usage"]>>;
export type Review = NonNullable<Awaited<ReturnType<Port["review"]>>>;

export class ThreadSession {
  readonly thread: Transcript;
  readonly history = new History();
  readonly route: Route;
  readonly drafts: DraftStore;
  state?: State;
  info?: Listing;
  model = "";
  inference?: InferenceState;
  savingChoice = false;
  usage?: Usage;
  draft: Draft;
  connected = false;
  busy = false;
  transfer = "";
  #transfer?: AbortController;
  detached = false;
  notice = "";
  storageError = "";
  changed = () => {};
  #port?: Port;
  #lifetime = new AbortController();
  #retry?: ReturnType<typeof setTimeout>;
  #heartbeat?: ReturnType<typeof setInterval>;
  #attempt = 0;
  #readingUsage = false;
  #dirtyUsage = false;
  #nextMode?: Target;
  #request?: Request;

  constructor(id: string, route: Route, drafts: DraftStore) {
    this.thread = new Transcript(id);
    this.route = route;
    this.drafts = drafts;
    this.draft = drafts.read();
  }

  get request() {
    return this.#request;
  }

  get current() {
    return this.inference?.current ?? { model: this.model, effort: this.info?.effort };
  }

  #applyInference(value: InferenceState) {
    if (this.inference && value.revision < this.inference.revision) return;
    this.inference = { revision: value.revision, current: value.current, next: value.next };
  }

  async modelOptions() {
    const port = this.#port;
    if (!port || !this.connected) return;
    try {
      const options = await port.modelOptions();
      if (this.#port !== port || options.generation !== this.state?.head.generation) return;
      this.#applyInference(options);
      this.changed();
      return options;
    } catch {
      if (this.#port === port) this.#warn("Model choices unavailable. Check the account and connection.");
    }
  }

  async chooseModel(options: ModelOptions, choice: Inference) {
    const port = this.#port;
    if (this.busy || this.draft.pending || this.detached) return;
    if (!port || !this.connected || this.state?.head.generation !== options.generation)
      return this.#warn("Reconnect and choose again.");
    if (!options.models.some((m) => m.model === choice.model && m.efforts.includes(choice.effort)))
      return this.#warn("That combination is unavailable.");
    this.savingChoice = this.busy = true;
    this.changed();
    try {
      const preference = await port.chooseModel(options.generation, options.revision, choice);
      if (this.#port !== port || this.detached) return;
      this.#applyInference(preference);
      this.notice = "";
      return true;
    } catch {
      // A lost acknowledgement is resolved by reading the owner's current
      // selection. Never reapply a stale preference after reconnect.
      if (this.#port === port && !this.detached) {
        this.notice = "Change unconfirmed. Reopen the picker to check the current settings.";
        void this.refreshUsage();
      }
    } finally {
      this.savingChoice = this.busy = false;
      if (!this.detached) this.changed();
    }
  }

  get target(): Target {
    const turn = this.state?.active ?? null;
    const generation = this.state?.head.generation ?? "";
    const initial: Target = { turn, generation, mode: turn ? "steer" : "send" };
    return this.draft.message ?? (this.#nextMode?.turn === turn ? this.#nextMode : initial);
  }

  get stale() {
    const { generation, turn, mode } = this.target;
    return (
      !!this.state &&
      (generation !== this.state.head.generation || (mode !== "queue" && turn !== this.state.active))
    );
  }

  // Reuse the Transcript so reconnect resumes at its last complete batch.
  async start() {
    if (this.detached) return;
    let port: Port | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      port = await this.route.open(this.#lifetime.signal);
      if (this.detached) return;
      this.#port = port;
      timeout = setTimeout(() => port?.close(), 30_000);
      const status = await port.status();
      if (status.owner !== this.route.owner) throw Error("Unexpected Weave Agent installation");
      this.info = (await port.list()).find((item) => item.id === this.thread.threadId);
      if (!this.info || this.info.activity === "unavailable") throw Error("Thread unavailable");
      this.model = this.info.model ?? status.model;
      await port.attach(this.thread, (batch) => {
        if (this.detached || this.#port !== port) return;
        const previous = this.state;
        if (previous?.head.generation !== batch.state.head.generation) this.inference = undefined;
        this.history.apply(batch);
        this.state = batch.state;
        this.#request = this.thread.pending;
        if (previous?.active !== this.state.active) this.#nextMode = undefined;
        if (
          !this.connected ||
          previous?.head.entryId !== this.state.head.entryId ||
          previous?.active !== this.state.active ||
          (!previous?.partial && this.state.partial)
        )
          void this.refreshUsage();
        this.changed();
      });
      if (this.detached) return;
      this.#attempt = 0;
      if (this.draft.pending) {
        const { generation, key, hash } = this.draft.pending;
        const receipt = await port.receipt(generation, key, hash);
        if (this.detached) return;
        if (receipt === "accepted") this.#settle(true, "Submission confirmed after reconnect.");
        else this.notice = "Unconfirmed submission. Check history and Activity before clearing it.";
      } else this.notice = "";
      clearTimeout(timeout);
      this.connected = true;
      this.#heartbeat = setInterval(() => void this.refreshUsage(), 15_000);
      this.changed();
      await port.done;
    } catch (error) {
      this.notice =
        error instanceof Error &&
        /^(Unexpected Weave Agent installation|Thread unavailable)$/.test(error.message)
          ? error.message
          : "Waiting for Weave Agent";
    } finally {
      clearTimeout(timeout);
      clearInterval(this.#heartbeat);
      this.connected = false;
      this.#port = undefined;
      port?.close();
      if (!this.detached) {
        this.changed();
        const delay = Math.min(500 * 2 ** this.#attempt++, 8000);
        this.#retry = setTimeout(() => void this.start(), delay);
      }
    }
  }

  detach() {
    if (this.detached) return;
    this.detached = true;
    this.#transfer?.abort();
    this.#lifetime.abort();
    clearTimeout(this.#retry);
    clearInterval(this.#heartbeat);
    this.#port?.close();
    this.drafts.close();
  }

  async refreshUsage() {
    const port = this.#port;
    if (!port || this.detached) return;
    if (this.#readingUsage) {
      this.#dirtyUsage = true;
      return;
    }
    this.#readingUsage = true;
    const timeout = setTimeout(() => port.close(), 12_000);
    try {
      const usage = await port.usage();
      if (this.#port === port && !this.detached) {
        this.usage = usage;
        if (usage.inference) this.#applyInference(usage.inference);
        this.changed();
      }
    } catch {
      port.close();
    } finally {
      clearTimeout(timeout);
      this.#readingUsage = false;
      if (this.#dirtyUsage) {
        this.#dirtyUsage = false;
        void this.refreshUsage();
      }
    }
  }

  async review(request: Request) {
    const port = this.#port;
    if (!port || !this.connected || !this.#current(request, "tool_call")) return null;
    const detail = await port.review(request.requestId);
    return this.#port === port && this.#current(request, "tool_call") ? detail : null;
  }

  async inspect(tool: Tool, page = 0) {
    const port = this.#port;
    if (!port || !this.connected || (!tool.edit && tool.name !== "weave_shell")) return null;
    const detail = await port.inspect(tool.edit?.cursor ?? tool.cursor, page);
    return this.#port === port ? detail : null;
  }

  #save(draft: Draft) {
    try {
      this.drafts.write(draft);
      this.storageError = "";
      this.draft = draft;
      return true;
    } catch (error) {
      this.storageError =
        error instanceof Error && error.message.startsWith("Another view")
          ? error.message
          : "Cannot save this draft locally. Check file permissions and disk space.";
      return false;
    }
  }

  edit(text: string, answerId?: string) {
    if (((this.busy || this.draft.pending) && answerId) || this.detached) return;
    this.notice = "";
    const draft = { ...this.draft };
    if (answerId) draft.answer = text ? { id: answerId, text } : undefined;
    else draft.message = text ? { ...this.target, text } : undefined;
    // Keep unsaved edits visible. Persisting the proof is mandatory before send.
    if (!this.#save(draft)) this.draft = draft;
    this.changed();
  }

  toggleMode() {
    if (this.busy || this.draft.pending || !this.state) return;
    const turn = this.state.active;
    const mode = turn ? (!this.stale && this.target.mode === "steer" ? "queue" : "steer") : "send";
    this.#nextMode = { turn, mode, generation: this.state.head.generation };
    const message = this.draft.message;
    if (message) this.#save({ ...this.draft, message: { ...this.#nextMode, text: message.text } });
    this.notice = "";
    this.changed();
  }

  get files() {
    return this.draft.files ?? (this.draft.file ? [this.draft.file] : []);
  }

  cancelTransfer() {
    this.#transfer?.abort();
  }

  remove(index?: number) {
    if (this.busy || this.draft.pending) return this.#warn("Wait for the pending message.");
    if (index !== undefined && !this.files[index - 1]) return this.#warn("Choose a file number from /files.");
    const files = index === undefined ? [] : this.files.filter((_, i) => i !== index - 1);
    if (
      this.#save({
        ...this.draft,
        file: undefined,
        files: files.length ? files : undefined,
        message: undefined,
      })
    )
      this.#warn("Attachment removed");
  }

  #progress(label: string, done: number, total: number) {
    const next = label + " · " + (total ? Math.floor((done / total) * 100) : 100) + "%";
    if (next !== this.transfer) {
      this.transfer = next;
      this.changed();
    }
  }

  // Acquire clipboard bytes only on an explicit gesture, after checking
  // that the draft can change. The viewer supplies the local reader.
  async stage(source: string | ImageReader, clearCommand = typeof source === "string") {
    if (this.busy || this.draft.pending) return this.#warn("Wait for the pending message.");
    if (!this.drafts.stage || !source) return this.#warn("Use /attach PATH with a local file.");
    const controller = (this.#transfer = new AbortController());
    this.busy = true;
    const command = this.draft.message?.text;
    this.#progress(typeof source === "string" ? "Staging" : "Reading clipboard", 0, 1);
    try {
      const input = typeof source === "string" ? source : await readImage(source, controller.signal);
      if (this.detached) return;
      controller.signal.throwIfAborted();
      if (input === undefined) return this.#warn("Image clipboard unavailable here. Use /attach PATH.");
      if (input === null) return this.#warn("No image on the clipboard. Copy a screenshot first.");
      const file = await this.drafts.stage(input, controller.signal, (done, total) =>
        this.#progress("Staging", done, total),
      );
      if (this.detached) return;
      const files = [...this.files, file];
      if (
        controller.signal.aborted ||
        !this.#save({
          ...this.draft,
          file: undefined,
          files,
          message: clearCommand && this.draft.message?.text === command ? undefined : this.draft.message,
        })
      ) {
        if (file.token) this.drafts.discard?.(file.token);
        return;
      }
      this.notice = "";
    } catch {
      this.notice = controller.signal.aborted
        ? "Staging cancelled"
        : typeof source === "string"
          ? "Cannot stage this file. Use /attach PATH with a readable regular file."
          : "Cannot paste this image. Copy it again or use /attach PATH.";
    } finally {
      this.busy = false;
      this.transfer = "";
      this.#transfer = undefined;
      if (!this.detached) this.changed();
    }
  }

  send(transform: (text: string) => string = (text) => text) {
    const draft = this.draft.message;
    if (!draft?.text.trim()) return;
    if (this.stale) return this.#warn("Turn changed. Confirm the new destination first.");
    const steer = draft.mode === "steer";
    const prompt = [
      { kind: "text" as const, text: transform(draft.text) },
      ...this.files.map((file) => ({
        kind: "attachment" as const,
        id: crypto.randomUUID(),
        mediaType: file.mediaType,
      })),
    ];
    return this.#command(
      steer ? draft.turn! : crypto.randomUUID(),
      { kind: steer ? "steer" : "submit", prompt },
      "message",
    );
  }

  #current(request: Request, reason: string) {
    const current = this.request;
    return current && current.interrupt.id === request.interrupt.id && current.interrupt.reason === reason;
  }

  answer(request: Request) {
    const answer = this.draft.answer;
    if (!this.#current(request, "input_required") || request.interrupt.id !== answer?.id)
      return this.#warn("Question changed. This answer has not been sent.");
    if (answer?.text.trim())
      return this.#command(
        request.turnId,
        {
          kind: "answer",
          requestId: request.requestId,
          answer: { kind: "text", text: answer.text },
        },
        "answer",
      );
  }

  decide(request: Request, allow: boolean) {
    if (!this.#current(request, "tool_call")) return this.#warn("This decision has already closed.");
    return this.#command(
      request.turnId,
      {
        kind: "answer",
        requestId: request.requestId,
        answer: { kind: "decision", allow },
      },
      "control",
    );
  }

  cancel(turnId: string, queuedOnly = false) {
    if (
      queuedOnly
        ? !this.state?.queued.some((q) => q.kind === "input" && q.turnId === turnId)
        : this.state?.active !== turnId
    )
      return this.#warn("Turn has already changed.");
    return this.#command(turnId, { kind: "cancel" }, "control", queuedOnly);
  }

  #warn(text: string) {
    this.notice = text;
    this.changed();
  }

  #settle(accepted: boolean, notice: string) {
    const draft = { ...this.draft };
    if (accepted) {
      if (draft.pending?.slot === "message") {
        delete draft.file;
        delete draft.files;
        // A slow round trip must not eat the beginning of the next draft.
        // Remove only an unchanged, acknowledged prefix. A rewritten draft
        // stays intact and is never submitted automatically.
        const text = draft.message?.text;
        const sent = draft.pending.sentText;
        if (text && sent && text.startsWith(sent)) {
          const rest = text.slice(sent.length);
          const turn = this.state?.active ?? null;
          if (rest)
            draft.message = {
              text: rest,
              generation: draft.pending.generation,
              turn,
              mode: turn ? "steer" : "send",
            };
          else delete draft.message;
        }
        this.#nextMode = undefined;
      }
      if (draft.pending?.slot === "answer") delete draft.answer;
    }
    delete draft.pending;
    this.#save(draft);
    this.notice = notice;
    this.changed();
  }

  acknowledgeUnconfirmed() {
    if (this.draft.pending && this.connected && !this.busy)
      this.#settle(false, "Confirmation cleared. Nothing was resent.");
  }

  async #command(turnId: string, action: Action, slot: Proof["slot"], queuedOnly = false) {
    const port = this.#port;
    if (this.busy || this.draft.pending || this.detached) return;
    if (!this.connected || !port || !this.state) return this.#warn("Disconnected. Nothing was sent.");
    if (this.state.closed) return this.#warn("This Thread is closed.");
    if (JSON.stringify(action).length > ownerFrameSize - 1024)
      return this.#warn("Message too long for this Thread.");
    const generation = this.state.head.generation;
    const sentText = slot === "message" ? this.draft.message?.text : undefined;
    const key = action.kind === "submit" ? turnId : crypto.randomUUID();
    this.busy = true;
    this.changed();
    try {
      if (action.kind === "submit" || action.kind === "steer") {
        const refs = action.prompt.filter((p) => p.kind === "attachment");
        if (refs.length) {
          if (!port.upload || refs.length !== this.files.length) return this.#warn("Attachment unavailable.");
          const controller = (this.#transfer = new AbortController());
          controller.signal.addEventListener("abort", () => port.close(), { once: true });
          try {
            for (const [i, ref] of refs.entries()) {
              const label = "Uploading " + (i + 1) + "/" + refs.length;
              this.#progress(label, 0, 1);
              await port.upload(ref.id, this.files[i], {
                read: this.drafts.part,
                signal: controller.signal,
                progress: (done, total) => this.#progress(label, done, total),
              });
              controller.signal.throwIfAborted();
            }
          } catch {
            port.close();
            return this.#warn(
              (controller.signal.aborted ? "Upload cancelled." : "Upload failed.") +
                " Draft kept. Nothing submitted.",
            );
          } finally {
            this.transfer = "";
            this.#transfer = undefined;
          }
        }
      }
      const hash = await fingerprint({ turnId, action });
      if (this.detached || port !== this.#port) return;
      if (!this.#save({ ...this.draft, pending: { generation, key, hash, slot, sentText } })) {
        if (slot === "message" && this.files.length) port.close();
        return;
      }
      const reply = await port.command(turnId, action, key, queuedOnly);
      if (this.detached || port !== this.#port) return;
      if (reply.kind === "rejected") this.#settle(false, "Rejected · " + reply.reason);
      else this.#settle(true, "");
    } catch {
      // Keep the proof and the original draft until a pinned read resolves it.
      port.close();
    } finally {
      this.busy = false;
      if (!this.detached) this.changed();
    }
  }
}
