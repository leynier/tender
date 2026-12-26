import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Everything the daemon reads from its environment. Secrets are files, never variables. */
export interface Config {
  /** Address the API and the proxies listen on inside the container. */
  listenHost: string;
  apiPort: number;
  /** The web panel's own port inside the container, trusted without a token. */
  panelPort: number;
  /** Ports handed to machine proxies, one each. */
  proxyPorts: { first: number; last: number };
  /** Host clients use to reach the proxies and the API (the NetBird address or name). */
  publicHost: string;
  /**
   * Host the hub T3 uses to reach machine proxies. T3 links only over https, Tailscale or
   * loopback, so on the hub's own computer this is 127.0.0.1 (compose publishes the proxies there).
   */
  linkHost: string;
  /** ccs-remote as machines reach it over NetBird, without a trailing slash or /v1. */
  ccsUrl: string;
  netbirdManagementUrl: string;
  /** The mini PC's own T3 server, for links, "Add project" and the model picker. Empty disables them. */
  hubT3Url: string;
  /**
   * T3 servers on the user's other computers that every machine is linked into, each with a
   * `peer-<name>-token` secret. They reach machines over HTTPS, so they need `httpsDomain`.
   */
  linkPeers: { name: string; url: string }[];
  dataDir: string;
  secretsDir: string;
  boatApiUrl: string;
  /** Boat wallet machines belong to: `personal`, or an organization's name or id. */
  boatOrg: string;
  instaboxApiUrl: string;
  /** instabox template new machines start from; agent-browser has the tools and no T3 on port 3774. */
  instaboxTemplate: string;
  /** Provider new machines and placement use when none is named; empty picks the first configured. */
  defaultProvider: string;
  /** `<name>.<httpsDomain>` serves each machine over HTTPS; empty turns HTTPS off. */
  httpsDomain: string;
  httpsPort: number;
  /** The port clients reach HTTPS on (the host side of `httpsPort`). */
  httpsPublicPort: number;
  certFile: string;
  keyFile: string;
  /** Machines placement may have in all before it stops creating new ones. */
  maxMachines: number;
  /** Days a boat machine may sleep before tender wakes it to keep its disk; 0 turns it off. */
  boatRefreshDays: number;
  /** Dollars a day for every machine together; past it keep-awake holds are dropped. */
  dailyBudget: number | null;
  /** Percent of a provider's plan kept unused: at it, nothing starts its machines. 0 turns it off. */
  planReservePercent: number;
  /** Author of the commits agents make on machines that have none set; empty leaves Git alone. */
  gitName: string;
  gitEmail: string;
  /** Idle time before a machine sleeps. */
  sleepAfterSecs: number;
  defaultSize: string;
  /**
   * Optional directory copied onto every machine at provision. Empty skips the copy.
   * Compose mounts the host path at `/run/machine-config`.
   */
  machineConfigDir: string;
}

const int = (name: string, fallback: number) => {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
};

/** `mac=http://100.64.0.11:3773,windows=http://100.64.0.12:3773` */
const peers = (name: string) =>
  (process.env[name] ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const match = entry.match(/^([a-z0-9][a-z0-9-]*)=(https?:\/\/\S+)$/i);
      if (!match) throw new Error(`${name}: expected name=url, got ${entry}`);
      return { name: match[1]!.toLowerCase(), url: match[2]!.replace(/\/+$/, "") };
    });

