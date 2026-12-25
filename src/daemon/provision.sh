#!/usr/bin/env bash
# Runs on a boat sandbox as `user`, sent over boat's command API. Idempotent: it creates a machine,
# re-applies settings on wake, and upgrades T3. Adapted from t3boat's provision.sh (MIT, Pau Kraft).
#
# Inputs are environment variables set by tender; WATCHDOG_B64 carries the watchdog bundle.
#   T3_VERSION      release to run, or "-" to leave T3 as it is (live script update)
#   MACHINE_NAME    shown to other devices (T3 Connect, linked environments)
#   SANDBOX_ID      the sandbox's own id, for the watchdog's `boat stop`
#   STOP_PROVIDER   boat or instabox: how the watchdog asks for sleep
#   WATCHDOG_SECRET bearer the daemon uses on the watchdog
#   SLEEP_AFTER     idle seconds before the watchdog drains
#   MINT_UPSTREAM   1 to issue the proxy's long-lived T3 session (first provision only)
#   CCS_URL CCS_TOKEN               ccs-remote for Claude and Codex (empty skips both)
#   NETBIRD_URL NETBIRD_KEY         NetBird management and setup key (empty skips NetBird)
#   MACHINE_ENV     extra KEY=VALUE lines for T3's environment (secret-safe: written 0600)
#   ENABLE_COPILOT  1 to add Copilot (ACP registry) as a provider; it reads COPILOT_GITHUB_TOKEN
#   ANTIGRAVITY_TOKEN_B64  a kept Antigravity sign-in, written when the machine has none
#   OPENCODE_AUTH_B64      the hub OpenCode login, written when the machine has none
#   MACHINE_CONFIG_B64     optional gzip tar of a host directory; empty skips the copy.
#                          Left unexported: a value over 128 KiB cannot go in the environment.
#   MACHINE_CONFIG_HASH    hash of that tar; an unchanged hash skips unpack and install.sh
# Prints one JSON line last: {"environmentId", "t3Version", "upstreamToken"?}.
set -euo pipefail

# Images ship older agent CLIs, and instabox ships no Antigravity. Keep the user-local
# copies first so T3 and login shells do not pick the image's.
export PATH="$HOME/.opencode/bin:$HOME/.local/bin:$PATH"
t3="$HOME/.local/bin/t3"
dir="$HOME/.tender"
units="$HOME/.config/systemd/user"
dropin="$units/t3code.service.d"
mkdir -p "$dir" "$units" "$dropin" "$HOME/.t3/userdata" "$HOME/.codex" "$HOME/.local/bin" "$HOME/.opencode/bin"
chmod 700 "$dir"
live=0
[ "${T3_VERSION:--}" != - ] || live=1
restart_t3=0

# First x.y.z in a CLI --version line.
cli_semver() { printf '%s\n' "${1:-}" | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1 || true; }
cli_current() {
  [ -x "$1" ] || return 0
  cli_semver "$("$1" --version 2>/dev/null || true)"
}
# Missing binary always needs an install. A known latest upgrades; an unknown latest keeps a working copy.
needs_cli() {
  local current
  current="$(cli_current "$1")"
  [ -n "$current" ] || return 0
  [ -n "${2:-}" ] || return 1
  [ "$current" != "$2" ]
}
json_field() {
  node -e '
    let s = "";
    process.stdin.on("data", (d) => { s += d; });
    process.stdin.on("end", () => {
      try {
        const j = JSON.parse(s);
        const key = process.argv[1];
        let v = j[key];
        if (key === "tag_name") v = String(v || "").replace(/^rust-v/, "");
        process.stdout.write(v == null ? "" : String(v));
      } catch {
        process.stdout.write("");
      }
    });
  ' "$1"
}
latest_text() { curl -fsSL --max-time 15 "$1" 2>/dev/null || true; }
# Ignore a latest value that is not a version, so a failed lookup keeps a working install.
cli_latest() {
  local version
  version="$(cli_semver "${1:-}")"
  printf '%s\n' "$version"
}
agy_platform() {
  local arch
  case "$(uname -m)" in
    x86_64 | amd64) arch=amd64 ;;
    arm64 | aarch64) arch=arm64 ;;
    *)
      echo "Antigravity does not support $(uname -m)" >&2
      exit 1
      ;;
  esac
  if [ -f /lib/libc.musl-x86_64.so.1 ] || [ -f /lib/libc.musl-aarch64.so.1 ] || ldd /bin/ls 2>&1 | grep -q musl; then
    printf 'linux_%s_musl\n' "$arch"
  else
    printf 'linux_%s\n' "$arch"
  fi
}
install_logged() {
  local label="$1" log="$2"
  shift 2
  if ! "$@" >"$dir/$log" 2>&1; then
    echo "$label install failed" >&2
    tail -n 40 "$dir/$log" >&2
    exit 1
  fi
  restart_t3=1
}
require_cli() {
  local label="$1" bin="$2" latest="$3" current
  current="$(cli_current "$bin")"
  if [ -z "$current" ]; then
    echo "$label is not installed at $bin" >&2
    exit 1
  fi
  if [ -n "$latest" ] && [ "$current" != "$latest" ]; then
    echo "$label is $current, latest is $latest" >&2
    exit 1
  fi
}

