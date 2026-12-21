// The helper can report only its own checkout. For Computer-side file
// counts use the existing private lease, never a name or a Project alone.
import type { Database } from "../../../compute/engine/database.ts";

export type ReplicaProgress = {
  phase: "install" | "capture";
  completedFiles: number;
  totalFiles: number;
  completedBytes: number;
  totalBytes: null;
  resumedFiles: number;
  resumedBytes: number;
  bytesPerSecond: number | null;
  etaSeconds: number | null;
};

// Count the acknowledged work in this pass. The machine reports how many
// files differ but not their combined byte size. Never estimate from the
// size of the whole tree (most files can already be in the local cache).
export function watchCopy(
  db: Database,
  lease: string,
  phase: ReplicaProgress["phase"],
  totalFiles: number,
  start = 0,
) {
  const started = Date.now();
  const save = db.prepare("INSERT OR REPLACE INTO replica_progress VALUES (?,?,?)");
  let completedBytes = 0;
  return (completedFiles: number, bytes: number) => {
    completedBytes += bytes;
    const ms = Date.now() - started;
    const measured = ms >= 1000 && completedFiles > start;
    const progress: ReplicaProgress = {
      phase,
      totalFiles,
      completedFiles,
      completedBytes,
      totalBytes: null,
      resumedFiles: start,
      resumedBytes: 0,
      bytesPerSecond: ms >= 100 && completedBytes ? Math.round((completedBytes * 1000) / ms) : null,
      etaSeconds: measured
        ? Math.ceil((ms * (totalFiles - completedFiles)) / (completedFiles - start) / 1000)
        : null,
    };
    save.run(lease, phase, JSON.stringify(progress));
  };
}

export function progressOf(
  db: Database,
  lease: string,
  phase: ReplicaProgress["phase"],
): ReplicaProgress | undefined {
  const row = db.prepare("SELECT counters FROM replica_progress WHERE lease=? AND phase=?").get(lease, phase);
  if (row) return JSON.parse(String(row.counters));
}
