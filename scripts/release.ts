#!/usr/bin/env bun
/**
 * Cut a release: bump root version (default patch via `bun pm version`),
 * write CHANGELOG.md, commit, tag, and push — which triggers `.github/workflows/release.yml`.
 *
 * Usage:
 *   bun run release                 # patch
 *   bun run release minor
 *   bun run release major
 *   bun run release 0.9.0
 *   bun run release --dry-run
 *   bun run release patch --yes     # skip confirmation
 *   bun run release --force         # allow dirty tree / non-main
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const CHANGELOG_PATH = path.join(ROOT, 'CHANGELOG.md');
const SYNC_PACKAGE_JSONS = [
  'package.json',
  'apps/desktop/package.json',
  'apps/cli/package.json',
  'packages/ctrl-a/package.json',
] as const;

const INCREMENTS = new Set([
  'patch',
  'minor',
  'major',
  'prepatch',
  'preminor',
  'premajor',
  'prerelease',
  'from-git',
]);

export type ReleaseArgs = {
  increment: string;
  dryRun: boolean;
  yes: boolean;
  force: boolean;
  message: string | null;
  preid: string | null;
};

export function parseReleaseArgs(argv: string[]): ReleaseArgs {
  let increment = 'patch';
  let dryRun = false;
  let yes = false;
  let force = false;
  let message: string | null = null;
  let preid: string | null = null;
  let sawIncrement = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (a === '--yes' || a === '-y') {
      yes = true;
      continue;
    }
    if (a === '--force' || a === '-f') {
      force = true;
      continue;
    }
    if (a === '--message' || a === '-m') {
      message = argv[++i] ?? null;
      if (!message) {
        throw new Error(`${a} requires a value`);
      }
      continue;
    }
    if (a.startsWith('--message=')) {
      message = a.slice('--message='.length);
      continue;
    }
    if (a === '--preid') {
      preid = argv[++i] ?? null;
      if (!preid) {
        throw new Error('--preid requires a value');
      }
      continue;
    }
    if (a.startsWith('--preid=')) {
      preid = a.slice('--preid='.length);
      continue;
    }
    if (a === '--help' || a === '-h') {
      printHelp();
      process.exit(0);
    }
    if (a.startsWith('-')) {
      throw new Error(`unknown flag: ${a}`);
    }
    if (sawIncrement) {
      throw new Error(`unexpected argument: ${a}`);
    }
    increment = a;
    sawIncrement = true;
  }

  if (
    !INCREMENTS.has(increment) &&
    !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(increment)
  ) {
    throw new Error(
      `invalid increment "${increment}" (use patch|minor|major|… or x.y.z)`
    );
  }

  return { increment, dryRun, yes, force, message, preid };
}

export function stripV(tagOrVersion: string): string {
  return tagOrVersion.replace(/^v/i, '');
}

/** Minimal semver bump for dry-run previews (common increments + exact). */
export function bumpVersion(
  current: string,
  increment: string,
  preid = '0'
): string {
  const exact = stripV(increment);
  if (
    /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(exact) &&
    !INCREMENTS.has(increment)
  ) {
    return exact;
  }
  const m = stripV(current).match(
    /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/
  );
  if (!m) {
    throw new Error(`invalid current version: ${current}`);
  }
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  const pre = m[4];

  switch (increment) {
    case 'major':
      return `${pre ? major : major + 1}.0.0`;
    case 'minor':
      return pre ? `${major}.${minor}.0` : `${major}.${minor + 1}.0`;
    case 'patch':
      return pre
        ? `${major}.${minor}.${patch}`
        : `${major}.${minor}.${patch + 1}`;
    case 'premajor':
      return `${major + 1}.0.0-${preid}.0`;
    case 'preminor':
      return `${major}.${minor + 1}.0-${preid}.0`;
    case 'prepatch':
      return `${major}.${minor}.${patch + 1}-${preid}.0`;
    case 'prerelease': {
      if (pre) {
        const parts = pre.split('.');
        const last = parts.at(-1);
        if (last && /^\d+$/.test(last)) {
          parts[parts.length - 1] = String(Number(last) + 1);
          return `${major}.${minor}.${patch}-${parts.join('.')}`;
        }
        return `${major}.${minor}.${patch}-${pre}.${preid}.0`;
      }
      return `${major}.${minor}.${patch + 1}-${preid}.0`;
    }
    case 'from-git':
      return stripV(current);
    default:
      throw new Error(`unsupported increment for local bump: ${increment}`);
  }
}

