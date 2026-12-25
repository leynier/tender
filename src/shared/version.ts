/** Replaced at build time with the package version and commit; "dev" when run from source. */
declare const __TENDER_VERSION__: string | undefined;
export const TENDER_VERSION = typeof __TENDER_VERSION__ === "string" ? __TENDER_VERSION__ : "dev";

/** `0.1.18-nightly.20261224.6720` as numbers; null for anything but a nightly. */
function nightlyParts(version: string): number[] | null {
  const match = version.match(/^(\d+)\.(\d+)\.(\d+)-nightly\.(\d+)\.(\d+)$/);
  return match ? match.slice(1).map(Number) : null;
}

/** Whether a machine's T3 must move to `wanted`: it is an older nightly, or no nightly at all. */
export function needsT3(version: string | null, wanted: string): boolean {
  const a = version === null ? null : nightlyParts(version);
  const b = nightlyParts(wanted);
  if (!a || !b) return version !== wanted;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
}
