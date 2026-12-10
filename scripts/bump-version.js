#!/usr/bin/env bun

/**
 * Every package of the monorepo carries the same version. This script sets it
 * in all of them, or checks that they agree.
 *
 * Usage:
 *   bun scripts/bump-version.js patch          # 0.3.1 → 0.3.2
 *   bun scripts/bump-version.js minor          # 0.3.1 → 0.4.0
 *   bun scripts/bump-version.js major          # 0.3.1 → 1.0.0
 *   bun scripts/bump-version.js 0.3.1          # set a specific version
 *   bun scripts/bump-version.js --check        # fail unless every file agrees
 *   bun scripts/bump-version.js --check v0.3.1 # ... and matches this tag
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');

const VERSION = String.raw`\d+\.\d+\.\d+`;

// Each entry is one place a version is written: the pattern's first group is
// what stays before the version, the version itself is what gets replaced.
const jsonVersion = new RegExp(String.raw`^(\{\s*"name": "[^"]+",\s*"version": ")${VERSION}`);
const tomlVersion = new RegExp(String.raw`^(version = ")${VERSION}`, 'm');
const coreRange = new RegExp(String.raw`("@abbacchio/otlp-core": ")[^"]+`);

const VERSION_FILES = [
  { path: 'package.json', pattern: jsonVersion },
  { path: 'packages/otlp-core/package.json', pattern: jsonVersion },
  { path: 'packages/transport/package.json', pattern: jsonVersion },
  { path: 'packages/browser-transport/package.json', pattern: jsonVersion },
  { path: 'packages/api/package.json', pattern: jsonVersion },
  { path: 'packages/mcp/package.json', pattern: jsonVersion },
  { path: 'packages/dashboard/package.json', pattern: jsonVersion },
  { path: 'packages/desktop/package.json', pattern: jsonVersion },
  // The transports pin the exact core they were released with. npm publish
  // does not rewrite workspace ranges, so the range is a real version.
  { path: 'packages/transport/package.json', pattern: coreRange, label: 'otlp-core dependency' },
  {
    path: 'packages/browser-transport/package.json',
    pattern: coreRange,
    label: 'otlp-core dependency',
  },
  {
    path: 'packages/mcp/src/index.ts',
    pattern: new RegExp(String.raw`(name: 'abbacchio-otlp', version: ')${VERSION}`),
  },
  {
    path: 'packages/desktop/src-tauri/tauri.conf.json',
    pattern: new RegExp(String.raw`("version": ")${VERSION}`),
  },
  { path: 'packages/desktop/src-tauri/Cargo.toml', pattern: tomlVersion },
  { path: 'python/pyproject.toml', pattern: tomlVersion },
  {
    path: 'python/abbacchio_transport/__init__.py',
    pattern: new RegExp(String.raw`(__version__ = ")${VERSION}`),
  },
];

function read(path) {
  return readFileSync(join(rootDir, path), 'utf8');
}

function name(file) {
  return file.label ? `${file.path} (${file.label})` : file.path;
}

/** The version one entry holds now, or undefined when its pattern finds nothing. */
function versionIn(file) {
  const match = read(file.path).match(file.pattern);

  return match ? match[0].slice(match[1].length) : undefined;
}

function parseVersion(version) {
  const match = version.match(new RegExp(`^(\\d+)\\.(\\d+)\\.(\\d+)$`));

  if (!match) throw new Error(`Invalid version: ${version} (expected x.y.z)`);

  return match.slice(1).map(Number);
}

function nextVersion(current, bump) {
  const [major, minor, patch] = parseVersion(current);

  if (bump === 'major') return `${major + 1}.0.0`;

  if (bump === 'minor') return `${major}.${minor + 1}.0`;

  if (bump === 'patch') return `${major}.${minor}.${patch + 1}`;

  parseVersion(bump);

  return bump;
}

function check(tag) {
  const expected = tag ? tag.replace(/^v/, '') : versionIn(VERSION_FILES[0]);
  const wrong = VERSION_FILES.filter((file) => versionIn(file) !== expected);

  if (wrong.length > 0) {
    console.error(`Expected ${expected} everywhere, but:`);

    for (const file of wrong)
      console.error(`  ✗ ${name(file)} has ${versionIn(file) ?? 'no version'}`);
    console.error('\nRun: bun scripts/bump-version.js ' + expected);
    process.exit(1);
  }

  console.log(`All ${VERSION_FILES.length} version entries are ${expected}`);
}

function set(bump) {
  const current = versionIn(VERSION_FILES[0]);
  const version = nextVersion(current, bump);
  let failed = false;

  console.log(`\nVersion: ${current} → ${version}\n`);

  for (const file of VERSION_FILES) {
    const content = read(file.path);

    if (!file.pattern.test(content)) {
      console.log(`  ✗ ${name(file)}: no version found`);
      failed = true;
      continue;
    }

    writeFileSync(join(rootDir, file.path), content.replace(file.pattern, `$1${version}`));
    console.log(`  ✓ ${name(file)}`);
  }

  if (failed) process.exit(1);

  console.log(`
Next:
  1. bun install                      (refreshes bun.lock for the new core version)
  2. Update CHANGELOG.md
  3. git commit -am "chore: release v${version}"
  4. git tag v${version} && git push origin master v${version}
`);
}

const args = process.argv.slice(2);

if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
  console.log(`
Usage:
  bun scripts/bump-version.js <patch|minor|major|x.y.z>
  bun scripts/bump-version.js --check [tag]
`);
} else if (args[0] === '--check') {
  check(args[1]);
} else {
  set(args[0]);
}