newest_version() { printf '%s\n' "$@" | sort -V | tail -n 1; }
# The T3 to run, always a nightly: tender's pin ($1), or what the service unit ($2) runs when that is
# ahead of it. The user can update T3 from the app past the pin, and T3 refuses an older build on a
# newer database. Prints "nightly", for the newest one, when a stable release is what is ahead.
t3_target() {
  local pin="$1" unit="$2" current=""
  # A new machine has no service yet.
  if [ -f "$unit" ]; then
    current="$(sed -n 's#^ExecStart=.*/runtime/versions/\([^/]*\)/.*#\1#p' "$unit" | tail -n 1)"
  fi
  case "$current" in
    "") echo "$pin" ;;
    *-nightly.*) newest_version "$pin" "$current" ;;
    *) if [ "$(newest_version "${pin%%-*}" "${current%%-*}")" = "${current%%-*}" ]; then echo nightly; else echo "$pin"; fi ;;
  esac
}

# 1. T3, pinned. Restarted only when something it runs on changed: a restart drops every client.
if [ "$live" = 0 ]; then
  target="$(t3_target "$T3_VERSION" "$units/t3code.service")"
  if [ "$("$t3" --version 2>/dev/null || true)" != "t3 v$target" ]; then
    # With no version given, the installer takes the channel's newest; its own default is stable.
    if ! curl -fsSL https://t3.codes/install.sh | T3CODE_CHANNEL=nightly T3CODE_VERSION="${target#nightly}" sh >"$dir/install.log" 2>&1; then
      echo "T3 install failed" >&2
      tail -n 40 "$dir/install.log" >&2
      exit 1
    fi
    restart_t3=1
  fi
fi

# Agent CLIs, latest from each vendor. T3 is restarted when a binary changes.
claude_bin="$HOME/.local/bin/claude"
claude_latest="$(cli_latest "$(latest_text https://downloads.claude.ai/claude-code-releases/latest)")"
if needs_cli "$claude_bin" "$claude_latest"; then
  install_logged "Claude Code" claude-install.log bash -c 'curl -fsSL https://claude.ai/install.sh | bash -s -- latest'
fi
require_cli "Claude Code" "$claude_bin" "$claude_latest"

codex_bin="$HOME/.local/bin/codex"
codex_latest="$(cli_latest "$(latest_text https://releases.openai.com/codex/channels/latest | json_field tag_name)")"
if needs_cli "$codex_bin" "$codex_latest"; then
  install_logged "Codex" codex-install.log bash -c 'curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=true sh'
fi
require_cli "Codex" "$codex_bin" "$codex_latest"

# OpenCode 2: T3 Code's current adapter. Images still put 1.x on PATH, so 2.x lives in ~/.opencode/bin.
opencode_bin="$HOME/.opencode/bin/opencode"
opencode_latest="$(cli_latest "$(latest_text https://opencode.ai/update/api/latest/cli/npm | json_field version)")"
opencode_current="$(cli_current "$opencode_bin")"
case "$opencode_current" in
  2.*) ;;
  *) opencode_current="" ;;
esac
if [ -z "$opencode_current" ] || { [ -n "$opencode_latest" ] && [ "$opencode_current" != "$opencode_latest" ]; }; then
  install_logged "OpenCode 2" opencode-install.log bash -c 'curl -fsSL https://opencode.ai/v2/install | bash -s -- --no-modify-path'
fi
require_cli "OpenCode 2" "$opencode_bin" "$opencode_latest"
case "$(cli_current "$opencode_bin")" in
  2.*) ;;
  *)
    echo "OpenCode 2 is not installed at $opencode_bin" >&2
    exit 1
    ;;
