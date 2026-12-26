import { useCallback, useEffect, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Plus, Power, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Toaster } from "@/components/ui/sonner";
import {
  AntigravityDialog,
  BudgetDialog,
  CreateDialog,
  DeleteDialog,
  ForgetAntigravityDialog,
  KeepAwakeDialog,
  OverageDialog,
  PairDialog,
  ProjectDialog,
  ProviderOffDialog,
  ResizeDialog,
  SleepDialog,
  type DialogKind,
  type DialogState,
  type Runner,
} from "@/components/dialogs";
import { MachineCard } from "@/components/machine-card";
import { api, machinePath, onUnauthorized, readToken, saveToken } from "@/lib/api";
import { money } from "@/lib/format";
import type { CostAccount, CostReport, Machine, Pairing, Provider, ProviderSwitch } from "@/lib/types";

function Login({ onSignedIn }: { onSignedIn: () => void }) {
  const [token, setToken] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!token.trim()) return;
    saveToken(token.trim());
    onSignedIn();
  };
  return (
    <main className="mx-auto grid min-h-svh max-w-sm place-items-center px-4">
      <Card className="w-full">
        <CardHeader>
          <CardTitle className="text-2xl">tender</CardTitle>
          <CardDescription>Paste tender's API token. It stays in this browser. On the mini PC, `tender panel` prints a link that fills it in.</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={submit} className="grid gap-3">
            <Label htmlFor="token">API token</Label>
            <Input id="token" type="password" autoComplete="current-password" value={token} onChange={(e) => setToken(e.target.value)} required />
            <Button type="submit">Open the panel</Button>
          </form>
        </CardContent>
      </Card>
    </main>
  );
}

function Stat({ label, value, note, warn }: { label: string; value: string; note?: string; warn?: boolean }) {
  return (
    <Card size="sm" className="gap-1">
      <CardHeader>
        <CardDescription>{label}</CardDescription>
        <p className={`text-2xl font-semibold tabular-nums ${warn ? "text-destructive" : ""}`}>{value}</p>
      </CardHeader>
      {note && (
        <CardContent>
          <p className="text-xs text-muted-foreground">{note}</p>
        </CardContent>
      )}
    </Card>
  );
}

/** What is left of a provider's plan, and whether more use is billed on top of it. */
function planLeft(a: CostAccount | undefined): { text: string; warn: boolean } {
  if (!a) return { text: "Reading its plan…", warn: false };
  const spent = a.monthSpendDollars === null || a.monthSpendDollars === undefined ? "" : `$${a.monthSpendDollars.toFixed(2)} used this month`;
  if (a.trialHoursRemaining !== null) return { text: `${a.trialHoursRemaining}h of free trial left`, warn: a.trialHoursRemaining <= 0 };
  if (a.includedHoursRemaining !== null) {
    const until = a.periodEnd ? ` until ${new Date(a.periodEnd).toLocaleDateString()}` : "";
    return a.includedHoursRemaining > 0
      ? { text: `${a.includedHoursRemaining.toFixed(0)}h of ${a.includedHours?.toFixed(0)}h left${until}`, warn: false }
      : { text: `No plan hours left${until}`, warn: true };
  }
  if (a.creditRemainingDollars !== null && a.creditRemainingDollars !== undefined) {
    return a.creditRemainingDollars > 0
      ? { text: `${spent}, $${a.creditRemainingDollars.toFixed(2)} of the plan left`, warn: false }
      : { text: `${spent}, nothing left in the plan: more use is billed`, warn: true };
  }
  return { text: spent || "No plan figures", warn: false };
}

