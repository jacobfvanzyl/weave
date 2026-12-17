// Run directly in the owner's terminal. Device codes are never journaled.
import { privateLogin, subscription } from "./subscription.ts";
process.umask(0o077);
const [command, path] = process.argv.slice(2);
async function run() {
  if (!path || !["status", "login", "logout"].includes(command)) throw Error();
  const store = privateLogin(path);
  try {
    if (command === "status") console.log(store.configured() ? "Signed in" : "Sign-in required");
    if (command === "logout") await store.credentials.delete("openai-codex");
    if (command === "login") {
      if (!process.stdout.isTTY) throw Error("Interactive terminal required");
      await subscription(store.credentials).login((url, code) => {
        console.log(
          "Weave · Pi on the homelab\n\nVerify at " +
            url +
            " (auth.openai.com)\n\n" +
            code +
            "\n\nKeep this code private. Waiting for verification…",
        );
      });
      console.log("Weave · ChatGPT sign-in complete.");
    }
  } finally {
    await store.close();
  }
}
run().catch(() => {
  console.error(
    "Weave sign-in unavailable. Use an interactive terminal and check device authorization in ChatGPT.",
  );
  process.exitCode = 1;
});
