import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { ChevronDown, Ellipsis, Link2, Moon, QrCode, Sun, Timer } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api, machinePath } from "@/lib/api";
import { ago, duration, money, shortVersion, until, type Spend } from "@/lib/format";
import type { Client, Machine, MachineCost, Wake } from "@/lib/types";
import type { DialogKind, Runner } from "./dialogs";

/** What the machine is doing, in words, and how its light shows it. */
function activity(m: Machine): { text: string; tone: "awake" | "busy" | "asleep" | "error" } {
  if (m.state === "error") return { text: m.lastError ? `Error: ${m.lastError}` : "Error", tone: "error" };
  if (m.state === "sleeping") return { text: !m.blocked ? "Asleep" : m.providerEnabled ? `Asleep: ${m.provider}'s plan is used up` : `Asleep: ${m.provider} is turned off`, tone: "asleep" };
  if (m.state === "creating") return { text: "Creating…", tone: "busy" };
  if (m.state !== "running") return { text: m.state[0]!.toUpperCase() + m.state.slice(1), tone: "busy" };
  const w = m.watchdog;
  if (!w) return { text: "Awake", tone: "awake" };
  if (w.phase !== "active") return { text: w.phase === "draining" ? "Going to sleep" : "Stopping", tone: "busy" };
  const working = w.workingThreads + w.workingSubagents;
  if (working > 0) return { text: working === 1 ? "An agent is working" : `${working} agents are working`, tone: "awake" };
  if (w.keepAwakeForever) return { text: "Kept awake until stopped", tone: "awake" };
  if (w.keepAwakeSecs > 0) return { text: `Kept awake ${Math.ceil(w.keepAwakeSecs / 60)}m more`, tone: "awake" };
  return { text: `Idle, sleeps in ${Math.max(0, w.sleepAfterSecs - w.idleSecs)}s`, tone: "awake" };
}

const LIGHT = {
  awake: "bg-amber-400 shadow-[0_0_0_4px] shadow-amber-400/20",
  busy: "bg-sky-400 animate-pulse",
  asleep: "border-2 border-muted-foreground/60",
  error: "bg-destructive",
} as const;

interface Details {
  wakes: Wake[];
  clients: { connected: number; clients: Client[] };
  days: (Spend & { day: string })[];
}

