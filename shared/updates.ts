export type UpdateComponent = 'core' | 'gxsc';

export function updateComponent(value: unknown): UpdateComponent | null {
  if (value === undefined || value === 'core') return 'core';
  return value === 'gxsc' ? 'gxsc' : null;
}

export function webAsset(core: string, plugin?: string) {
  return plugin
    ? `cardien-web-dist-v${core}-gxsc-v${plugin}.tar.gz`
    : `cardien-core-web-dist-v${core}.tar.gz`;
}
