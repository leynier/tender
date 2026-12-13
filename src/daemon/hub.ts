// The hub: the T3 server on the same computer as tender. Machines are linked into it, so its
// agents can work on them (delegate_task, the thread tools), and its projects can be added to a
// machine the way T3 Code's "Add to another machine" does. Ported from t3boat (MIT, Pau Kraft):
// machine/link.rs, machine/projects.rs and projects.rs.

import { randomUUID } from "node:crypto";
import type { Config } from "./config.ts";
import type { Machines } from "./machines.ts";
import type { MachineRow } from "./store.ts";
import { HttpError } from "../shared/http.ts";
import { errorMessage, log } from "../shared/log.ts";
import { t3Call, t3SubscribeUntil } from "../shared/t3rpc.ts";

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

export class Hub {
  private readonly config: Config;
  private readonly machines: Machines;
  private readonly token: string | undefined;

  constructor(config: Config, machines: Machines, token: string | undefined) {
    this.config = config;
    this.machines = machines;
    this.token = token;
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

  /** Where the hub reaches a machine: its proxy, never the machine directly. */
  private proxyUrl(row: MachineRow) {
    return `http://${this.config.linkHost}:${row.port}`;
  }

  /** Links a running machine into the hub, unless a link with a week or more left exists. */
  async ensureLinked(row: MachineRow): Promise<void> {
    if (!this.enabled || row.state !== "running" || !row.environmentId) return;
    if (row.linkExpiresAt !== null && row.linkExpiresAt - Date.now() > RENEW_BEFORE_MS) return;
    const hub = this.hub();
    if (!this.linksEnabled) {
      // Links need the setting on at both ends (Settings → Labs); machines have it from provisioning.
      await t3Call(hub.url, hub.token, "server.updateSettings", { patch: { linkedEnvironmentsEnabled: true } });
      this.linksEnabled = true;
      log("hub.links_enabled", {});
    }
    const { links } = await t3Call(hub.url, hub.token, "peerLinks.list", {});
    const existing = (links ?? []).find((l: Json) => l.environmentId === row.environmentId);
    const existingExpiry = existing?.expiresAt ? Date.parse(existing.expiresAt) : 0;
    if (existingExpiry - Date.now() > RENEW_BEFORE_MS) {
      this.machines.store.updateMachine(row.id, { linkExpiresAt: existingExpiry });
      return;
    }
    const upstream = this.upstream(row);
    const res = await fetch(`${upstream.url}/api/auth/pairing-token`, {
      method: "POST",
      headers: { authorization: `Bearer ${upstream.token}`, "content-type": "application/json" },
      body: JSON.stringify({ label: "tender link", scopes: LINK_SCOPES }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`pairing token: HTTP ${res.status}`);
    const { credential } = (await res.json()) as { credential: string };
    const link = await t3Call(hub.url, hub.token, "peerLinks.link", {
      url: this.proxyUrl(row),
      pairingCode: credential,
      access: LINK_ACCESS,
      // No expectedEnvironmentId: T3 then refuses loopback addresses outright. Checked below instead.
      expectedLabel: row.name,
    });
    if (link?.environmentId && link.environmentId !== row.environmentId) {
      await t3Call(hub.url, hub.token, "peerLinks.unlink", { environmentId: link.environmentId }).catch(() => {});
      throw new Error(`${this.proxyUrl(row)} answered as another environment`);
    }
    const expiresAt = link?.expiresAt ? Date.parse(link.expiresAt) : Date.now() + 30 * 24 * 60 * 60_000;
    this.machines.store.updateMachine(row.id, { linkExpiresAt: expiresAt });
    log("hub.linked", { id: row.id, name: row.name, expiresAt: new Date(expiresAt).toISOString() });
  }

  private readonly linking = new Set<string>();
  /** Turned on once per run (Settings → Labs → linked environments); idempotent in T3. */
  private linksEnabled = false;

  /** Links in the background; a failure is logged and retried on the machine's next change. */
  linkSoon(row: MachineRow) {
    if (!this.enabled || row.state !== "running" || this.linking.has(row.id)) return;
    if (row.linkExpiresAt !== null && row.linkExpiresAt - Date.now() > RENEW_BEFORE_MS) return;
    const last = this.lastAttempt.get(row.id) ?? 0;
    if (Date.now() - last < 10 * 60_000) return;
    this.lastAttempt.set(row.id, Date.now());
    this.linking.add(row.id);
    void this.ensureLinked(row)
      .catch((error) => log("hub.link_failed", { id: row.id, error: errorMessage(error) }))
      .finally(() => this.linking.delete(row.id));
  }
  private readonly lastAttempt = new Map<string, number>();

  async unlink(row: MachineRow) {
    if (!this.enabled || !row.environmentId) return;
    const hub = this.hub();
    await t3Call(hub.url, hub.token, "peerLinks.unlink", { environmentId: row.environmentId }).catch((error) =>
      log("hub.unlink_failed", { id: row.id, error: errorMessage(error) }),
    );
  }

  /** The hub's live projects that have a git remote, pinned first, then most recently used. */
  async projects(): Promise<HubProject[]> {
    const hub = this.hub();
    const res = await fetch(`${hub.url}/api/orchestration/shell?omitIdleSubagents=1&omitOlderSettled=1`, {
      headers: { authorization: `Bearer ${hub.token}`, "x-t3-orchestration-protocol": "2" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new HttpError(502, `hub shell: HTTP ${res.status}`, "hub_error");
    return cloneable(await res.json());
  }

  /**
   * Adds a hub project to a machine: cloned over HTTPS on the machine (progress shows in T3 Code),
   * then the env files written in. Returns the files that could not be copied, with the reason.
   */
  async addProject(machine: string, projectRef: string): Promise<{ project: string; projectId: string; failed: string[] }> {
    const projects = await this.projects();
    const project = projects.find((p) => p.id === projectRef || p.name === projectRef || p.path === projectRef || p.repository === projectRef);
    if (!project) throw new HttpError(404, `no project ${projectRef} with a git remote on the hub`, "project_not_found");
    let row = this.machines.get(machine);
    if (row.state !== "running") row = await this.machines.wake(row.id, "add project");
    const hub = this.hub();
    const files = await this.filesToCopy(hub, project);
    const upstream = this.upstream(row);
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
    return { project: project.name, projectId, failed };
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

/** "Clone over HTTPS": a new machine has no SSH key; HTTPS uses boat's GitHub sign-in. */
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
