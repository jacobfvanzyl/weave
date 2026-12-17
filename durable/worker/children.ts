import type { NativeThread } from "./native.ts";
import type { NativeEnv } from "./directory.ts";
import { delegation } from "../native/delegation.ts";
import { directory } from "./directory.ts";

export function children(env: NativeEnv, threadId: string) {
  return delegation(threadId, {
    create: (key, parent, template) => directory(env).create(key, parent, template),
    list: (parent) => directory(env).list(parent),
    resolve: (id) => directory(env).resolve(id),
    lookup: (id) => directory(env).lookup(env.THREADS.idFromName(id).toString()),
    control: (parent, call) => {
      const child = env.THREADS.getByName(call.args.threadId) as DurableObjectStub<NativeThread>;
      return child.controlChild(parent, call);
    },
  });
}