esac
# Login shells and a T3 service that missed the drop-in still find 1.x in /usr/local/bin.
ln -sfn "$opencode_bin" "$HOME/.local/bin/opencode"

agy_bin="$HOME/.local/bin/agy"
agy_latest="$(cli_latest "$(latest_text "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/$(agy_platform).json" | json_field version)")"
if [ ! -x "$agy_bin" ]; then
  install_logged "Antigravity" agy-install.log bash -c 'curl -fsSL https://antigravity.google/cli/install.sh | bash'
elif needs_cli "$agy_bin" "$agy_latest"; then
  if "$agy_bin" update >"$dir/agy-install.log" 2>&1; then
    restart_t3=1
  else
    rm -f "$agy_bin"
    install_logged "Antigravity" agy-install.log bash -c 'curl -fsSL https://antigravity.google/cli/install.sh | bash'
  fi
fi
require_cli "Antigravity" "$agy_bin" "$agy_latest"

# Bun: images ship an older one that newer lockfiles and patches break on. Linked ahead of the image's
# own; T3 needs no restart for it, and a machine without it still works, so a failure only warns.
bun_bin="$HOME/.bun/bin/bun"
bun_latest="$(cli_latest "$(latest_text https://registry.npmjs.org/bun/latest | json_field version)")"
if [ -n "$bun_latest" ] && needs_cli "$bun_bin" "$bun_latest"; then
  # SHELL=sh: the installer edits no shell profile.
  curl -fsSL --max-time 30 https://bun.sh/install 2>/dev/null | SHELL=/bin/sh BUN_INSTALL="$HOME/.bun" timeout 180 bash -s "bun-v$bun_latest" >"$dir/bun-install.log" 2>&1 \
    || echo "Bun $bun_latest was not installed; see $dir/bun-install.log" >&2
fi
if [ -x "$bun_bin" ]; then
  ln -sfn "$bun_bin" "$HOME/.local/bin/bun"
  ln -sfn "$bun_bin" "$HOME/.local/bin/bunx"
fi

# Who agents commit as, unless the machine already says.
[ -z "${GIT_NAME:-}" ] || git config --global user.name >/dev/null || git config --global user.name "$GIT_NAME"
[ -z "${GIT_EMAIL:-}" ] || git config --global user.email >/dev/null || git config --global user.email "$GIT_EMAIL"

# 2. Settings T3 reads at start: thread groups (a beta, off by default) on, for the agents' group tool.
# tender turns it on without a restart on machines already running (hub.ts).
settings="$HOME/.t3/userdata/settings.json"
before="$(cat "$settings" 2>/dev/null || true)"
COPILOT="${ENABLE_COPILOT:-0}" OPENCODE="$([ -n "${CCS_URL:-}" ] && echo 1 || echo 0)" OPENCODE_BIN="$opencode_bin" node -e '
  const fs = require("fs"), f = process.argv[1];
  const s = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : {};
  s.threadGroupsEnabled = true;
  // Providers beyond Claude and Codex, added once: a choice made later in T3 stays.
  const instances = (s.providerInstances ??= {});
  const add = (id, value) => { if (!instances[id]) instances[id] = value; };
  if (process.env.OPENCODE === "1") {
    const current = instances.opencode ?? { driver: "opencode", enabled: true };
    instances.opencode = { ...current, driver: "opencode", enabled: current.enabled !== false,
      config: { ...(current.config ?? {}), binaryPath: process.env.OPENCODE_BIN } };
  }
  add("antigravity", { driver: "antigravity", displayName: "Antigravity", enabled: true });
  if (process.env.COPILOT === "1") add("acpRegistry_github_copilot", {
    driver: "acpRegistry", displayName: "Copilot", enabled: true,
    config: { agentId: "github-copilot-cli", distribution: "auto",
      registryIconUrl: "https://cdn.agentclientprotocol.com/registry/v1/latest/github-copilot-cli.svg" },
  });
  fs.writeFileSync(f, JSON.stringify(s, null, 2));
' "$settings"
[ "$before" = "$(cat "$settings")" ] || restart_t3=1

machine_info="PRETTY_HOSTNAME=$MACHINE_NAME"
if [ "$(cat /etc/machine-info 2>/dev/null || true)" != "$machine_info" ]; then
  echo "$machine_info" | sudo tee /etc/machine-info >/dev/null
  restart_t3=1
fi

# 3. Provider credentials: ccs-remote for Claude and Codex, in T3's own service environment so
# agents inherit them; nothing in shell profiles. Written only when changed.
env_file="$dir/t3.env"
{
  if [ -n "${CCS_URL:-}" ] && [ -n "${CCS_TOKEN:-}" ]; then
    printf 'ANTHROPIC_BASE_URL=%s\n' "$CCS_URL"
    printf 'ANTHROPIC_AUTH_TOKEN=%s\n' "$CCS_TOKEN"
    printf 'CCS_REMOTE_API_KEY=%s\n' "$CCS_TOKEN"
    # OpenCode merges this file over boat's own config: Claude and GPT models through ccs-remote.
    printf 'OPENCODE_CONFIG=%s\n' "$dir/opencode.json"
  fi
  [ -z "${MACHINE_ENV:-}" ] || printf '%s\n' "$MACHINE_ENV"
} >"$env_file.next"
chmod 600 "$env_file.next"
if ! cmp -s "$env_file.next" "$env_file"; then
  mv -f "$env_file.next" "$env_file"
  restart_t3=1
else
  rm -f "$env_file.next"
fi
if [ -n "${CCS_URL:-}" ]; then
  cat >"$dir/opencode.json" <<JSON
{
  "\$schema": "https://opencode.ai/config.json",
  "provider": {
    "anthropic": { "options": { "baseURL": "$CCS_URL/v1", "apiKey": "{env:CCS_REMOTE_API_KEY}" } },
    "openai": { "options": { "baseURL": "$CCS_URL/v1", "apiKey": "{env:CCS_REMOTE_API_KEY}" } }
  },
  "mcp": {
    "computer": { "type": "local", "command": ["true"], "enabled": false }
  }
}
JSON
fi
# OpenCode models on the hub come from this login. Written only when the machine has none.
oc_auth="$HOME/.local/share/opencode/auth.json"
if [ -n "${OPENCODE_AUTH_B64:-}" ] && [ ! -s "$oc_auth" ]; then
  mkdir -p "$(dirname "$oc_auth")"
  (umask 077 && printf '%s' "$OPENCODE_AUTH_B64" | base64 -d >"$oc_auth")
  restart_t3=1
fi
# Antigravity: the sign-in kept from another machine, so one Google sign-in serves them all. A
# machine's own sign-in is never replaced. T3 Code reads the instance profile, not the CLI file.
write_kept_token() {
  local dest="$1"
  [ -n "${ANTIGRAVITY_TOKEN_B64:-}" ] || return 0
  mkdir -p "$(dirname "$dest")"
  local kept
  kept="$(mktemp)"
  (umask 077 && printf '%s' "$ANTIGRAVITY_TOKEN_B64" | base64 -d >"$kept")
  if [ -s "$dest" ]; then
    local dest_exp kept_exp
    dest_exp="$(node -e 'try{process.stdout.write(String(Date.parse(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).token.expiry)||0))}catch{process.stdout.write("0")}' "$dest")"
    kept_exp="$(node -e 'try{process.stdout.write(String(Date.parse(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).token.expiry)||0))}catch{process.stdout.write("0")}' "$kept")"
    if [ "$kept_exp" -le "$dest_exp" ]; then
      rm -f "$kept"
      return 0
    fi
  fi
  (umask 077 && cat "$kept" >"$dest")
  rm -f "$kept"
  restart_t3=1
}
ag_cli_token="$HOME/.gemini/antigravity-cli/antigravity-oauth-token"
ag_profile="$(printf '%s' antigravity | sha256sum | awk '{print $1}')"
ag_t3_dir="$HOME/.t3/userdata/providers/antigravity/$ag_profile/antigravity-acp"
ag_t3_token="$ag_t3_dir/antigravity-oauth-token"
mkdir -p "$ag_t3_dir"
if [ ! -s "$ag_t3_dir/settings.json" ]; then
  (umask 077 && printf '%s\n' '{"auth":{"type":"oauth-personal"}}' >"$ag_t3_dir/settings.json")
  restart_t3=1
fi
write_kept_token "$ag_cli_token"
write_kept_token "$ag_t3_token"
# The kept access token expires. `agy usage` refreshes the CLI file; T3 reads the profile copy.
if [ -x "$agy_bin" ] && [ -s "$ag_cli_token" ]; then
  timeout 30 "$agy_bin" usage --json >/dev/null 2>&1 || true
fi
if [ -s "$ag_cli_token" ] || [ -s "$ag_t3_token" ]; then
  AG_CLI="$ag_cli_token" AG_T3="$ag_t3_token" node -e '
    const fs = require("fs");
    const cli = process.env.AG_CLI, t3 = process.env.AG_T3;
    const expiry = (p) => {
      try { return Date.parse(JSON.parse(fs.readFileSync(p, "utf8")).token.expiry) || 0; }
      catch { return 0; }
    };
    const src = expiry(cli) >= expiry(t3) ? cli : t3;
    if (!fs.existsSync(src)) process.exit(0);
    for (const dest of [cli, t3]) {
      fs.mkdirSync(require("path").dirname(dest), { recursive: true });
      if (dest !== src) fs.copyFileSync(src, dest);
      fs.chmodSync(dest, 0o600);
    }
  '
  # No T3 restart: it reads the token each time it starts agy, and a restart drops every client.
fi
dropin_body="[Service]
Environment=PATH=$HOME/.opencode/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
# instabox public ports reach the service directly, so it must listen on every interface. boat's
# relay binds the sandbox's own address and needs T3 on loopback only.
if [ "${STOP_PROVIDER:-boat}" = "instabox" ]; then
  dropin_body="$dropin_body
Environment=T3CODE_HOST=0.0.0.0"
fi
dropin_body="$dropin_body
EnvironmentFile=-$env_file"
if [ "$(cat "$dropin/tender.conf" 2>/dev/null || true)" != "$dropin_body" ]; then
  printf '%s\n' "$dropin_body" >"$dropin/tender.conf"
  restart_t3=1
fi
# 4. T3 as a user service that survives resumes. boat leaves linger on; instabox machines may not.
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
if command -v loginctl >/dev/null 2>&1 && [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null || true)" != "yes" ]; then
  sudo loginctl enable-linger "$(id -un)" >/dev/null 2>&1 || true
fi
if [ "$live" = 0 ]; then
  "$t3" service install >/dev/null
  systemctl --user daemon-reload
  systemctl --user is-active --quiet t3code.service || restart_t3=1
  [ "$restart_t3" = 0 ] || systemctl --user restart t3code.service
fi
ready=0
for _ in $(seq 1 120); do
  if curl -sf -o /dev/null http://127.0.0.1:3773/.well-known/t3/environment; then ready=1; break; fi
  sleep 0.5
done
if [ "$ready" != 1 ]; then
  echo "T3 server did not start" >&2
  tail -n 40 "$HOME/.t3/userdata/logs/boot-service.log" >&2 || true
  exit 1
fi

# 5. NetBird: an ephemeral peer, re-registered after every boot because NetBird removes ephemeral
# peers that stay offline (asleep) for 10 minutes.
if [ -n "${NETBIRD_URL:-}" ] && [ -n "${NETBIRD_KEY:-}" ]; then
  if ! command -v netbird >/dev/null; then
    curl -fsSL https://pkgs.netbird.io/install.sh | sudo sh >"$dir/netbird-install.log" 2>&1 || {
      echo "NetBird install failed" >&2
      tail -n 20 "$dir/netbird-install.log" >&2
      exit 1
    }
  fi
  sudo install -d -m 700 /etc/tender
  printf '%s' "$NETBIRD_KEY" | sudo tee /etc/tender/netbird-setup-key >/dev/null
  sudo chmod 600 /etc/tender/netbird-setup-key
  nb_host="tender-$(printf '%s' "$MACHINE_NAME" | tr -c 'a-zA-Z0-9-' '-' | cut -c1-40)"
  sudo tee /etc/systemd/system/tender-netbird.service >/dev/null <<UNIT