function ProviderCard({ provider: p, account, busy, onSwitch, onOverage }: { provider: Provider; account: CostAccount | undefined; busy: boolean; onSwitch: () => void; onOverage: () => void }) {
  const plan = planLeft(account);
  return (
    <Card size="sm">
      <CardContent className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="font-semibold">
            {p.name} <span className={`text-sm font-normal ${p.enabled && !p.planRefusal ? "text-emerald-300" : "text-muted-foreground"}`}>{!p.enabled ? "off" : p.planRefusal ? "paused: plan used up" : p.overage ? "on, extra billing accepted" : "on"}</span>
          </p>
          <p className={`text-sm ${plan.warn ? "text-destructive" : "text-muted-foreground"}`}>{plan.text}</p>
          <p className="text-xs text-muted-foreground">
            {p.awake} of {p.machines} awake
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {p.enabled && p.planRefusal && (
            <Button variant="outline" size="sm" disabled={busy} onClick={onOverage}>
              Allow extra billing
            </Button>
          )}
          <Button variant="outline" size="sm" disabled={busy} onClick={onSwitch}>
            <Power /> {p.enabled ? "Turn off" : "Turn on"}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

export function App() {
  const [needsToken, setNeedsToken] = useState(false);
  const [machines, setMachines] = useState<Machine[] | null>(null);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [costs, setCosts] = useState<CostReport | null>(null);
  const [version, setVersion] = useState<{ version: string; t3: string } | null>(null);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    const off = onUnauthorized(() => setNeedsToken(true));
    return () => void off();
  }, []);

  const loadMachines = useCallback(async () => {
    try {
      const [list, v] = await Promise.all([api<{ machines: Machine[]; providers: Provider[] }>("GET", "/machines"), api<{ version: string; t3: string }>("GET", "/version")]);
      setMachines(list.machines);
      setProviders(list.providers);
      setVersion(v);
    } catch (e) {
      if ((e as { status?: number }).status !== 401) toast.error(`Could not reach tender: ${(e as Error).message}`, { id: "reach" });
    }
  }, []);
  const loadCosts = useCallback(async (fresh = false) => {
    try {
      setCosts(await api<CostReport>("GET", fresh ? "/costs?fresh" : "/costs"));
    } catch {}
  }, []);

  // Live: tender pushes the machine list as it changes and each cost report. While the stream is
  // down (it reconnects on its own), the panel polls instead.
  const [live, setLive] = useState(false);
  useEffect(() => {
    if (needsToken) return;
    void loadMachines();
    void loadCosts();
    const token = readToken();
    const stream = new EventSource(`/api/events${token ? `?token=${encodeURIComponent(token)}` : ""}`);
    stream.addEventListener("open", () => setLive(true));
    stream.addEventListener("error", () => setLive(false));
    stream.addEventListener("machines", (e) => {
      setLive(true);
      const now = JSON.parse((e as MessageEvent).data) as { machines: Machine[]; providers: Provider[] };
      setMachines(now.machines);
      setProviders(now.providers);
    });
    stream.addEventListener("costs", (e) => setCosts(JSON.parse((e as MessageEvent).data) as CostReport));
    const fallback = setInterval(() => {
      if (document.hidden || stream.readyState === EventSource.OPEN) return;
      void loadMachines();
    }, 10_000);
    const costsTimer = setInterval(() => !document.hidden && void loadCosts(), 60_000);
    return () => {
      stream.close();
      clearInterval(fallback);
      clearInterval(costsTimer);
    };
  }, [needsToken, loadMachines, loadCosts]);

  const close = useCallback(() => setDialog(null), []);
  const open = useCallback((kind: DialogKind, machine?: Machine) => setDialog({ kind, machine }), []);

  const run: Runner = useCallback(
    (machine, label, fn, done) => {
      setBusy((b) => new Set(b).add(machine.name));
      void (async () => {
        const id = toast.loading(`${label}: ${machine.name}…`);
        try {
          await fn();
          toast.success(done ?? `${label} done`, { id });
        } catch (e) {
          toast.error(`${label}: ${(e as Error).message}`, { id });
        } finally {
          setBusy((b) => {
            const next = new Set(b);
            next.delete(machine.name);
            return next;
          });
          await loadMachines();
          setRefreshKey((k) => k + 1);
          void loadCosts();
        }
      })();
    },
    [loadMachines, loadCosts],
  );

  const switchProvider = useCallback(
    async (name: string, enabled: boolean, opts: { force?: boolean; overage?: boolean } = {}) => {
      setBusy((b) => new Set(b).add(`provider:${name}`));
      try {
        const out = await api<ProviderSwitch>("POST", `/providers/${encodeURIComponent(name)}`, { enabled, ...opts });
        const notes = [
          out.enabled && out.planRefusal ? "Its plan is used up, so nothing starts until you allow extra billing." : "",
          out.working.length ? `${out.working.join(", ")} will sleep when the agent finishes.` : "",
          ...out.failed.map((f) => `${f.machine}: ${f.error}`),
        ].filter(Boolean);
        (out.failed.length ? toast.warning : toast.success)(`${name} is ${enabled ? "on" : "off"}`, { description: notes.join(" ") || undefined });
      } catch (e) {
        toast.error(`${name}: ${(e as Error).message}`);
      } finally {
        setBusy((b) => {
          const next = new Set(b);
          next.delete(`provider:${name}`);
          return next;
        });
        await loadMachines();
      }
    },
    [loadMachines],
  );

  const pair = useCallback(async (machine: Machine) => {
    try {
      setDialog({ kind: "pair", machine, pairing: await api<Pairing>("POST", machinePath(machine.name, "/pairing")) });
    } catch (e) {
      toast.error((e as Error).message);
    }
  }, []);

  if (needsToken)
    return (
      <>
        <Login
          onSignedIn={() => {
            setNeedsToken(false);
          }}
        />
        <Toaster />
      </>
    );

  const awake = machines?.filter((m) => m.state === "running" || m.state === "draining").length ?? 0;
  const asleep = machines?.filter((m) => m.state === "sleeping").length ?? 0;
  const a = costs?.account;
  const hoursLeft =
    a?.trialHoursRemaining !== null && a?.trialHoursRemaining !== undefined
      ? { value: `${a.trialHoursRemaining}h`, note: "Free trial compute left" }
      : a?.includedHoursRemaining !== null && a?.includedHoursRemaining !== undefined
        ? { value: `${a.includedHoursRemaining.toFixed(0)}h`, note: `of ${a.includedHours?.toFixed(0)}h in your plan, until ${new Date(a.periodEnd!).toLocaleDateString()}` }
        : a?.provider === "instabox" && a.creditRemainingDollars !== null && a.creditRemainingDollars !== undefined
          ? { value: `$${a.creditRemainingDollars.toFixed(2)}`, note: `instabox.sh ${a.plan ?? ""} allowance left` }
          : { value: "–", note: undefined };

  return (
    <div className="min-h-svh">
      <main className="mx-auto grid max-w-5xl gap-6 px-4 py-8">
        <header className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <div className="flex items-center gap-3">
              <h1 className="text-3xl font-bold tracking-tight">tender</h1>
              <span
                className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs ${live ? "text-emerald-300" : "text-muted-foreground"}`}
                title={live ? "Changes show as they happen" : "Reconnecting; refreshing every 10 seconds meanwhile"}
              >
                <span className={`size-1.5 rounded-full ${live ? "bg-emerald-400" : "bg-muted-foreground"}`} />
                {live ? "Live" : "Reconnecting"}
              </span>
            </div>
            <p className="text-sm text-muted-foreground">
              {machines === null
                ? "Loading machines…"
                : machines.length === 0
                  ? "No machines yet."
                  : `${awake} awake, ${asleep} asleep. Machines sleep on their own when nobody uses them.`}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => void loadCosts(true).then(() => toast.success("Costs refreshed"))}>
              <RefreshCw /> Refresh costs
            </Button>
            <Button onClick={() => open("create")}>
              <Plus /> New machine
            </Button>
          </div>
        </header>

        <section className="grid grid-cols-2 gap-3 md:grid-cols-4" aria-label="Spend">
          <Stat label="Spent today" value={money(costs?.total.today)} warn={costs?.budget.overBudget} note={costs?.budget.daily ? `Budget $${costs.budget.daily} a day` : "All machines, UTC day"} />
          <Stat label={`Spent in ${costs ? new Date(`${costs.month}-01T00:00:00Z`).toLocaleDateString(undefined, { month: "long", timeZone: "UTC" }) : "this month"}`} value={money(costs?.total.month)} note="Deleted machines included" />
          <Stat label="Machine hours left" value={hoursLeft.value} note={hoursLeft.note} />
          <Stat label="Machines" value={machines ? String(machines.length) : "–"} note={`${awake} awake now`} />
        </section>

        {providers.length > 0 && (
          <section className="grid gap-3 md:grid-cols-2" aria-label="Providers">
            {providers.map((p) => (
              <ProviderCard
                key={p.name}
                provider={p}
                account={costs?.accounts?.find((account) => account.provider === p.name)}
                busy={busy.has(`provider:${p.name}`)}
                onSwitch={() => (p.enabled ? setDialog({ kind: "provider-off", provider: p }) : void switchProvider(p.name, true))}
                onOverage={() => setDialog({ kind: "overage", provider: p })}
              />
            ))}
          </section>
        )}

        <section className="grid gap-3" aria-label="Machines">
          {machines === null ? (
            <>
              <Skeleton className="h-28 w-full" />
              <Skeleton className="h-28 w-full" />
            </>
          ) : machines.length === 0 ? (
            <Card>
              <CardContent className="grid justify-items-start gap-3 py-6">
                <p className="text-muted-foreground">Create a machine to run T3 Code in the cloud. It is linked into your T3 apps and sleeps when nobody uses it.</p>
                <Button onClick={() => open("create")}>
                  <Plus /> New machine
                </Button>
              </CardContent>
            </Card>
          ) : (
            machines.map((m) => (
              <MachineCard
                key={m.id}
                machine={m}
                cost={costs?.machines.find((c) => c.name === m.name)}
                busy={busy.has(m.name)}
                refreshKey={refreshKey}
                open={open}
                pair={(machine) => void pair(machine)}
                run={run}
              />
            ))
          )}
        </section>

        <footer className="flex flex-wrap items-center justify-between gap-3 border-t pt-4 text-xs text-muted-foreground">
          <span>{version ? `tender ${version.version}, T3 ${version.t3}` : ""}</span>
          <div className="flex gap-2">
            <Button variant="ghost" size="sm" onClick={() => open("forget-antigravity")}>
              Stop sharing the Antigravity sign-in
            </Button>
            {readToken() && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  saveToken(null);
                  setNeedsToken(true);
                }}
              >
                Sign out
              </Button>
            )}
          </div>
        </footer>
      </main>

      {dialog?.kind === "create" && (
        <CreateDialog
          onClose={close}
          onCreate={({ name, size, provider }) => {
            close();
            setBusy((b) => new Set(b).add(name));
            const id = toast.loading(`Creating ${name}…`);
            void api<{ machine: Machine; pairing: Pairing }>("POST", "/machines", { name, size, provider })
              .then((out) => {
                // Pairing saves the machine on that device until it is removed there, so it is a choice:
                // the machine is already linked into T3 Code, enough for agents and for reading its chats.
                toast.success(`${name} is ready`, {
                  id,
                  description: "Linked into your T3 Code. Pair a device only to type in its chats from there.",
                  action: { label: "Pair this device", onClick: () => void pair(out.machine) },
                  duration: 20_000,
                });
              })
              .catch((error: Error) => {
                toast.error(`Create ${name}: ${error.message}`, { id });
              })
              .finally(() => {
                setBusy((b) => {
                  const next = new Set(b);
                  next.delete(name);
                  return next;
                });
                void loadMachines();
                void loadCosts();
              });
            void loadMachines();
          }}
        />
      )}
      {dialog?.kind === "pair" && dialog.machine && dialog.pairing && <PairDialog machine={dialog.machine} pairing={dialog.pairing} onClose={close} />}
      {dialog?.kind === "sleep" && dialog.machine && <SleepDialog machine={dialog.machine} onClose={close} run={run} />}
      {dialog?.kind === "keep" && dialog.machine && <KeepAwakeDialog machine={dialog.machine} onClose={close} run={run} />}
      {dialog?.kind === "resize" && dialog.machine && <ResizeDialog machine={dialog.machine} onClose={close} run={run} />}
      {dialog?.kind === "budget" && dialog.machine && (
        <BudgetDialog
          machine={dialog.machine}
          onClose={close}
          onSaved={() => {
            void loadMachines();
            void loadCosts(true);
          }}
        />
      )}
      {dialog?.kind === "project" && dialog.machine && <ProjectDialog machine={dialog.machine} onClose={close} run={run} />}
      {dialog?.kind === "antigravity" && dialog.machine && <AntigravityDialog machine={dialog.machine} onClose={close} />}
      {dialog?.kind === "delete" && dialog.machine && <DeleteDialog machine={dialog.machine} onClose={close} run={run} />}
      {dialog?.kind === "provider-off" && dialog.provider && (
        <ProviderOffDialog provider={dialog.provider} onClose={close} onTurnOff={(force) => switchProvider(dialog.provider!.name, false, { force })} />
      )}
      {dialog?.kind === "overage" && dialog.provider && (
        <OverageDialog provider={dialog.provider} onClose={close} onAllow={() => switchProvider(dialog.provider!.name, true, { overage: true })} />
      )}
      {dialog?.kind === "forget-antigravity" && <ForgetAntigravityDialog onClose={close} />}
      <Toaster position="bottom-center" />
    </div>
  );
}
