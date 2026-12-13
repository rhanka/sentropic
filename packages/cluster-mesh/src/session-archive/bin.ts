#!/usr/bin/env node
// `session-archive` executable (DESIGN-r4-clean section 3). The exit code is
// assigned, never forced, so buffered stdout is flushed before the process
// ends; runSessionArchiveCli owns the mapping (30 configuration, 40 ledger).
import { runSessionArchiveCli } from './cli.js';

process.exitCode = await runSessionArchiveCli(process.argv.slice(2));
