<div align="center">

<img src="web/public/favicon.svg" alt="tender logo: a small boat with lit windows" width="96" height="96">

<h1>tender</h1>

<p><strong>Cloud machines for T3 Code that sleep when you stop and wake up when you type.</strong></p>

<p>
<a href="https://github.com/leynier/tender/actions/workflows/ci.yml"><img src="https://github.com/leynier/tender/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
<a href="license"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
<a href="package.json"><img src="https://img.shields.io/badge/node-24-339933.svg?logo=node.js&logoColor=white" alt="Node 24"></a>
</p>

</div>

tender runs [T3 Code](https://github.com/pingdotgg/t3code) machines on [boat.dev](https://boat.dev) and [instabox.sh](https://instabox.sh) and puts each one to sleep the moment nobody needs it. You pair your T3 Code app (desktop, mobile or app.t3.codes) with a machine once, and from then on it behaves like an always-on computer: your chats stay readable while it sleeps, and the next message you send wakes it in about 1.5 seconds. It is one headless Docker container on a computer you already keep on, with a CLI, a web panel, a JSON API and an MCP server. It is a TypeScript take on [t3boat](https://github.com/paukraft/t3boat) by Pau Kraft, without a desktop app.

![The tender web panel: spend today and this month, plan hours left, one machine asleep and one awake, each with Pair, Wake or Sleep, and Keep awake](docs/panel.png)

## Why

- **Two clouds, same workflow.** Run machines on boat.dev, instabox.sh, or both at once; pick the provider per machine with `--provider` or with `TENDER_DEFAULT_PROVIDER`. instabox.sh machines pause keeping their memory, so a resume is warm, and fall back to instabox.sh's own idle pause if tender is unreachable.
- **Pay only while machines work.** A machine sleeps after 3 minutes with no agent running and nobody using it. A working agent keeps it awake, so long jobs finish; an idle one stops costing money.
- **Use them from any app.** Every T3 Code client pairs with a stable address that keeps answering across sleeps. Open a chat on your phone, read it without waking anything, and type to pick up where the agent left off.
- **See what it costs.** Spend comes from each provider's own meter (boat and instabox): per machine, per day, per month and per wake, with daily budgets when you want a ceiling.

## Features

- **Sleep-aware proxy per machine.** While a machine sleeps, tender serves its chat list, the chats captured as it went to sleep and the server config, so opening a chat does not wake it. A message sent to a sleeping machine is accepted at once and delivered as it wakes.
- **The machine decides when to sleep.** A watchdog on each machine stops it once it is idle, so work finishes even when tender is down. tender also wakes machines ahead of T3's scheduled automations and before a provider would drop a stopped disk.
- **Linked everywhere.** Machines are linked automatically into the T3 server on tender's computer (the hub) and, with `TENDER_LINK_PEERS`, into the T3 servers on your other computers, so your agents there can delegate work to them. **Connect to interact** on one of a machine's threads pairs that app with one click, without a pairing code and without waking the machine.
- **Bring your own providers.** Provisioning installs the latest Claude Code, Codex, OpenCode 2 and Antigravity CLI. Claude Code, Codex and OpenCode reach a [ccs-remote](https://github.com/kaitranntt/ccs) account pool over NetBird, so no account credential lives on a machine. Copilot uses a GitHub token. Antigravity signs in once with your Google account and every new machine gets the same sign-in.
- **Optional machine config.** Set `TENDER_MACHINE_CONFIG_DIR` to a host directory and tender copies it onto each machine at create, wake and reprovision. If that directory contains `install.sh`, the machine runs it after unpacking. An unchanged directory is skipped. Leave the setting empty to keep provisioning as it is.
- **Same model picker as the hub.** Each machine copies the hub T3's visible favorites and which models each provider shows, including Claude custom models. A leftover favorite of a provider that is off on the PC is left behind. The PC wins: a later change there is copied the next time the machine is awake.
- **Deleted machines say so.** T3 Code keeps a machine you connected to on that device until you remove it there, and tender cannot reach into the app. For 60 days after a delete, tender answers at the machine's name (and its port, until a new machine takes it) as T3 does for a revoked device, so the app shows `<name> (deleted)` with "access was revoked" instead of reconnecting forever. Remove it in Settings → Connections → Remove from this device.
- **HTTPS for every machine.** With a domain set, each machine answers at `https://<name>.<domain>` with a wildcard certificate that renews daily, so app.t3.codes can pair with it.
- **Web panel.** Every CLI action from a desktop or a phone, pairing QR codes, and a wake log with the cost of each wake. Dark, built with Vite, React, Tailwind CSS and shadcn/ui.
- **Costs and budgets.** Spend per machine today and this month from each provider's meter, the total including deleted machines, the plan hours or instabox credits left, and the cost of each wake. Daily budgets per machine and in total drop keep-awake holds once spent; a working agent is never stopped.
- **A switch per provider.** Turn boat or instabox off in the panel, the CLI or MCP when its plan runs out: its machines go to sleep and nothing wakes them or creates more until you turn it on. An agent at work finishes first unless you stop it too. T3 Code still shows their chats; a message sent to one is refused with the reason.
- **Stops at the end of the plan.** When only `TENDER_PLAN_RESERVE_PERCENT` of a provider's plan is left (2 by default: boat's included hours, instabox's monthly allowance), tender creates and wakes no more of its machines and drops their keep-awake holds. Agents at work finish. It starts again when the plan renews, or at once if you accept extra billing until then: **Allow extra billing** in the panel, or `tender provider boat on --overage`.
- **Deleting keeps your work.** Before it deletes a machine, tender wakes it and reads its Git checkouts, T3 Code's worktrees included. With an agent at work, uncommitted changes, stashes or commits on no remote, the machine stays and tender lists what it found. `--force` first copies that work to the `rescue` folder of tender's data volume, as patches and Git bundles with a manifest; `--discard` deletes without checking. Ignored files and folders outside Git are not checked.
- **Sleeping machines keep their disks.** Asleep, a machine costs only its disk, so a few machines created ahead and left asleep are cheap and wake in seconds. boat keeps a stopped disk 14 days and may delete it later, so tender wakes a boat machine once it has slept `TENDER_BOAT_REFRESH_DAYS` (13 by default; 0 turns it off). It goes back to sleep a few minutes later and picks up pending updates meanwhile. instabox has no such limit.
- **Agents place their own work.** `acquire_machine` hands an agent the machine to delegate to: one with a free agent slot (where the project already is, awake before asleep), woken, linked and with the project cloned, or a new one when every machine is full and `TENDER_MAX_MACHINES` allows. Slots per size: small 1, default 2, large 4, xlarge 8.
- **CLI, JSON API and MCP server.** Agents can create, wake, pair and budget machines themselves.
- **Stays current with T3 Code.** Machines always run a T3 Code nightly, with thread groups turned on. A daily GitHub Action keeps one pull request open that moves the pinned T3 Code to the newest nightly and lists any new RPCs nobody has classified yet.

## Quick start

You need a Linux host with Docker and systemd that is always on, on a private network (NetBird, Tailscale or LAN) your T3 Code clients reach, and a boat API key with the "Create and use sandboxes" preset and/or an instabox API key with machine read, write and delete scopes. A boat free trial works within its limits: two sandboxes and 2-hour lifetimes, which tender extends while a machine runs. On instabox the free plan allows one 4 vCPU / 8 GiB machine and only the `agent-browser` template, which is tender's default; paid plans add smaller and larger sizes.

1. Clone with the pinned T3 Code sources: `git clone --recurse-submodules https://github.com/leynier/tender && cd tender`.
2. `cp .env.example .env` and fill it in. Ports bind only to `TENDER_BIND_IP` (and loopback for the hub's links).
3. Put `boat-api-key` and/or `instabox-api-key` in `TENDER_SECRETS_HOST_DIR` (mode 0600), then `make secrets` to create the API token. The optional secrets are listed under [Configuration](#configuration).
4. `make build`, `make install-unit` and `sudo systemctl start tender`. `make check` probes `/healthz`.
5. Create your first machine and paste the link it prints in T3 Code under **Settings → Connections → Add environment**:

```sh
docker compose exec tender tender new dev
```

## Everyday commands

```sh
tender ls --costs                  # machines, state, today's and this month's spend
tender new <name> [--size default] [--provider boat|instabox] # create a machine and print its pairing link
tender pair <machine>              # one-time pairing link (15 minutes)
tender wake <machine>
tender sleep <machine> [--force]   # refused while an agent works, unless --force
tender keep-awake <machine> --hours 2
tender resize <machine> large      # small, default, large or xlarge
tender wakes <machine> --costs     # what woke it, why, and what each wake cost
tender budget <machine> 2          # daily budget in dollars, or off
tender provider instabox off       # nothing creates or wakes its machines until: tender provider instabox on
tender provider boat on --overage  # keep going past the plan, billed extra, until it renews
tender clients <machine>           # paired apps; revoke one with: tender revoke <machine> <client>
tender projects                    # projects on the hub T3
tender add-project <machine> <project>       # copy one, with its .env files
tender signin <machine> antigravity          # then --code <code from Google>
tender panel                       # the web panel's addresses
tender rm <machine> --yes          # refused with unpushed work: --force saves a copy first, --discard skips the check
```

Run them with `docker compose exec tender tender ...` on the host, or from any computer that reaches the API with `TENDER_API` and `TENDER_TOKEN` set. `tender --help` lists every command, including `link`, `reprovision` and `status`.

**Web panel.** On the private network, open `http://<host>:3001/` (no token; anyone who reaches `TENDER_BIND_IP` can use it). It is also at `/panel/` on the API port, or `https://panel.<domain>/panel/` with HTTPS, where it asks for the API token.

**MCP server.** `http://<host>:47790/mcp` with the API token as bearer, or `http://<host>:3001/api/mcp` without a token from the private network (what to add in each T3 Code's MCP settings). Tools: `acquire_machine`, `list_machines`, `create_machine`, `wake_machine`, `sleep_machine`, `keep_awake`, `resize_machine`, `pair_machine`, `machine_wakes`, `machine_costs`, `set_machine_budget`, `set_provider`, `list_hub_projects`, `add_project`, `antigravity_sign_in`, `delete_machine`, `wait_for_job`. It speaks MCP 2026-07-28 next to the earlier revisions. Slow tools (creating, acquiring, waking, resizing, adding a project, deleting) answer as [MCP tasks](https://modelcontextprotocol.io/extensions/tasks/overview) for clients with that extension, such as Claude Code, which hands the agent the result when it is done; other clients get a job within 40 seconds that `wait_for_job` collects. [MCP Events](https://modelcontextprotocol.io/extensions/events/overview) (push and poll) publish `machine.state_changed`: a machine became ready, went to sleep or was deleted.

## How it works

```mermaid
flowchart LR
  app["T3 Code app<br/>desktop, mobile, app.t3.codes"] -- "http/ws or https/wss" --> proxy["tender proxy<br/>one port per machine"]
  proxy -- "wss, waking it when needed" --> machine["T3 Code on a boat or instabox machine<br/>+ watchdog"]
  machine -- "NetBird" --> ccs["ccs-remote<br/>account pool"]
  proxy -. "provider REST API: create, resume, sleep" .-> cloud["boat.dev or instabox.sh"]
```

- **Proxy.** One HTTP and WebSocket server per machine. It is its own auth server towards T3 Code (one-time pairing codes, long-lived tokens) and uses a long-lived bearer upstream. Awake, frames pass through. Asleep, it answers what it truthfully can from what it captured and wakes the machine for the rest. Every T3 RPC has a policy in `src/policies`: a new RPC fails the build until someone classifies it, and an unknown one at runtime wakes the machine.
- **Watchdog.** `src/watchdog` runs on the machine with the Node it already has. Idle means no agent run in flight, no sustained CPU use, no keep-awake hold, no scheduled work due within 5 minutes and no use for `TENDER_SLEEP_AFTER_SECS`. Before it stops the machine it publishes a manifest; tender captures the shell and chats and acknowledges; only then does the machine stop.
- **Pinned T3 Code.** `vendor/t3code` pins a T3 Code release and every machine installs exactly that version. Deploying an update is manual: merge the sync pull request, then `make deploy`.

## Configuration

- [`.env.example`](.env.example) documents every setting: bind address and ports, the boat and instabox providers, ccs-remote and NetBird, the hub and `TENDER_LINK_PEERS`, `TENDER_SLEEP_AFTER_SECS`, `TENDER_DAILY_BUDGET`, `TENDER_PLAN_RESERVE_PERCENT`, `TENDER_BOAT_ORG` (the Boat account machines belong to), the panel port, HTTPS, and the optional `TENDER_MACHINE_CONFIG_DIR`.
- Secrets live in `TENDER_SECRETS_HOST_DIR`, one file each, mode 0600: `api-token` (from `make secrets`), at least one of `boat-api-key` or `instabox-api-key`, and optionally `netbird-setup-key`, `ccs-token`, `hub-token`, `peer-<name>-token`, `copilot-token` (a GitHub token with Copilot access), `opencode-auth` (the hub's `~/.local/share/opencode/auth.json`, copied to machines that have no OpenCode login) and `machine-env` (extra `KEY=VALUE` lines for T3 on every machine). `.env.example` lists the scopes for the T3 tokens.
- Providers: `TENDER_DEFAULT_PROVIDER` names the provider `new` and `acquire` use when none is passed (`boat` or `instabox`). `TENDER_INSTABOX_TEMPLATE` defaults to `agent-browser`; do not point it at instabox's `t3` template, whose T3 server uses port 3774 that tender's watchdog needs.
- HTTPS: set `TENDER_HTTPS_DOMAIN`, point a wildcard DNS record at `TENDER_BIND_IP`, run `make cert` (Cloudflare DNS-01) and `make install-cert-timer` to renew daily. Chrome asks once to let the site reach your local network: allow it.
- `make help` lists the host commands: `status`, `check`, `build`, `deploy`, `repair`, `logs` and more.

## Development

```sh
bun install
bun run typecheck && bun test
bun run gen:rpc               # after moving vendor/t3code
bun run build                 # AOT daemon & CLI, watchdog and web panel into dist/
```

## Why "tender"

A tender is the small boat that serves bigger ones anchored offshore: it carries people, messages and supplies between the shore and the ships, so a ship can stay at anchor instead of coming into port each time. That is the job here. Your machines are boats on [boat.dev](https://boat.dev) and [instabox.sh](https://instabox.sh), mostly at anchor, asleep and costing nothing; tender stays ashore on your own computer, carries your apps and their messages out to them, keeps watch while they sleep, and wakes one only when there is work for it. To tend is also to look after something, and tender looks after the machines: when they sleep, what they cost and where new work goes.

## Credits

The sleep-aware proxy, the RPC policies, the watchdog and the provisioning script are ported from [t3boat](https://github.com/paukraft/t3boat) by Pau Kraft (MIT). Its protocol notes made this possible.

## License

[MIT](license)