export function formatChangelogSection(opts: {
  version: string;
  date: string;
  commits: string[];
  previousTag: string | null;
}): string {
  const { version, date, commits, previousTag } = opts;
  const lines = [`## v${stripV(version)} — ${date}`, ''];
  if (commits.length === 0) {
    lines.push(
      previousTag
        ? `- (no non-merge commits since ${previousTag})`
        : '- (no commits listed)'
    );
  } else {
    for (const c of commits) {
      lines.push(`- ${c}`);
    }
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}

export function prependChangelog(
  existing: string | null,
  section: string
): string {
  const header = '# Changelog\n\n';
  const body = existing?.replace(/^\uFEFF?/, '') ?? '';
  if (!body.trim()) {
    return `${header}${section}`;
  }
  if (/^#\s*Changelog\b/i.test(body)) {
    const rest = body.replace(/^#\s*Changelog\s*\n+/i, '');
    return `${header}${section}${rest.startsWith('\n') ? rest.slice(1) : rest}`;
  }
  return `${header}${section}${body.endsWith('\n') ? body : `${body}\n`}`;
}

function printHelp(): void {
  process.stdout.write(`Cut a GitHub Release tag for @involvex/ctrl.

Usage:
  bun run release [increment] [options]

Increment (default: patch):
  patch | minor | major | prepatch | preminor | premajor | prerelease | x.y.z

Options:
  --dry-run          Print the plan; do not write, commit, tag, or push
  --yes, -y          Skip interactive confirmation
  --force, -f        Allow dirty tree / non-main branch
  --message, -m      Annotated tag / commit note (%s → version)
  --preid <id>       Prerelease id for pre* increments (e.g. beta)

Flow:
  1. Align root package.json to latest v* tag (bun pm version from-git)
  2. Write CHANGELOG.md from commits since that tag
  3. bun pm version <increment> --no-git-tag-version
  4. Sync desktop/cli/ctrl-a package.json versions
  5. Commit, annotated tag vX.Y.Z, push commit + tag
     → triggers .github/workflows/release.yml
`);
}

function run(
  cmd: string,
  args: string[],
  opts: { allowFail?: boolean } = {}
): { status: number; stdout: string; stderr: string } {
  const out = spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: 'utf8',
    env: process.env,
  });
  const status = out.status ?? 1;
  const stdout = out.stdout ?? '';
  const stderr = out.stderr ?? '';
  if (status !== 0 && !opts.allowFail) {
    throw new Error(
      `${cmd} ${args.join(' ')} failed (${status}): ${stderr || stdout}`.trim()
    );
  }
  return { status, stdout, stderr };
}

function git(args: string[], opts?: { allowFail?: boolean }): string {
  return run('git', args, opts).stdout.trim();
}

function bunPmVersion(args: string[]): string {
  const r = run('bun', ['pm', 'version', ...args]);
  return (r.stdout || r.stderr).trim();
}

function latestVersionTag(): string | null {
  const tags = git(['tag', '-l', 'v*', '--sort=-v:refname'], {
    allowFail: true,
  });
  if (!tags) {
    return null;
  }
  const first = tags.split(/\r?\n/).find((t) => /^v\d+\.\d+\.\d+/.test(t));
  return first ?? null;
}

function commitSubjectsSince(tag: string | null): string[] {
  const range = tag ? `${tag}..HEAD` : 'HEAD';
  const out = git(['log', range, '--no-merges', '--pretty=format:%s (%h)'], {
    allowFail: true,
  });
  if (!out) {
    return [];
  }
  return out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

function readJsonVersion(rel: string): string {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8')) as {
    version?: string;
  };
  return pkg.version ?? '0.0.0';
}

