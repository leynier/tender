import { describe, expect, it } from "bun:test";
import { catalogsReady, mapModelPrefs, sameFavorites, samePrefs } from "../src/daemon/modelprefs.ts";

const hubSettings = {
  favorites: [
    { provider: "grok", model: "grok-4.7-build-fast" },
    { provider: "claude_ccs_remote", model: "claude-opus-5-5" },
    { provider: "antigravity", model: "gemini-4-neon" },
    { provider: "codex", model: "gpt-6.3-astra" },
  ],
  providerModelPreferences: {
    codex: { hiddenModels: ["gpt-5.4"], modelOrder: ["gpt-6.3-astra", "gpt-6.2-sol"] },
    claudeAgent: { hiddenModels: ["claude-opus-5-5"], modelOrder: ["claude-fable-5-2"] },
    claude_ccs_remote: { hiddenModels: ["claude-opus-5"], modelOrder: ["claude-opus-5-5", "claude-sonnet-5-5"] },
    antigravity: { hiddenModels: ["gemini-3.8-flash"], modelOrder: [] },
    grok: { hiddenModels: ["grok-build"], modelOrder: [] },
    opencode: { hiddenModels: ["opencode/big-pickle"], modelOrder: ["opencode-go/glm-5.4"] },
  },
  providerInstances: {
    claude_ccs_remote: {
      driver: "claudeAgent",
      displayName: "Claude Code",
      enabled: true,
      config: { customModels: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"], homePath: "/home/leynier/ccs-remote" },
    },
    claudeAgent: { driver: "claudeAgent", displayName: "PartsBase", enabled: true, config: { customModels: [] } },
    grok: { driver: "grok", enabled: false },
  },
};

const hubConfig = {
  providers: [
    { instanceId: "codex", driver: "codex", enabled: true, models: [{ slug: "gpt-6.3-astra" }, { slug: "gpt-5.4" }] },
    {
      instanceId: "claude_ccs_remote",
      driver: "claudeAgent",
      displayName: "Claude Code",
      enabled: true,
      models: [{ slug: "claude-opus-5-5" }, { slug: "claude-sonnet-5-5" }],
    },
    { instanceId: "claudeAgent", driver: "claudeAgent", displayName: "PartsBase", enabled: true, models: [{ slug: "claude-opus-5-5" }] },
    { instanceId: "antigravity", driver: "antigravity", enabled: true, models: [{ slug: "gemini-4-neon" }] },
    { instanceId: "grok", driver: "grok", enabled: false, models: [{ slug: "grok-4.7-build-fast" }] },
    { instanceId: "cursor", driver: "cursor", enabled: true, models: [{ slug: "composer-2.5" }] },
    { instanceId: "opencode", driver: "opencode", enabled: true, models: [{ slug: "opencode-go/glm-5.4" }] },
  ],
};

const machineSettings = {
  favorites: [],
  providerModelPreferences: { opencode: { hiddenModels: ["keep-me"], modelOrder: [] } },
  providerInstances: {
    claudeAgent: {
      driver: "claudeAgent",
      enabled: true,
      environment: [{ name: "CLAUDE_CODE_EXPERIMENTAL_CODE_MODE", value: "1", sensitive: false }],
      config: { customModels: [], binaryPath: "claude" },
    },
    opencode: { driver: "opencode", enabled: true, config: { customModels: [] } },
  },
};

const machineConfig = {
  providers: [
    { instanceId: "codex", driver: "codex", enabled: true, models: [{ slug: "gpt-6.3-astra" }] },
    { instanceId: "claudeAgent", driver: "claudeAgent", enabled: true, models: [{ slug: "claude-opus-4-8" }] },
    { instanceId: "antigravity", driver: "antigravity", enabled: true, models: [{ slug: "gemini-4-neon" }] },
    { instanceId: "opencode", driver: "opencode", enabled: true, models: [] },
  ],
};

describe("mapModelPrefs", () => {
  it("copies visible favorites and remaps Claude Code onto the machine Claude", () => {
    const mapped = mapModelPrefs(hubSettings, hubConfig, machineSettings, machineConfig);
    expect(mapped.favorites).toEqual([
      { provider: "claudeAgent", model: "claude-opus-5-5" },
      { provider: "antigravity", model: "gemini-4-neon" },
      { provider: "codex", model: "gpt-6.3-astra" },
    ]);
  });

  it("drops a leftover favorite of a provider that is off on the hub", () => {
    const mapped = mapModelPrefs(hubSettings, hubConfig, machineSettings, machineConfig);
    expect(mapped.favorites.some((f) => f.model === "grok-4.7-build-fast")).toBe(false);
  });

  it("applies Claude Code prefs to the machine Claude, not PartsBase prefs", () => {
    const mapped = mapModelPrefs(hubSettings, hubConfig, machineSettings, machineConfig);
    expect(mapped.providerModelPreferences.claudeAgent).toEqual({
      hiddenModels: ["claude-opus-5"],
      modelOrder: ["claude-opus-5-5", "claude-sonnet-5-5"],
    });
    expect(mapped.providerModelPreferences.codex).toEqual({
      hiddenModels: ["gpt-5.4"],
      modelOrder: ["gpt-6.3-astra", "gpt-6.2-sol"],
    });
  });

  it("copies the hub OpenCode picker onto the machine", () => {
    const mapped = mapModelPrefs(hubSettings, hubConfig, machineSettings, machineConfig);
    expect(mapped.providerModelPreferences.opencode).toEqual({
      hiddenModels: ["opencode/big-pickle"],
      modelOrder: ["opencode-go/glm-5.4"],
    });
  });

  it("hides OpenCode models the hub picker is not showing", () => {
    const machineWithCatalog = {
      providers: machineConfig.providers.map((provider) =>
        provider.instanceId === "opencode"
          ? { ...provider, models: [{ slug: "opencode-go/glm-5.4" }, { slug: "anthropic/claude-opus-5" }, { slug: "opencode/big-pickle" }] }
          : provider,
      ),
    };
    const mapped = mapModelPrefs(hubSettings, hubConfig, machineSettings, machineWithCatalog);
    expect(mapped.providerModelPreferences.opencode).toEqual({
      hiddenModels: ["anthropic/claude-opus-5", "opencode/big-pickle"],
      modelOrder: ["opencode-go/glm-5.4"],
    });
  });

  it("keeps prefs of a machine provider the hub mapping does not cover", () => {
    const withoutOpenCode = {
      ...hubConfig,
      providers: hubConfig.providers.filter((p) => p.instanceId !== "opencode"),
    };
    const mapped = mapModelPrefs(hubSettings, withoutOpenCode, machineSettings, machineConfig);
    expect(mapped.providerModelPreferences.opencode).toEqual({ hiddenModels: ["keep-me"], modelOrder: [] });
  });

  it("copies Claude custom models without the hub home path", () => {
    const mapped = mapModelPrefs(hubSettings, hubConfig, machineSettings, machineConfig);
    expect(mapped.customModelUpserts).toHaveLength(1);
    const upsert = mapped.customModelUpserts[0]!;
    expect(upsert.instanceId).toBe("claudeAgent");
    expect(upsert.instance.config.customModels).toEqual(["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]);
    expect(upsert.instance.config.homePath).toBeUndefined();
    expect(upsert.instance.config.binaryPath).toBe("claude");
    expect(upsert.instance.environment).toEqual(machineSettings.providerInstances.claudeAgent.environment);
  });

  it("skips a hub provider the machine does not have", () => {
    const mapped = mapModelPrefs(hubSettings, hubConfig, machineSettings, machineConfig);
    expect(mapped.providerModelPreferences.cursor).toBeUndefined();
  });

  it("does not upsert custom models that already match", () => {
    const already = {
      ...machineSettings,
      providerInstances: {
        ...machineSettings.providerInstances,
        claudeAgent: {
          ...machineSettings.providerInstances.claudeAgent,
          config: { customModels: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"], binaryPath: "claude" },
        },
      },
    };
    const mapped = mapModelPrefs(hubSettings, hubConfig, already, machineConfig);
    expect(mapped.customModelUpserts.filter((u) => u.instanceId === "claudeAgent")).toEqual([]);
  });
});

describe("sameFavorites and samePrefs", () => {
  it("treats equal picker prefs as unchanged", () => {
    const mapped = mapModelPrefs(hubSettings, hubConfig, machineSettings, machineConfig);
    expect(sameFavorites(mapped.favorites, mapped.favorites)).toBe(true);
    expect(samePrefs(mapped.providerModelPreferences, mapped.providerModelPreferences)).toBe(true);
    expect(sameFavorites([], mapped.favorites)).toBe(false);
  });
});

describe("catalogsReady", () => {
  const withOpenCodeModels = {
    providers: machineConfig.providers.map((p) => (p.driver === "opencode" ? { ...p, models: [{ slug: "opencode-go/glm-5.4" }] } : p)),
  };

  it("waits while the machine's OpenCode has not listed its models", () => {
    expect(catalogsReady(hubConfig, machineSettings, machineConfig)).toBe(false);
    expect(catalogsReady(hubConfig, machineSettings, withOpenCodeModels)).toBe(true);
  });

  it("does not wait for OpenCode on a machine that does not run it", () => {
    const noOpenCode = { ...machineSettings, providerInstances: { claudeAgent: machineSettings.providerInstances.claudeAgent } };
    const config = { providers: machineConfig.providers.filter((p) => p.driver !== "opencode") };
    expect(catalogsReady(hubConfig, noOpenCode, config)).toBe(true);
  });

  it("waits while either picker is empty", () => {
    expect(catalogsReady({ providers: [] }, machineSettings, withOpenCodeModels)).toBe(false);
    expect(catalogsReady(hubConfig, machineSettings, { providers: [] })).toBe(false);
  });
});
