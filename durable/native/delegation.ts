import type { Operation, Services, Receipt } from "./types.ts";
import type { Parent } from "./directory.ts";
import type { TemplateVersion } from "../../protocol/thread/v2.ts";
import { compatible } from "./templates.ts";
import { childCall } from "./tools.ts";
import { success, unavailable, type ChildOperation } from "./children.ts";

type Maybe<T> = T | Promise<T>;
type Index = {
  create(key: string, parent: Parent, template?: string): Maybe<string>;
  resolve(id: string): Maybe<TemplateVersion | undefined>;
  list(parent: Parent): Maybe<string[]>;
  lookup(id: string): Maybe<{ parent: string; generation: string } | null>;
  control(parent: Parent, call: ChildOperation): Maybe<Receipt>;
};

export function delegation(threadId: string, index: Index): Services["children"] {
  const execute = async (op: Operation) => {
    const call = childCall(op.args);
    const generation = op.target.grant;
    if (!call || !generation || !op.key.startsWith(generation + "/")) return unavailable();
    if (
      call.method !== "thread.list" &&
      call.method !== "thread.inspect" &&
      (op.answer?.kind !== "decision" || !op.answer.allow)
    )
      return unavailable();
    const parent = { threadId, generation };

    if (call.method === "thread.list")
      return success({ threadIds: [threadId, ...(await index.list(parent))] });
    if (call.method === "thread.create") {
      const key = call.args.key;
      const template = call.args.template ?? op.target.template;
      if (op.target.template && template) {
        const pinned = await index.resolve(op.target.template);
        const selected = await index.resolve(template);
        if (!pinned || !selected || !compatible(pinned.definition, selected.definition)) return unavailable();
      }
      return success({ threadId: await index.create(key, parent, template), key });
    }
    const row = await index.lookup(call.args.threadId);
    if (row?.parent !== threadId || row.generation !== generation) return unavailable();
    return index.control(parent, call);
  };
  // Creation keys are unique within the parent's incarnation. Mutations
  // are pinned to the child's generation and exact command receipt.
  return {
    authorized: (op) => !!op.target.grant && !!childCall(op.args),
    start: execute,
    reconcile: execute,
  };
}
