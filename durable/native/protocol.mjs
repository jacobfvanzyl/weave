export const protocol = "weave.thread.v2";
const encode = JSON.stringify;
const id = (s) => typeof s === "string" && s.length > 0;
const fields = (o, ...keys) =>
  o && typeof o === "object" && !Array.isArray(o) && Object.keys(o).every((k) => keys.includes(k));

function valid(a) {
  switch (a?.kind) {
    case "submit":
    case "steer":
      return (
        fields(a, "kind", "prompt") &&
        Array.isArray(a.prompt) &&
        a.prompt.length &&
        a.prompt.every((p) => p?.kind === "text" && fields(p, "kind", "text") && id(p.text))
      );
    case "answer":
      return (
        fields(a, "kind", "requestId", "answer") &&
        id(a.requestId) &&
        (a.answer?.kind === "text"
          ? fields(a.answer, "kind", "text") && id(a.answer.text)
          : a.answer?.kind === "decision" &&
            fields(a.answer, "kind", "allow") &&
            typeof a.answer.allow === "boolean")
      );
    case "cancel":
      return fields(a, "kind");
    default:
      return false;
  }
}

// Object member order isn't significant in a typed command.
export function canonical(a) {
  return encode(a, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
}

export function validate(frame, threadId, view) {
  const b = frame?.body;
  if (
    !fields(frame, "protocol", "threadId", "body") ||
    frame.protocol !== protocol ||
    frame.threadId !== threadId ||
    encode(frame).length > 128 * 1024
  )
    throw Error("Invalid envelope");
  if (b?.kind === "attach" && fields(b, "kind", "after")) {
    const a = b.after;
    if (
      a != null &&
      (!fields(a, "generation", "entryId") ||
        !id(a.generation) ||
        !Number.isSafeInteger(a.entryId) ||
        a.entryId < 0)
    )
      throw Error("Invalid cursor");
  } else if (
    b?.kind !== "command" ||
    !view.attached ||
    !id(b.key) ||
    !fields(b, "kind", "generation", "turnId", "key", "action")
  )
    throw Error("Expected attached command");
  return b;
}

export async function digest({ turnId, action }) {
  const bytes = new TextEncoder().encode(canonical({ turnId, action }));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}

export function validCommand({ turnId, action }) {
  return id(turnId) && valid(action);
}

export function visible(message) {
  return (
    message?.content
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("") ?? ""
  );
}

// Pi entries are private. Only these fields belong on the wire, including
// during catch-up. In particular never send raw tool arguments or thinking.
export function project(entry) {
  if (entry.kind === "weave.event") return entry.data;
  const message = entry.model?.[0];
  if (entry.kind === "weave.input") return { ...entry.data, text: message.content };
  if (message?.role === "assistant") {
    const text = visible(message);
    if (text) return { kind: "assistant", text };
  }
}
