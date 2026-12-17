import { defineDocFamily } from "@earendil-works/pi-durable";
import { obj, str, opt, int, bool } from "@earendil-works/pi-schema";
import { z } from "zod";
import type { Attachment, Visual } from "../../protocol/thread/v2.ts";
import type { Session } from "./state.ts";
import type { Services, Operation, Receipt, Target } from "./types.ts";
import { relativePath } from "./file-policy.ts";

const maxPage = 512000;
const digestPattern = /^[a-f0-9]{64}$/;
const maxMedia = 768 * 1024;
const maxPreview = 1024 * 1024;
const page = { html: opt(str()), path: opt(str()), sha256: opt(str()) };
export const render = "html_render",
  preview = "html_preview",
  media = "weave_media";
export function displayTools(s: Services) {
  const from = s.files.resource
    ? "Supply html or a single relative Working Tree path."
    : "Supply inline html.";
  const tools: import("../waits.ts").ToolSpec[] = [
    {
      name: render,
      description:
        "Publish one responsive, self-contained Visual in this Thread for comparisons, diagrams or interactive explanations. " +
        from +
        " Give it a short title, and text explaining the conclusion with values and units. Keep the reply brief. Provide a static first view with inline CSS and SVG on a transparent background. Use inherited fonts, var(--foreground), var(--muted-foreground), var(--border) and var(--chart-1) through var(--chart-6). Optional inline scripts support DOM queries, text, style, attributes and click, input and change handlers. No network, libraries, storage or host access. To revise supply the returned handle and latest revision. If private preview is available inspect compact and wide results before publishing with the checked sha256. Never claim an unchecked preview.",
      inputSchema: obj({
        ...page,
        title: str(),
        text: str(),
        height: opt(int({ minimum: 1, maximum: 4000 })),
        handle: opt(str()),
        revision: opt(int({ minimum: 1 })),
      }),
    },
  ];
  if (s.preview)
    tools.push({
      name: preview,
      description:
        "Privately check a Visual at widths 390 and 728. " +
        from +
        " Review the PNG and warnings. You may reuse the latest inline preview by sha256 alone here or in html_render.",
      inputSchema: obj({ ...page, width: int({ minimum: 240, maximum: 1600 }), dark: opt(bool()) }),
    });
  if (s.files.resource)
    tools.push({
      name: media,
      description:
        "Show a small image, audio or video from the Working Tree in the reply. Include useful alternative text.",
      inputSchema: obj({ path: str(), text: str() }),
    });
  return tools;
}

const privateDoc = {
  family: true,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  version: 1,
  checkpointWhen: () => true,
} as const;
export const savedBody = defineDocFamily({
  ...privateDoc,
  kind: "weave.attachment",
  initial: () => ({}) as { body?: string },
});
const heads = defineDocFamily({ ...privateDoc, kind: "weave.visual", initial: () => ({ revision: 0 }) });
const draft = defineDocFamily({
  ...privateDoc,
  kind: "weave.preview",
  initial: () => ({}) as { digest?: string; html?: string },
});
export const pageId = (v: Pick<Visual, "handle" | "revision">) => v.handle + "/" + v.revision;
export type Page = { visual: Visual; html: string; expected?: number };
export type Previewer = (page: {
  html: string;
  width: number;
  dark: boolean;
}) => Promise<{ png: string; contentHeight: number; contentWidth: number; messages: string[] }>;
export type SavedMedia = { attachment: Attachment; data: string; alt: string };

export async function digest(bytes: Uint8Array<ArrayBuffer>) {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (v) => v.toString(16).padStart(2, "0")).join("");
}
export const encode = (text: string) => new TextEncoder().encode(text);
const text = z.string().trim().min(1).max(4096);
const source = {
  html: z.string().min(1).max(maxPage).optional(),
  path: z.string().min(1).max(4096).optional(),
  sha256: z.string().regex(digestPattern).optional(),
};
const publication = z.strictObject({
  ...source,
  title: text.max(200),
  text,
  height: z.int().min(1).max(4000).optional(),
  handle: z
    .string()
    .regex(/^v-[a-f0-9-]{36}$/)
    .optional(),
  revision: z.int().positive().optional(),
});
const checking = z.strictObject({
  ...source,
  width: z.int().min(240).max(1600),
  dark: z.boolean().optional(),
});
const picture = z.strictObject({ path: z.string().min(1).max(4096), text });
const error = (text: string): Receipt => ({ state: "failed", text });
const formats: Record<string, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  webm: "video/webm",
  mp4: "video/mp4",
};
export const documentSource = async (s: Services, target: Target, path: string, limit: number) => {
  if (!relativePath(path) || !path || !s.files.resource || !target.revision) throw Error();
  const file = await s.files.resource(target, path, 0, limit);
  if (file.bytes.length !== file.size || file.size > limit) throw Error();
  return file.bytes;
};
export async function checkedSource(s: Session, sha256: unknown) {
  if (typeof sha256 !== "string" || !digestPattern.test(sha256)) return;
  const old = await s.tx.doc(draft, s.root.id, "inline", null);
  if (old.digest === sha256) return old.html;
}

