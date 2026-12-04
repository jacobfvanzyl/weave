# Rex at API revision 31: ADRs 0022 and 0025, and the session picker

Research snapshot, 2026-12-04. It follows [Rex in place of SSH](rex-in-place-of-ssh.md) (2026-11-17, preview.20, API revision 16) and checks what ADR 0022 and ADR 0025 assumed about Rex against what Rex is now. It also asks whether Rex's session picker can be customised.

Sources, in order of weight:

- The installed software on this Mac: `rex 1.0.1-preview.1` (commit `fd6318a2`, built 2026-12-03T16:21:45Z, API revision 31, "supports 0 to 31"), and the Mac app `Rex 1.0.1-snapshot.2280`.
- Its self-description: `rex help`, `rex api list`, `rex api describe`, `rex block types --json`, `rex actions`, `rex -C <app> actions` and `rex config check`.
- Superlogical's documentation, read from [`llms-full.txt`](https://www.superlogical.com/rex/docs/llms-full.txt) (13,357 lines on 2026-12-04, up from 10,646).
- The bridge Pi's `apt-cache policy rex`.

The changelog is still only in the Rex Beta Discord, behind a login, and wasn't read. Section 6 lists what wasn't verified.

## 1. In brief

- **Rex has left preview, at least in name.** The Mac has `1.0.1-preview.1`, and every install command in the docs now uses a `stable` channel. "Rex for macOS and iOS, and the Linux, FreeBSD and Windows server, are available to everyone"; only the Windows client is still in alpha. The API went from revision 16 to 31 in 17 days.
- **The block stream is still undocumented.** The docs now cover `data.connect`'s ticket, the HELLO, the REJECT reasons and the subprotocol check, but not the frames of `rex.data.terminal.v1`. No source has been released. This is still what keeps a Rex block from standing in for a holder (ADR 0022).
- **ADR 0022's other objections to Rex have mostly gone.** Shell blocks take an environment, Rex understands OSC 133, and a window can move to another session with its blocks running.
- **ADR 0025's reason for not using Rex's own scripting was wrong, or no longer holds.** Actions in `init.lua` are loaded by the server, and `rex.exec` runs commands on the server's computer. A Lua action can ask the Host for threads through the `weave` CLI. Section 4 has a working example.
- **The built-in session picker can't be extended, but a picker of your own can replace it on ⌘K.** A session carries only an id, a label and its place in the order, and its badges come from OSC 7501. `rex.ui.pick` (Custom UI, needs API revision 17) shows any list in the command palette, and an action can bind it to ⌘K. Nothing says the built-in picker will take other kinds of entries. The docs' only stated plan for it is "a unified priority inbox view".
- **The weave TUI doesn't report OSC 7577**, so Rex can't resume a TUI after a restart, and nothing in Rex says which thread a TUI's tab shows.

## 2. What changed since revision 16

**Release.**

- The channels are now `stable` ("tagged releases"), `preview` and `snapshot`, and the install commands use `stable`. On 2026-11-17 there was no `stable` suite.
- Snapshot builds now carry 1.0 versions: the bridge Pi's `snapshot` suite offers `1.0.0~alpha.2912`, so they sort above the old `0.0.x` builds.
- The bridge Pi still runs `0.0.1793741575-g1b6654` (2026-11-03, revision 10).
- The docs promise nothing about API stability. They say what happens when versions differ: "a newer client can't use features an older server doesn't have", and the server refuses a client too far apart from it.

**Server API (`rex api list`, revision 31).** Compared with what the 2026-11-17 note recorded:

- **Clients as programmable things:** `client.action`, `client.perform`, `client.reply`, `client.set_script`, `client.keymap`, `client.inspect` and `client.undo_close`. With these, Lua running on behalf of an app, and prompts shown in the app (`client_prompt_requested`), are part of the API.
- **Pairing and Tailscale in the server:** `server.pairing.*` (open, confirm, reject, close, remove) and `server.tailscale.*` (enable, disable, login, logout, rename).
- **Session structure:**
  - `session.move` reorders the session list.
  - `session.transfer_window` moves a window, its blocks still running, to another session.
  - Floating layers (`session.new_layer`, `raise_layer`, `resize_layer`, `set_layer_state`).
  - Blocks no window shows (`session.new_block`, `session.detach_block`).
  - Owning blocks (`session.own_block`, `session.disown_block`).
- **Terminal block methods:**
  - Reported state: `program_status` (OSC 7501), `program_resume_records` (OSC 7577), `ports`, `modes` and `input_mode`.
  - Other new methods: `list_dir`, `set_theme`, `clipboard_read` and `blob_read`.
  - Downloads and uploads of single files (`download_begin`, `upload_begin`), and a `com.superlogical.fs` block for tar transfers that `rex cp` uses.
- **Tunnels:** the dial tunnel now reaches "a fixed host and port, or a Unix socket", and the listen tunnel listens on either. The 2026-11-17 note listed Unix-socket forwards as missing.
- **Browsers:** a Developer setting, "Web Client Origins", lets browser origins open Rex's WebSocket streams (`--websocket-origin-pattern` on the server).

