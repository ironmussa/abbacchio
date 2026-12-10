# Bump Version

Every package of the monorepo carries the same version. `scripts/bump-version.js` sets it in all of them.

## Instructions

1. Show the current version: `bun scripts/bump-version.js --check` (it also reports any file that disagrees).

2. Ask the user what they want, unless they already said it:
   - **patch** (0.3.1 → 0.3.2): bug fixes, small changes
   - **minor** (0.3.1 → 0.4.0): new features, or anything that breaks compatibility while on 0.x
   - **major** (0.3.1 → 1.0.0)
   - a specific version (for example `0.4.0`)

3. Run it, then refresh the lockfile:

   ```bash
   bun scripts/bump-version.js <patch|minor|major|x.y.z>
   bun install
   ```

4. Show the list of files the script printed.

5. Remind the user to update `CHANGELOG.md` if it exists.

6. Ask before committing. Do NOT commit, tag or push on your own.

## What it updates

- `package.json` of the root and of every package in `packages/`
- The exact `@abbacchio/otlp-core` version both transports depend on
- `packages/mcp/src/index.ts` (the version the MCP server reports)
- `packages/desktop/src-tauri/tauri.conf.json` and `Cargo.toml`
- `python/pyproject.toml` and `python/abbacchio_transport/__init__.py`

The list lives in `VERSION_FILES` inside the script. Add a new package there, never by hand.

## Releasing

A tag `v<version>` on a commit where every file has that version runs `.github/workflows/release.yml`, which publishes npm, PyPI and the desktop app. See `docs/development.md`.
