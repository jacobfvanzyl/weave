import WebSocket from "ws";
import type { ComputerOptions } from "../leased.ts";
import { SpriteRuntime } from "./runtime.ts";
import type { Access } from "./api.ts";
export type { Replica } from "../leased.ts";

// Node owns its socket implementation. Worker bundles use the same runtime.
export class SpritesProvider extends SpriteRuntime {
  constructor(options: ComputerOptions & { access: Access; maxRuntimeMs: number }) {
    super({ ...options, connect: (url, options) => new WebSocket(url, options) });
  }
}
