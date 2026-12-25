// The hub: the T3 server on the same computer as tender. Machines are linked into it, and into the
// T3 servers on the user's other computers (peers), so their agents can work on them
// (delegate_task, the thread tools) and their apps can connect with one click. The hub's projects
// can also be added to a machine the way T3 Code's "Add to another machine" does. Ported from t3boat (MIT, Pau Kraft):
// machine/link.rs, machine/projects.rs and projects.rs.

import { randomUUID } from "node:crypto";
import type { Config } from "./config.ts";
import type { Machines } from "./machines.ts";
import type { MachineRow } from "./store.ts";
import { HttpError } from "../shared/http.ts";
import { errorMessage, log } from "../shared/log.ts";
import { t3Call, t3SubscribeUntil } from "../shared/t3rpc.ts";
import { mapModelPrefs, sameFavorites, samePrefs, catalogsReady } from "./modelprefs.ts";

type Json = any;

const LINK_ACCESS = "full-access";
/** What a full-access link needs on the machine. */
const LINK_SCOPES = ["orchestration:read", "orchestration:operate", "settings:write", "source-control:write"];
/** Links last 30 days; one is renewed by a wake in its last week. */
const RENEW_BEFORE_MS = 7 * 24 * 60 * 60_000;
const CLONE_TIMEOUT_MS = 10 * 60_000;
const MAX_ENV_FILE_BYTES = 1024 * 1024;

export interface HubProject {
  id: string;
  name: string;
  path: string;
  repository: string | null;
  remoteUrl: string;
  subdirectory: string;
}

/** A T3 server machines are linked into: the hub, or a peer on another of the user's computers. */
interface LinkTarget {
  name: string;
  url: string;
  token: string;
}

export interface LinkResult {
  target: string;
  ok: boolean;
  error?: string;
}

export class Hub {
  private readonly config: Config;
  private readonly machines: Machines;
  private readonly token: string | undefined;
  private readonly targets: LinkTarget[];

  constructor(config: Config, machines: Machines, token: string | undefined, peerTokens: Record<string, string | undefined>) {
    this.config = config;
    this.machines = machines;
    this.token = token;
    this.targets = [];
    if (config.hubT3Url && token) this.targets.push({ name: "hub", url: config.hubT3Url, token });
    for (const peer of config.linkPeers) {
      const peerToken = peerTokens[peer.name];
      if (!peerToken) log("hub.peer_skipped", { peer: peer.name, reason: `no peer-${peer.name}-token secret` });
      else if (!config.httpsDomain) log("hub.peer_skipped", { peer: peer.name, reason: "peers reach machines over HTTPS: set TENDER_HTTPS_DOMAIN" });
      else this.targets.push({ name: peer.name, url: peer.url, token: peerToken });
    }
  }

  get enabled() {
    return Boolean(this.config.hubT3Url && this.token);
  }

  private hub(): { url: string; token: string } {
    if (!this.config.hubT3Url || !this.token) throw new HttpError(409, "no hub T3: set TENDER_HUB_T3_URL and the hub-token secret", "no_hub");
    return { url: this.config.hubT3Url, token: this.token };
  }

  private upstream(row: MachineRow) {
    if (!row.upstreamUrl || !row.upstreamToken) throw new HttpError(409, "machine is not provisioned", "not_provisioned");
    return { url: row.upstreamUrl, token: row.upstreamToken };
  }

  /**
   * Where a T3 server reaches a machine: its proxy, never the machine directly. T3 links only over
   * https, Tailscale or loopback; HTTPS also hands clients an address they can pair at ("Connect").
   */
  private linkUrl(row: MachineRow, target: LinkTarget) {
    if (this.config.httpsDomain) {
      const port = this.config.httpsPublicPort === 443 ? "" : `:${this.config.httpsPublicPort}`;
      return `https://${row.name}.${this.config.httpsDomain}${port}`;
    }
    if (target.name !== "hub") throw new Error("peers reach machines over HTTPS only");
    return `http://${this.config.linkHost}:${row.port}`;
  }

