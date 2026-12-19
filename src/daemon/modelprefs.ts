// Copies the hub T3's model picker onto a machine: visible favorites, hidden models, order, and
// Claude custom models. Providers are matched by role, because the hub's Claude Code instance is
// not the machine's default Claude id.

type Json = any;

export interface CatalogProvider {
  instanceId: string;
  driver: string;
  enabled: boolean;
  displayName: string | null;
  models: string[];
}

export interface ModelFavorite {
  provider: string;
  model: string;
}

export interface ProviderPrefs {
  hiddenModels: string[];
  modelOrder: string[];
}

export interface CustomModelUpsert {
  instanceId: string;
  instance: Json;
}

export interface MappedModelPrefs {
  favorites: ModelFavorite[];
  providerModelPreferences: Record<string, ProviderPrefs>;
  customModelUpserts: CustomModelUpsert[];
}

/** Providers from `server.getConfig`, which is the live catalog the picker uses. */
export function catalogFrom(config: Json): CatalogProvider[] {
  const providers = Array.isArray(config?.providers) ? config.providers : [];
  return providers
    .filter((p: Json) => typeof p?.instanceId === "string" && typeof p?.driver === "string")
    .map((p: Json) => ({
      instanceId: p.instanceId,
      driver: p.driver,
      enabled: p.enabled !== false,
      displayName: typeof p.displayName === "string" ? p.displayName : null,
      models: Array.isArray(p.models) ? p.models.map((m: Json) => m?.slug).filter((s: unknown) => typeof s === "string") : [],
    }));
}

/**
 * Maps hub picker prefs onto a machine. Favorites of disabled hub providers (a leftover Grok
 * star) are dropped. Claude on the machine follows the hub's ccs instance, not PartsBase.
 */
/**
 * Whether both pickers are loaded enough to copy. OpenCode lists its models only after its first
 * probe, so a machine that runs OpenCode waits for that list; a machine without OpenCode does not
 * hold up the other providers.
 */
export function catalogsReady(hubConfig: Json, machineSettings: Json, machineConfig: Json): boolean {
  const hubProviders = catalogFrom(hubConfig);
  const machineProviders = catalogFrom(machineConfig);
  if (hubProviders.length === 0 || machineProviders.length === 0) return false;
  const hubOpenCode = hubProviders.find((p) => p.enabled && p.driver === "opencode");
  const runsOpenCode = Object.values(instancesOf(machineSettings)).some((i) => isObject(i) && i.driver === "opencode" && i.enabled !== false);
  if (!hubOpenCode || !runsOpenCode) return true;
  const machineOpenCode = machineProviders.find((p) => p.enabled && p.driver === "opencode");
  return machineOpenCode !== undefined && !(hubOpenCode.models.length > 0 && machineOpenCode.models.length === 0);
}

export function mapModelPrefs(hubSettings: Json, hubConfig: Json, machineSettings: Json, machineConfig: Json): MappedModelPrefs {
  const hubProviders = catalogFrom(hubConfig);
  const machineProviders = catalogFrom(machineConfig);
  const hubInstances = instancesOf(hubSettings);
  const machineInstances = instancesOf(machineSettings);
  const sourceOf = new Map<string, CatalogProvider>();
  for (const machine of machineProviders) {
    if (!machine.enabled) continue;
    const source = pickHubSource(machine, hubProviders, hubInstances);
    if (source) sourceOf.set(machine.instanceId, source);
  }

  const favorites: ModelFavorite[] = [];
  for (const fav of favoritesOf(hubSettings)) {
    const hub = hubProviders.find((p) => p.instanceId === fav.provider);
    if (!hub?.enabled) continue;
    const machine = machineProviders.find((p) => sourceOf.get(p.instanceId)?.instanceId === hub.instanceId);
    if (!machine) continue;
    if (!modelKnown(hub, fav.model, hubInstances)) continue;
    favorites.push({ provider: machine.instanceId, model: fav.model });
  }

  const providerModelPreferences: Record<string, ProviderPrefs> = { ...prefsOf(machineSettings) };
  const customModelUpserts: CustomModelUpsert[] = [];
  for (const machine of machineProviders) {
    const source = sourceOf.get(machine.instanceId);
    if (!source) continue;
    const hubPrefs = prefsOf(hubSettings)[source.instanceId] ?? { hiddenModels: [], modelOrder: [] };
    // OpenCode catalogs differ: the machine lists every signed-in provider, the hub picker does not.
    // Hide whatever the hub is not showing, instead of copying hidden slugs that miss the extra models.
    if (machine.driver === "opencode" && machine.models.length > 0 && source.models.length > 0) {
      const hubHidden = new Set(hubPrefs.hiddenModels);
      const visible = new Set(source.models.filter((model) => !hubHidden.has(model)));
      providerModelPreferences[machine.instanceId] = {
        hiddenModels: machine.models.filter((model) => !visible.has(model)),
        modelOrder: hubPrefs.modelOrder,
      };
    } else {
      providerModelPreferences[machine.instanceId] = hubPrefs;
    }
    const hubCustom = customModelsOf(hubInstances[source.instanceId]);
    const current = machineInstances[machine.instanceId];
    if (sameJson(customModelsOf(current), hubCustom)) continue;
    customModelUpserts.push({
      instanceId: machine.instanceId,
      instance: {
        ...(current ?? { driver: machine.driver, enabled: true }),
        config: { ...(isObject(current?.config) ? current.config : {}), customModels: hubCustom },
      },
    });
  }

  return { favorites, providerModelPreferences, customModelUpserts };
}

