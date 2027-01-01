export function componentState(root: string, options?: { allowResetEntries?: boolean; migrateGxsc?: boolean }): 'core' | 'source' | 'installed';
export function digest(root: string): string;
export function copyCore(root: string, out: string): void;
