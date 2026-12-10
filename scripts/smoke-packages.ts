#!/usr/bin/env bun

/**
 * Smoke test of the packages as a user gets them: packs each one the way
 * `npm publish` would, installs the tarballs in an empty project, and uses
 * them. It catches what unit tests cannot see: a `bin`, `main` or `exports`
 * entry that points at a file the tarball does not carry, a dependency
 * missing from the manifest, a bundle that does not start.
 *
 * Build every package first (the release workflow does). Usage:
 *
 *   bun scripts/smoke-packages.ts
 */

import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { $ } from 'bun';

import { tools as announcedTools } from '../packages/mcp/src/definitions.ts';

const rootDir = resolve(import.meta.dir, '..');
const PACKAGES = ['otlp-core', 'transport', 'browser-transport', 'api', 'mcp'];

// Every entry point the manifests and the docs promise.
const NODE_IMPORTS = [
  '@abbacchio/otlp-core',
  '@abbacchio/transport',
  '@abbacchio/transport/pino',
  '@abbacchio/transport/transports/winston',
  '@abbacchio/transport/transports/bunyan',
  '@abbacchio/transport/transports/console',
];

// Browser code is resolved, not run: it expects a window.
const RESOLVE_ONLY = [
  '@abbacchio/browser-transport',
  '@abbacchio/browser-transport/react',
  '@abbacchio/browser-transport/auto',
];

interface JsonRpcMessage {
  jsonrpc: '2.0';
  method: string;
  id?: number;
  params?: Record<string, string | Record<string, string>>;
}

let failures = 0;

function pass(what: string): void {
  console.log(`  ✓ ${what}`);
}

function fail(what: string, detail: string): void {
  failures += 1;
  console.log(`  ✗ ${what}\n      ${detail.trim().split('\n').join('\n      ')}`);
}

async function check(what: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
    pass(what);
  } catch (err) {
    fail(what, err instanceof Error ? err.message : String(err));
  }
}

function expect(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

async function versionOf(name: string): Promise<string> {
  const manifest = await Bun.file(join(rootDir, 'packages', name, 'package.json')).json();

  return manifest.version;
}

/** Pack every package into `into` and return the tarball paths. */
async function pack(into: string): Promise<string[]> {
  for (const name of PACKAGES) {
    // --ignore-scripts: the packages are already built, and prepublishOnly
    // would rebuild the API without this run noticing a stale dist.
    await $`npm pack --ignore-scripts --pack-destination ${into}`
      .cwd(join(rootDir, 'packages', name))
      .quiet();
  }

  return readdirSync(into)
    .filter((file) => file.endsWith('.tgz'))
    .map((file) => join(into, file));
}

/** Speak enough MCP over stdio to list the server's tools. */
async function listMcpTools(project: string): Promise<string[]> {
  const entry = join(project, 'node_modules', '@abbacchio', 'mcp', 'dist', 'index.js');

  const server = Bun.spawn(['bun', entry], {
    cwd: project,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const send = (message: JsonRpcMessage) => server.stdin.write(`${JSON.stringify(message)}\n`);

  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'smoke', version: '0' },
    },
  });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  server.stdin.flush();

  const timeout = setTimeout(() => server.kill(), 15_000);
  const decoder = new TextDecoder();
  let received = '';

  try {
    for await (const chunk of server.stdout) {
      received += decoder.decode(chunk);

      for (const line of received.split('\n')) {
        if (!line.includes('"id":2')) continue;

        const reply = JSON.parse(line);

        return reply.result.tools.map((tool: { name: string }) => tool.name);
      }
    }
  } finally {
    clearTimeout(timeout);
    server.kill();
  }

  throw new Error(`no answer to tools/list. stderr: ${await new Response(server.stderr).text()}`);
}

async function main(): Promise<void> {
  const work = mkdtempSync(join(tmpdir(), 'abbacchio-smoke-'));
  const tarballs = join(work, 'tarballs');
  const project = join(work, 'project');

  try {
    await $`mkdir -p ${tarballs} ${project}`.quiet();

    console.log('Packing');

    const packed = await pack(tarballs);

    expect(
      packed.length === PACKAGES.length,
      `expected ${PACKAGES.length} tarballs, got ${packed.length}`,
    );
    pass(`${packed.length} tarballs`);

    console.log('Installing them in an empty project');
    await Bun.write(
      join(project, 'package.json'),
      '{ "name": "smoke", "private": true, "type": "module" }\n',
    );
    // All tarballs in one install, so the transports find the core next to them.
    await $`npm install --no-audit --no-fund ${packed}`.cwd(project).quiet();
    pass('npm install');

    console.log('Node entry points');

    for (const specifier of NODE_IMPORTS) {
      await check(`import '${specifier}'`, async () => {
        await $`node --input-type=module -e ${`await import('${specifier}');`}`
          .cwd(project)
          .quiet();
      });
    }

    await check("require('@abbacchio/transport/pino')", async () => {
      await $`node -e ${"require('@abbacchio/transport/pino');"}`.cwd(project).quiet();
    });

    for (const specifier of RESOLVE_ONLY) {
      await check(`resolve '${specifier}'`, async () => {
        const script = [
          "import { existsSync } from 'node:fs';",
          `const url = import.meta.resolve('${specifier}');`,
          "if (!existsSync(new URL(url))) throw new Error('missing ' + url);",
        ].join(' ');

        await $`node --input-type=module -e ${script}`.cwd(project).quiet();
      });
    }

    console.log('The abbacchio command');

    const apiDir = join(project, 'node_modules', '@abbacchio', 'api');
    const version = await versionOf('api');

    await check('abbacchio --help prints its version', async () => {
      const help = await $`bun ${join(apiDir, 'dist', 'cli.js')} --help`.cwd(project).text();

      expect(
        help.includes(`Abbacchio ${version}`),
        `no "Abbacchio ${version}" in:\n${help.slice(0, 300)}`,
      );
      expect(help.includes('abbacchio monitor'), 'the help does not list the monitor command');
    });

    await check('the dashboard is bundled', async () => {
      expect(
        existsSync(join(apiDir, 'dist', 'dashboard', 'index.html')),
        'dist/dashboard/index.html is missing',
      );
    });

    await check('the package carries no source files', async () => {
      expect(!existsSync(join(apiDir, 'src')), 'src/ was published');
    });

    console.log('The MCP server');

    await check('lists the tools its source announces, over stdio', async () => {
      const listed = (await listMcpTools(project)).toSorted().join(', ');

      const announced = announcedTools
        .map((tool) => tool.name)
        .toSorted()
        .join(', ');

      expect(
        listed === announced,
        `the build lists:  ${listed}
the source has:   ${announced}`,
      );
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }

  console.log('\nAll packages work as installed');
}

await main();
