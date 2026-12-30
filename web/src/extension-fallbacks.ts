import type { RouteRecordRaw } from 'vue-router';
import type { PluginFlags } from '@shared/plugins';

export const hasGamePlugin = false;
export const hasGxscPlugin = false;
export const extensionRoutes: RouteRecordRaw[] = [];
export const extensionAdminRoutes: RouteRecordRaw[] = [];
export const preloadGameAssets = () => {};
type PlayLink = { id: 'game' | 'toys'; to: string; icon: 'gamepad' | 'sparkles'; label: string; match: (path: string) => boolean };
export const getVisiblePlayLinks = (_config: { plugins?: Partial<PluginFlags> }): PlayLink[] => [];
const empty = { render: () => null };
export const CustomTitleBadges = empty;
export const InviteCodesPanel = empty;
export const ChatRoomPanel = empty;
export const PlayLinks = empty;
export const CheckinHeroWidget = empty;
export const PollPanel = empty;
export const PollEditor = empty;