[Unit]
Description=tender: join NetBird after boot
After=netbird.service network-online.target
Wants=netbird.service network-online.target

[Service]
Type=oneshot
ExecStart=/usr/bin/netbird up --management-url $NETBIRD_URL --setup-key-file /etc/tender/netbird-setup-key --hostname $nb_host
Restart=on-failure
RestartSec=10

[Install]
WantedBy=multi-user.target
UNIT
  # Self-heal: NetBird can get stuck with its management sync stream dropping every second or two
  # and the tunnel never up, which a restart does not fix and a fresh peer identity does. Every
  # minute the timer probes ccs-remote through the tunnel and, after 3 failed minutes with NetBird
  # showing that fault, re-registers the machine (at most every 15 minutes). Logs: journalctl -t tender-netbird-heal.
  if [ -n "${CCS_URL:-}" ]; then
    printf '%s/\n' "$CCS_URL" | sudo tee /etc/tender/netbird-probe-url >/dev/null
  else
    sudo rm -f /etc/tender/netbird-probe-url
  fi
  sudo tee /usr/local/bin/tender-netbird-heal >/dev/null <<'HEAL'
#!/usr/bin/env bash
set -u
# Paths are overridable for tests only.
probe_file="${HEAL_PROBE_FILE:-/etc/tender/netbird-probe-url}"
run_dir="${HEAL_RUN_DIR:-/run/tender-netbird-heal}"
last_file="${HEAL_LAST_FILE:-/var/lib/tender-netbird-heal.last}"
nb_log="${HEAL_NETBIRD_LOG:-/var/log/netbird/client.log}"
nb_dirs="${HEAL_NETBIRD_DIRS:-/var/lib/netbird /etc/netbird}"
log() { logger -t tender-netbird-heal "$*"; }
url="$(cat "$probe_file" 2>/dev/null)"
[ -n "$url" ] || exit 0
mkdir -p "$run_dir"
fails_file="$run_dir/fails"
reach() {
  for _ in 1 2; do
    curl -s -o /dev/null --max-time 5 "$url" && return 0
    sleep 2
  done
  return 1
}
if reach; then
  rm -f "$fails_file"
  exit 0
