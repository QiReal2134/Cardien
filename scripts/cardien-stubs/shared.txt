import type { PluginDefinition, PluginFlags } from './plugins';
export const GXSC_INSTALLED = false;
export const GAME_INSTALLED = false;
export const EXTENSIONS_INSTALLED = false;
export const PLUGIN_DEFINITIONS: readonly PluginDefinition[] = [];
export const FORUM_PLUGINS: Readonly<PluginFlags> = {
  game: false, toys: false, chat: false, checkin: false,
  levels: false, invites: false, polls: false, recommend: false,
};
export const LEGACY_PLUGINS = FORUM_PLUGINS;
