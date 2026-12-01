#!/usr/bin/env node
// Deliberate lock authoring only. Runtime installations never call this module.
// Delegates to the single guarded authoring command (scripts/ci/lock-authoring.mjs).
import { parseProfileArgs, renewCatalogs } from './lock-authoring.mjs';

if (process.env.CI || !process.argv.includes('--write-locks')) {
  throw new Error('Tool lock updates require explicit --write-locks outside CI');
}
renewCatalogs({ writeLocks: true, profiles: parseProfileArgs(process.argv.slice(2)) });
