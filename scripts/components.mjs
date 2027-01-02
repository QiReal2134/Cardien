#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { runComponentCommand } from './component-command.mjs';

// Resolve arguments against the operator's cwd, but modify the core containing this script.
try {
  runComponentCommand(fileURLToPath(new URL('..', import.meta.url)), process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
