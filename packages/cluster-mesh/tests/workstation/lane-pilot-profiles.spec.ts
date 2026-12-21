import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  VIBE_CLEAN_CONFIG_TOML,
  createAgyProcessProfile,
  createVibeProcessProfile,
  readMistralApiKeyFromEnvFile,
  triggerAgyQuotaBlockOnce,
  verifyVibeCmdlineModel,
} from '../../src/workstation/lane-pilot/index.js';

const temps: string[] = [];
afterEach(() => { while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'lp-prof-')); temps.push(d); return d; };

describe('lane-pilot agy/vibe profiles and M3 pipe-only auth stop', () => {
  it('AT-M3: detects 403/ToS and auth-required strictly on stderr pipe and dedupes notice', () => {
    const root = tmp(), stateDir = join(root, 'state'), gateDir = join(root, 'gate');
    const agy = createAgyProcessProfile({ resolveBinary: () => '/usr/local/bin/agy' });
    const banned = agy.inspectPipeChunk('stderr', 'HTTP 403 Forbidden: terms of service violation');
    expect(banned.fatalCode).toBe('agy-account-banned');
    expect(agy.inspectPipeChunk('stdout', 'HTTP 403 Forbidden: terms of service violation').fatalCode).toBeUndefined();
    expect(agy.inspectPipeChunk('stderr', "Error: authentication required. Run 'agy' to log in, then retry.\n").fatalCode).toBe('agy-auth-required');
    expect(agy.inspectPipeChunk('stdout', '{"type":"permission_denied"}').denialsDelta).toBe(1);

    expect(triggerAgyQuotaBlockOnce({ stateDir, gateDir, code: 'agy-account-banned', runId: 'r1' })).toBe(true);
    expect(triggerAgyQuotaBlockOnce({ stateDir, gateDir, code: 'agy-account-banned', runId: 'r2' })).toBe(false);
    expect(existsSync(join(gateDir, 'quota-block'))).toBe(true);
    expect(readFileSync(join(gateDir, 'quota-block'), 'utf8')).toContain('agy-account-banned');
  });

  it('validates agyTrustedWorkspace matches canonical worktree', () => {
    const root = tmp(), wt = join(root, 'wt'), other = join(root, 'other');
    mkdirSync(wt); mkdirSync(other);
    const agy = createAgyProcessProfile({ resolveBinary: () => '/usr/local/bin/agy' });
    const ok = agy.compileInvocation(
      { runId: 'r', laneName: 'l', worktree: wt, runTmp: root, home: root, promptFile: join(root, 'p'), promptText: 'hi', model: 'gemini-helium-high', maxDurationMs: 60_000, hostEnv: {} },
      { prompt: 'hi', agyTrustedWorkspace: wt },
    );
    expect(ok.fixedSafetyArgs).toContain('--dangerously-skip-permissions');
    expect(ok.fixedSafetyArgs).toContain('--settings');
    expect(() => agy.compileInvocation(
      { runId: 'r', laneName: 'l', worktree: wt, runTmp: root, home: root, promptFile: join(root, 'p'), promptText: 'hi', model: 'gemini-helium-high', maxDurationMs: 60_000, hostEnv: {} },
      { prompt: 'hi', agyTrustedWorkspace: other },
    )).toThrow(/canonical worktree/);
  });

  it('compiles vibe with verified flags only, MCP-disabled config.toml, and cmdline model fallback', () => {
    const root = tmp(), envFile = join(root, '.env');
    writeFileSync(envFile, 'OTHER=1\nMISTRAL_API_KEY="sk-test-123"\n');
    expect(readMistralApiKeyFromEnvFile(envFile)).toBe('sk-test-123');
    const vibe = createVibeProcessProfile({ resolveBinary: () => '/usr/local/bin/vibe' });
    const inv = vibe.compileInvocation(
      { runId: 'r', laneName: 'l', worktree: root, runTmp: root, home: root, promptFile: join(root, 'p'), promptText: 'hi', model: 'mistral-5-flash', effort: 'high', maxDurationMs: 120_000, hostEnv: {} },
      { prompt: 'hi', envFile },
    );
    expect(inv.fixedSafetyArgs).toContain('--auto-approve');
    expect(inv.fixedSafetyArgs).toContain('--model');
    expect(inv.fixedSafetyArgs).toContain('mistral-5-flash');
    expect(inv.fixedSafetyArgs).not.toContain('--trust');
    expect(inv.fixedSafetyArgs).not.toContain('--max-turns');
    expect(inv.envAdditions['VIBE_ACTIVE_MODEL']).toBe('mistral-5-flash');
    expect(inv.envAdditions['VIBE_ENABLE_MCP']).toBe('false');
    expect(inv.envAdditions['MISTRAL_API_KEY']).toBe('sk-test-123');
    expect(inv.roHomeFiles[0]?.content).toBe(VIBE_CLEAN_CONFIG_TOML);
    expect(verifyVibeCmdlineModel(99, 'mistral-5-flash', () => 'vibe\0--model\0mistral-5-flash\0--auto-approve\0')).toBe(true);
    expect(verifyVibeCmdlineModel(99, 'mistral-5-flash', () => 'vibe\0--model\0other\0')).toBe(false);
  });
});