  private stored(machineId: string, target: string) {
    return this.machines.store.db.prepare("SELECT url, expires_at AS expiresAt FROM links WHERE machine_id = ? AND target = ?").get(machineId, target) as
      | { url: string; expiresAt: number }
      | undefined;
  }

  private remember(machineId: string, target: string, url: string, expiresAt: number) {
    this.machines.store.db
      .prepare(
        "INSERT INTO links (machine_id, target, url, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT(machine_id, target) DO UPDATE SET url = excluded.url, expires_at = excluded.expires_at",
      )
      .run(machineId, target, url, expiresAt);
  }

  /** Whether `target` holds a link to the machine at its current address with a week or more left. */
  private fresh(row: MachineRow, target: LinkTarget) {
    const link = this.stored(row.id, target.name);
    return link !== undefined && link.url === this.linkUrl(row, target) && link.expiresAt - Date.now() > RENEW_BEFORE_MS;
  }

  /** Links a running machine into every target that lacks a fresh link; `force` links them all again. */
  async ensureLinked(row: MachineRow, force = false): Promise<LinkResult[]> {
    if (row.state !== "running" || !row.environmentId) return [];
    const results: LinkResult[] = [];
    for (const target of this.targets) {
      if (!force && this.fresh(row, target)) continue;
      try {
        await this.linkInto(row, target, force);
        results.push({ target: target.name, ok: true });
      } catch (error) {
        log("hub.link_failed", { id: row.id, target: target.name, error: errorMessage(error) });
        results.push({ target: target.name, ok: false, error: errorMessage(error) });
      }
    }
    return results;
  }

