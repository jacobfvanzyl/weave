import type { Definition, Tool } from "./environment.ts";

export type Preparation = Readonly<{ directory: string; create: boolean }>;
export type Bootstrap = Preparation & { readonly script: string };

export const systemPath = "/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin";

// The only input on restart is a set of executable hashes. Never run a tool
// (even with --version), load shell profiles, source a checkout or call setup.
const checks = `verify() {
  local file hash
  file=$(type -P -- "$1") || exit 1
  [[ -f "$file" && -x "$file" ]] || exit 1
  if [[ "$3" = installed ]]; then
    [[ "$file" = "$HOME/bin/$1" && ! -L "$file" ]] || exit 1
  else
    [[ "$file" != "$HOME/bin/$1" ]] || exit 1
  fi
  if [[ -x /usr/bin/sha256sum ]]; then
    hash=$(/usr/bin/sha256sum < "$file") || exit 1
  else
    hash=$(/usr/bin/shasum -a 256 < "$file") || exit 1
  fi
  [[ "$hash" = "$2 "* ]] || exit 1
}`;

function verify(pin: Tool) {
  return "verify " + pin.name + " " + pin.sha256 + (pin.installed ? " installed" : " native");
}

// Build a single framed stdin payload for both machine transports. Bash parses
// the whole function before it can run. A truncated payload cannot acknowledge
// success. Run each exact script in its own child, with no access to later steps.
export function bootstrap(definition: Definition, { directory, create }: Preparation): Bootstrap {
  if (!/^weave-env-[a-f0-9-]{36}$/.test(directory)) throw Error("Invalid Environment receipt");
  const lines = [
    "set -euo pipefail",
    "umask 077",
    checks,
    "prepare() {",
    "export PATH=" + systemPath,
    "[[ -d " + directory + " && ! -L " + directory + " ]] || exit 1",
    "cd -P " + directory + " || exit 1",
    '[[ "$PWD" != *:* ]] || exit 1',
    'export HOME="$PWD" XDG_CACHE_HOME="$PWD/.cache"',
    create ? "/bin/mkdir -m 700 bin .cache || exit 1" : "",
    "[[ -d bin && ! -L bin && -d .cache && ! -L .cache ]] || exit 1",
    'export PATH="$HOME/bin:$PATH"',
  ];
  if (create) {
    lines.push(...definition.pins.filter((pin) => !pin.installed).map(verify));
    for (const script of definition.scripts) {
      const literal = "'" + script.replaceAll("'", "'\\''") + "'";
      lines.push("printf '%s' " + literal + " | /bin/bash --noprofile --norc -eo pipefail -s || exit 1");
    }
    lines.push("[[ -d bin && ! -L bin && -d .cache && ! -L .cache ]] || exit 1");
  } else {
    // Bash 3.2 on macOS can ignore errexit for a failed compound test.
    lines.push('[[ -f .ready && ! -L .ready && "$(<.ready)" = ' + definition.digest + " ]] || exit 1");
  }
  lines.push(...definition.pins.map(verify));
  if (create) lines.push("set -C", "printf '%s' " + definition.digest + " > .ready || exit 1");
  lines.push("}", "prepare </dev/null >/dev/null 2>&1", "printf 'weave-ready\\n'", "");
  return { directory, create, script: lines.join("\n") };
}
