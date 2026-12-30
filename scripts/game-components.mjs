#!/usr/bin/env node
// Both commands update the same three entry files under the same transaction lock.
process.argv.splice(2, 0, '--game');
await import('./components.mjs');
