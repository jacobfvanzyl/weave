---
status: accepted
date: 2026-12-04
---

# Rex is the desk, and weave is the agent runtime and the work while the person is away

From ADR 0031 to ADR 0034, weave's own app replaced Rex as the person's daily surface (WVE-199). The app laid out Sessions of Blocks that their Host keeps, drew terminals itself, ran on the Mac, iPad and iPhone in one Tauri shell, and reached every Host through the Dispatcher. The TUI was frozen.

Rex has since gone the way the person hoped ([research](../research/rex-at-api-revision-31.md), 2026-12-04, API revision 31):

* **It ships on every platform:** Mac, iPad and iPhone apps, servers for Linux, FreeBSD and Windows, and a `stable` channel.
* **It reaches computers itself**, with its own pairing, built-in Tailscale and lists of hosts.
* **Its shell blocks** take environment variables, read OSC 133, and can move between sessions a whole tab at a time.
* **Programs can report to it:** their status (OSC 7501) and how to restart them (OSC 7577).
* **It can be scripted**, with Lua actions and pickers shown in its apps.

Most of what WVE-199 built is something Rex now does for one person on a tailnet, the scope ADR 0035 sets for weave. On 2026-12-04 the person decided to align with Rex (WVE-250).

## The decision

Rex is the desk. It holds the person's sessions, tabs and blocks, keeps their terminals alive, and is how their devices reach each of their computers. Each computer that runs a Host runs a Rex server.

weave is what Rex isn't:

* **The Host** stays the agent runtime: threads, journals, permission policies, the Host MCP server and its tools, headless runs and subagents.
* **The Dispatcher** stays the work done while the person is away: triggers, Bots, Projects, credentials and dotfiles.

The rest follows from that:

* **A thread's interactive client is the TUI, in a Rex block,** one thread per block, as ADR 0018 first had it.
  * The TUI is developed again.
  * It reports its status (OSC 7501) and its resume command (OSC 7577).
  * Where Rex offers a picker or an action, it uses that rather than building its own.
* **The app is frozen,** as ADR 0034 froze the TUI. It keeps building and its tests keep passing, but it gets no new features. Removing it is a later decision.
* **The person's terminals are Rex terminal blocks.** Agents reach them through Rex's documented block methods (`format`, `write`, `program_status`, `ports`). These are offered as service tools that a client beside the Host declares. Weave never reads Rex's undocumented terminal stream, because Rex's apps draw the terminals. Holders are frozen. Host-run terminals, the ones ACP gives agents, are unchanged.
* **Device access leaves the Dispatcher.**
  * It no longer pairs devices or carries their connections to Hosts.
  * A client reaches only the Host on its own computer, and the person reaches another computer through Rex.
  * Hosts still dial out to the Dispatcher and keep a connection open to it (ADR 0030).
  * Agents still reach the person's other Hosts through it (ADR 0029).
* **Sessions, tabs and blocks are Rex's.** The Host no longer keeps a layout document.
  * A Project stays the Dispatcher's. Its location on a Host is a Rex session on that computer.
  * A Bot's home gets a Rex session, as ADR 0028 first planned.
* **The Host and its protocol still know nothing of Rex** (ADR 0018, ADR 0025). Rex is reached only through clients and services in `weave daemon`, as ADR 0025's client already does.

## Considered options

* **Rex at the desk, with the app kept for the iPhone.** The app would shrink to a thread viewer for when the person is away. That keeps the Dispatcher as the way devices reach Hosts, with its pairing and carried connections. That machinery is most of what this change removes, and Rex for iOS already reaches each computer.
* **Wait for Rex's block plugins.** Rex's server loads executable plugins that add block types (`--block-dir`). If Rex's apps could draw such a block, a weave thread block in Rex would be ideal. The plugins are undocumented, and nothing says the apps will draw anything but terminals.
* **Stay on the app (WVE-199).** Every feature the person relies on at the desk would be built a second time, beside a product that already has it and is moving faster.

## Consequences

* **Supersedes ADR 0034,** and amends:
  * **ADR 0018:** the TUI composes with Rex and is developed.
  * **ADR 0022:** the person's terminals are Rex blocks, and holders are frozen.
  * **ADR 0030:** devices no longer reach Hosts through the Dispatcher.
  * **ADR 0031:** Sessions, tabs and blocks are Rex's, and Projects stay the Dispatcher's.
  * **ADR 0032 and ADR 0033:** the app is frozen.
* **ADR 0025's client** stops being something to retire (WVE-207) and becomes how weave works with Rex.
* **What goes:**
  * device pairing and revocation (`weave pair`, `weave devices`). The CLI on a computer whose Host joined the Dispatcher reaches it by proving that Host's key instead (WVE-260);
  * the Dispatcher carrying clients' connections, and clients' `--host`;
  * the Host's layout documents.
  * Until each goes, it's frozen rather than deleted, as the TUI was.
* **Rex is closed source,** controlled by one vendor, and promises nothing about its API (15 revisions in 17 days). Weave keeps that behind its seam: the Host protocol stays the contract, so losing Rex costs the desk, not the runtime. The frozen app and holders are what would be revived.
* **Lua that weave ships to Rex runs on the Rex app's own connection.** It must not detach that connection from sessions or hold it up. Long-running work goes in the client beside the Host, not in Lua.
* **`CONTEXT.md`** changes as the work lands: Session, Tab and Block become Rex's, and Remote client and Paired device go.
