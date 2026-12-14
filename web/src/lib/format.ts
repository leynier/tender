export interface Spend {
  seconds: number;
  dollars: number;
}

/** Dollars with cents; a fraction of a cent shows as <$0.01. */
export function money(spend: Partial<Spend> | null | undefined): string {
  if (!spend || spend.dollars === null || spend.dollars === undefined) return "–";
  if (spend.dollars > 0 && spend.dollars < 0.01) return "<$0.01";
  return `$${spend.dollars.toFixed(2)}`;
}

export function ago(iso: string | null | undefined): string {
  if (!iso) return "never";
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 0) return `in ${until(iso)}`;
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export function until(iso: string): string {
  const s = Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 1000));
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

export const duration = (seconds: number) =>
  seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.round(seconds / 60)}m` : `${(seconds / 3600).toFixed(1)}h`;

/** `0.1.17-nightly.20261214.6183` reads as `nightly 6183`. */
export function shortVersion(v: string | null | undefined): string {
  if (!v) return "?";
  const build = v.match(/nightly\.\d+\.(\d+)$/)?.[1];
  return build ? `nightly ${build}` : v;
}
