import { describe, expect, it } from "bun:test";
import { joinFrame, splitFrame } from "../src/daemon/proxy/frames.ts";
import * as classify from "../src/policies/classify.ts";
import { RPC_METHODS } from "../src/policies/generated/rpc.ts";
import { REVIEWED_RPCS } from "../src/policies/reviewed.ts";
import { expired, flagsFromPayload, flagsFromQuery, flagsKey, flagsQuery, plan } from "../src/daemon/proxy/threads.ts";
import { recordConfigEvent, refreshServerTime, sanitizeServerConfig } from "../src/daemon/proxy/cache.ts";
import { withCodexProvider } from "../src/watchdog/codex.ts";
import { classifyThreads, coresUsed, cpuTicks, isCloudService, waitsOnPerson, type ShellThread } from "../src/watchdog/logic.ts";
import { cloneDestination, cloneDirectoryName, copiedByDefault, httpsCloneUrl, matchProject, subdirectory, cloneable, type HubProject } from "../src/daemon/hub.ts";

describe("frame parts", () => {
  it("joins parts and passes whole frames through", () => {
    const parts: string[] = [];
    expect(joinFrame(parts, "\u001e{\"a\":")).toBeNull();
    expect(joinFrame(parts, "1}")).toBe('{"a":1}');
    expect(joinFrame(parts, "{}")).toBe("{}");
  });
  it("splits like T3 and joins back", () => {
    const text = "x".repeat(100);
    const pieces = splitFrame(text, 30);
    expect(pieces).toHaveLength(4);
    const parts: string[] = [];
    const out = pieces.map((p) => joinFrame(parts, p)).filter((x) => x !== null);
    expect(out).toEqual([text]);
  });
});

describe("rpc policies", () => {
  it("every vendored RPC was reviewed", () => {
    const reviewed = new Set<string>(REVIEWED_RPCS);
    expect(Object.keys(RPC_METHODS).filter((m) => !reviewed.has(m))).toEqual([]);
  });
  it("side information is what a chat shows, not what a person asks for", () => {
    expect(classify.isSideInfo("vcs.listRefs", { cwd: "/w", limit: 100 })).toBe(true);
    expect(classify.isSideInfo("vcs.listRefs", { cwd: "/w", query: "main", limit: 10 })).toBe(true);
    expect(classify.servesLastSeen("vcs.listRefs", { cwd: "/w", query: "ma", limit: 100 })).toBe(false);
    expect(classify.isSideInfo("review.getDiffPreview", { metadataOnly: true, sourceKind: "branch-range" })).toBe(true);
    expect(classify.isSideInfo("orchestration.getOlderSettledThreads", { limit: 0 })).toBe(true);
    expect(classify.isSideInfo("orchestration.getOlderSettledThreads", { limit: 25 })).toBe(false);
  });
  it("probes in a person's shape are not probes", () => {
    expect(classify.isBackgroundProbe("server.searchAcpRegistry", { query: "" })).toBe(true);
    expect(classify.isBackgroundProbe("server.searchAcpRegistry", { query: "cla" })).toBe(false);
    expect(classify.isBackgroundProbe("server.refreshProviders", {})).toBe(true);
    expect(classify.isBackgroundProbe("server.refreshProviders", { reloadSecrets: true })).toBe(false);
  });
  it("user actions are an allow-list", () => {
    for (const tag of ["orchestration.dispatchCommand", "terminal.open", "sourceControl.star", "preview.open", "pullRequests.comment"]) {
      expect(classify.isUserAction(tag, {}), tag).toBe(true);
    }
    for (const tag of ["server.reportClientActivity", "preview.list", "device.detail", "terminal.observe", "server.refreshUsageRates", "assets.createUrl"]) {
      expect(classify.isUserAction(tag, {}), tag).toBe(false);
    }
    expect(classify.isUserAction("device.list", { retryHostId: "h" })).toBe(true);
    expect(classify.recordedUnary("device.list", { retryHostId: "h" })).toBe(false);
  });
  it("void signals and silent streams", () => {
    expect(classify.isVoidSignal("server.reportClientActivity")).toBe(true);
    expect(classify.isVoidSignal("pullRequests.invalidate")).toBe(true);
    expect(classify.SILENT_STREAMS).toContain("orchestration.subscribePromptSuggestion");
    expect(classify.recordedStream("subscribeServerConfig")).toBe("config");
    expect(classify.recordedStream("orchestration.subscribeCommandOutput")).toBe("final");
    expect(classify.isSubscription("terminal.attach")).toBe(true);
  });
  it("classified tags exist in the vendored contract", () => {
    const known = new Set(Object.keys(RPC_METHODS));
    for (const tag of [...classify.SILENT_STREAMS, "subscribeServerConfig", "server.probe", "orchestration.subscribeShell", "orchestration.subscribeThread"]) {
      expect(known.has(tag), tag).toBe(true);
    }
  });
});

