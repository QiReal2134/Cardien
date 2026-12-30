/** Stable storage and API contract, including for sites which temporarily uninstall GXSC. */
export type PluginId = 'game' | 'toys' | 'chat' | 'checkin' | 'levels' | 'invites' | 'polls' | 'recommend';
export type PluginFlags = Record<PluginId, boolean>;
export interface PluginDefinition {
  id: PluginId;
  label: string;
  apiPrefixes: readonly string[];
  apiPaths?: readonly string[];
}

import { GXSC_INSTALLED, GAME_INSTALLED, EXTENSIONS_INSTALLED, PLUGIN_DEFINITIONS, FORUM_PLUGINS, LEGACY_PLUGINS } from './installed';
export { GXSC_INSTALLED, GAME_INSTALLED, EXTENSIONS_INSTALLED, PLUGIN_DEFINITIONS, FORUM_PLUGINS, LEGACY_PLUGINS };
export const PLUGIN_IDS: readonly PluginId[] = PLUGIN_DEFINITIONS.map((p) => p.id);

function readPluginFlag(raw: unknown, id: PluginId): boolean {
  if (!PLUGIN_IDS.includes(id)) return false;
  if (raw === undefined) return LEGACY_PLUGINS[id];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  if (!Object.hasOwn(raw, id)) return FORUM_PLUGINS[id];
  return (raw as Record<string, unknown>)[id] === true;
}

export function isPluginEnabled(config: { plugins?: Partial<PluginFlags> }, id: PluginId): boolean {
  return readPluginFlag(config.plugins, id);
}

export function normalizePluginFlags(raw: unknown): PluginFlags {
  const out = { ...FORUM_PLUGINS };
  for (const def of PLUGIN_DEFINITIONS) {
    out[def.id] = readPluginFlag(raw, def.id);
  }
  return out;
}

export function matchPluginForApiPath(pathname: string): PluginId | null {
  const normalized = pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
  for (const def of PLUGIN_DEFINITIONS) {
    if (def.apiPaths?.some((path) => path === normalized)) return def.id;
    for (const prefix of def.apiPrefixes) {
      if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
        return def.id;
      }
    }
  }
  return null;
}
