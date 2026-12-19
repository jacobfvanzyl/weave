import type { Capabilities, ComputeProfile, Environment } from "./index.ts";

// Trusted inputs to selection. The model supplies only the command. Additional
// requirements can narrow a Profile without changing an installation.
export type Requirements = Readonly<{
  tree: string;
  environment: Environment;
  profile: ComputeProfile;
  requires?: Partial<Capabilities>;
  access?: string;
  computers?: readonly string[];
  override?: string;
  warmMs?: number;
  maxCostMicros?: number;
  // Resolved only on an authenticated external port. The version also
  // participates in the approval fingerprint, including after reconnect.
  client?: { version: number; maxSeconds: number; allowMetered: boolean; trustShared: boolean };
}>;

// The full admission charge in millionths of the owner's currency. Fixed
// prices cover the run through cleanup. Metered providers reserve a budget
// and must disclose that the external invoice can differ.
export type Price = Readonly<{
  // Isolated fixtures can reserve simulated credits. No promise about an
  // external invoice follows from delayed provider spend measurements.
  simulated?: true;
  metered?: "USD";
  runMicros: number;
  warmMinuteMicros: number;
  // Absent means the offer cannot be renewed.
  hourMicros?: number;
}>;

export type Availability = "ready" | "busy" | "cold" | "offline";

// Recorded alongside the exact placement and revision in Pi's private
// approval. The provider store and caller are bound by an opaque reference.
export type Decision = Readonly<{
  reference: string;
  client?: {
    version: number;
    billing: "fixed" | "simulated" | "metered";
    shared: boolean;
    monthlyLimitMicros?: number;
  };
  availability: Availability;
  override: boolean;
  warmMs: number;
  costMicros: number;
  queueMs: number;
  shared?: boolean;
  limitMs?: number;
  hourMicros?: number;
  maxCostMicros?: number;
}>;
