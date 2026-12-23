// The historical compute fixture hardcodes /tmp instead of calling tmpdir().
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
const mkdtemp = fs.mkdtempSync;
fs.mkdtempSync = (prefix, opts) =>
  mkdtemp(prefix === "/tmp/compute-" ? join(tmpdir(), "compute-") : prefix, opts);
syncBuiltinESMExports();

// Only the supervisor may send signals. End a staged verifier's protocol
// stream on cancellation so it can exit on EOF inside the same sandbox.
import { ChildProcess } from "node:child_process";
const kill = ChildProcess.prototype.kill;
ChildProcess.prototype.kill = function (signal) {
  if (signal === "SIGKILL" && this.spawnfile === process.env.PANDOFS_ATTACH) {
    this.stdin.destroy();
    return true;
  }
  return kill.call(this, signal);
};