**CLI.** `open`, `cp`, `forward` (with Unix sockets), `focus`, `zoom`, `move`, `swap`, `resize`, `actions`, `keymap` and `terminfo` are listed. `rex block stream` is still listed and still answers "is not implemented".

**Shell blocks** (`rex block types --json`, `com.superlogical.terminal.shell`) take these options:

- `shell`, `command`, `login`, `interactive` and `cwd`;
- `path_prepend`;
- `env`: a string sets a variable, and `null` or `false` removes it. Rex then sets `TERM`, `PWD`, `SHELL` and the `REX_` variables, and removes other terminals' variables, such as `TMUX`.

## 3. ADR 0022: a Rex block in place of a holder

ADR 0022 gives Rex's objections twice: "Rex now" (October 2026) under its options, and, in the amendment, "Rex blocks as owners stay later work" (revision 7). Each is checked against revision 31:

| ADR 0022 said | Now (2026-12-04) |
| --- | --- |
| No documented way for another program to stream a block; `data.connect`'s frames aren't documented | **Still true.** The docs cover the ticket (single use, expires after `expires_in_ms`, tied to the caller), a WebSocket to `/api/data`, the ticket in a HELLO, REJECT reasons 0x01 (unknown or someone else's ticket) and 0x07 (wrong subprotocol), and close status 1008. They say nothing of the frames of `rex.data.terminal.v1` or `rex.data.bytes.v1`. |
| Server 0.1.0, no stability promise | Version 1.0, with a `stable` channel. Still no promise about API stability. |
| Source not released | Still none found. |
| Linux server in alpha | The Linux, FreeBSD and Windows servers are "available to everyone". Only the Windows client is in alpha. |
| Shell blocks take no environment beyond `PATH` (WVE-141) | **Fixed:** `env`, `path_prepend`, `login` and `interactive`. |
| No OSC 133 | **Fixed:** Rex reads it. It has prompt-jump actions (`client.prompt.previous` and `next`), and Program Status drops `working` when a prompt starts (OSC 133 `A`). |
| Blocks don't move between sessions | **Partly fixed:** `session.transfer_window` moves a whole window with its blocks running. A single block still moves only within its session (`session.move_block`). |
| The app's terminals would still need `weave terminal attach` | Unchanged. That command is weave's to build, not Rex's. |

**What this means:** the one objection that decides the question still stands. While the data stream's frames aren't published, a Host can't read or draw a Rex block itself, so holders stay. The other objections no longer argue against Rex, and if the frames are published, ADR 0022's seam could be revisited with little else in the way.

## 4. ADR 0025 and the session picker

### 4.1 "Rex's own scripting"

ADR 0025 rejected a Lua script or Rex action that asks the Host for threads because "Rex's Lua runs in each Rex app as a client of Rex, not beside the Host, and would need a Host connection of its own". In revision 31 that isn't so:

- **`init.lua` is read by the server.** `rex config reload` makes "the server read the config file again", and `rex actions` lists "the actions the server offers: those that init.lua defines".
- **`rex.exec` runs on the server's computer.** In an action, while it waits, "the server keeps handling keys and other actions". So an action can run `weave threads list --json` and use the local Host, with no connection of its own.
- **Lua has `io` and `os`**, but not `io.popen` or `os.execute`, and reads JSON with `rex.json.decode`. The dialect is Lua 5.1's: `f:read("a")` fails and `f:read("*a")` works.

What ADR 0025 decided still stands for its purpose: opening a tab, unasked, when a device opens a thread. That needs something watching the Host all the time. A server-side Lua script might do that with `rex.exec.start` and `weave threads watch`, but that wasn't tried. A picker the person opens needs nothing running, and section 4.3 builds one.

### 4.2 Rex's session picker

- **The built-in picker is ⌘K, `session.switch`.** Rex for Mac also has `session.select` (with `session_id` and `window_id`), next and previous session, and collapse and expand.
- **A session's data is fixed.** `session.list` returns only `session_id` and `label`. `session.create` takes `label`, `initial_windows` and `idempotency_key`, and has nowhere to put an icon, a group or other metadata. The order is shared by every client and changes only through `session.move`.
- **Its badges come from programs.** "Sessions with completed or blocked tasks show up with an indicator in the session picker", from OSC 7501. The weave TUI already reports OSC 7501 (WVE-110): the block running this thread reported `state: working`, `app: weave` and the thread's title.
- **Other ways the app lists sessions:** the sidebar's Activity view (⌘.), grouped by session or by priority. Behind Developer Mode, an experimental "New quick switcher" lists "every session, block, and reporting process" from Go to Anything (`pane.go_to`).
- **A picker of your own.** The Custom UI page (needs API revision 17) gives actions `rex.ui.input` and `rex.ui.pick`:
  - The list shows in the command palette, up to 2,000 items, each with an `id`, `title`, `subtitle`, `detail` and one of 16 icons.
  - It can allow several choices, or text typed in place of a choice.
  - It's asked of every connected Rex app, and the first answer wins.
  - An action can then call `rex.client.queue("session.select", { session_id = …, window_id = … })` and be bound to `cmd+k` in place of the built-in picker.
- **Roadmap:** nothing says the built-in picker will take entries from elsewhere. The Program Status page plans "push notifying our mobile applications, a unified priority inbox view, and many more", and nothing else bears on it. The Discord changelog may say more.

### 4.3 A prototype: Rex sessions and weave threads on ⌘K

`~/.config/rex/weave_picker.lua`, which `init.lua` loads with `dofile` (on this Mac, not in this repository), defines an action, `weave_picker`. It binds ⌘K to it and ⇧⌘K to Rex's own picker. The action:

1. **Gathers the lists.** It runs `~/.local/bin/weave threads list --json`, and lists Rex's sessions and their terminal blocks.
2. **Finds the tab showing each thread.** It checks the Host's own record, `~/.local/state/weave/daemon/rex-threads.json` (ADR 0025), against the blocks that still exist. Failing that, it looks for a TUI whose terminal title is `<thread title> · weave`.
3. **Builds one list.** Threads waiting on the person come first, then Rex's sessions, then the other threads, most recently active first. Each thread shows its directory, branch, agent, whether it's headless, whether it's in a tab, and its activity.
4. **Acts on the choice:**
   - A session: go to it.
   - A thread with a tab: go to that tab.
   - Any other thread: open a tab running `weave --resume <id>` in the thread's directory, in the Rex session named for its repository (made if missing, as ADR 0025 does), then go to it.

Run with the picker and the client queue stubbed, on 2026-12-04, it:

- listed the `scratch` session and the two open threads;
- found this thread's tab by its title;
- queued `session.select` for that tab;
- for the other thread, made a `weave` session with a tab whose TUI attached to the thread, and found that tab on the next run.

The test session was removed afterwards, and the thread was still open, with only the app attached. The real ⌘K, with the palette, wasn't pressed (section 6).

Lessons from building it:

- **Attach to a session before most calls on it, and never detach.** On a connection that isn't attached, `session.list_blocks`, `session.new_window` and `block.method` fail with `conflict`.
  - **An action run from the app makes its calls on the app's own connection.** The first version attached to each session and then detached, and so detached the app.
  - **What the app did next:** on switching to such a session, it asked for the block's stream (`data.connect`, 409, not attached), then retried `session.own_block` (400) about 2,000 times in 40 seconds. Rex looked hung until the app reconnected.
  - **Why the stubbed test missed it:** run through `rex do`, the script had a connection of its own.
  - **What the action does now:** it attaches only when a call fails as not attached, and never detaches. It also attaches to the session it switches to, just before `session.select`.
  - **Confirmed on 2026-12-04:** the app stayed detached from a session until it restarted. With that attach added, choosing the session from ⌘K worked again without restarting the app. An action's calls do run on the app's connection.
- **`rex.block.call` fills in the current session.** With none, as from `rex do`, it fails with `session_not_found`. `rex.call("block.method", { session_id, block_id, method = "title" })` works anywhere.
- **The only clue to a TUI's thread is its title.** A terminal's `process` gives the foreground program's path and `argv0`, not its arguments. Its `program_status` gives the app and a title cut to about 50 characters. `program_resume_records` is empty for the TUI. So the title is matched, and two threads with the same title would be confused.

## 5. What weave could take from this

- **Report OSC 7577 from the TUI** with `weave --resume <id>`, and give Rex a resume rule (`rex.set("resume.trust.weave", …)`), as it has built in for `claude`, `codex`, `gemini` and five others.
  - Rex would then restart a TUI on its thread after a Rex or Mac restart.
  - `program_resume_records` would name the thread, so neither ADR 0025's record nor the picker would need to match titles.
  - The protocol isn't specific to Rex ("a generic terminal protocol").
- **Leave holders as they are** until `rex.data.terminal.v1` is published (section 3).
- **If the picker earns its place, record it.** The decision would be an amendment to ADR 0025 that corrects its "Rex's own scripting" option. The code is a Rex config file, so it could live in the person's dotfiles, or as an example under `docs/`.

## 6. Not verified

- **⌘K in the app.** The action was run through `rex do` with `rex.ui.pick` and `rex.client.queue` stubbed. Nobody pressed ⌘K, so the palette's look, the row layout, and whether the app's ⌘K yields to `init.lua` weren't seen. The docs say binding a default shortcut replaces it.
- **When each method arrived.** The revision 16 method list wasn't kept, so the list in section 2 is what the 2026-11-17 note didn't record, not an exact diff. Only Custom UI's revision (17) is documented.
- **Whether a 1.0.0 stable has actually been tagged.** The apt indexes weren't readable over HTTP from here. The `stable` channel's existence and the `1.0.1-preview.1` version suggest it.
- **The Discord changelog, Rex for iOS, and the data stream's frames**, which weren't captured.
