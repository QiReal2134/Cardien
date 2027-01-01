export type UpdateComponent = 'core' | 'gxsc' | 'game';

export const updateLabels = {
  core: 'Cardien',
  gxsc: 'GXSC-plugin',
  game: 'Game-plugin',
} as const;

export function updateComponent(value: unknown): UpdateComponent | null {
  if (value === undefined || value === 'core') return 'core';
  return value === 'gxsc' || value === 'game' ? value : null;
}

export function webAsset(core: string, gxsc?: string, game?: string) {
  if (!gxsc && !game) return `cardien-core-web-dist-v${core}.tar.gz`;
  const plugins = (gxsc ? `-gxsc-v${gxsc}` : '') + (game ? `-game-v${game}` : '');
  return `cardien-web-dist-v${core}${plugins}.tar.gz`;
}