function MachineDetails({ machine, refreshKey }: { machine: Machine; refreshKey: number }) {
  const [details, setDetails] = useState<Details | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const [wakes, clients, days] = await Promise.all([
        api<{ wakes: Wake[] }>("GET", machinePath(machine.name, "/wakes?costs")),
        api<Details["clients"]>("GET", machinePath(machine.name, "/clients")),
        api<{ days: Details["days"] }>("GET", machinePath(machine.name, "/costs")),
      ]);
      setDetails({ wakes: wakes.wakes, clients, days: days.days });
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [machine.name]);
  useEffect(() => {
    void load();
  }, [load, refreshKey, machine.lastWakeAt, machine.state, machine.dailyBudget]);

  const revoke = async (client: Client) => {
    if (!window.confirm(`Revoke ${client.label}? It has to pair again.`)) return;
    try {
      await api("DELETE", machinePath(machine.name, `/clients/${encodeURIComponent(client.id)}`));
      toast.success("App revoked");
      void load();
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  if (error) return <p className="text-sm text-destructive">Could not load details: {error}</p>;
  if (!details) return <p className="text-sm text-muted-foreground">Loading…</p>;
  return (
    <Tabs defaultValue="wakes" className="gap-3">
      <TabsList>
        <TabsTrigger value="wakes">Wakes</TabsTrigger>
        <TabsTrigger value="apps">Apps ({details.clients.clients.length})</TabsTrigger>
        <TabsTrigger value="spend">Spend</TabsTrigger>
        <TabsTrigger value="links">Links</TabsTrigger>
      </TabsList>
      <TabsContent value="wakes">
        {details.wakes.length === 0 ? (
          <p className="text-sm text-muted-foreground">It has not woken since it was created.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>When</TableHead>
                <TableHead>Reason</TableHead>
                <TableHead className="text-right">Awake</TableHead>
                <TableHead className="text-right">Cost</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {details.wakes.map((w) => (
                <TableRow key={w.at}>
                  <TableCell className="text-muted-foreground">{ago(w.at)}</TableCell>
                  <TableCell className="whitespace-normal">
                    {w.reason}
                    {w.ok === false && <Badge variant="destructive" className="ml-2">failed</Badge>}
                    {w.ok === false && w.error && <p className="mt-1 break-words text-xs text-destructive">{w.error}</p>}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{w.seconds === null ? "–" : duration(w.seconds)}</TableCell>
                  <TableCell className="text-right tabular-nums">{money(w as Partial<Spend>)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </TabsContent>
      <TabsContent value="apps">
        <p className="mb-2 text-sm text-muted-foreground">{details.clients.connected} connected now.</p>
        {details.clients.clients.length === 0 ? (
          <p className="text-sm text-muted-foreground">No app is paired yet. Use Pair to add one.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>App</TableHead>
                <TableHead>Last used</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {details.clients.clients.map((c) => (
                <TableRow key={c.id}>
                  <TableCell className="whitespace-normal">{c.label}</TableCell>
                  <TableCell className="text-muted-foreground">{ago(c.lastUsedAt)}</TableCell>
                  <TableCell className="text-right">
                    <Button variant="ghost" size="sm" onClick={() => void revoke(c)}>
                      Revoke
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </TabsContent>
      <TabsContent value="spend">
        {details.days.length === 0 ? (
          <p className="text-sm text-muted-foreground">No spend recorded yet.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Day (UTC)</TableHead>
                <TableHead className="text-right">Awake</TableHead>
                <TableHead className="text-right">Cost</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {details.days.map((d) => (
                <TableRow key={d.day}>
                  <TableCell>{d.day}</TableCell>
                  <TableCell className="text-right tabular-nums">{duration(d.seconds)}</TableCell>
                  <TableCell className="text-right tabular-nums">{money(d)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </TabsContent>
      <TabsContent value="links">
        <p className="mb-2 text-sm text-muted-foreground">T3 servers this machine is linked into, so their agents can use it.</p>
        {machine.links.length === 0 ? (
          <p className="text-sm text-muted-foreground">Not linked yet.</p>
        ) : (
          <ul className="grid gap-1 text-sm">
            {machine.links.map((l) => (
              <li key={l.target}>
                <span className="font-medium">{l.target}</span> <span className="text-muted-foreground">expires in {until(l.expiresAt)}</span>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-3 text-xs text-muted-foreground">Proxy: {machine.proxyUrl}</p>
      </TabsContent>
    </Tabs>
  );
}

export function MachineCard(props: {
  machine: Machine;
  cost: MachineCost | undefined;
  busy: boolean;
  refreshKey: number;
  open: (kind: DialogKind, machine: Machine) => void;
  pair: (machine: Machine) => void;
  run: Runner;
}) {
  const { machine: m, cost, busy, open, run } = props;
  const [expanded, setExpanded] = useState(false);
  const a = activity(m);
  const asleep = m.state === "sleeping";
  const locked = busy || m.state === "creating" || m.state === "deleting";
  return (
    <Card className="gap-0 py-0">
      <CardContent className="grid gap-4 p-4 sm:grid-cols-[1fr_auto] sm:items-center">
        <div className="flex min-w-0 items-start gap-3">
          <span className={`mt-1.5 size-3 shrink-0 rounded-full ${LIGHT[a.tone]}`} aria-hidden />
          <div className="min-w-0">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <h2 className="text-lg font-semibold break-all">{m.name}</h2>
              <span className="text-sm text-muted-foreground">
                {m.provider}, {m.size}, T3 {shortVersion(m.t3Version)}
              </span>
            </div>
            <p className={a.tone === "awake" ? "text-sm font-medium text-amber-300" : a.tone === "error" ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>
              {a.text}
            </p>
            <p className="text-sm text-muted-foreground">
              Woke {ago(m.lastWakeAt)}
              {m.lastWakeReason ? ` for ${m.lastWakeReason}` : ""}
              {m.nextDueAt ? `; next scheduled work ${ago(m.nextDueAt)}` : ""}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-6 gap-y-3 sm:justify-end">
          <div className="text-right tabular-nums">
            <p className={cost?.overBudget ? "text-lg font-semibold text-destructive" : "text-lg font-semibold"}>
              {money(cost?.today)} <span className="text-sm font-normal text-muted-foreground">today</span>
            </p>
            <p className="text-sm text-muted-foreground">
              {money(cost?.month)} this month{m.dailyBudget ? `, budget $${m.dailyBudget}/day` : ""}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" disabled={locked} onClick={() => props.pair(m)}>
              <QrCode /> Pair
            </Button>
            {asleep ? (
              <Button variant="outline" size="sm" disabled={locked || m.blocked !== null} onClick={() => run(m, "Wake", () => api("POST", machinePath(m.name, "/wake")), `${m.name} is awake`)}>
                <Sun /> Wake
              </Button>
            ) : (
              <Button variant="outline" size="sm" disabled={locked} onClick={() => open("sleep", m)}>
                <Moon /> Sleep
              </Button>
            )}
            <Button variant="outline" size="sm" disabled={locked || m.blocked !== null} onClick={() => open("keep", m)}>
              <Timer /> Keep awake
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button variant="outline" size="icon-sm" aria-label="More actions" disabled={locked} />}>
                <Ellipsis />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52">
                <DropdownMenuItem onClick={() => open("project", m)}>Add project</DropdownMenuItem>
                <DropdownMenuItem onClick={() => open("resize", m)}>Resize</DropdownMenuItem>
                <DropdownMenuItem onClick={() => open("budget", m)}>Daily budget</DropdownMenuItem>
                <DropdownMenuItem onClick={() => open("antigravity", m)}>Antigravity sign-in</DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onClick={() =>
                    run(
                      m,
                      "Link",
                      async () => {
                        const out = await api<{ links: { target: string; ok: boolean; error?: string }[] }>("POST", machinePath(m.name, "/link"));
                        const failed = out.links.filter((l) => !l.ok);
                        if (failed.length) throw new Error(failed.map((l) => `${l.target}: ${l.error}`).join("; "));
                      },
                      `${m.name} is linked again`,
                    )
                  }
                >
                  <Link2 /> Link again
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => run(m, "Reprovision", () => api("POST", machinePath(m.name, "/reprovision")), `${m.name} was provisioned again`)}>
                  Reprovision
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onClick={() => open("delete", m)}>
                  Delete
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </CardContent>
      <button
        type="button"
        onClick={() => setExpanded((x) => !x)}
        aria-expanded={expanded}
        className="flex cursor-pointer items-center gap-1 border-t px-4 py-2 text-left text-sm text-muted-foreground hover:text-foreground"
      >
        <ChevronDown className={`size-4 transition-transform ${expanded ? "rotate-180" : ""}`} />
        {expanded ? "Hide details" : "Wakes, apps, spend and links"}
      </button>
      {expanded && (
        <div className="border-t p-4">
          <MachineDetails machine={m} refreshKey={props.refreshKey} />
        </div>
      )}
    </Card>
  );
}
