import { describe, expect, it } from "bun:test";
import { choose, RESERVED_MS, withReserved, type Candidate, type Reservation } from "../src/daemon/placement.ts";

const m = (
  name: string,
  patch: { provider?: "boat" | "instabox"; size?: string; state?: string; working?: number; hasProject?: boolean; overBudget?: boolean; off?: boolean } = {},
): Candidate => ({
  row: {
    id: name,
    name,
    provider: patch.provider ?? "boat",
    size: patch.size ?? "default",
    state: (patch.state ?? "running") as Candidate["row"]["state"],
  },
  working: patch.working ?? 0,
  hasProject: patch.hasProject ?? false,
  overBudget: patch.overBudget ?? false,
  off: patch.off ?? false,
});

const opts = { size: "default" as const, maxMachines: 3, wantsProject: false };

describe("placement", () => {
  it("never picks a machine whose provider is turned off", () => {
    expect(choose([m("a", { off: true, hasProject: true }), m("b", { state: "sleeping" })], opts)).toMatchObject({ kind: "use", id: "b" });
    expect(choose([m("a", { off: true })], { ...opts, maxMachines: 1 })).toMatchObject({ kind: "full", id: null });
  });

  it("creates the first machine", () => {
    expect(choose([], opts).kind).toBe("create");
  });

  it("prefers an awake machine over a sleeping one when no agent is on either", () => {
    expect(choose([m("a", { state: "sleeping" }), m("b")], opts)).toMatchObject({ kind: "use", id: "b" });
  });

  it("wakes a free machine before putting a second agent on a busy one", () => {
    expect(choose([m("a", { state: "sleeping" }), m("b", { working: 1 })], opts)).toMatchObject({ kind: "use", id: "a" });
  });

  it("spreads requests that arrive before any of their agents starts", () => {
    const reservations: Reservation[] = [];
    const names = ["a", "b", "c"];
    const picked = names.concat("again").map(() => {
      const c = choose(names.map((n) => m(n, { working: withReserved(n, 0, reservations, 0), hasProject: true })), { ...opts, wantsProject: true });
      const id = (c as { id: string }).id;
      reservations.push({ machine: id, at: 0, before: 0 });
      return id;
    });
    expect(picked).toEqual(["a", "b", "c", "a"]);
  });

  it("does not count an agent twice once it starts, and forgets one that never did", () => {
    const one: Reservation[] = [{ machine: "a", at: 0, before: 1 }];
    expect(withReserved("a", 1, one, 1000)).toBe(2);
    expect(withReserved("a", 2, one, 1000)).toBe(2);
    expect(withReserved("a", 1, one, RESERVED_MS)).toBe(1);
    expect(withReserved("b", 0, one, 1000)).toBe(0);
  });

  it("prefers the machine that has the project, even asleep", () => {
    const c = choose([m("a"), m("b", { state: "sleeping", hasProject: true })], { ...opts, wantsProject: true });
    expect(c).toMatchObject({ kind: "use", id: "b" });
  });

  it("among awake machines, takes the one with most room", () => {
    const c = choose([m("a", { size: "large", working: 1 }), m("b", { working: 1 })], opts);
    expect(c).toMatchObject({ kind: "use", id: "a" });
  });

  it("skips full, too small, over-budget and broken machines, then creates", () => {
    const c = choose(
      [m("full", { working: 2 }), m("small", { size: "small" }), m("budget", { overBudget: true })],
      { ...opts, maxMachines: 4 },
    );
    expect(c.kind).toBe("create");
    expect(choose([m("err", { state: "error" })], opts).kind).toBe("create");
  });

  it("at the limit with everything full, hands back the least busy machine to queue on", () => {
    const c = choose([m("a", { working: 3 }), m("b", { size: "large", working: 6 }), m("c", { working: 2 })], opts);
    expect(c).toMatchObject({ kind: "full", id: "c" });
  });

  it("a size request only takes machines that large or larger", () => {
    const c = choose([m("a"), m("b", { size: "large", state: "sleeping" })], { ...opts, size: "large" });
    expect(c).toMatchObject({ kind: "use", id: "b" });
  });

  it("a provider request only uses and creates machines on that provider", () => {
    const c = choose([m("a"), m("b", { provider: "instabox" })], { ...opts, provider: "instabox" });
    expect(c).toMatchObject({ kind: "use", id: "b" });
    expect(choose([m("a")], { ...opts, provider: "instabox" }).kind).toBe("create");
  });
});
