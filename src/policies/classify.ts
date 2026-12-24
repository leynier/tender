// What the proxy may do with each T3 RPC while the machine sleeps. Anything not listed needs the
// live machine: unknown methods wake it, which is always safe.
// Ported from t3boat's proxy/classify.rs (MIT, Pau Kraft).

type Payload = Record<string, unknown> | null | undefined;
const field = (payload: Payload, key: string): unknown => (payload && typeof payload === "object" ? payload[key] : undefined);
const isNullish = (value: unknown) => value === undefined || value === null;

/** Answered locally while asleep: fire-and-forget signals whose result is void. */
const VOID_SIGNALS = ["pullRequests.invalidate", "vcs.refreshBranch"];

/** `*.report*` calls are the app describing itself, never a request for work. */
export const isVoidSignal = (tag: string) => VOID_SIGNALS.includes(tag) || tag.includes(".report");

/**
 * Live tails that carry nothing while asleep: held open, silent. `subscribePreviewEvents` replayed
 * would reopen tabs of an earlier session; no install runs on a sleeping machine.
 */
export const SILENT_STREAMS = [
  "orchestration.subscribePromptSuggestion",
  "provider.install.subscribe",
  "subscribePreviewEvents",
  // The client telling the server its theme for HTML previews: a stream of `true`, nothing to show.
  "subscribeHtmlPreviewTheme",
];

/** Calls T3 Code makes on its own. While asleep they get their last answer from any epoch, or fail. */
const BACKGROUND_PROBES = [
  "server.refreshProviders",
  "server.discoverSourceControl",
  "server.searchAcpRegistry",
  "agentSessions.scan",
  "vcs.refreshStatus",
  "assets.createUrl",
  "filesystem.getMetadata",
  // Read from every environment at once by the usage page and by a search: one of those must not
  // wake the whole fleet. T3 Code shows the other environments' answers and says which one is missing.
  "server.getUsageSummary",
  "orchestration.searchThreads",
];

/** A background probe in the shape T3 Code sends on its own; in any other a person asked. */
export function isBackgroundProbe(tag: string, payload: Payload): boolean {
  if (!BACKGROUND_PROBES.includes(tag)) return false;
  if (tag === "server.searchAcpRegistry") return field(payload, "query") === "";
  if (tag === "server.refreshProviders") return field(payload, "reloadSecrets") !== true;
  return true;
}

/** Thread UI writes that may wait for the next wake; the server dedupes them by `commandId`. */
export const DEFERRABLE_COMMANDS = ["thread.visit", "thread.mark-unread"];
/** A message sent to a sleeping machine: accepted at once, delivered as the wake completes. */
export const WAKING_COMMANDS = ["message.dispatch"];

export type Recording = "all" | "latest" | "config" | "final";

/** Snapshot-first subscriptions whose recorded items replay to a fresh subscriber. */
export function recordedStream(tag: string): Recording | null {
  switch (tag) {
    case "subscribeServerConfig":
      return "config";
    case "subscribeServerLifecycle":
    case "subscribeAuthAccess":
    case "subscribeResourceTelemetry":
    case "subscribeTerminalMetadata":
    case "subscribeVcsStatus":
    case "subscribeVcsBranch":
    case "pullRequests.subscribeRefreshes":
    case "pullRequests.subscribeLinkedThreadRefreshes":
      return "all";
    case "scheduledTasks.subscribe":
    case "homeWidgets.subscribe":
    case "workflows.counts":
    case "subscribeProjectClones":
    case "subscribeDeviceState":
    case "subscribeDiscoveredLocalServers":
      return "latest";
    case "orchestration.subscribeCommandOutput":
      return "final";
    default:
      return null;
  }
}

/** Streams every connect opens. Replayed even without a capture: connecting must never wake. */
export const isConnectionStream = (tag: string) =>
  ["subscribeServerConfig", "subscribeServerLifecycle", "subscribeAuthAccess", "subscribeProjectClones", "subscribeDeviceState"].includes(tag);

