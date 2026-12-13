// Prints the RPCs in src/policies/generated/rpc.ts that src/policies/reviewed.ts does not list.
const { RPC_METHODS } = await import("../src/policies/generated/rpc.ts");
const { REVIEWED_RPCS } = await import("../src/policies/reviewed.ts");
const reviewed = new Set(REVIEWED_RPCS);
const missing = Object.keys(RPC_METHODS).filter((m) => !reviewed.has(m));
console.log(missing.length ? missing.join("\n") : "(none)");
