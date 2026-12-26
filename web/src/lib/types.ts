import type { Spend } from "./format";

export interface Watchdog {
  phase: "active" | "draining" | "stopping";
  workingThreads: number;
  workingSubagents: number;
  keepAwakeForever: boolean;
  keepAwakeSecs: number;
  idleSecs: number;
  sleepAfterSecs: number;
}

export interface Machine {
  id: string;
  name: string;
  provider: string;
  state: "creating" | "running" | "draining" | "sleeping" | "waking" | "error" | "deleting";
  size: string;
  t3Version: string | null;
  lastWakeAt: string | null;
  lastWakeReason: string | null;
  nextDueAt: string | null;
  lastError: string | null;
  dailyBudget: number | null;
  providerEnabled: boolean;
  /** Why nothing can wake it now, or null. */
  blocked: string | null;
  proxyUrl: string;
  links: { target: string; url: string; expiresAt: string }[];
  watchdog?: Watchdog | null;
}

export interface Provider {
  name: string;
  enabled: boolean;
  planRefusal: string | null;
  overage: boolean;
  machines: number;
  awake: number;
}

export interface ProviderSwitch {
  provider: string;
  enabled: boolean;
  planRefusal: string | null;
  sleeping: string[];
  working: string[];
  failed: { machine: string; error: string }[];
}

export interface MachineCost {
  name: string;
  today: Spend;
  month: Spend;
  dailyBudget: number | null;
  overBudget: boolean;
}

export interface CostAccount {
  provider?: string;
  plan: string | null;
  planDollars?: number | null;
  walletDollars: number | null;
  includedHours: number | null;
  includedHoursRemaining: number | null;
  periodEnd: string | null;
  trialHoursRemaining: number | null;
  monthSpendDollars?: number | null;
  creditRemainingDollars?: number | null;
}

export interface CostReport {
  day: string;
  month: string;
  machines: MachineCost[];
  total: { today: Spend; month: Spend };
  budget: { daily: number | null; overBudget: boolean };
  account: CostAccount;
  accounts?: CostAccount[];
}

export interface Pairing {
  pairingUrl: string;
  appLink: string;
  httpsPairingUrl: string | null;
  expiresAt: string;
}

export interface Wake {
  at: string;
  reason: string;
  ok: boolean | null;
  /** Why the wake failed, when it did. */
  error?: string | null;
  seconds: number | null;
  dollars: number | null;
}

export interface Client {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export const SIZES = ["small", "default", "large", "xlarge"] as const;