const isDeviceListAction = (tag: string, payload: Payload) =>
  tag === "device.list" && (!isNullish(field(payload, "retryHostId")) || !isNullish(field(payload, "updateTool")));

const RECORDED_UNARY = new Set([
  "server.getConfig",
  "server.getHostResources",
  "server.listAcpRegistryProviders",
  "peerLinks.list",
  "peerLinks.names",
  "cloud.getRelayClientStatus",
  "orchestration.getTurnDiff",
  "orchestration.getFullThreadDiff",
  "orchestration.getArchivedShellSnapshot",
  "orchestration.getThreadFamily",
  "orchestration.getThreadTitles",
  "orchestration.getThreadLinkMetadata",
  "orchestration.getWorktreeThreadIds",
  "orchestration.getOlderSettledThreads",
  "orchestration.getTurnItem",
  "mcpApps.toolInfo",
  "mcpApps.readResource",
  "projects.listEntries",
  "projects.readFile",
  "filesystem.browse",
  "review.getBranchCommits",
  "review.getDiffPreview",
  "review.getDiffFileContents",
  "vcs.listRefs",
  "pullRequests.list",
  "pullRequests.listStats",
  "pullRequests.summary",
  "pullRequests.detail",
  "pullRequests.checks",
  "pullRequests.artifacts",
  "pullRequests.routing",
  "sourceControl.lookupRepository",
  "sourceControl.publishHost",
  "device.list",
  // Newer than t3boat's list: reads T3 Code makes on its own as it connects or opens a chat.
  "server.getProviderRuntimeModeLimits",
  "mcpGateway.servers",
  "mcpGateway.serverIcons",
  "issues.summaries",
  "issueTrackers.list",
  "sourceControl.appAccess",
  "pullRequests.filterOptions",
  "tools.list",
  "tools.agentMcpServers",
  "workspace.layoutCommands",
  "workspace.listFolders",
]);

/** Reads T3 Code sends on its own that are newer than t3boat: last seen, else a wake. */
const AUTO_READS = new Set(["server.getProviderRuntimeModeLimits", "mcpGateway.servers", "mcpGateway.serverIcons", "issues.summaries", "issueTrackers.list", "sourceControl.appAccess", "pullRequests.filterOptions", "tools.list", "tools.agentMcpServers", "workspace.layoutCommands", "workspace.listFolders"]);

/** Unary reads whose last answer stays true while nothing changes on the machine, and the probes. */
export const recordedUnary = (tag: string, payload: Payload) =>
  !isDeviceListAction(tag, payload) && (BACKGROUND_PROBES.includes(tag) || RECORDED_UNARY.has(tag));

/** What T3 Code asks for on its own as it starts and as a chat opens. Never worth a wake. */
const SIDE_INFO = [
  "subscribeVcsStatus",
  "subscribeVcsBranch",
  "subscribeWorktreeSetup",
  "subscribeTerminalMetadata",
  "subscribeDiscoveredLocalServers",
  "preview.list",
  "pullRequests.subscribeRefreshes",
  "pullRequests.summary",
  "pullRequests.checks",
  "orchestration.getThreadLinkMetadata",
  // The app copies its telemetry level to every computer as it connects: it can wait.
  "server.setTelemetryTier",
];

export function isSideInfo(tag: string, payload: Payload): boolean {
  if (SIDE_INFO.includes(tag)) return true;
  switch (tag) {
    case "orchestration.getOlderSettledThreads":
      return field(payload, "limit") === 0;
    case "vcs.listRefs":
      return isNullish(field(payload, "cursor")) && (isNullish(field(payload, "query")) || field(payload, "limit") === 10);
    case "review.getDiffPreview":
      return field(payload, "metadataOnly") === true && field(payload, "sourceKind") === "branch-range";
    default:
      return false;
  }
}

