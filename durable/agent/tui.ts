import { basename, join } from "node:path";
import { homedir, hostname } from "node:os";
import {
  getCapabilities,
  getKeybindings,
  getNativeClipboard,
  isKeyRelease,
  KeybindingsManager,
  matchesKey,
  ProcessTerminal,
  ScrollView,
  SelectList,
  setCapabilityOverrides,
  setKeybindings,
  Text,
  TUI_KEYBINDINGS,
  TuiAltScreen,
  VStack,
  type Component,
  type ProgramStatus,
  type Terminal,
} from "@earendil-works/pi-tui";
import type { Request } from "../ag-ui/transcript.ts";
import type { Tool } from "./history.ts";
import { localDrafts } from "./drafts.ts";
import { ThreadSession, type ImageReader, type ModelOptions, type Review, type Route } from "./session.ts";
import type { ModelOption } from "../native/types.ts";
import {
  Composer,
  Conversation,
  blue,
  bold,
  commands,
  completions,
  describe,
  editorTheme,
  faint,
  gold,
  green,
  helpText,
  line,
  oneLine,
  red,
  safe,
  timeline,
} from "./presentation.ts";

type Context = { location?: string; project?: string; readImage?: ImageReader };
type Picker = "Model" | "Effort";
type Page = "Thread" | "Activity" | "Details" | "Queue" | "Review" | "Answer" | "Help" | "Usage" | Picker;
const component = (render: Component["render"]): Component => ({ render, invalidate() {} });
const viewport = (content: Component, follow = false) =>
  new ScrollView(content, { follow: follow ? "end" : "none", primary: true, scrollbar: "auto" });
const mode = (s: ThreadSession) =>
  s.info?.readOnly ? blue("Read-only") : s.info?.yolo ? gold("YOLO") : green("Review");

function header(s: ThreadSession, context: Context, page: Page, width: number) {
  const name = oneLine(context.project || (s.info && basename(s.info.path)) || "Weave");
  const host = oneLine(context.location || hostname());
  const tab = page === "Thread" ? "" : blue("  /  " + page);
  const where = width < 51 ? "" : faint("  ·  " + host);
  const left = bold(name) + where + tab;
  if (!s.info) return [line(width, left)];
  const model = width < 65 ? "" : oneLine(s.current.model) + "  ·  ";
  const limits = width < 35 ? "" : faint(model + s.current.effort + "   ");
  return [line(width, width < 51 && tab ? bold(page) : left, limits + mode(s))];
}

function attention(s: ThreadSession, page: Page) {
  if (s.storageError) return red(s.storageError);
  if (s.savingChoice) return blue("Saving settings…");
  if (s.transfer) return "";
  if (s.busy) return blue("Sending…");
  if (s.draft.pending && !s.busy && s.connected)
    return gold("Unconfirmed · check history, then Ctrl+G to clear");
  if (s.notice) return gold(s.notice);
  if (!s.connected) return "";
  if (s.request && page !== "Review" && page !== "Answer") {
    const question = s.request.interrupt.reason === "input_required";
    return (
      gold(question ? "Ctrl+R  Answer" : "Ctrl+R  Review") +
      "   " +
      oneLine(s.request.interrupt.message ?? "")
    );
  }
  return "";
}

function status(s: ThreadSession, page: Page, width: number) {
  const { active, queued, closed } = s.state ?? {};
  const state = !s.connected
    ? gold("◌ Reconnecting")
    : closed
      ? faint("● Closed")
      : s.request
        ? gold("● Waiting")
        : active
          ? blue("● Working")
          : green("● Ready");
  const queue = queued?.length ? blue("   " + queued.length + " queued · Ctrl+T") : "";
  const alert = attention(s, page);
  const rows = [line(width, state + queue)];
  const next = s.inference?.next;
  if (next && page === "Thread")
    rows.push(line(width, blue("Next turn") + "   " + oneLine(next.model) + " · " + next.effort));
  if (s.transfer) rows.push(line(width, blue(s.transfer)));
  else if (page === "Thread" && s.files.length)
    rows.push(
      line(
        width,
        blue("Attached · " + s.files.length + "  ") + s.files.map((f) => oneLine(f.name)).join(" · "),
        width >= 48 ? faint("/files") : "",
      ),
    );
  if (alert) rows.push(line(width, alert));
  return rows;
}