describe("thread store", () => {
  it("flags agree between socket and HTTP", () => {
    const flags = flagsFromPayload({ acceptBoundedSnapshot: true, acceptDeferredWork: true, acceptCompactIds: true })!;
    expect(flagsKey(flags)).toBe("1001");
    expect(flagsFromQuery(new URLSearchParams(flagsQuery(flags)))).toEqual(flags);
    expect(flagsFromPayload({ acceptDedupedBodies: true })).toBeNull();
  });
  it("only long-settled chats expire", () => {
    const now = Date.parse("2026-11-16T12:00:00Z");
    expect(expired({ settledOverride: "settled", settledAt: "2026-11-13T11:59:00.000Z" }, now)).toBe(true);
    expect(expired({ settledOverride: "settled", settledAt: "2026-11-14T12:00:00.000Z" }, now)).toBe(false);
    expect(expired({ settledOverride: "active", settledAt: "2026-11-01T00:00:00.000Z" }, now)).toBe(false);
  });
  it("plans the shell's chats newest first, skipping unknown sequences", () => {
    const shell = {
      threads: [
        { id: "old", updatedAt: "2026-11-10T00:00:00.000Z" },
        { id: "new", updatedAt: "2026-11-15T00:00:00.000Z" },
        { id: "unseen", updatedAt: "2026-11-16T00:00:00.000Z" },
      ],
    };
    expect(plan(shell, { old: 3, new: 9 }, Date.parse("2026-11-16T12:00:00Z"))).toEqual([
      { thread: "new", sequence: 9 },
      { thread: "old", sequence: 3 },
    ]);
  });
});

describe("server config recording", () => {
  it("folds provider deltas into the snapshot and replaces other events", () => {
    const items: any[] = [{ type: "snapshot", config: { providers: [{ instanceId: "a", status: "ok", models: [1] }], directEndpoints: ["x"], serverTime: "t" } }];
    recordConfigEvent(items, { type: "providerStatusDeltas", payload: { providers: [{ instanceId: "a", status: "error" }] } });
    expect(items[0].config.providers).toEqual([{ instanceId: "a", status: "error", models: [1] }]);
    recordConfigEvent(items, { type: "settingsUpdated", payload: { v: 1 } });
    recordConfigEvent(items, { type: "settingsUpdated", payload: { v: 2 } });
    expect(items.filter((i) => i.type === "settingsUpdated")).toEqual([{ type: "settingsUpdated", payload: { v: 2 } }]);
    sanitizeServerConfig(items[0].config);
    expect(items[0].config.directEndpoints).toBeUndefined();
    refreshServerTime(items[0]);
    expect(items[0].config.serverTime).not.toBe("t");
  });
});