/** Served as last seen, whatever the epoch; with nothing recorded those wake (a person waits). */
export function servesLastSeen(tag: string, payload: Payload): boolean {
  return (
    isSideInfo(tag, payload) ||
    [
      "peerLinks.list",
      // Sent on connect: the linked environments' names, to label linked threads.
      "peerLinks.names",
      "orchestration.getThreadTitles",
      "orchestration.getArchivedShellSnapshot",
      "orchestration.getOlderSettledThreads",
      "pullRequests.detail",
      "mcpApps.toolInfo",
      "mcpApps.readResource",
    ].includes(tag) ||
    (tag === "review.getDiffPreview" && field(payload, "metadataOnly") === true) ||
    AUTO_READS.has(tag)
  );
}

const USER_PREFIXES = ["terminal.", "provider.", "scheduledTasks.", "projectClone.", "worktreeSetup.", "preview.", "device."];
const USER_ACTIONS = new Set([
  "orchestration.dispatchCommand",
  "orchestration.launchThread",
  "orchestration.stopWorkflow",
  "orchestration.forceStopThread",
  "projects.writeFile",
  "projects.mutate",
  "projects.ensureScratch",
  "projects.createNew",
  "projects.createFromThread",
  "shell.openInEditor",
  "assets.persistChatAttachments",
  "attachments.createUploadUrl",
  "attachments.delete",
  "vcs.pull",
  "vcs.createWorktree",
  "vcs.removeWorktree",
  "vcs.createRef",
  "vcs.switchRef",
  "vcs.init",
  "git.runStackedAction",
  "git.preparePullRequestThread",
  "sourceControl.cloneRepository",
  "sourceControl.publishRepository",
  "sourceControl.signInStart",
  "sourceControl.signInWait",
  "sourceControl.signInCancel",
  "sourceControl.star",
  "server.updateSettings",
  "server.updateProvider",
  "server.upsertKeybinding",
  "server.removeKeybinding",
  "server.runStorageCleanup",
  "server.reclaimDatabaseSpace",
  "server.updateServer",
  "server.updateServerWithProgress",
  "server.signalProcess",
  "server.setAcpRegistryProvider",
  "server.disableAcpRegistryProvider",
  "server.logoutAcpRegistry",
  "server.importAcpRegistrySession",
  "server.deleteAcpRegistrySession",
  "server.prepareAcpRegistryAgent",
  "server.uninstallAcpRegistryManagedBinary",
  "server.acceptAcpRegistryUrlAuth",
  "peerLinks.link",
  "peerLinks.unlink",
  "peerLinks.answerRequest",
  "guestShare.create",
  "homeWidgets.applyEdits",
  "homeWidgets.delete",
  "cloud.installRelayClient",
  "secrets.answerRequest",
  "secrets.storePasted",
]);
const PULL_REQUEST_WRITES = new Set([
  "setFilesViewed",
  "runAction",
  "update",
  "comment",
  "updateComment",
  "submitReview",
  "replyToThread",
  "setThreadResolution",
  "setReaction",
  "requestReviewers",
  "setLabels",
  "generateReviewGuide",
]);

/** Requests from a person at the keyboard: they keep the machine awake. An allow-list. */
export function isUserAction(tag: string, payload: Payload): boolean {
  const passive =
    ["terminal.observe", "provider.install.subscribe", "device.detail"].includes(tag) ||
    tag.startsWith("scheduledTasks.subscribe") ||
    isVoidSignal(tag) ||
    tag.includes(".list") ||
    tag.includes(".get");
  const pullRequestWrite = tag.startsWith("pullRequests.") && PULL_REQUEST_WRITES.has(tag.slice("pullRequests.".length));
  return isDeviceListAction(tag, payload) || (!passive && (USER_ACTIONS.has(tag) || USER_PREFIXES.some((p) => tag.startsWith(p)) || pullRequestWrite));
}

/** Streams that never end on their own. */
export const isSubscription = (tag: string) =>
  tag.startsWith("subscribe") || tag.includes(".subscribe") || tag === "terminal.observe" || tag === "terminal.attach";