function report(s: ThreadSession): ProgramStatus {
  if (!s.connected) return { state: "error", message: "Reconnecting" };
  if (s.draft.pending && !s.busy) return { state: "error", message: "Verify submission" };
  if (s.request)
    return {
      state: "blocked",
      kind: s.request.interrupt.reason === "input_required" ? "question" : "permission",
    };
  if (s.state?.active) return { state: "working" };
  if (s.history.messages.at(-1)?.role === "notice") return { state: "error", message: "Check Thread" };
  return { state: s.history.messages.length ? "done" : "idle" };
}

function hint(page: Page, s: ThreadSession, width: number) {
  const back = "Esc back";
  if (s.transfer) return "Ctrl+C cancel transfer   Ctrl+D detach";
  if (!s.connected)
    return page === "Thread" ? "Draft stays here   Ctrl+O activity   Ctrl+D detach" : "Offline   " + back;
  switch (page) {
    case "Thread": {
      if (s.stale) return "Turn changed   Tab choose current destination";
      const verb = s.target.mode;
      const swap = s.state?.active ? "   Tab " + (verb === "queue" ? "steer" : "queue") : "";
      const more = width > 56 ? (s.state?.active ? "   Ctrl+C stop" : "   / commands") : "";
      const paste = width >= (s.state?.active ? 96 : 80) ? "   Ctrl+V image" : "";
      return (
        "Enter " + verb + swap + "   Ctrl+O activity" + paste + more + (width > 76 ? "   Ctrl+D detach" : "")
      );
    }
    case "Activity":
      return "↑↓ select   Enter inspect   Ctrl+F search   " + back;
    case "Model":
    case "Effort":
      return "↑↓ choose   Enter apply   Esc cancel";
    case "Queue":
      return s.state?.queued.length ? "↑↓ select   Ctrl+X withdraw follow-up   " + back : back;
    case "Review":
      return "Ctrl+Y allow   Ctrl+N deny   " + back;
    case "Answer":
      return "Enter answer   Shift+Enter newline   " + back;
    default:
      return "↑↓ scroll   Ctrl+F search   " + back;
  }
}

