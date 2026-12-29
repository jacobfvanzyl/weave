import {
  Editor,
  Markdown,
  Text,
  truncateToWidth,
  visibleWidth,
  type AutocompleteProvider,
  type EditorTheme,
  type MarkdownTheme,
  type Component,
} from "@earendil-works/pi-tui";
import { createPatch } from "diff";
import type { Detail } from "./wire.ts";
import type { Activity, Message } from "./history.ts";

export const safe = (s: string) =>
  s.replace(
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Bidi_Control}]/gu,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
export const oneLine = (s: string) => safe(s).replace(/\s+/gu, " ").trim();

const style = (code: number | string) => (text: string) => "\x1b[" + code + "m" + text + "\x1b[0m";
export const bold = style(1),
  faint = style("38;5;245"),
  blue = style("38;5;111"),
  green = style("38;5;114"),
  gold = style("38;5;215"),
  red = style("38;5;210");
const heading = style("1;38;5;111");
const markdown: MarkdownTheme = {
  heading,
  link: blue,
  linkUrl: faint,
  code: gold,
  codeBlock: (s) => s,
  codeBlockBorder: faint,
  quote: faint,
  quoteBorder: blue,
  hr: faint,
  listBullet: blue,
  bold,
  italic: style(3),
  strikethrough: style(9),
  underline: style(4),
};
export const editorTheme: EditorTheme = {
  borderColor: blue,
  selectList: {
    selectedPrefix: blue,
    selectedText: bold,
    description: faint,
    scrollInfo: faint,
    noMatch: faint,
  },
};

export const commands = [
  ["help", "Keyboard shortcuts"],
  ["model", "Choose a model for this Thread"],
  ["effort", "Change reasoning effort"],
  ["attach", "Add a local file · /attach PATH"],
  ["paste", "Attach a clipboard image · Ctrl+V"],
  ["files", "Review staged files"],
  ["remove", "Clear all files or remove one · /remove N"],
  ["activity", "Updates, commands and saved edits"],
  ["queue", "Inspect and withdraw follow-ups"],
  ["usage", "Model requests and token usage"],
  ["stop", "Stop the current turn"],
  ["detach", "Leave the Thread running"],
];
export const completions: AutocompleteProvider = {
  triggerCharacters: ["/"],
  async getSuggestions(lines, row, column) {
    // The text belongs to a remote checkout. Never offer paths from this computer.
    const prefix = lines[0];
    if (row || lines.length !== 1 || column !== prefix.length || !/^\/[a-z]*$/.test(prefix)) return null;
    const items = commands
      .filter(([key]) => ("/" + key).startsWith(prefix))
      .map(([key, description]) => ({ value: "/" + key, label: "/" + key, description }));
    return items.length ? { prefix, items } : null;
  },
  applyCompletion(_lines, _row, _column, item) {
    return { lines: [item.value], cursorLine: 0, cursorCol: item.value.length };
  },
};

export class Composer extends Editor {
  label = "Message";
  protected override renderTopBorder(width: number, hidden: number) {
    if (hidden || width < 16) return super.renderTopBorder(width, hidden);
    const name = "─ " + this.label + " ";
    return this.borderColor(name + "─".repeat(Math.max(0, width - visibleWidth(name))));
  }
}

export function line(width: number, left: string, right = "") {
  const space = Math.max(1, width - 2);
  const other = visibleWidth(right);
  if (!other || space < other + 4) return truncateToWidth(" " + left, width);
  const title = truncateToWidth(left, space - other - 2);
  return " " + title + " ".repeat(space - visibleWidth(title) - other) + right;
}

export function paragraph(width: number, text: string) {
  return new Text(text, width > 6 ? 1 : 0, 0).render(width);
}

const names = {
  you: "You",
  steer: "You · Steering",
  answer: "You · Answer",
  question: "Question",
  agent: "Weave",
  incomplete: "Weave · Incomplete",
  notice: "Attention",
};