function writeJsonVersion(rel: string, version: string): void {
  const file = path.join(ROOT, rel);
  const pkg = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<
    string,
    unknown
  >;
  pkg['version'] = version;
  fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function confirm(prompt: string): boolean {
  process.stdout.write(`${prompt} [y/N] `);
  const buf = Buffer.alloc(32);
  const n = fs.readSync(0, buf, 0, 32, null);
  const answer = buf.subarray(0, n).toString('utf8').trim().toLowerCase();
  return answer === 'y' || answer === 'yes';
}

function applyMessage(template: string | null, version: string): string {
  const v = stripV(version);
  if (!template) {
    return `chore(release): v${v}`;
  }
  return template.replaceAll('%s', v);
}

function main(): void {
  const args = parseReleaseArgs(process.argv.slice(2));

  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  const dirty = git(['status', '--porcelain']);
  // Dry-run never writes; allow dirty trees. Real release still needs a clean tree.
  if (dirty && !args.force && !args.dryRun) {
    throw new Error(
      'working tree is dirty; commit/stash first or pass --force'
    );
  }
  if (branch !== 'main' && !args.force && !args.dryRun) {
    throw new Error(
      `refusing to release from branch "${branch}" (expected main); pass --force to override`
    );
  }

  process.stdout.write('[release] fetching tags…\n');
  run('git', ['fetch', '--tags', 'origin'], { allowFail: true });

  const prevTag = latestVersionTag();
  process.stdout.write(`[release] previous tag: ${prevTag ?? '(none)'}\n`);

  const baseVersion = prevTag
    ? stripV(prevTag)
    : readJsonVersion('package.json');
  const nextVersion = bumpVersion(
    baseVersion,
    args.increment,
    args.preid ?? '0'
  );
  const tag = `v${nextVersion}`;

  const commits = commitSubjectsSince(prevTag);
  const section = formatChangelogSection({
    version: nextVersion,
    date: todayUtc(),
    commits,
    previousTag: prevTag,
  });
  const commitMsg = applyMessage(args.message, nextVersion);
  const tagMsg = args.message
    ? applyMessage(args.message, nextVersion)
    : `ctrl ${tag}`;

  process.stdout.write(
    `[release] ${baseVersion} → ${nextVersion} (${args.increment})\n`
  );
  process.stdout.write(
    `[release] commits since ${prevTag ?? 'start'}: ${commits.length}\n`
  );
  process.stdout.write(`[release] tag ${tag} will trigger Release workflow\n`);

  if (args.dryRun) {
    process.stdout.write('\n--- CHANGELOG preview ---\n');
    process.stdout.write(section);
    process.stdout.write('--- end preview ---\n');
    process.stdout.write('[release] dry-run complete (nothing written)\n');
    return;
  }

  if (!args.yes && !confirm(`Release ${tag} and push to origin?`)) {
    process.stdout.write('[release] aborted\n');
    process.exit(1);
  }

  // Align root package.json to the published tag line, then bump with bun.
  if (prevTag) {
    bunPmVersion(['from-git', '--no-git-tag-version', '--allow-same-version']);
  }

  const existing = fs.existsSync(CHANGELOG_PATH)
    ? fs.readFileSync(CHANGELOG_PATH, 'utf8')
    : null;
  fs.writeFileSync(CHANGELOG_PATH, prependChangelog(existing, section));
  // Keep CI validate (`bun fmt --check`) green on the generated changelog.
  run('bun', ['fmt', CHANGELOG_PATH]);
  run('bun', ['fmt', '--check', CHANGELOG_PATH]);

  const versionArgs = [args.increment, '--no-git-tag-version'];
  if (args.preid) {
    versionArgs.push('--preid', args.preid);
  }
  bunPmVersion(versionArgs);

  const bumped = readJsonVersion('package.json');
  if (bumped !== nextVersion) {
    throw new Error(
      `version mismatch after bun pm version: expected ${nextVersion}, got ${bumped}`
    );
  }

  for (const rel of SYNC_PACKAGE_JSONS) {
    writeJsonVersion(rel, nextVersion);
  }

  run('git', ['add', '--', CHANGELOG_PATH, ...SYNC_PACKAGE_JSONS]);
  run('git', ['commit', '-m', commitMsg]);
  run('git', ['tag', '-a', tag, '-m', tagMsg]);
  process.stdout.write('[release] pushing commit + tag…\n');
  run('git', ['push', 'origin', 'HEAD']);
  run('git', ['push', 'origin', tag]);
  process.stdout.write(
    `[release] done — watch Actions for tag ${tag} (Release workflow)\n`
  );
}

if (import.meta.main) {
  try {
    main();
  } catch (err) {
    process.stderr.write(
      `[release] ${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exit(1);
  }
}
