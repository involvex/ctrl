import { describe, expect, test } from 'bun:test';
import {
  bumpVersion,
  formatChangelogSection,
  parseReleaseArgs,
  prependChangelog,
  stripV,
} from './release';

describe('parseReleaseArgs', () => {
  test('defaults to patch', () => {
    expect(parseReleaseArgs([])).toMatchObject({
      increment: 'patch',
      dryRun: false,
      yes: false,
      force: false,
    });
  });

  test('parses flags and increment', () => {
    expect(
      parseReleaseArgs(['minor', '--dry-run', '--yes', '--force'])
    ).toMatchObject({
      increment: 'minor',
      dryRun: true,
      yes: true,
      force: true,
    });
  });

  test('rejects unknown increment', () => {
    expect(() => parseReleaseArgs(['nope'])).toThrow(/invalid increment/);
  });
});

describe('bumpVersion', () => {
  test('patch / minor / major', () => {
    expect(bumpVersion('0.8.0', 'patch')).toBe('0.8.1');
    expect(bumpVersion('0.8.0', 'minor')).toBe('0.9.0');
    expect(bumpVersion('0.8.0', 'major')).toBe('1.0.0');
  });

  test('exact version', () => {
    expect(bumpVersion('0.8.0', '0.8.5')).toBe('0.8.5');
    expect(bumpVersion('0.8.0', 'v1.2.3')).toBe('1.2.3');
  });
});

describe('changelog', () => {
  test('stripV', () => {
    expect(stripV('v0.8.0')).toBe('0.8.0');
  });

  test('format + prepend', () => {
    const section = formatChangelogSection({
      version: '0.8.1',
      date: '2026-12-03',
      commits: ['feat(agentd): add process supervisor (abc1234)'],
      previousTag: 'v0.8.0',
    });
    expect(section).toContain('## v0.8.1 — 2026-12-03');
    expect(section).toContain('feat(agentd): add process supervisor');

    const out = prependChangelog('# Changelog\n\n## v0.8.0 — old\n\n', section);
    expect(out.startsWith('# Changelog\n\n## v0.8.1')).toBe(true);
    expect(out).toContain('## v0.8.0 — old');
  });
});