  private async linkInto(row: MachineRow, target: LinkTarget, force: boolean) {
    const url = this.linkUrl(row, target);
    if (!this.linksEnabled.has(target.name)) {
      // Links need the setting on at both ends (Settings → Labs); machines have it from provisioning.
      await t3Call(target.url, target.token, "server.updateSettings", { patch: { linkedEnvironmentsEnabled: true } });
      this.linksEnabled.add(target.name);
    }
    const { links } = await t3Call(target.url, target.token, "peerLinks.list", {});
    const existing = (links ?? []).find((l: Json) => l.environmentId === row.environmentId);
    const existingExpiry = existing?.expiresAt ? Date.parse(existing.expiresAt) : 0;
    const existingUrls: string[] = Array.isArray(existing?.urls) ? existing.urls : [];
    if (!force && existingUrls[0] === url && existingExpiry - Date.now() > RENEW_BEFORE_MS) {
      this.remember(row.id, target.name, url, existingExpiry);
      return;
    }
    const upstream = this.upstream(row);
    const res = await fetch(`${upstream.url}/api/auth/pairing-token`, {
      method: "POST",
      headers: { authorization: `Bearer ${upstream.token}`, "content-type": "application/json" },
      body: JSON.stringify({ label: `tender link (${target.name})`, scopes: LINK_SCOPES }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`pairing token: HTTP ${res.status}`);
    const { credential } = (await res.json()) as { credential: string };
    const link = await t3Call(target.url, target.token, "peerLinks.link", {
      url,
      pairingCode: credential,
      access: LINK_ACCESS,
      // No expectedEnvironmentId: T3 then refuses loopback addresses outright. Checked below instead.
      expectedLabel: row.name,
    });
    if (link?.environmentId && link.environmentId !== row.environmentId) {
      await t3Call(target.url, target.token, "peerLinks.unlink", { environmentId: link.environmentId }).catch(() => {});
      throw new Error(`${url} answered as another environment`);
    }
    const expiresAt = link?.expiresAt ? Date.parse(link.expiresAt) : Date.now() + 30 * 24 * 60 * 60_000;
    this.remember(row.id, target.name, url, expiresAt);
    log("hub.linked", { id: row.id, name: row.name, target: target.name, url, expiresAt: new Date(expiresAt).toISOString() });
  }

  private readonly linking = new Set<string>();
  /** Targets with linked environments turned on this run (Settings → Labs); idempotent in T3. */
  private readonly linksEnabled = new Set<string>();
  private readonly lastAttempt = new Map<string, number>();

  /**
   * Links in the background; a target that failed (a laptop that was off) is tried again after
   * 10 minutes, on the machine's next change or the periodic sweep.
   */
  linkSoon(row: MachineRow) {
    if (row.state !== "running" || !row.environmentId || this.linking.has(row.id)) return;
    const due = this.targets.filter((t) => !this.fresh(row, t) && Date.now() - (this.lastAttempt.get(`${row.id}:${t.name}`) ?? 0) >= 10 * 60_000);
    if (due.length === 0) return;
    for (const t of due) this.lastAttempt.set(`${row.id}:${t.name}`, Date.now());
    this.linking.add(row.id);
    void this.ensureLinked(row)
      .catch((error) => log("hub.link_failed", { id: row.id, error: errorMessage(error) }))
      .finally(() => this.linking.delete(row.id));
  }

  private readonly syncingPrefs = new Set<string>();
  private readonly lastPrefSync = new Map<string, { at: number; ok: boolean }>();

  /**
   * Copies the hub's model picker onto a running machine, and turns thread groups on, in the background. A failed or incomplete
   * sync (T3 still probing providers) is tried again after 30 seconds; a good one, after 10 minutes
   * so a later change on the PC is picked up. Failures never fail create or wake.
   */
  syncModelPrefsSoon(row: MachineRow) {
    if (!this.enabled || row.state !== "running" || !row.upstreamUrl || !row.upstreamToken || this.syncingPrefs.has(row.id)) return;
    const last = this.lastPrefSync.get(row.id);
    const wait = last?.ok ? 10 * 60_000 : 30_000;
    if (last && Date.now() - last.at < wait) return;
    this.lastPrefSync.set(row.id, { at: Date.now(), ok: false });
    this.syncingPrefs.add(row.id);
    void this.syncModelPrefs(row)
      .then((ok) => this.lastPrefSync.set(row.id, { at: Date.now(), ok }))
      .catch((error) => log("hub.model_prefs_failed", { id: row.id, name: row.name, error: errorMessage(error) }))
      .finally(() => this.syncingPrefs.delete(row.id));
  }

  /** Turns thread groups on, then reads the live hub picker and writes the mapped prefs onto the machine. */
  async syncModelPrefs(row: MachineRow): Promise<boolean> {
    if (!this.enabled || row.state !== "running") return false;
    const hub = this.hub();
    const machine = this.upstream(row);
    const [hubSettings, hubConfig, machineSettings, machineConfig] = await Promise.all([
      t3Call(hub.url, hub.token, "server.getSettings", {}),
      t3Call(hub.url, hub.token, "server.getConfig", {}),
      t3Call(machine.url, machine.token, "server.getSettings", {}),
      t3Call(machine.url, machine.token, "server.getConfig", {}),
    ]);
    // Applied by T3 at once: a machine with agents at work needs no restart. Editing the file would.
    if (machineSettings?.threadGroupsEnabled === false) {
      await t3Call(machine.url, machine.token, "server.updateSettings", { patch: { threadGroupsEnabled: true } });
      log("hub.thread_groups_on", { id: row.id, name: row.name });
    }
    if (!catalogsReady(hubConfig, machineSettings, machineConfig)) return false;
    const mapped = mapModelPrefs(hubSettings, hubConfig, machineSettings, machineConfig);
    for (const upsert of mapped.customModelUpserts) {
      await t3Call(machine.url, machine.token, "server.updateSettings", {
        patch: {},
        providerInstanceMutation: { operation: "upsert", instanceId: upsert.instanceId, instance: upsert.instance },
      });
    }
    const prefsChanged =
      !sameFavorites(machineSettings?.favorites, mapped.favorites) ||
      !samePrefs(machineSettings?.providerModelPreferences, mapped.providerModelPreferences);
    if (prefsChanged) {
      await t3Call(machine.url, machine.token, "server.updateSettings", {
        patch: { favorites: mapped.favorites, providerModelPreferences: mapped.providerModelPreferences },
      });
    }
    if (prefsChanged || mapped.customModelUpserts.length > 0) {
      log("hub.model_prefs", {
        id: row.id,
        name: row.name,
        favorites: mapped.favorites.length,
        customModels: mapped.customModelUpserts.length,
      });
    }
    return true;
  }

  /** Removes the machine from every target; one that cannot be reached keeps a link that expires. */
  async unlink(row: MachineRow) {
    if (!row.environmentId) return;
    for (const target of this.targets) {
      await t3Call(target.url, target.token, "peerLinks.unlink", { environmentId: row.environmentId }).catch((error) =>
        log("hub.unlink_failed", { id: row.id, target: target.name, error: errorMessage(error) }),
      );
    }
  }

  /** The hub's live projects that have a git remote, pinned first, then most recently used. */
  async projects(): Promise<HubProject[]> {
    return shellProjects(this.hub());
  }

  /** The hub project `ref` names (id, name, path or repository), or a 404. */
  async findProject(ref: string): Promise<HubProject> {
    const project = matchProject(await this.projects(), ref);
    if (!project) throw new HttpError(404, `no project ${ref} with a git remote on the hub`, "project_not_found");
    return project;
  }

  /**
   * Adds a hub project to a machine: cloned over HTTPS on the machine (progress shows in T3 Code),
   * then the env files written in. Returns the files that could not be copied, with the reason.
   * One the machine already has is returned as it is, with `existing`.
   */
  async addProject(machine: string, projectRef: string): Promise<{ project: string; projectId: string; existing: boolean; failed: string[] }> {
    const project = await this.findProject(projectRef);
    let row = this.machines.get(machine);
    if (row.state !== "running") row = await this.machines.wake(row.id, "add project");
    const hub = this.hub();
    const upstream = this.upstream(row);
    const there = (await shellProjects(upstream)).find((p) => p.repository !== null && p.repository === project.repository && p.subdirectory === project.subdirectory);
    if (there) {
      this.rememberProject(row, project, there.id);
      log("hub.project_exists", { machine: row.name, project: project.name });
      return { project: project.name, projectId: there.id, existing: true, failed: [] };
    }
    const files = await this.filesToCopy(hub, project);
    const config = await t3Call(upstream.url, upstream.token, "server.getConfig", {});
    const started = await t3Call(upstream.url, upstream.token, "projectClone.start", {
      projectId: randomUUID(),
      title: project.name,
      createdAt: new Date().toISOString(),
      remoteUrl: httpsCloneUrl(project.remoteUrl),
      destinationPath: cloneDestination(config?.settings ?? {}, project),
    });
    const projectId: string = started?.projectId ?? "";
    const cwd: string = started?.cwd ?? "";
    const outcome = await t3SubscribeUntil(upstream.url, upstream.token, "subscribeProjectClones", {}, CLONE_TIMEOUT_MS, (clones: Json) => {
      const clone = (Array.isArray(clones) ? clones : (clones?.clones ?? [])).find((c: Json) => c?.projectId === projectId);
      if (!clone) return undefined;
      if (clone.phase === "done") return { ok: true as const };
      if (clone.phase === "failed") return { ok: false as const, error: String(clone.error ?? "the clone failed") };
      if (clone.phase === "cancelled") return { ok: false as const, error: "the clone was cancelled in T3 Code" };
      return undefined;
    });
    if (!outcome) throw new HttpError(504, "T3 stopped reporting the clone", "clone_timeout");
    if (!outcome.ok) throw new HttpError(502, `clone failed: ${outcome.error}`, "clone_failed");
    const failed = [...files.failed];
    for (const [path, contents] of files.files) {
      const relativePath = project.subdirectory ? `${project.subdirectory}/${path}` : path;
      await t3Call(upstream.url, upstream.token, "projects.writeFile", { cwd, relativePath, contents }).catch((error) =>
        failed.push(`${path}: ${errorMessage(error)}`),
      );
    }
    log("hub.project_added", { machine: row.name, project: project.name, files: files.files.length, failed: failed.length });
    this.rememberProject(row, project, projectId);
    return { project: project.name, projectId, existing: false, failed };
  }

  private rememberProject(row: MachineRow, project: HubProject, projectId: string) {
    this.machines.store.db
      .prepare(
        "INSERT INTO machine_projects (machine_id, hub_project, project_id, name, repository, added_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(machine_id, hub_project) DO UPDATE SET project_id = excluded.project_id, added_at = excluded.added_at",
      )
      .run(row.id, project.id, projectId, project.name, project.repository, Date.now());
  }

  /** The ignored files T3 Code's dialog selects by default (env files), with their contents. */
  private async filesToCopy(hub: { url: string; token: string }, project: HubProject) {
    const listed = await t3Call(hub.url, hub.token, "projects.listIgnoredFiles", { cwd: project.path });
    const files: [string, string][] = [];
    const failed: string[] = [];
    for (const file of listed?.files ?? []) {
      if (typeof file?.path !== "string" || typeof file?.byteLength !== "number" || !copiedByDefault(file.path, file.byteLength)) continue;
      try {
        const read = await t3Call(hub.url, hub.token, "projects.readFile", { cwd: project.path, relativePath: file.path });
        if (read?.truncated === true) failed.push(`${file.path}: too large to copy`);
        else files.push([file.path, String(read?.contents ?? "")]);
      } catch (error) {
        failed.push(`${file.path}: ${errorMessage(error)}`);
      }
    }
    return { files, failed };
  }
}

/** A T3 server's live projects that have a git remote. */
async function shellProjects(t3: { url: string; token: string }): Promise<HubProject[]> {
  const res = await fetch(`${t3.url}/api/orchestration/shell?omitIdleSubagents=1&omitOlderSettled=1`, {
    headers: { authorization: `Bearer ${t3.token}`, "x-t3-orchestration-protocol": "2" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new HttpError(502, `T3 project list: HTTP ${res.status}`, "hub_error");
  return cloneable(await res.json());
}

/** The project `ref` names: id, name, path, repository (`github.com/owner/repo`) or `owner/repo`. */
export function matchProject(projects: HubProject[], ref: string): HubProject | undefined {
  const repo = ref.toLowerCase().replace(/\.git$/, "");
  return (
    projects.find((p) => p.id === ref || p.name === ref || p.path === ref || p.repository === ref) ??
    (/^[^/\s]+\/[^/\s]+$/.test(repo) ? projects.find((p) => p.repository?.toLowerCase().endsWith(`/${repo}`)) : undefined)
  );
}

/** T3's `repositoryGroupingKeyOf`: what its sidebar groups checkouts by. */
const repoKey = (p: Json): string | null => p?.repositoryIdentity?.origin?.canonicalKey ?? p?.repositoryIdentity?.canonicalKey ?? null;

/** The shell's live projects that have a remote, pinned first, then most recently used. */
export function cloneable(shell: Json): HubProject[] {
  const rows = (Array.isArray(shell?.projects) ? shell.projects : []).filter((p: Json) => p?.archivedAt == null && p?.deletedAt == null);
  const out = rows
    .map((p: Json) => {
      const identity = p?.repositoryIdentity;
      const remoteUrl = identity?.origin?.remoteUrl ?? identity?.locator?.remoteUrl;
      if (typeof remoteUrl !== "string" || typeof p?.workspaceRoot !== "string" || typeof p?.id !== "string") return null;
      return {
        id: p.id,
        name: String(p.title ?? ""),
        path: p.workspaceRoot,
        repository: repoKey(p),
        remoteUrl,
        subdirectory: subdirectory(identity?.rootPath, p.workspaceRoot),
        pinned: p.pinnedAt != null,
        updatedAt: String(p.updatedAt ?? ""),
      };
    })
    .filter((p: Json) => p !== null) as (HubProject & { pinned: boolean; updatedAt: string })[];
  out.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
  return out.map(({ pinned: _p, updatedAt: _u, ...p }) => p);
}

/** T3's `projectSubdirectory`. */
export function subdirectory(repositoryRoot: string | undefined, workspaceRoot: string): string {
  if (!repositoryRoot) return "";
  const prefix = repositoryRoot.replace(/[/\\]+$/, "");
  if (!workspaceRoot.startsWith(prefix)) return "";
  const rest = workspaceRoot.slice(prefix.length);
  return /^[/\\]/.test(rest) ? rest.slice(1).replace(/\\/g, "/") : "";
}

/** Where T3's dialog clones to by default (`getCloneDestinationPath`). */
export function cloneDestination(settings: Json, project: Pick<HubProject, "remoteUrl" | "repository">): string {
  const raw = String(settings?.addProjectBaseDirectory ?? "").trim();
  let base = "~/";
  if (raw) {
    const anchored = raw === "~" || /^[/~]/.test(raw) || raw === "." || raw === ".." || raw.startsWith("./") || raw.startsWith("../");
    base = anchored ? raw : `~/${raw}`;
    if (!base.endsWith("/")) base += "/";
  }
  const folder = settings?.ghqCloneLayout === true && project.repository ? project.repository : cloneDirectoryName(project.remoteUrl);
  return `${base}${folder}`;
}

/** T3's `getCloneDirectoryName`: the URL's last path segment without `.git`. */
export function cloneDirectoryName(url: string): string {
  const clean = url.split(/[?#]/)[0]!.trim();
  const last = clean.split(/[/\\:]/).filter((s) => s.trim()).pop() ?? "";
  return last.endsWith(".git") ? last.slice(0, -4) : last;
}

/** "Clone over HTTPS": a new machine has no SSH key; on boat, HTTPS uses boat's GitHub sign-in. */
export function httpsCloneUrl(url: string): string {
  const u = url.trim();
  let host: string | undefined;
  let path: string | undefined;
  if (u.startsWith("ssh://")) {
    let rest = u.slice(6);
    const at = rest.indexOf("@");
    if (at >= 0) rest = rest.slice(at + 1);
    const slash = rest.indexOf("/");
    host = (slash >= 0 ? rest.slice(0, slash) : rest).split(":")[0];
    path = slash >= 0 ? rest.slice(slash + 1) : "";
  } else if (!u.includes("://")) {
    const colon = u.indexOf(":");
    if (colon > 0) {
      const userHost = u.slice(0, colon);
      const h = userHost.includes("@") ? userHost.slice(userHost.indexOf("@") + 1) : userHost;
      const p = u.slice(colon + 1);
      if (h && !p.startsWith("/")) {
        host = h;
        path = p;
      }
    }
  }
  return host && path ? `https://${host}/${path}` : u;
}

/** T3's `isDefaultCopiedFile`: env files, up to 1 MiB. */
export function copiedByDefault(path: string, byteLength: number): boolean {
  const name = path.split("/").pop() ?? path;
  const env = name === ".env" || name === ".envrc" || name === ".dev.vars" || (name.startsWith(".env.") && name.length > 5);
  return env && byteLength <= MAX_ENV_FILE_BYTES;
}