export function sameFavorites(a: unknown, b: unknown): boolean {
  return sameJson(favoritesOf({ favorites: a }), favoritesOf({ favorites: b }));
}

export function samePrefs(a: unknown, b: unknown): boolean {
  return sameJson(prefsOf({ providerModelPreferences: a }), prefsOf({ providerModelPreferences: b }));
}

function pickHubSource(machine: CatalogProvider, hubProviders: CatalogProvider[], hubInstances: Record<string, Json>): CatalogProvider | null {
  const candidates = hubProviders.filter((p) => p.enabled && p.driver === machine.driver);
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;
  if (machine.driver === "claudeAgent") {
    return candidates.find((p) => isCcsClaude(p, hubInstances)) ?? null;
  }
  return candidates.find((p) => p.instanceId === machine.instanceId) ?? null;
}

/** The hub Claude that machines actually run: ccs-remote, not a second local account. */
function isCcsClaude(provider: CatalogProvider, instances: Record<string, Json>): boolean {
  if (provider.instanceId.includes("ccs")) return true;
  if ((provider.displayName ?? "").toLowerCase() === "claude code") return true;
  const home = instances[provider.instanceId]?.config?.homePath;
  return typeof home === "string" && home.includes("ccs-remote");
}

function modelKnown(provider: CatalogProvider, model: string, instances: Record<string, Json>): boolean {
  if (provider.models.includes(model)) return true;
  if (customModelsOf(instances[provider.instanceId]).some((entry) => customSlug(entry) === model)) return true;
  // Catalog not probed yet: keep the favorite and let the next sync drop it if it is gone.
  return provider.models.length === 0;
}

function favoritesOf(settings: Json): ModelFavorite[] {
  if (!Array.isArray(settings?.favorites)) return [];
  return settings.favorites
    .filter((f: Json) => typeof f?.provider === "string" && typeof f?.model === "string")
    .map((f: Json) => ({ provider: f.provider, model: f.model }));
}

function prefsOf(settings: Json): Record<string, ProviderPrefs> {
  const raw = isObject(settings?.providerModelPreferences) ? settings.providerModelPreferences : {};
  const out: Record<string, ProviderPrefs> = {};
  for (const [id, value] of Object.entries(raw)) {
    if (!isObject(value)) continue;
    out[id] = {
      hiddenModels: Array.isArray(value.hiddenModels) ? value.hiddenModels.filter((m: unknown) => typeof m === "string") : [],
      modelOrder: Array.isArray(value.modelOrder) ? value.modelOrder.filter((m: unknown) => typeof m === "string") : [],
    };
  }
  return out;
}

function instancesOf(settings: Json): Record<string, Json> {
  return isObject(settings?.providerInstances) ? settings.providerInstances : {};
}

function customModelsOf(instance: Json): unknown[] {
  return Array.isArray(instance?.config?.customModels) ? instance.config.customModels : [];
}

function customSlug(entry: unknown): string | null {
  if (typeof entry === "string") return entry;
  if (isObject(entry) && typeof entry.slug === "string") return entry.slug;
  return null;
}

function isObject(value: unknown): value is Record<string, Json> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
