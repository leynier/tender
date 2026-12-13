/** Replaced at build time with the package version and commit; "dev" when run from source. */
declare const __TENDER_VERSION__: string | undefined;
export const TENDER_VERSION = typeof __TENDER_VERSION__ === "string" ? __TENDER_VERSION__ : "dev";
