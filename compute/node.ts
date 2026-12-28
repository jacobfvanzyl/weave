export { DatabaseSync } from "node:sqlite";
export { HostProvider } from "./engine/host.ts";
export { SpritesProvider } from "./engine/sprites/index.ts";
export { LocalMachine } from "./adapters/local.ts";
export { connect, ConnectedMachine } from "./adapters/connected.ts";
export type { DirectoryAdapter, Context as WorkspaceContext } from "./node/embedding.ts";
export { Sandbox, selectSandbox, type Template, type Instance } from "./engine/sandbox.ts";
export { dockerSandbox } from "./engine/docker/sandbox.ts";
