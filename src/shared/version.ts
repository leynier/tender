/** Replaced at build time with the package version and commit; "dev" when run from source. */
declare const __TENDER_VERSION__: string | undefined;
export const TENDER_VERSION = typeof __TENDER_VERSION__ === "string" ? __TENDER_VERSION__ : "dev";

/** `0.1.18-nightly.20261224.6720` as numbers; a stable release counts as newer than its nightlies. */
function t3Parts(version: string): number[] | null {
  const match = version.match(/^(\d+)\.(\d+)\.(\d+)(?:-nightly\.(\d+)\.(\d+))?$/);
  return match ? match.slice(1).map((part) => (part === undefined ? Number.POSITIVE_INFINITY : Number(part))) : null;
}

/** Whether a machine's T3 is behind `wanted`. One it cannot read counts as behind. */
export function isOlderT3(version: string | null, wanted: string): boolean {
  const a = version === null ? null : t3Parts(version);
  const b = t3Parts(wanted);
  if (!a || !b) return version !== wanted;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
}