fi
fails=$(($(cat "$fails_file" 2>/dev/null || echo 0) + 1))
echo "$fails" >"$fails_file"
[ "$fails" -ge 3 ] || exit 0
drops=$(tail -n 300 "$nb_log" 2>/dev/null | grep -c "Sync stream is unhealthy\|disconnected from the Management")
if [ "$drops" -lt 10 ] && netbird status 2>/dev/null | grep -q '^Management: Connected'; then
  log "ccs-remote unreachable for $fails minutes but NetBird looks healthy ($drops management drops); not re-registering"
  exit 0
fi
now=$(date +%s)
last=$(cat "$last_file" 2>/dev/null || echo 0)
if [ $((now - last)) -lt 900 ]; then
  log "tunnel still stuck; re-registered $(((now - last) / 60)) minutes ago, waiting"
  exit 0
fi
echo "$now" >"$last_file"
log "tunnel stuck ($fails failed minutes, $drops management drops): re-registering with a fresh NetBird identity"
netbird down >/dev/null 2>&1
systemctl stop netbird
for d in $nb_dirs; do rm -f "$d"/*.json; done
systemctl start netbird
sleep 3
systemctl restart tender-netbird.service
rm -f "$fails_file"
HEAL
  sudo chmod 755 /usr/local/bin/tender-netbird-heal
  sudo tee /etc/systemd/system/tender-netbird-heal.service >/dev/null <<'UNIT'
[Unit]
Description=tender: re-register NetBird when its tunnel is stuck

[Service]
Type=oneshot
ExecStart=/usr/local/bin/tender-netbird-heal
UNIT
  sudo tee /etc/systemd/system/tender-netbird-heal.timer >/dev/null <<'UNIT'
[Unit]
Description=tender: check the NetBird tunnel every minute

[Timer]
OnBootSec=3min
OnUnitActiveSec=1min
AccuracySec=10s

[Install]
WantedBy=timers.target
UNIT
  sudo systemctl daemon-reload
  sudo systemctl enable tender-netbird.service >/dev/null 2>&1
  sudo systemctl enable --now tender-netbird-heal.timer >/dev/null 2>&1
  netbird status 2>/dev/null | grep -q '^Management: Connected' || sudo systemctl restart tender-netbird.service || true
else
  sudo systemctl disable --now tender-netbird-heal.timer >/dev/null 2>&1 || true
fi

# 6. Watchdog: its own read-only T3 token, kept across upgrades.
config="$dir/watchdog.json"
watchdog_token="$(node -e 'try{process.stdout.write(require(process.argv[1]).t3Token||"")}catch{}' "$config")"
if [ -z "$watchdog_token" ]; then
  watchdog_token="$("$t3" auth session issue --token-only --ttl 3650d --label tender-watchdog --scope orchestration:read --scope access:read --scope terminal:read)"
fi
SECRET="$WATCHDOG_SECRET" TOKEN="$watchdog_token" SLEEP="$SLEEP_AFTER" SANDBOX="$SANDBOX_ID" CODEX="${CCS_URL:-}" \
  PROVIDER="${STOP_PROVIDER:-boat}" node -e '
  const e = process.env;
  require("fs").writeFileSync(process.argv[1], JSON.stringify({
    secret: e.SECRET, t3Token: e.TOKEN, sleepAfterSecs: Number(e.SLEEP), sandbox: e.SANDBOX,
    provider: e.PROVIDER || "boat", codexBaseUrl: e.CODEX || null
  }, null, 2), { mode: 0o600 });
' "$config"
printf '%s' "$WATCHDOG_B64" | base64 -d >"$dir/watchdog.mjs.next"
chmod 600 "$dir/watchdog.mjs.next"
restart_watchdog=0
cmp -s "$dir/watchdog.mjs.next" "$dir/watchdog.mjs" || restart_watchdog=1
mv -f "$dir/watchdog.mjs.next" "$dir/watchdog.mjs"
# Codex's ccs-remote provider, in marked blocks beside boat's own (the watchdog keeps it there).
node --no-warnings "$dir/watchdog.mjs" --apply-codex
unit_body='[Unit]
Description=tender watchdog: stops this sandbox when idle
After=t3code.service

[Service]
ExecStart=/bin/bash -lc '"'"'exec node --no-warnings %h/.tender/watchdog.mjs'"'"'
Restart=always
RestartSec=5
StandardOutput=append:%h/.tender/watchdog.log
StandardError=append:%h/.tender/watchdog.log

[Install]
WantedBy=default.target'
if [ "$(cat "$units/tender-watchdog.service" 2>/dev/null || true)" != "$unit_body" ]; then
  printf '%s\n' "$unit_body" >"$units/tender-watchdog.service"
  restart_watchdog=1
fi
systemctl --user daemon-reload
systemctl --user enable tender-watchdog.service >/dev/null 2>&1
systemctl --user is-active --quiet tender-watchdog.service || restart_watchdog=1
[ "$restart_watchdog" = 0 ] || systemctl --user restart tender-watchdog.service

# Optional host directory: unpack, run install.sh when present, skip when the hash matches.
if [ -n "${MACHINE_CONFIG_B64:-}" ]; then
  stored="$(cat "$dir/machine-config.hash" 2>/dev/null || true)"
  if [ "$stored" != "${MACHINE_CONFIG_HASH:-}" ]; then
    tmp="$(mktemp -d)"
    printf '%s' "$MACHINE_CONFIG_B64" | base64 -d | tar -xzf - -C "$tmp"
    rm -rf "$dir/machine-config"
    mv "$tmp" "$dir/machine-config"
    if [ -f "$dir/machine-config/install.sh" ]; then
      bash "$dir/machine-config/install.sh"
    fi
    printf '%s\n' "${MACHINE_CONFIG_HASH:-}" >"$dir/machine-config.hash"
  fi
fi

upstream_token=""
if [ "${MINT_UPSTREAM:-0}" = 1 ]; then
  upstream_token="$("$t3" auth session issue --token-only --ttl 3650d --label tender-proxy)"
fi
environment_id="$(curl -sf http://127.0.0.1:3773/.well-known/t3/environment | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).environmentId))')"
ENV_ID="$environment_id" TOK="$upstream_token" VER="$("$t3" --version | sed 's/^t3 v//')" node -e '
  const o = { environmentId: process.env.ENV_ID, t3Version: process.env.VER };
  if (process.env.TOK) o.upstreamToken = process.env.TOK;
  console.log(JSON.stringify(o));
'