// Pi caches wrapping and parsed Markdown for immutable messages. Keep those
// components alive across keystrokes and streaming progress updates.
export class Conversation implements Component {
  #cache = new WeakMap<Message, Component>();
  #lines: string[] = [];
  #committedRows = 0;
  #live = new Markdown("", 1, 0, markdown);
  #shown = "";
  #rendered?: Message[];
  #width = 0;
  #count = 0;
  messages: Message[] = [];
  progress = "";
  placeholder = "";
  invalidate() {
    this.#cache = new WeakMap();
    this.#live.invalidate();
    this.#rendered = undefined;
  }
  render(width: number) {
    if (!this.messages.length && !this.progress) return paragraph(width, faint(this.placeholder));
    if (this.#rendered !== this.messages || this.#width !== width) {
      this.#rendered = this.messages;
      this.#width = width;
      this.#count = 0;
      this.#committedRows = 0;
      this.#lines = [];
    } else if (this.#count === this.messages.length && this.#shown === this.progress) {
      return this.#lines;
    }
    // A partial is a replacement snapshot. Keep the committed prefix and
    // replace only the live rows, including when the final message arrives.
    const lines = this.#lines.slice(0, this.#committedRows);
    const append = (role: Message["role"], body: Component) => {
      const label =
        role === "notice" || role === "question" || role === "incomplete"
          ? gold
          : role === "agent"
            ? heading
            : bold;
      const mark = role === "you" || role === "steer" ? "\x1b]133;A\x07" : "";
      lines.push("", mark + line(width, label(names[role])));
      for (const row of body.render(Math.max(3, width))) lines.push(row);
    };
    for (const message of this.messages.slice(this.#count)) {
      const { role } = message;
      let body = this.#cache.get(message);
      if (!body) {
        const text = safe(message.text);
        body =
          role === "agent" || role === "incomplete"
            ? new Markdown(text, 1, 0, markdown)
            : new Text(text, 1, 0);
        this.#cache.set(message, body);
      }
      append(role, body);
    }
    this.#count = this.messages.length;
    this.#committedRows = lines.length;
    if (this.#shown !== this.progress) {
      this.#shown = this.progress;
      this.#live.setText(safe(this.progress));
    }
    if (this.progress) append("agent", this.#live);
    return (this.#lines = lines);
  }
}

export function timeline(item: Activity) {
  if (item.kind === "progress") return faint("Update") + "   " + oneLine(item.text);
  const { status, decision } = item;
  const color =
    status === "succeeded"
      ? green
      : status === "running"
        ? blue
        : status === "failed" || status === "unknown"
          ? red
          : gold;
  const icon = status === "succeeded" ? "✓" : status === "running" ? "●" : status === "failed" ? "×" : "○";
  const suffix = decision ? " · " + decision : "";
  const name = oneLine(item.name).replace(/^weave_/, "");
  const title = item.edit
    ? name + " " + oneLine(item.edit.path)
    : oneLine(item.summary)
        .replace(/^weave_/, "")
        .replace(/ in ".*" at revision \d+$/, "");
  return color(icon + " " + status) + faint(suffix) + "   " + title;
}

export function describe(detail: Detail) {
  if (detail.kind === "shell") {
    return [
      blue("Command"),
      detail.command === undefined ? faint("Command unavailable") : safe(detail.command),
      "",
      blue("Captured output"),
      detail.output === undefined ? faint("No captured output") : safe(detail.output),
    ].join("\n");
  }
  const { path, before, after } = detail;
  // A bounded diff avoids locking the editor on pathological repeated lines.
  const patch = createPatch(safe(path), before, after, "", "", { context: 3, timeout: 120 });
  if (!patch) return [blue("Before"), safe(before), "", blue("After"), safe(after)].join("\n");
  if (before === after) return detail.pages ? "No changes on this page" : "No content changes";
  return safe(patch)
    .split("\n")
    .slice(2)
    .map((row) =>
      row.startsWith("+")
        ? green(row)
        : row.startsWith("-")
          ? red(row)
          : row.startsWith("@@")
            ? blue(row)
            : row,
    )
    .join("\n");
}

export const helpText = [
  bold("Working in a Thread"),
  "",
  "Enter                 Send, or steer a running turn",
  "Tab                   Queue instead, or accept a completion",
  "Alt+M / Alt+E         Choose model / effort without losing your draft",
  "Shift+Enter / Ctrl+J  Insert a line break",
  "Ctrl+V                Attach a clipboard image to your draft",
  "Ctrl+R                Answer a question or review a request",
  "Ctrl+O                Toggle Activity",
  "Ctrl+T                Open the queue",
  "Ctrl+F                Search the current view",
  "Page Up / Down        Scroll without moving the cursor",
  "Ctrl+Home / End       Start or follow latest",
  "Ctrl+C                Stop active work",
  "Ctrl+D                Detach and keep the Thread running",
  "Esc                   Return to your draft",
  "",
  bold("Commands"),
  "",
  ...commands.map(([key, description]) => ("/" + key).padEnd(22) + description),
  "",
  "Use // to send a message starting with a slash.",
  "Try /effort high or /model MODEL_ID. Changes apply from the next turn.",
].join("\n");
