// tender CLI: a thin client of the daemon's API. Works inside the container
// (`docker compose exec tender tender ls`) and from any machine that reaches the API.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

type Json = any;

const HELP = `tender: sleep-aware T3 Code machines on boat.dev or instabox.sh

Usage: tender <command> [args]

  acquire [--project P] [--size S] [--provider boat|instabox]
                                  The machine to send work to: picks one with room or creates one
  ls [--costs]                    List machines; --costs adds today's and this month's spend
  new <name> [--size default] [--provider boat|instabox]
                                  Create a machine (about a minute) and print its pairing link
  pair <machine>                  Print a one-time pairing link (15 minutes)
  wake <machine>                  Wake a sleeping machine
  sleep <machine> [--force]       Sleep now (refused while an agent works, unless --force)
  keep-awake <machine> [--hours N | --off]
                                  Keep a machine awake (no --hours: until it stops)
  resize <machine> <size>         small, default, large or xlarge
  wakes <machine> [--costs]       What woke a machine, most recent first; --costs adds each wake's cost
  budget <machine> <dollars|off>  Daily budget: past it, keep-awake holds are dropped
  provider [boat|instabox] [on|off] [--force] [--overage]
                                  Turn a provider off: nothing creates or wakes its machines, and the
                                  awake ones sleep (--force: also those with an agent at work).
                                  on --overage: past its plan too, billed extra until the plan renews
  clients <machine>               Paired T3 Code clients
  revoke <machine> <client>       Revoke a paired client by the id 'clients' shows
  add-project <machine> <project> Copy a project (and its .env files) from the hub T3
  projects                        Projects on the hub T3 that add-project can copy
  signin <machine> antigravity [--code CODE]
                                  Sign Antigravity in with your Google account (link, then code);
                                  new machines get the same sign-in
  signin --forget antigravity     New machines stop getting the kept Antigravity sign-in
  link <machine>                  Link a running machine again into the hub and peer T3 servers
  reprovision <machine>           Re-apply provisioning on a running machine
  rm <machine> --yes [--force | --discard]
                                  Delete a machine and its sandbox. Refused while an agent works or it
                                  has unpushed work; --force saves a copy of that work first,
                                  --discard deletes without checking
  status                          Daemon health
  panel                           Print the web panel's addresses

Environment: TENDER_API (default http://127.0.0.1:47790), TENDER_TOKEN or TENDER_TOKEN_FILE.`;

function token(): string {
  if (process.env.TENDER_TOKEN) return process.env.TENDER_TOKEN.trim();
  const candidates = [process.env.TENDER_TOKEN_FILE, "/run/secrets/tender/api-token", join(homedir(), ".config/tender/token")].filter(Boolean) as string[];
  for (const file of candidates) if (existsSync(file)) return readFileSync(file, "utf8").trim();
  throw new Error("no API token: set TENDER_TOKEN or TENDER_TOKEN_FILE");
}

const api = (process.env.TENDER_API || `http://127.0.0.1:${process.env.TENDER_API_PORT || 47790}`).replace(/\/+$/, "");

