import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { name } from "./embedding.ts";
import type { Call } from "./protocol.ts";
const id = z.string().regex(/^wp-[\w-]{22}$/);
const key = z
  .string()
  .min(1)
  .max(256)
  .describe("Unique request key. Repeat the original key and arguments after a lost reply.");
const offset = z.int().nonnegative();
const hosted = z
  .strictObject({ tree: name, revision: z.int().positive(), revisionId: z.string().min(1) })
  .optional();
export async function mcp(call: Call, directory: string | undefined, control: boolean) {
  const server = new McpServer(
    { name: "compute", version: "0.1.0" },
    {
      instructions:
        "List Computers without waking them. Use an explicit name. Prefer literal argv. Requests can cost money. Preserve the key and command ID across disconnects. Follow returns base64 chunks and a byte cursor. Never relaunch an unknown outcome. Inspect files independently of exit, and use resume to collect retained edits." +
        (directory
          ? " Set here=true to synchronize this MCP instance's authorized directory before and after a command."
          : " Local directory access is disabled."),
    },
  );
  function tool(
    name: string,
    description: string,
    schema: z.ZodObject,
    run: (input: any) => Promise<any>,
    readOnly = false,
  ) {
    server.registerTool(
      "compute_" + name,
      {
        description,
        inputSchema: schema,
        annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, openWorldHint: !readOnly },
      },
      async (input: unknown): Promise<CallToolResult> => {
        try {
          const result = await run(schema.parse(input));
          return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
        } catch (e) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: e instanceof Error && !(e instanceof z.ZodError) ? e.message : "Invalid arguments",
              },
            ],
          };
        }
      },
    );
  }
  function restrict(d: any) {
    return {
      ...d,
      permissions: d.permissions.filter((p: string) => control || !["control", "terminal"].includes(p)),
    };
  }
  tool(
    "list",
    "List configured and authorized remote Computers and cost constraints without waking them. The local target runs on the caller. Check available, directories and permissions before using here.",
    z.strictObject({}),
    async () => ({ kind: "list", computers: (await call({ kind: "list" })).computers.map(restrict) }),
    true,
  );
  tool(
    "inspect",
    "Inspect availability and permissions.",
    z.strictObject({ computer: name }),
    async (a) => ({ kind: "inspect", computer: restrict((await call({ kind: "inspect", ...a })).computer) }),
    true,
  );
  const destination = {
    computer: name,
    key,
    hosted,
    ...(directory ? { here: z.boolean().optional(), continuous: z.boolean().optional() } : {}),
  };
  function start(a: any) {
    return call({ kind: "exec", ...a, here: a.here ? directory : undefined });
  }
  tool(
    "exec",
    "Run exactly one argv array or explicit shell script. Omit a source for machine storage, or pin an existing hosted tree. Follow the returned ID.",
    z.strictObject({
      ...destination,
      argv: z.array(z.string()).min(1).optional(),
      script: z.string().optional(),
      waitMs: offset.max(10000).optional(),
    }),
    start,
  );
  tool(
    "history",
    "List durable command IDs, newest first.",
    z.strictObject({ computer: name.optional(), before: offset.optional() }),
    (a) => call({ ...a, kind: "commands" }),
    true,
  );
  tool(
    "status",
    "Read process status and separate delivery receipt.",
    z.strictObject({ id }),
    (a) => call({ ...a, kind: "status" }),
    true,
  );
  tool(
    "follow",
    "Read the next page. Decode base64 data and continue at next. A gap signals lost bytes.",
    z.strictObject({ id, cursor: offset.optional(), screen: z.boolean().optional() }),
    (a) => call({ ...a, kind: "output" }),
    true,
  );
  tool("stop", "Stop the named command and return final edits.", z.strictObject({ id, key }), (a) =>
    call({ ...a, kind: "stop" }),
  );
  tool(
    "resume",
    "Resume delivery and read the original command. Never relaunch.",
    z.strictObject({ id }),
    (a) => call({ ...a, kind: "resume" }),
  );
  if (control) {
    tool("shell", "Start a persistent interactive terminal.", z.strictObject(destination), (a) =>
      start({ ...a, argv: ["/bin/sh", "-i"], pty: true }),
    );
    tool(
      "input",
      "Send terminal input once at the inspected ownership epoch.",
      z.strictObject({ id, key, epoch: offset, text: z.string().min(1) }),
      (a) => call({ ...a, kind: "input" }),
    );
    tool(
      "resize",
      "Resize a terminal.",
      z.strictObject({ id, key, epoch: offset, rows: offset, columns: offset }),
      (a) => call({ ...a, kind: "resize" }),
    );
  }
  await server.connect(new StdioServerTransport());
}
