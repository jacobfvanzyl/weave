import type { NativeThread } from "./native.ts";
import type { NativeEnv } from "./directory.ts";
import type { Operation, Services } from "../native/types.ts";
import { compatible } from "../native/templates.ts";
import { childCall } from "../native/tools.ts";
import { success, unavailable } from "../native/children.ts";
import { directory } from "./directory.ts";

// Only a top-level Thread gets this provider. The authenticated relationship
// is a pair of object identities and the parent's durable generation.
export function children(env: NativeEnv, threadId: string): Services["children"] {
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
    const index = directory(env);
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
    const id = env.THREADS.idFromName(call.args.threadId);
    const row = await index.lookup(id.toString());
    if (row?.parent !== threadId || row.generation !== generation) return unavailable();
    const child = env.THREADS.get(id) as DurableObjectStub<NativeThread>;
    return child.controlChild(parent, call);
  };
  // Creation keys are unique within the parent's incarnation. Mutations
  // are pinned to the child's generation and exact command receipt.
  return {
    authorized: (op) => !!op.target.grant && !!childCall(op.args),
    start: execute,
    reconcile: execute,
  };
}
