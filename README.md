# tender

tender runs [T3 Code](https://github.com/pingdotgg/t3code) machines on [boat.dev](https://boat.dev) and puts them to sleep when nobody uses them. It is a headless service: one Docker container on a computer that is always on, with a CLI, a JSON API and an MCP server. It is a TypeScript take on [t3boat](https://github.com/paukraft/t3boat) without a desktop app.

Each machine is a boat sandbox running T3 Code. tender gives every machine a stable address on your private network. T3 Code (desktop, mobile or web) pairs with that address once and stays connected across sleeps:

- **Asleep, it still answers.** The chat list, the chats captured as the machine went to sleep, the server config and the side information T3 Code shows come from tender. Opening a chat does not wake the machine.
- **Using it wakes it.** Sending a message, opening a terminal or anything else that needs the machine resumes it in a second or two. A message sent to a sleeping machine is accepted at once and delivered as it wakes.
- **The machine decides when to sleep.** A watchdog on the machine stops it once no agent works and nobody used it for a few minutes, so work finishes even when tender is down.
- **Scheduled work runs.** tender wakes a machine ahead of T3's automations and resumes, and before boat would drop a stopped disk (14 days).
- **Agents can use it.** Machines are linked into the T3 server on tender's computer and, with `TENDER_LINK_PEERS`, into the T3 servers on your other computers, so their agents can delegate work to them. Hub projects can be cloned onto a machine with their `.env` files.
- **One-click connect.** On any computer a machine is linked into, **Connect to interact** on one of its threads pairs that app with the machine through tender, without a pairing code and without waking it.

## How it works

```
T3 Code ──http/ws──> tender proxy (one port per machine) ──https/wss──> T3 on a boat sandbox
                         │                                               └─ watchdog: drains and stops when idle
                         ├─ capture at sleep: shell + chats, served while asleep
                         └─ boat REST API: create / resume / stop / host / delete
```

- **Proxy.** One HTTP and WebSocket server per machine, at the root path T3 Code requires. It is its own auth server towards T3 Code (one-time pairing codes, long-lived tokens) and uses a long-lived bearer upstream. Awake, frames pass through, minus `directEndpoints` (which would let clients bypass it). Asleep, it answers what it truthfully can and wakes the machine for the rest. The policy for every RPC lives in `src/policies`; a new T3 RPC fails the build until someone classifies it, and an unknown one at runtime wakes the machine.
- **Watchdog.** `src/watchdog`, bundled to one file and run on the machine with the Node it already has. Idle means no agent run in flight, no sustained CPU use, no keep-awake, no work due within 5 minutes and no use for the configured delay. Before it stops the machine it publishes a manifest; tender captures the shell and chats and acks; only then does it stop at that exact sequence.
- **Providers.** Claude Code, Codex and OpenCode on the machines reach a [ccs-remote](https://github.com/kaitranntt/ccs) account pool over NetBird, so no account credential lives on a machine. Antigravity signs in once with your Google account (`tender signin <machine> antigravity`) and every new machine gets the same sign-in (`tender signin --forget antigravity` stops that), and Copilot reads a GitHub token from the optional `copilot-token` secret.
- **HTTPS.** With `TENDER_HTTPS_DOMAIN` set, every machine also answers at `https://<name>.<domain>`, so T3 Code's hosted web app (app.t3.codes) can pair with it. A wildcard DNS record points at the private address; `make cert` gets the certificate over Cloudflare DNS-01 and `make install-cert-timer` renews it daily. Chrome asks once to allow the site to reach your local network: allow it.

## Requirements

- A Linux host with Docker and systemd that is always on, on a private network (NetBird, Tailscale or LAN) that your T3 Code clients reach.
- A boat account and an API key with the "Create and use sandboxes" preset. A free trial works, with its limits: two sandboxes, 2-hour lifetimes that tender extends while a machine runs.
- Optional: ccs-remote for Claude and Codex, a NetBird setup key for machines, and a T3 server on the same host (the hub) for links and "Add project".

## Setup

1. Clone with the pinned T3 sources: `git clone --recurse-submodules https://github.com/leynier/tender`.
2. `cp .env.example .env` and fill it in. Ports bind only to `TENDER_BIND_IP` (and loopback for the hub's links).
3. Put the secrets in `TENDER_SECRETS_HOST_DIR`, one file each, mode 0600:
   - `boat-api-key`: the boat API key.
   - `netbird-setup-key`: a reusable, ephemeral setup key whose group may reach only ccs-remote's port (optional).
   - `ccs-token`: the ccs-remote API key (optional).
   - `hub-token`: a session on the hub T3 (optional; see `.env.example` for the scopes).
   - `peer-<name>-token`: a session on each T3 server in `TENDER_LINK_PEERS` (optional; same file for the scopes).
   - `copilot-token`: a GitHub token with Copilot access, for Copilot on machines (optional).
   - `machine-env`: extra `KEY=VALUE` lines for T3 on every machine (optional).
   - `api-token`: created by `make secrets`.
4. `make build`, then `make install-unit` and `sudo systemctl start tender`. `make check` probes `/healthz`.

## Use

```sh
docker compose exec tender tender new dev          # about 40 seconds; prints a pairing link
docker compose exec tender tender ls
docker compose exec tender tender sleep dev        # or let the watchdog decide
docker compose exec tender tender keep-awake dev --hours 2
docker compose exec tender tender add-project dev my-repo
docker compose exec tender tender wakes dev        # what woke it, and why
docker compose exec tender tender signin dev antigravity   # then --code <code from Google>
```

Paste the pairing link in T3 Code: **Settings → Connections → Add environment**. The CLI works from any computer that reaches the API with `TENDER_API` and `TENDER_TOKEN`.

**Web panel.** `tender panel` prints a link to the panel, which does everything the CLI does on a desktop or a phone: state, wakes and their cost, paired apps, pairing QR codes, and every action. It is at `https://panel.<TENDER_HTTPS_DOMAIN>/panel` (or `http://<host>:<api-port>/panel`) and asks for the API token, which stays in that browser.

**Costs.** `tender ls --costs` shows what each machine spent today and this month, the total for every tender machine (deleted ones too) and the plan's remaining hours, all from boat's own meter. `tender wakes <machine> --costs` prices each wake. `tender budget <machine> <dollars>` and `TENDER_DAILY_BUDGET` set daily budgets: past one, keep-awake holds are dropped so idle machines sleep; a working agent is never stopped.

The MCP server is at `http://<host>:<api-port>/mcp` with the API token as bearer: `list_machines`, `create_machine`, `wake_machine`, `sleep_machine`, `keep_awake`, `resize_machine`, `pair_machine`, `machine_wakes`, `machine_costs`, `set_machine_budget`, `list_hub_projects`, `add_project`, `antigravity_sign_in`, `delete_machine`.

## Updating T3

`vendor/t3code` pins a T3 Code release; machines install exactly that version. A daily workflow moves it to the latest nightly on the `t3-sync` branch and keeps one pull request open for it, updated in place until merged. Deploying is manual: merge, then `make deploy`.

## Development

```sh
pnpm install
pnpm typecheck && pnpm test
node scripts/gen-rpc.mjs      # after moving vendor/t3code
pnpm build                    # dist/daemon.mjs, dist/cli.mjs, dist/watchdog.mjs
```

## Credits

The sleep-aware proxy, the RPC policies, the watchdog and the provisioning script are ported from [t3boat](https://github.com/paukraft/t3boat) by Pau Kraft (MIT). Its protocol notes made this possible.

## License

MIT
