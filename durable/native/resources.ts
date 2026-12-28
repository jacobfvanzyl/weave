import type { EntryId } from "@earendil-works/pi-durable";
import type { ResourceAction, ResourceResult, Attachment, Content } from "../../protocol/thread/v2.ts";
import { canonical } from "../../compute/canonical.ts";
import { relativePath } from "./file-policy.ts";
import { effective } from "./selection.ts";
import { project } from "./protocol.ts";
import { base64, digest, encode, pageId, savedBody } from "./publications.ts";
import type { Session } from "./state.ts";
import type { PolicyState, Target, Services } from "./types.ts";

export type Upload = Extract<ResourceAction, { kind: "upload" }>;
type Part = { meta: Attachment; data: string; size: number };
type Text = { type: "text"; text: string };
type Image = { type: "image"; mimeType: string; data: string };
type FileAction = Extract<ResourceAction, { kind: "tree" | "file" | "changes" | "directory" }>;
const fileChunk = 262144;
const maxFile = 16 * 1024 * 1024;
const maxImages = 12 * 1024 * 1024;
const maxText = 1024 * 1024;
const maxPicks = 10;
const accepted = /^(?:image\/jpeg|text\/[\w.+-]+|application\/(?:json|xml|javascript|yaml))$/;
export const unavailable: ResourceResult = { kind: "unavailable" };
export type ObjectRef = Attachment & { digest: string };
export type Uploads = {
  upload(action: Upload): Promise<ResourceResult>;
  picks(prompt: Content[]): Picks | undefined;
  clear(ids: { id: string }[]): void;
};
export type AttachmentStore = {
  open(signal?: AbortSignal): Uploads;
  original(ref: ObjectRef, offset: number, signal?: AbortSignal): Promise<ResourceResult>;
  read(
    ref: ObjectRef,
    args: import("./types.ts").Call["args"],
    signal?: AbortSignal,
  ): Promise<import("./types.ts").Receipt>;
};
export type Picks = {
  publish?(): void;
  originals?: ObjectRef[];
  text: string;
  attachments: Attachment[];
  content: (Text | Image)[];
};
type Ticket = {
  expires: number;
  offset: number;
  size: number;
  path: string;
  revision: string;
  grant: string;
};

// Incomplete uploads and file read tickets only live on one attached
// connection. An eviction requires restaging, never automatic resubmission.
// Pi persists the full model input exactly once on admission.
export class Transfers {
  private uploads?: Uploads;
  constructor(uploads?: Uploads) {
    this.uploads = uploads;
  }
  #parts = new Map<string, Part>();
  #tickets = new Map<string, Ticket>();

  upload(a: Upload): ResourceResult | Promise<ResourceResult> {
    if (this.uploads) return this.uploads.upload(a);
    const { name, id, mediaType, size, offset, data } = a;
    if (
      !/^[0-9a-f-]{36}$/.test(id) ||
      !accepted.test(mediaType) ||
      mediaType.length > 96 ||
      !name ||
      name.length > 255 ||
      /[\/\\\p{Cc}\p{Bidi_Control}]/u.test(name) ||
      !size ||
      size > (mediaType === "image/jpeg" ? maxImages : 4 * Math.ceil(262144 / 3)) ||
      size % 4 ||
      data.length > 96 * 1024 ||
      !data ||
      data.length % 4 ||
      offset + data.length > size ||
      !/^[\w+/]*={0,2}$/.test(data) ||
      (offset + data.length < size && data.includes("="))
    )
      return unavailable;
    const part = this.#parts.get(id);
    if (!part) {
      if (offset !== 0) return unavailable;
      // A failed or abandoned batch cannot keep growing this buffer.
      while (
        this.#parts.size >= maxPicks ||
        [...this.#parts.values()].reduce((n, p) => n + p.size, size) >
          maxImages + Math.ceil((maxText * 4) / 3) + 32
      )
        this.#parts.delete(this.#parts.keys().next().value!);
      this.#parts.set(id, { meta: { id, name, mediaType, bytes: 0 }, size, data });
    } else {
      if (
        part.data.length !== offset ||
        part.size !== size ||
        part.meta.name !== name ||
        part.meta.mediaType !== mediaType
      )
        return unavailable;
      part.data += data;
    }
    return { kind: "upload", next: offset + data.length };
  }
  picks(prompt: Content[]): Picks | undefined {
    if (this.uploads) return this.uploads.picks(prompt);
    const text = prompt
      .filter((p) => p.kind === "text")
      .map((p) => p.text)
      .join("\n");
    const attachments: Attachment[] = [];
    const content: (Text | Image)[] = text ? [{ type: "text", text }] : [];
    let images = 0,
      documents = 0;
    for (const p of prompt) {
      if (p.kind !== "attachment") continue;
      const part = this.#parts.get(p.id);
      if (
        !part ||
        part.data.length !== part.size ||
        p.mediaType !== part.meta.mediaType ||
        attachments.some((a) => a.id === p.id)
      )
        return;
      const { data, meta } = part;
      try {
        const binary = atob(data);
        if (!binary || btoa(binary) !== data) return;
        if (p.mediaType === "image/jpeg") {
          if (!data.startsWith("/9j/") || (images += data.length) > maxImages) return;
          content.push({ type: "image", mimeType: p.mediaType, data });
        } else {
          if (binary.length > 256 * 1024 || (documents += binary.length) > maxText) return;
          const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
            Uint8Array.from(binary, (c) => c.charCodeAt(0)),
          );
          if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(value)) return;
          content.push({ type: "text", text: documentPrefix(meta) + value });
        }
        attachments.push({ ...meta, bytes: binary.length });
      } catch {
        return;
      }
    }
    return { text, content, attachments };
  }
  clear(ids: { id: string }[]) {
    this.uploads?.clear(ids);
    for (const { id } of ids) this.#parts.delete(id);
  }
  async files(f: Services["files"], t: Target, a: FileAction): Promise<ResourceResult> {
    if (!t.tree || !f.resource || !f.pin) return unavailable;
    if (a.kind === "tree")
      return { kind: "tree", tree: t.tree, directory: t.directory ?? "", ...f.repository?.(t) };
    const path = a.path;
    if (
      path != null &&
      (!relativePath(path) || path === "." || (!path && a.kind !== "directory") || path.length > 4096)
    )
      return unavailable;
    const binding = await f.pin(t);
    const target = { ...t, ...binding };
    if (a.kind === "directory") {
      if (!f.directory) return unavailable;
      return { kind: "directory", ...(await f.directory(target, a.path, a.hidden)) };
    }
    if (a.kind === "changes") {
      if (!f.review) return unavailable;
      return { kind: "changes", review: await f.review(target, a.source, path ?? undefined) };
    }
    if (!path) return unavailable;
    const grant = canonical(t);
    const revision = binding.revisionId;
    const ticket = a.ticket ? this.#tickets.get(a.ticket) : undefined;
    if (a.ticket) this.#tickets.delete(a.ticket);
    if (
      a.ticket &&
      (!ticket ||
        ticket.expires <= Date.now() ||
        ticket.revision !== revision ||
        ticket.path !== path ||
        ticket.grant !== grant)
    )
      return unavailable;
    const offset = ticket?.offset ?? 0;
    const { size, bytes } = await f.resource(target, path, offset, ticket ? fileChunk : 0);
    if (
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > maxFile ||
      (ticket && (ticket.size !== size || bytes.length !== Math.min(size - offset, fileChunk)))
    )
      return unavailable;
    const next = offset + bytes.length;
    const out: Extract<ResourceResult, { kind: "file" }> = { kind: "file", path, size, revision };
    if (ticket) out.data = base64(bytes);
    if (!ticket || next < size) {
      while (this.#tickets.size >= 32) this.#tickets.delete(this.#tickets.keys().next().value!);
      out.ticket = crypto.randomUUID();
      this.#tickets.set(out.ticket, {
        path,
        grant,
        revision,
        size,
        offset: next,
        expires: Date.now() + 120000,
      });
    }
    return out;
  }
}
const documentPrefix = (a: Attachment) => "Attached document " + JSON.stringify(a.name) + ":\n";

