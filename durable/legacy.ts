// Transitional ACP types. Native Threads have no dependency on these.
import type { ToolSpec } from "./waits.ts";
import type { Grant } from "./native/types.ts";
import type { session } from "./storage.ts";

export type Config = {
  provider: () => Grant["provider"];
  providerId: string;
  model: string;
  apiKey?: string;
  requests: number;
  tokens: number;
};
export type Binding = ReturnType<typeof session>;
export type Prompt = { type: string; text: string }[];
export type Update = Record<string, unknown>;
export type ToolResponse = { content: { type: string; text?: string }[]; isError?: boolean };
export type Response = {
  action: string;
  content: { answer: string };
  result: ToolResponse & { tools: ToolSpec[] };
  error?: { message: string };
};
export type Peer = {
  update(key: { event?: string; steer?: number }, update: Update): void;
  ask(task: number, message: string): Promise<Response>;
  mcp(method: string, args?: Update): Promise<Partial<ToolResponse> & { tools: ToolSpec[] }>;
};
export type Control = {
  ready: PromiseWithResolvers<void>;
  cancelled?: boolean;
  result?: Promise<{ stopReason: string }>;
  cancel?: () => Promise<void>;
  steer?: (prompt: Prompt, tag: number) => Promise<{ outcome: string }>;
};
export type Params = {
  clientCapabilities?: { _meta?: Record<string, unknown> };
  sessionId?: string;
  cwd: string;
  mcpServers?: { name: string; type: string; serverId: string }[];
  _meta?: Record<string, { turnId: string; steer: number; cancelled?: boolean }>;
  prompt: Prompt;
};