export function displays(s: Services): NonNullable<Services["displays"]> {
  // Both phases only prepare a result. Publication, revision check and Pi's
  // operation receipt commit together below. No externally visible effect to
  // repeat after suspension.
  const authorized = (op: Operation) =>
    !op.args.path || s.files.authorized({ ...op, service: "files", name: "weave_read" });
  async function prepare(c: Operation): Promise<Receipt> {
    if (!(await authorized(c))) return error("Source unavailable");
    try {
      if (c.name === media) {
        const { path, text } = picture.parse(c.args);
        const name = path.split("/").at(-1)!;
        const ext = name.toLowerCase().split(".").at(-1)!;
        if (!Object.hasOwn(formats, ext)) return error("Unsupported media type");
        const bytes = await documentSource(s, c.target, path, maxMedia);
        if (!bytes.length || !(await authorized(c))) return error("Source unavailable");
        const attachment = {
          id: "m-" + crypto.randomUUID(),
          mediaType: formats[ext],
          bytes: bytes.length,
          name,
        };
        return {
          state: "succeeded",
          text: "Shared " + name,
          media: { attachment, data: base64(bytes), alt: text },
        };
      }
      const publish = c.name === render ? publication.parse(c.args) : null;
      const a = publish ?? checking.parse(c.args);
      if (!!a.path === !!a.html)
        return error("Supply exactly one document or reuse the last inline preview by digest.");
      const html = a.path
        ? new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(
            await documentSource(s, c.target, a.path, maxPage),
          )
        : a.html!;
      const bytes = encode(html);
      if (
        !html.trim() ||
        !html.isWellFormed() ||
        bytes.length > maxPage ||
        html.includes("\0") ||
        !(await authorized(c))
      )
        return error("Invalid or unavailable document");
      const sha256 = await digest(bytes);
      if (a.sha256 && a.sha256 !== sha256) return error("Document changed since preview");
      if (publish) {
        if (!!publish.handle !== !!publish.revision)
          return error("Supply both handle and revision to revise a Visual.");
        const { title, text, revision: expected, height } = publish;
        const visual: Visual = {
          handle: publish.handle ?? "v-" + crypto.randomUUID(),
          revision: (expected ?? 0) + 1,
          title,
          text,
          sha256,
          bytes: bytes.length,
          ...(height ? { height } : {}),
        };
        return {
          state: "succeeded",
          text: JSON.stringify({ handle: visual.handle, revision: visual.revision, sha256 }),
          page: { html, visual, expected },
        };
      }
      if (!s.preview || !("width" in a)) return error("Preview unavailable");
      const { png, contentHeight, contentWidth, messages } = await s.preview({
        html,
        width: a.width,
        dark: !!a.dark,
      });
      if (png.length > maxPreview || !png.startsWith("iVBORw0KGgo") || !(await authorized(c)))
        return error("Preview unavailable");
      return {
        state: "succeeded",
        text: JSON.stringify({ sha256, contentHeight, contentWidth, messages }),
        preview: { png, sha256, ...(!a.path ? { html } : {}) },
      };
    } catch {
      return error("Could not prepare display. Check the input, size and original access.");
    }
  }
  return {
    resolve: () => null,
    authorized,
    start: prepare,
    reconcile: prepare,
    describe: (c) =>
      c.name === render ? "Publish a Visual" : c.name === media ? "Share media" : "Check a private preview",
  };
}
export function base64(data: Uint8Array) {
  let text = "";
  for (let pos = 0; pos < data.length; pos += 8192)
    text += String.fromCharCode(...data.subarray(pos, pos + 8192));
  return btoa(text);
}

// This runs only for the currently started call, in the Pi commit that
// appends toolEnded and stores the private response waiting for the model.
export async function saveDisplay({ tx, root }: Session, r: Receipt): Promise<Receipt> {
  if (r.state !== "succeeded") return r;
  if (r.page) {
    const { visual: v, html, expected } = r.page;
    const latest = await tx.doc(heads, root.id, v.handle, null);
    if ((expected ?? 0) !== latest.revision || v.revision !== latest.revision + 1)
      return error("Unknown Visual or stale revision. Use the latest published handle and revision.");
    const saved = await tx.doc(savedBody, root.id, pageId(v), null);
    if (saved.body !== undefined) throw Error("Visual collision");
    saved.body = html;
    latest.revision = v.revision;
  }
  if (r.preview?.html)
    Object.assign(await tx.doc(draft, root.id, "inline", null), {
      digest: r.preview.sha256,
      html: r.preview.html,
    });
  if (r.media) {
    const saved = await tx.doc(savedBody, root.id, r.media.attachment.id, null);
    saved.body = r.media.data;
  }
  return r;
}