export function selectFiles(s: PolicyState, services: Services) {
  if (s.closed || s.application || !services.files.resource) return null;
  const context = effective(s, services);
  if (!context?.tree) return null;
  return services.files.resolve({
    ...context,
    home: s.selected ? null : s.home,
    name: "weave_read",
    args: {},
  });
}

export async function reference({ tx, root }: Session, id: string) {
  if (!/^[0-9a-f-]{36}$/.test(id)) return;
  const { body } = await tx.doc(savedBody, root.id, "pick/" + id, null);
  return body ? (JSON.parse(body) as ObjectRef) : undefined;
}

type Stored = Extract<ResourceAction, { entryId: number }>;
export async function stored(
  pi: Session,
  a: Stored,
): Promise<ResourceResult | { kind: "original"; ref: ObjectRef; offset: number }> {
  const { tx, root } = pi;
  const record = await tx.entry(a.entryId as EntryId);
  if (!record || record.conversationId !== root.id) return unavailable;
  const item = project(record);
  if (!item) return unavailable;
  if (a.kind === "visual") {
    const v = item.kind === "toolEnded" ? item.visual : null;
    if (!v || v.handle !== a.handle || v.revision !== a.revision || v.sha256 !== a.sha256) return unavailable;
    const { body: html } = await tx.doc(savedBody, root.id, pageId(v), null);
    if (!html || encode(html).length !== v.bytes || (await digest(encode(html))) !== v.sha256)
      return unavailable;
    return { kind: "visual", html };
  }
  if (a.kind === "edit") {
    if (item.kind !== "toolEnded" || !item.edit) return unavailable;
    const { body } = await tx.doc(savedBody, root.id, "edit/" + item.callId, null);
    if (body) {
      const { path, before, after } = JSON.parse(body);
      if (path === item.edit) return { kind: "edit", path, before, after };
    }
    return unavailable;
  }
  let data: string | undefined;
  if (item.kind === "toolEnded" && item.media?.id === a.id) {
    data = (await tx.doc(savedBody, root.id, a.id, null)).body;
  } else if (item.kind === "input" || item.kind === "steer") {
    const index = item.attachments?.findIndex((f) => f.id === a.id) ?? -1;
    const message = record.model?.[0];
    if (index < 0 || message?.role !== "user" || typeof message.content === "string") return unavailable;
    if ((record.data as { objects?: boolean }).objects) {
      const ref = await reference(pi, a.id);
      return ref ? { kind: "original", ref, offset: a.offset } : unavailable;
    }
    const part = message.content[index + (item.text ? 1 : 0)];
    if (part?.type === "image") data = part.data;
    if (part?.type === "text") {
      const prefix = documentPrefix(item.attachments![index]);
      if (part.text.startsWith(prefix)) data = base64(encode(part.text.slice(prefix.length)));
    }
  }
  if (!data || a.offset >= data.length || a.offset % 4) return unavailable;
  return { kind: "attachment", data: data.slice(a.offset, a.offset + fileChunk) };
}