describe("codex provider config", () => {
  const boat = `# >>> ascii computer use >>>\n[mcp_servers.computer]\ncommand = "x"\n# <<< ascii computer use <<<\n`;
  it("puts the top-level key first and keeps boat's block", () => {
    const out = withCodexProvider(boat, "http://ccs:9317");
    expect(out.indexOf('model_provider = "ccs"')).toBeLessThan(out.indexOf("[mcp_servers.computer]"));
    expect(out).toContain('base_url = "http://ccs:9317/v1"');
    expect(out).toContain("[mcp_servers.computer]");
  });
  it("is idempotent and removable", () => {
    const once = withCodexProvider(boat, "http://ccs:9317");
    expect(withCodexProvider(once, "http://ccs:9317")).toBe(once);
    expect(withCodexProvider(once, null)).toBe(boat);
    expect(withCodexProvider("", "http://c")).toContain("[model_providers.ccs]");
  });
});

describe("watchdog idleness", () => {
  const none = () => new Set<string>();
  it("counts runs, not prompts that wait on a person", () => {
    const threads: ShellThread[] = [
      { id: "a", status: "running", activeRunId: "r1" },
      { id: "b", status: "waiting", activeRunId: "r2", pendingRuntimeRequest: { kind: "approval", blocking: true } },
      { id: "c", status: "idle" },
    ];
    expect(classifyThreads(threads, none)).toEqual({ threads: 1, subagents: 0, waiting: 1 });
  });
  it("a prompt with background work beside it still works", () => {
    const threads: ShellThread[] = [{ id: "b", status: "waiting", activeRunId: "r2", pendingRuntimeRequest: { kind: "approval" } }];
    expect(classifyThreads(threads, () => new Set(["b"])).threads).toBe(1);
  });
  it("a watched pull request holds the machine only while its checks run", () => {
    const watched = (awaited: boolean): ShellThread[] => [
      { id: "p", status: "idle", pendingBackgroundTasks: [{ taskId: "pull-request-watch:1", kind: "watch", awaited }] },
    ];
    expect(classifyThreads(watched(true), none).threads).toBe(1);
    expect(classifyThreads(watched(false), none).threads).toBe(0);
  });
  it("a delegated child's question goes to its parent agent", () => {
    expect(waitsOnPerson({ id: "x", pendingRuntimeRequest: { kind: "user_input" }, lineage: { relationshipToParent: "subagent" } })).toBe(false);
    expect(waitsOnPerson({ id: "x", pendingRuntimeRequest: { kind: "user_input" } })).toBe(true);
    expect(waitsOnPerson({ id: "x", pendingRuntimeRequest: { kind: "auth_refresh" } })).toBe(false);
    expect(waitsOnPerson({ id: "x", pendingRuntimeRequest: { kind: "approval", blocking: false } })).toBe(false);
  });
});

describe("hub projects", () => {
  it("clones where T3 would, over HTTPS", () => {
    expect(httpsCloneUrl("git@github.com:o/r.git")).toBe("https://github.com/o/r.git");
    expect(httpsCloneUrl("ssh://git@github.com:22/o/r.git")).toBe("https://github.com/o/r.git");
    expect(httpsCloneUrl("https://github.com/o/r")).toBe("https://github.com/o/r");
    expect(cloneDirectoryName("https://github.com/o/r.git")).toBe("r");
    expect(cloneDestination({}, { remoteUrl: "git@github.com:o/r.git", repository: "github.com/o/r" })).toBe("~/r");
    expect(cloneDestination({ addProjectBaseDirectory: "code", ghqCloneLayout: true }, { remoteUrl: "x", repository: "github.com/o/r" })).toBe("~/code/github.com/o/r");
    expect(subdirectory("/w/repo", "/w/repo/apps/web")).toBe("apps/web");
    expect(subdirectory("/w/repo", "/w/repo2")).toBe("");
  });
  it("copies env files by default", () => {
    expect(copiedByDefault(".env", 10)).toBe(true);
    expect(copiedByDefault("apps/web/.env.local", 10)).toBe(true);
    expect(copiedByDefault(".env.", 10)).toBe(false);
    expect(copiedByDefault("notes.env", 10)).toBe(false);
    expect(copiedByDefault(".env", 2 * 1024 * 1024)).toBe(false);
  });
  it("lists live projects with a remote, pinned first", () => {
    const shell = {
      projects: [
        { id: "1", title: "a", workspaceRoot: "/a", updatedAt: "2026-01-02", repositoryIdentity: { origin: { remoteUrl: "u1", canonicalKey: "k1" } } },
        { id: "2", title: "b", workspaceRoot: "/b", updatedAt: "2026-01-01", pinnedAt: "x", repositoryIdentity: { locator: { remoteUrl: "u2" }, canonicalKey: "k2" } },
        { id: "3", title: "c", workspaceRoot: "/c", repositoryIdentity: {} },
        { id: "4", title: "d", workspaceRoot: "/d", archivedAt: "x", repositoryIdentity: { origin: { remoteUrl: "u4" } } },
      ],
    };
    expect(cloneable(shell).map((p) => p.id)).toEqual(["2", "1"]);
  });
});