// The full-screen layout and shortcuts stay here. The session owns targeting,
// receipts and recovery, including when a different viewer answers first.
export function screen(s: ThreadSession, terminal: Terminal, context: Context = {}) {
  const readImage = context.readImage ?? (async () => getNativeClipboard()?.getImage());
  const oldBindings = getKeybindings();
  const caps = getCapabilities();
  setCapabilityOverrides({ hyperlinks: false, images: null });
  setKeybindings(
    new KeybindingsManager(TUI_KEYBINDINGS, {
      "tui.altScreen.search": ["ctrl+f", "ctrl+shift+f"],
    }),
  );
  const ui = new TuiAltScreen(terminal, true, undefined, {
    copyOnSelect: false,
    wheelScrollLines: "auto",
    scrollToEndIndicator: () => blue(" ↓ Latest "),
  });
  const done = Promise.withResolvers<void>();
  const chat = new Conversation();
  const main = viewport(chat, true);
  const detail = new Text("", 1, 0);
  let page: Page = "Thread";
  let current = main;
  let selected = -1;
  let activityCount = 0;
  let selectedTurn: string | undefined;
  let request: Request | undefined;
  let review: Review | null = null;
  let inspecting: Tool | undefined;
  let detailPage = 0,
    detailCount = 0,
    loading = 0;
  let inspectedState = "";
  let synced = false;
  let lastReport = "";
  let stopped = false;
  let picker: SelectList | undefined;
  let navigation = 0;

  function composer(text: string, answerId?: string) {
    const input = new Composer(ui, editorTheme, { paddingX: 1, autocompleteMaxVisible: 5 });
    input.disableSubmit = true;
    input.setText(safe(text));
    if (!answerId) input.setAutocompleteProvider(completions);
    input.onChange = () => {
      if (!synced) s.edit(safe(input.getExpandedText()), answerId);
    };
    return input;
  }
  const message = composer(s.draft.message?.text ?? "");
  let answer: Composer | undefined;

  function listRows(width: number) {
    const activity = page === "Activity";
    const rows = activity
      ? s.history.activity.map(timeline)
      : (s.state?.queued ?? []).map(
          (q) => blue(q.kind === "input" ? "Follow-up" : "Steer") + "   " + oneLine(q.text),
        );
    if (!rows.length) return [line(width, faint(activity ? "No activity yet" : "The queue is empty"))];
    return rows.map((text, index) => line(width, (index === selected ? blue("› ") : "  ") + text));
  }

  const listBody: Component = {
    ...component(listRows),
    handleMouse(event) {
      if (event.type !== "click" || event.button !== "left") return;
      select(event.y);
      if (page === "Activity") openActivity();
      return { handled: true };
    },
  };
  const activityList = viewport(listBody, true);
  const queueList = viewport(listBody);
  function select(index: number) {
    const list = page === "Activity" ? activityList : queueList;
    const rows = page === "Activity" ? s.history.activity : (s.state?.queued ?? []);
    selected = Math.min(rows.length - 1, Math.max(0, index));
    selectedTurn = page === "Queue" ? s.state?.queued[selected]?.turnId : undefined;
    if (selected < list.scrollTop) list.scrollTo(Math.max(0, selected));
    else if (selected >= list.scrollTop + list.viewportHeight)
      list.scrollTo(selected - list.viewportHeight + 1);
    ui.requestRender();
  }

  function show(next: Page, body?: Component) {
    navigation++;
    picker = undefined;
    if (next !== "Details") inspecting = undefined;
    if (next !== "Review" && next !== "Answer") request = undefined;
    const from = page;
    page = next;
    const rows = page === "Activity" || page === "Queue";
    current =
      page === "Thread"
        ? main
        : page === "Activity"
          ? activityList
          : page === "Queue"
            ? queueList
            : viewport(body ?? detail);
    if (rows && from !== "Details") {
      activityCount = s.history.activity.length;
      select(page === "Activity" ? s.history.activity.length - 1 : 0);
      if (page === "Activity") current.scrollToEnd();
      else current.scrollToStart();
    }
    const input = page === "Thread" ? message : page === "Answer" ? answer : undefined;
    const footer = component((width) => [line(width, faint(hint(page, s, width)))]);
    const root = new VStack([
      {
        component: component((width) => header(s, context, page, width)),
        basis: 1,
        visible: (v) => v.height > 6,
      },
      { component: current, basis: 0, grow: 1, minSize: 1 },
      {
        component: component((width) => status(s, page, width)),
        basis: "auto",
        visible: (v) => v.height > 5,
      },
    ]);
    if (input) root.addChild(input, { basis: "auto", shrink: 1, minSize: 3 });
    root.addChild(footer, { basis: 1, visible: (v) => v.height > 7 });
    ui.resetTextSelection();
    ui.setLayoutRoot(root);
    ui.setFocus(input ?? null);
    ui.requestRender();
  }

  const back = () => show(page === "Details" ? "Activity" : "Thread");

  function choices(kind: Picker, options: ModelOptions, model?: ModelOption, direct?: string) {
    const chosen = options.next ?? options.current;
    const level = model?.efforts.includes(chosen.effort)
      ? chosen.effort
      : model?.efforts.includes("medium")
        ? "medium"
        : model?.efforts[0];
    const active = kind === "Model" ? chosen.model : chosen.effort;
    const items =
      kind === "Model"
        ? options.models.map((m) => ({
            value: m.model,
            label: oneLine(m.model),
            description:
              m.model === active
                ? "Selected · " + chosen.effort
                : m.efforts.includes(chosen.effort)
                  ? ""
                  : "Choose effort…",
          }))
        : (model?.efforts ?? []).map((value) => ({
            value,
            label: value,
            description: value === active && model?.model === chosen.model ? "Selected" : "",
          }));
    if (!items.length) {
      s.notice = "No choices available. Check /model.";
      return show("Thread");
    }
    const label = kind === "Model" ? "Model" : "Effort for " + oneLine(model!.model);
    const list = new SelectList(items, Math.max(2, Math.min(10, terminal.rows - 10)), editorTheme.selectList);
    list.setSelectedIndex(
      Math.max(
        0,
        items.findIndex((i) => i.value === (kind === "Model" ? active : level)),
      ),
    );
    list.onSelect = ({ value }) => {
      if (picker !== list || s.busy) return;
      const target = model ?? options.models.find((m) => m.model === value)!;
      if (kind === "Model" && !target.efforts.includes(chosen.effort))
        return choices("Effort", options, target);
      const effort = kind === "Model" ? chosen.effort : target.efforts.find((e) => e === value)!;
      show("Thread");
      void s.chooseModel(options, { model: target.model, effort });
    };
    list.onCancel = back;
    const body = new VStack([
      {
        component: component((width) => [
          "",
          line(width, bold(label)),
          line(
            width,
            faint(
              s.state?.active
                ? "Applies to the next turn. Active work keeps its settings."
                : "Applies to this Thread until changed.",
            ),
          ),
          "",
        ]),
        basis: 4,
      },
      { component: list, basis: "auto" },
    ]);
    show(kind, body);
    picker = list;
    if (direct) {
      const item = items.find((i) => i.value === direct);
      if (item) list.onSelect(item);
      else {
        s.notice = "Unavailable " + kind.toLowerCase() + ". Choose from the list.";
        refresh();
      }
    }
  }

  async function pick(kind: Picker, direct?: string) {
    if (!s.connected) {
      s.notice = "Reconnect to change settings.";
      return refresh();
    }
    s.notice = "";
    show(kind, new Text("Loading available models…", 1, 0));
    const opened = navigation;
    const options = await s.modelOptions();
    if (s.detached || opened !== navigation) return;
    if (!options) return show("Thread");
    const model = options.models.find((m) => m.model === (options.next ?? options.current).model);
    if (kind === "Effort" && !model) {
      s.notice = "The selected model is unavailable. Choose another model.";
      return choices("Model", options);
    }
    choices(kind, options, kind === "Effort" ? model : undefined, direct);
  }
  async function loadDetail(tool: Tool, requested?: number): Promise<void> {
    const index = requested ?? 0;
    const serial = ++loading;
    detailPage = index;
    detailCount = 0;
    current.scrollToStart();
    const state = (inspectedState = tool.status);
    const summary = timeline(tool) + "\n" + faint(safe(tool.summary));
    detail.setText(summary + "\n\n" + faint("Loading…"));
    const result = await s.inspect(tool, index).catch(() => null);
    if (serial !== loading || tool !== inspecting || state !== inspectedState) return;
    if (requested === undefined && result?.firstChange) return loadDetail(tool, result.firstChange);
    detailCount = result?.pages ?? 0;
    const paging = detailCount > 1 ? "\n" + blue("← →  Page " + (index + 1) + " of " + detailCount) : "";
    const text = result
      ? describe(result)
      : tool.name === "weave_shell" || tool.edit
        ? "Details unavailable. Reopen Activity to retry."
        : tool.name === "weave_edit" || tool.name === "weave_patch"
          ? "No saved diff for this operation."
          : "";
    detail.setText(summary + paging + (text ? "\n\n" + text : ""));
    ui.requestRender();
  }

  function openActivity() {
    const item = s.history.activity[selected];
    if (!item) return;
    show("Details");
    if (item.kind === "progress") detail.setText(blue("Update") + "\n\n" + safe(item.text));
    else {
      inspecting = item;
      void loadDetail(item);
    }
  }

  async function respond() {
    const pending = s.request;
    if (!pending || !s.connected || s.draft.pending) return;
    request = pending;
    if (pending.interrupt.reason === "input_required") {
      const existing = s.draft.answer;
      const text = existing?.id === pending.interrupt.id ? (existing?.text ?? "") : "";
      answer = composer(text, pending.interrupt.id);
      answer.label = "Answer";
      detail.setText(gold("Question") + "\n\n" + safe(pending.interrupt.message ?? ""));
      show("Answer");
    } else {
      review = null;
      detail.setText("Loading the exact operation…");
      show("Review");
      const result = await s.review(pending).catch(() => null);
      if (request !== pending || page !== "Review") return;
      review = result;
      detail.setText(
        result
          ? gold("Approve this operation?") + "\n\n" + safe(JSON.stringify(result, null, 2))
          : "Review unavailable. Return to the Thread and check the pending request.",
      );
      ui.requestRender();
    }
  }

  function refresh() {
    if (s.detached) return;
    chat.messages = s.history.messages;
    chat.progress = s.history.progress;
    chat.placeholder = s.connected ? "What would you like to work on?" : "Opening Thread…";
    message.label = s.stale
      ? "Turn changed"
      : { send: "Message", steer: "Steer", queue: "Queue" }[s.target.mode];
    message.borderColor = s.stale || s.target.mode === "queue" ? gold : blue;
    const text = s.draft.message?.text ?? "";
    if (!s.busy && text !== message.getExpandedText()) {
      synced = true;
      if (!text) message.addToHistory(message.getExpandedText());
      message.setText(safe(text));
      synced = false;
    }
    if (request && !s.busy && request.interrupt.id !== s.request?.interrupt.id) {
      if (page === "Answer" && s.draft.answer?.id === request.interrupt.id)
        detail.setText(gold("Question closed · this answer was not sent."));
      else show("Thread");
    }
    if (page === "Activity" && activityCount !== s.history.activity.length) {
      if (selected < 0 || (selected === activityCount - 1 && activityList.isFollowingEnd))
        select(s.history.activity.length - 1);
      activityCount = s.history.activity.length;
    }
    if (page === "Details" && inspecting && inspectedState !== inspecting.status) void loadDetail(inspecting);
    if (page === "Queue" && selectedTurn) {
      selected = s.state?.queued.findIndex((q) => q.turnId === selectedTurn) ?? -1;
      if (selected < 0) selectedTurn = undefined;
    }
    if (page === "Usage") detail.setText(usage());
    const status = report(s);
    if (lastReport !== JSON.stringify(status)) {
      lastReport = JSON.stringify(status);
      terminal.setProgramStatus({ app: "weave", ...status });
    }
    ui.requestRender();
  }

  function usage() {
    const info = s.info;
    return [
      blue("Thread"),
      s.thread.threadId,
      safe(info?.path ?? ""),
      safe(s.current.model) + " · " + s.current.effort + " · " + mode(s),
      ...(s.inference?.next
        ? ["Next turn · " + safe(s.inference.next.model) + " · " + s.inference.next.effort]
        : []),
      "",
      blue("Model requests"),
      ...(s.usage?.turn && "spent" in s.usage.turn ? [s.usage.turn.spent + " this turn"] : []),
      (s.usage?.reserved ?? 0) + " requests reserved across the Thread",
      "",
      blue("Model usage"),
      safe(JSON.stringify(s.usage?.models ?? {}, null, 2)),
    ].join("\n");
  }

  function submit() {
    if (page === "Answer" && request) return void s.answer(request);
    const text = message.getExpandedText();
    if (!text.trim()) return;
    if (text.startsWith("//")) return void s.send((value) => value.slice(1));
    if (!text.startsWith("/")) return void s.send();
    const command = text.trim().slice(1);
    if (command === "paste") return void s.stage(readImage, true);
    const remove = /^remove(?:\s+(\d+))?$/.exec(command);
    if (remove) return s.remove(remove[1] ? Number(remove[1]) : undefined);
    if (command === "files") {
      message.setText("");
      const files = s.files.map((f, i) => i + 1 + "  " + oneLine(f.name) + " · " + f.mediaType);
      return show(
        "Help",
        new Text(
          [
            blue("Draft attachments"),
            "",
            ...files,
            files.length ? "\n/remove N removes one file · /remove clears all" : "No files attached",
          ].join("\n"),
          1,
          0,
        ),
      );
    }
    if (command === "attach" || command.startsWith("attach ")) {
      const path = command
        .slice(6)
        .trim()
        .replace(/^~\//, homedir() + "/");
      return void s.stage(path);
    }
    const setting = /^(model|effort)(?:\s+(\S+))?$/.exec(command);
    if (setting) {
      message.setText("");
      return void pick(setting[1] === "model" ? "Model" : "Effort", setting[2]);
    }
    if (!commands.some(([key]) => command === key)) {
      s.notice = "Unknown command. See /help or type // to send a slash.";
      return refresh();
    }
    message.setText("");
    switch (command) {
      case "help":
        return show("Help", new Text(helpText, 1, 0));
      case "activity":
        return show("Activity");
      case "queue":
        return show("Queue");
      case "usage":
        detail.setText(usage());
        void s.refreshUsage();
        return show("Usage");
      case "stop":
        if (s.state?.active) void s.cancel(s.state.active);
        return;
      case "detach":
        return done.resolve();
    }
  }

  function key(data: string) {
    if (ui.hasOverlay() || isKeyRelease(data)) return false;
    if (page === "Thread" && matchesKey(data, "ctrl+v")) {
      void s.stage(readImage);
      return true;
    }
    if (matchesKey(data, "ctrl+d")) {
      done.resolve();
      return true;
    }
    if (matchesKey(data, "ctrl+c")) {
      if (s.transfer) s.cancelTransfer();
      else if (s.state?.active) void s.cancel(s.state.active);
      else {
        s.notice = "Ctrl+D to detach";
        refresh();
      }
      return true;
    }
    if (matchesKey(data, "ctrl+o")) {
      show(page === "Activity" || page === "Details" ? "Thread" : "Activity");
      return true;
    }
    if (matchesKey(data, "ctrl+t")) {
      show(page === "Queue" ? "Thread" : "Queue");
      return true;
    }
    if (matchesKey(data, "ctrl+g") && s.draft.pending) {
      s.acknowledgeUnconfirmed();
      return true;
    }
    if (matchesKey(data, "escape") && page !== "Thread") {
      back();
      return true;
    }
    if (page === "Model" || page === "Effort") {
      picker?.handleInput(data);
      ui.requestRender();
      return true;
    }
    if (page === "Details" && inspecting && (matchesKey(data, "left") || matchesKey(data, "right"))) {
      const next = detailPage + (matchesKey(data, "left") ? -1 : 1);
      if (next >= 0 && next < detailCount) void loadDetail(inspecting, next);
      return true;
    }
    const up = matchesKey(data, "up"),
      down = matchesKey(data, "down");
    const enter =
      matchesKey(data, "enter") && !matchesKey(data, "ctrl+j") && !matchesKey(data, "shift+enter");
    if (page !== "Thread" && page !== "Answer" && (up || down)) {
      if (page === "Activity" || page === "Queue") select(selected + (down ? 1 : -1));
      else current.scrollBy(down ? 1 : -1);
      return true;
    }
    if (page === "Activity" && enter) {
      openActivity();
      return true;
    }
    if (s.busy || s.draft.pending) return page !== "Thread" || enter || matchesKey(data, "tab");
    if (page === "Thread" && (matchesKey(data, "alt+m") || matchesKey(data, "alt+e"))) {
      void pick(matchesKey(data, "alt+m") ? "Model" : "Effort");
      return true;
    }
    if (matchesKey(data, "ctrl+r") && s.request) {
      void respond();
      return true;
    }
    if (
      page === "Review" &&
      request &&
      review &&
      (matchesKey(data, "ctrl+y") || matchesKey(data, "ctrl+n"))
    ) {
      void s.decide(request, matchesKey(data, "ctrl+y"));
      return true;
    }
    if (page === "Queue" && matchesKey(data, "ctrl+x") && selectedTurn) {
      void s.cancel(selectedTurn, true);
      return true;
    }
    if (page !== "Thread" && page !== "Answer") return true;
    if (page === "Thread" && matchesKey(data, "tab") && !message.isShowingAutocomplete()) {
      s.toggleMode();
      return true;
    }
    if (enter) {
      if (page === "Thread" && message.isShowingAutocomplete()) message.handleInput("\t");
      submit();
      return true;
    }
    return false;
  }

  s.changed = refresh;
  ui.addInputListener((data) => (key(data) ? { consume: true } : undefined));
  show("Thread");
  return {
    ui,
    done: done.promise,
    start() {
      ui.start();
      refresh();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      s.changed = () => {};
      terminal.setProgramStatus({ state: "clear" });
      ui.stop({ preserveScreen: true });
      setKeybindings(oldBindings);
      setCapabilityOverrides(caps);
    },
  };
}

export async function runTui(id: string, route: Route, options: Context & { directory?: string } = {}) {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw Error("The full-screen view needs an interactive terminal");
  const directory = options.directory ?? join(homedir(), ".local", "state", "weave-agent-viewer");
  const session = new ThreadSession(id, route, localDrafts(directory, route.owner, id));
  const terminal = new ProcessTerminal();
  const app = screen(session, terminal, options);
  const interrupted = Promise.withResolvers<void>();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, interrupted.resolve);
  process.stdin.once("end", interrupted.resolve);
  try {
    app.start();
    void session.start();
    await Promise.race([app.done, interrupted.promise]);
  } finally {
    session.detach();
    app.stop();
    process.stdin.off("end", interrupted.resolve);
    for (const signal of signals) process.off(signal, interrupted.resolve);
  }
  process.stderr.write("Detached · " + safe(id) + "\n");
}