const dollars = (name: string) => {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number of dollars`);
  return value;
};

const percent = (name: string, fallback: number) => {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 100) throw new Error(`${name} must be a percent from 0 to 100`);
  return value;
};

const range = (name: string, fallback: string) => {
  const raw = process.env[name] || fallback;
  const match = raw.match(/^(\d+)-(\d+)$/);
  if (!match) throw new Error(`${name} must look like 47800-47819`);
  const first = Number(match[1]);
  const last = Number(match[2]);
  if (first > last) throw new Error(`${name}: first port above last`);
  return { first, last };
};

export function loadConfig(): Config {
  const publicHost = process.env.TENDER_PUBLIC_HOST ?? "";
  if (!publicHost) throw new Error("TENDER_PUBLIC_HOST is required");
  return {
    listenHost: process.env.TENDER_LISTEN_HOST || "0.0.0.0",
    apiPort: int("TENDER_API_PORT", 47790),
    panelPort: int("TENDER_PANEL_LISTEN_PORT", 3001),
    proxyPorts: range("TENDER_PROXY_PORTS", "47800-47819"),
    publicHost,
    linkHost: process.env.TENDER_LINK_HOST || "127.0.0.1",
    ccsUrl: (process.env.TENDER_CCS_URL ?? "").replace(/\/+$/, ""),
    netbirdManagementUrl: process.env.TENDER_NETBIRD_MANAGEMENT_URL ?? "",
    hubT3Url: (process.env.TENDER_HUB_T3_URL ?? "").replace(/\/+$/, ""),
    linkPeers: peers("TENDER_LINK_PEERS"),
    dataDir: process.env.TENDER_DATA_DIR || "/var/lib/tender",
    secretsDir: process.env.TENDER_SECRETS_DIR || "/run/secrets/tender",
    boatApiUrl: (process.env.TENDER_BOAT_API_URL || "https://boat.dev/api/v1").replace(/\/+$/, ""),
    // Always sent: left out, Boat uses the account's active wallet, which can change at any time.
    boatOrg: (process.env.TENDER_BOAT_ORG ?? "").trim() || "personal",
    instaboxApiUrl: (process.env.TENDER_INSTABOX_API_URL || "https://api.instabox.sh").replace(/\/+$/, ""),
    instaboxTemplate: process.env.TENDER_INSTABOX_TEMPLATE || "agent-browser",
    defaultProvider: (process.env.TENDER_DEFAULT_PROVIDER || "").trim().toLowerCase(),
    httpsDomain: (process.env.TENDER_HTTPS_DOMAIN ?? "").replace(/^\*?\./, "").toLowerCase(),
    httpsPort: int("TENDER_HTTPS_LISTEN_PORT", 8443),
    httpsPublicPort: int("TENDER_HTTPS_PORT", 443),
    certFile: process.env.TENDER_CERT_FILE || "/run/certs/cert.pem",
    keyFile: process.env.TENDER_KEY_FILE || "/run/certs/key.pem",
    dailyBudget: dollars("TENDER_DAILY_BUDGET"),
    planReservePercent: percent("TENDER_PLAN_RESERVE_PERCENT", 2),
    maxMachines: int("TENDER_MAX_MACHINES", 4),
    boatRefreshDays: int("TENDER_BOAT_REFRESH_DAYS", 13),
    gitName: (process.env.TENDER_GIT_NAME ?? "").trim(),
    gitEmail: (process.env.TENDER_GIT_EMAIL ?? "").trim(),
    sleepAfterSecs: int("TENDER_SLEEP_AFTER_SECS", 180),
    defaultSize: process.env.TENDER_DEFAULT_SIZE || "default",
    machineConfigDir: (process.env.TENDER_MACHINE_CONFIG_DIR ?? "").trim(),
  };
}

/** Reads one secret file; `undefined` when it is absent and optional. */
export function readSecret(config: Config, name: string, required: true): string;
export function readSecret(config: Config, name: string, required?: false): string | undefined;
export function readSecret(config: Config, name: string, required = false): string | undefined {
  const path = join(config.secretsDir, name);
  if (!existsSync(path)) {
    if (required) throw new Error(`missing secret ${name} in ${config.secretsDir}`);
    return undefined;
  }
  const value = readFileSync(path, "utf8").trim();
  if (!value && required) throw new Error(`secret ${name} is empty`);
  return value || undefined;
}