describe("matchProject", () => {
  const project = (id: string, name: string, repository: string): HubProject => ({ id, name, path: `/p/${id}`, repository, remoteUrl: "", subdirectory: "" });
  const projects = [project("1", "educup-os", "github.com/educup/educup-os"), project("2", "os", "github.com/other/os")];

  it("takes an id, a name, a full repository or owner/repo", () => {
    for (const ref of ["1", "educup-os", "github.com/educup/educup-os", "educup/educup-os", "Educup/Educup-OS", "educup/educup-os.git"]) {
      expect(matchProject(projects, ref)?.id).toBe("1");
    }
  });

  it("does not match part of a name", () => {
    expect(matchProject(projects, "up-os")).toBeUndefined();
    expect(matchProject(projects, "cup/educup-os")).toBeUndefined();
  });
});

describe("the watchdog's CPU load", () => {
  const sample = (busy: number, total: number, atMs: number, services: Record<string, number> = {}) => ({ busy, total, atMs, services, stolen: 0 });

  it("leaves out idle time, disk waits and other machines' work", () => {
    expect(cpuTicks("cpu  10 1 9 70 5 1 4 100 3 3\ncpu0 1")).toEqual({ busy: 25, stolen: 100, total: 200 });
  });

  it("counts the machine's own work in cores", () => {
    expect(coresUsed(sample(0, 0, 0), sample(500, 2000, 5000), 4)).toBeCloseTo(1);
  });

  it("does not count the cloud's own services", () => {
    // Two of four cores busy for 5 s, 1.8 of them loading and saving the disk.
    const before = sample(0, 0, 0, { "ascii-lazyfs-1.service": 1_000_000 });
    const after = sample(1000, 2000, 5000, { "ascii-lazyfs-1.service": 9_000_000, "ascii-capture-1.scope": 1_000_000 });
    expect(coresUsed(before, after, 4)).toBeCloseTo(0.2);
    expect(coresUsed(sample(0, 0, 0, { x: 0 }), sample(0, 2000, 5000, { x: 9e9 }), 4)).toBe(0);
  });

  it("splits stolen time between the services and the machine's own work", () => {
    // Read on an idle machine: 1.96 cores wanted, 1.08 of them stolen, 1.43 for boat's services.
    const before = { busy: 0, stolen: 0, total: 0, atMs: 0, services: { "ascii-agent.service": 0 } };
    const after = { busy: 220, stolen: 270, total: 1000, atMs: 1000, services: { "ascii-agent.service": 1_430_000 } };
    expect(coresUsed(before, after, 4)).toBeCloseTo(0.24, 2);
  });

  it("knows boat's services from the user's", () => {
    expect(["ascii-agent.service", "ascii-lazyfs-1798.service", "ariana-fswatch.service", "ascii-capture-fcb5cdaf8d6b.scope"].every(isCloudService)).toBe(true);
    expect(["docker.service", "containerd.service", "docker-1.scope"].some(isCloudService)).toBe(false);
  });
});