async function call(method: string, path: string, body?: unknown, auth = true): Promise<Json> {
  const res = await fetch(`${api}${path}`, {
    method,
    headers: { ...(auth ? { authorization: `Bearer ${token()}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15 * 60_000),
  });
  const text = await res.text();
  let json: Json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { message: text };
  }
  if (!res.ok) throw new Error(json.message ?? json.error ?? `HTTP ${res.status}`);
  return json;
}

const ago = (iso: string | null) => {
  if (!iso) return "-";
  const secs = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (secs < 90) return `${secs}s ago`;
  if (secs < 5400) return `${Math.round(secs / 60)}m ago`;
  if (secs < 129600) return `${Math.round(secs / 3600)}h ago`;
  return `${Math.round(secs / 86400)}d ago`;
};

function table(rows: string[][]) {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  for (const r of rows) console.log(r.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd());
}

function printPairing(p: Json) {
  console.log(`Pairing URL (one use, until ${p.expiresAt}):\n  ${p.pairingUrl}`);
  console.log(`App link:\n  ${p.appLink}`);
  if (p.httpsPairingUrl) console.log(`HTTPS (app.t3.codes and other https pages):\n  ${p.httpsPairingUrl}`);
  console.log("Paste the URL in T3 Code: Settings → Connections → Add environment.");
}

/** Dollars with cents; a fraction of a cent shows as <$0.01. */
function money(spend: Json): string {
  if (!spend || spend.dollars === null || spend.dollars === undefined) return "-";
  if (spend.dollars > 0 && spend.dollars < 0.01) return "<$0.01";
  return `$${spend.dollars.toFixed(2)}`;
}

function duration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  return `${(seconds / 3600).toFixed(1)}h`;
}

function costSummary(r: Json): string {
  const lines = [`All tender machines (deleted ones too): today ${money(r.total.today)}, ${r.month} ${money(r.total.month)}.`];
  if (r.budget.daily) lines.push(`Daily budget $${r.budget.daily}${r.budget.overBudget ? ": over it, keep-awake holds are dropped" : ""}.`);
  for (const a of r.accounts ?? [r.account]) {
    const prefix = a.provider ? `${a.provider}: ` : "";
    if (a.trialHoursRemaining !== null) lines.push(`${prefix}free trial: ${a.trialHoursRemaining} compute hours left.`);
    else if (a.includedHoursRemaining !== null) {
      lines.push(`${prefix}plan ${a.plan ?? "?"}: ${a.includedHoursRemaining.toFixed(1)} of ${a.includedHours} included machine hours left until ${String(a.periodEnd).slice(0, 10)}.`);
    }
    if (a.monthSpendDollars !== null && a.monthSpendDollars !== undefined) {
      const left =
        a.creditRemainingDollars !== null && a.creditRemainingDollars !== undefined
          ? `; $${a.creditRemainingDollars.toFixed(2)} allowance left`
          : "";
      lines.push(`${prefix}spent this month: $${a.monthSpendDollars.toFixed(2)}${left}.`);
    }
    if (a.walletDollars) lines.push(`${prefix}wallet/credits: $${a.walletDollars.toFixed(2)}.`);
  }
  return lines.join("\n");
}

function describeWatchdog(w: Json): string {
  if (!w) return "";
  if (w.phase !== "active") return w.phase;
  if (w.workingThreads + w.workingSubagents > 0) return `working (${w.workingThreads + w.workingSubagents})`;
  if (w.keepAwakeForever) return "kept awake";
  if (w.keepAwakeSecs > 0) return `kept awake ${Math.ceil(w.keepAwakeSecs / 60)}m`;
  return `idle ${w.idleSecs}s/${w.sleepAfterSecs}s`;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      size: { type: "string" },
      provider: { type: "string" },
      force: { type: "boolean" },
      discard: { type: "boolean" },
      overage: { type: "boolean" },
      hours: { type: "string" },
      off: { type: "boolean" },
      yes: { type: "boolean" },
      json: { type: "boolean" },
      code: { type: "string" },
      forget: { type: "boolean" },
      costs: { type: "boolean" },
      project: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, a, b] = positionals;
  const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
  if (!command || values.help || command === "help") return console.log(HELP);
  const need = (v: string | undefined, what: string) => {
    if (!v) throw new Error(`missing ${what}; see tender --help`);
    return v;
  };
  const m = (v: string | undefined) => encodeURIComponent(need(v, "machine"));

  switch (command) {
    case "ls": {
      const { machines } = await call("GET", "/machines");
      if (values.costs) {
        const report = await call("GET", "/costs");
        if (values.json) return print({ machines, costs: report });
        const spend = (name: string) => report.machines.find((c: Json) => c.name === name);
        if (machines.length) {
          table([
            ["NAME", "PROVIDER", "STATE", "SIZE", "TODAY", "MONTH", "BUDGET/DAY"],
            ...machines.map((x: Json) => {
              const c = spend(x.name);
              return [x.name, x.provider, x.state, x.size, money(c?.today), money(c?.month), x.dailyBudget ? `$${x.dailyBudget}${c?.overBudget ? " (over)" : ""}` : "-"];
            }),
          ]);
        }
        return console.log(costSummary(report));
      }
      if (values.json) return print(machines);
      if (machines.length === 0) return console.log("No machines. Create one with: tender new <name>");
      table([
        ["NAME", "PROVIDER", "STATE", "SIZE", "ACTIVITY", "PROXY", "LAST WAKE", "NEXT DUE"],
        ...machines.map((x: Json) => [x.name, x.provider, x.state, x.size, describeWatchdog(x.watchdog), x.proxyUrl, ago(x.lastWakeAt), x.nextDueAt ?? "-"]),
      ]);
      return;
    }
    case "new": {
      console.error(`Creating ${need(a, "name")} (about a minute)...`);
      const out = await call("POST", "/machines", { name: a, size: values.size, provider: values.provider });
      if (values.json) return print(out);
      console.log(`Created ${out.machine.name} (${out.machine.provider}, ${out.machine.size}), T3 ${out.machine.t3Version}.`);
      return printPairing(out.pairing);
    }
    case "pair":
      return values.json ? print(await call("POST", `/machines/${m(a)}/pairing`)) : printPairing(await call("POST", `/machines/${m(a)}/pairing`));
    case "wake": {
      console.error(`Waking ${a}...`);
      const out = await call("POST", `/machines/${m(a)}/wake`);
      return values.json ? print(out) : console.log(`${out.name} is ${out.state}.`);
    }
    case "sleep": {
      const out = await call("POST", `/machines/${m(a)}/sleep`, { force: values.force === true });
      return values.json ? print(out) : console.log(out.forced ? `${a} is stopping.` : `${a} is draining; it sleeps within a minute.`);
    }
    case "keep-awake": {
      const body = values.off ? { minutes: 0 } : values.hours ? { hours: Number(values.hours) } : { minutes: null };
      const out = await call("POST", `/machines/${m(a)}/keep-awake`, body);
      return values.json ? print(out) : console.log(values.off ? `${a}: keep-awake off.` : `${a}: ${describeWatchdog(out)}.`);
    }
    case "resize": {
      console.error(`Resizing ${a} to ${need(b, "size")}...`);
      const out = await call("POST", `/machines/${m(a)}/resize`, { size: b });
      return values.json ? print(out) : console.log(`${out.name} is ${out.size}, ${out.state}.`);
    }
    case "wakes": {
      const { wakes } = await call("GET", `/machines/${m(a)}/wakes${values.costs ? "?costs" : ""}`);
      if (values.json) return print(wakes);
      if (wakes.length === 0) return console.log("No wakes yet.");
      const ok = (w: Json) => (w.ok === null ? "…" : w.ok ? "yes" : "no");
      if (values.costs) {
        table([["WHEN", "REASON", "OK", "AWAKE", "COST"], ...wakes.map((w: Json) => [ago(w.at), w.reason, ok(w), w.seconds === null ? "-" : duration(w.seconds), money(w)])]);
        return;
      }
      table([["WHEN", "REASON", "OK", "MS"], ...wakes.map((w: Json) => [ago(w.at), w.reason, ok(w), String(w.durationMs ?? "-")])]);
      return;
    }
    case "budget": {
      const raw = need(b, "dollars or off");
      const dollars = raw === "off" ? null : Number(raw);
      const out = await call("POST", `/machines/${m(a)}/budget`, { dollars });
      return console.log(out.dailyBudget ? `${a}: daily budget $${out.dailyBudget}.` : `${a}: no daily budget.`);
    }
    case "provider": {
      if (!a) {
        const { providers } = await call("GET", "/providers");
        if (values.json) return print(providers);
        table([["PROVIDER", "STATUS", "MACHINES", "AWAKE"], ...providers.map((p: Json) => [p.name, p.enabled ? (p.planRefusal ? "plan used up" : p.overage ? "on, extra billing" : "on") : "off", String(p.machines), String(p.awake)])]);
        return;
      }
      if (b !== "on" && b !== "off") throw new Error("usage: tender provider <boat|instabox> <on|off> [--force] [--overage]");
      const out = await call("POST", `/providers/${encodeURIComponent(a)}`, { enabled: b === "on", force: values.force === true, overage: values.overage === true });
      if (values.json) return print(out);
      console.log(`${out.provider} is ${out.enabled ? "on" : "off"}.`);
      if (out.enabled && out.planRefusal) console.log(`Nothing starts yet: ${out.planRefusal}.`);
      if (out.sleeping.length) console.log(`Going to sleep: ${out.sleeping.join(", ")}.`);
      if (out.working.length) console.log(`An agent is working, asleep when it finishes: ${out.working.join(", ")}. --force stops them now.`);
      for (const f of out.failed) console.log(`${f.machine}: ${f.error}`);
      return;
    }
    case "clients": {
      const out = await call("GET", `/machines/${m(a)}/clients`);
      if (values.json) return print(out);
      console.log(`${out.connected} connected now.`);
      if (out.clients.length) table([["ID", "LABEL", "PAIRED", "LAST USED"], ...out.clients.map((c: Json) => [c.id, c.label, ago(c.createdAt), ago(c.lastUsedAt)])]);
      return;
    }
    case "revoke":
      return print(await call("DELETE", `/machines/${m(a)}/clients/${encodeURIComponent(need(b, "client"))}`));
    case "add-project": {
      const out = await call("POST", `/machines/${m(a)}/projects`, { project: need(b, "project") });
      return values.json ? print(out) : console.log(out.existing ? `${a} already has ${out.project}.` : `Cloned ${out.project} on ${a}.`);
    }
    case "projects": {
      const { projects } = await call("GET", "/hub/projects");
      if (values.json) return print(projects);
      table([["ID", "NAME", "REPOSITORY"], ...projects.map((p: Json) => [p.id, p.name, p.repository ?? "-"])]);
      return;
    }
    case "signin": {
      if (values.forget) {
        if ((b ?? a) !== "antigravity") throw new Error("usage: tender signin --forget antigravity");
        const out = await call("DELETE", "/signin/antigravity");
        return console.log(out.forgotten ? "New machines no longer get the Antigravity sign-in." : "No Antigravity sign-in was kept.");
      }
      if (b !== "antigravity") throw new Error("only antigravity signs in through tender; Claude and Codex use ccs-remote");
      const out = await call("POST", `/machines/${m(a)}/signin/antigravity`, values.code ? { code: values.code } : {});
      if (values.json) return print(out);
      const shared = out.sharedWithNewMachines ? " New machines get the same sign-in." : "";
      if (values.code) return console.log(out.signedIn ? `${a}: Antigravity is signed in.${shared}` : JSON.stringify(out, null, 2));
      if (out.signedIn) return console.log(`${a}: Antigravity is already signed in.${shared}`);
      const link = out.url ?? out.link ?? out.signInUrl ?? out.authUrl;
      console.log(`Open this link, sign in with Google, then run:\n  tender signin ${a} antigravity --code <code>\n\n${link ?? JSON.stringify(out, null, 2)}`);
      return;
    }
    case "link": {
      const out = await call("POST", `/machines/${m(a)}/link`);
      for (const l of out.links ?? []) console.log(`${l.target}: ${l.ok ? "linked" : `failed: ${l.error}`}`);
      return;
    }
    case "reprovision":
      return print(await call("POST", `/machines/${m(a)}/reprovision`));
    case "rm": {
      if (!values.yes) throw new Error(`deleting ${a} removes its disk and chats for good; pass --yes`);
      const out = await call("DELETE", `/machines/${m(a)}${values.discard ? "?discard=1" : values.force ? "?force=1" : ""}`);
      if (values.json) return print(out);
      console.log(`Deleted ${a}.`);
      if (out.saved) console.log(`Its unsaved work is in ${out.saved} in tender's container; copy it out with:\n  docker compose cp tender:${out.saved} .`);
      return;
    }
    case "acquire": {
      const out = await call("POST", "/acquire", { project: values.project, size: values.size, provider: values.provider });
      if (values.json) return print(out);
      console.log(`${out.reason}.`);
      console.log(`environmentId ${out.environmentId}${out.projectId ? `, projectId ${out.projectId}` : ""}`);
      return;
    }
    case "panel": {
      const { panelUrl, tokenPanelUrl } = await call("GET", "/version");
      if (panelUrl) console.log(`Web panel (no sign-in, from your private network):\n  ${panelUrl}`);
      console.log(`${panelUrl ? "Over HTTPS" : "Web panel"} (the link holds the API token; do not share it):\n  ${tokenPanelUrl}#token=${encodeURIComponent(token())}`);
      return;
    }
    case "status":
      return print(await call("GET", "/healthz", undefined, false));
    default:
      throw new Error(`unknown command ${command}; see tender --help`);
  }
}

main().catch((error) => {
  console.error(`tender: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
