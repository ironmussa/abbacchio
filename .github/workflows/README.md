# GitHub Actions Workflows

This directory holds Abbacchio's CI/CD workflows.

## Publish everything with a tag

Every package carries the same version. One tag publishes everything with that version.

```bash
# 1. Raise the version in every package (patch, minor, major or x.y.z)
bun scripts/bump-version.js patch
bun install

# 2. Commit and tag
git commit -am "chore: release v0.3.2"
git tag v0.3.2
git push origin master v0.3.2
```

A push to `master` without a tag publishes nothing.

## Workflows

| Workflow    | File          | Trigger                 | What it does                                              |
| ----------- | ------------- | ----------------------- | --------------------------------------------------------- |
| **CI**      | `ci.yml`      | Push and PR to `master` | Build, lint, format and tests                             |
| **Release** | `release.yml` | Tag `v*`                | Publishes to npm and PyPI                                 |
| **Release** | `release.yml` | Manual (Actions)        | Rehearsal: builds and packs everything, publishes nothing |

## What the release does

```
git push origin v0.3.2
        │
        ▼
  verify + checks ── versions match the tag and tests are green; otherwise it stops here
        │
   ┌────┴────┐
   ▼         ▼
  npm       pypi
   │         │
   ▼         ▼
 npmjs      PyPI
```

Two jobs run before publishing: `verify` (every version matches the tag) and `checks` (build, lint, format and tests, the same as CI). If either fails, nothing is published.

| Package                        | Registry | Order             |
| ------------------------------ | -------- | ----------------- |
| `@abbacchio/otlp-core`         | npm      | First             |
| `@abbacchio/transport`         | npm      | After `otlp-core` |
| `@abbacchio/browser-transport` | npm      | After `otlp-core` |
| `@abbacchio/api`               | npm      |                   |
| `@abbacchio/mcp`               | npm      |                   |
| `abbacchio-transport`          | PyPI     |                   |

A version that is already in the registry is skipped. So when a release fails halfway, the same workflow can run again (**Re-run failed jobs**) without changing the tag.

## Required configuration

### Trusted publishing (npm and PyPI)

There are no tokens. npm and PyPI trust this repository and the file `release.yml`. It is configured once per package:

**npm** (on npmjs.com, in each package: Settings → Trusted Publisher → GitHub Actions)

| Field                | Value         |
| -------------------- | ------------- |
| Organization or user | `ironmussa`   |
| Repository           | `abbacchio`   |
| Workflow filename    | `release.yml` |
| Environment          | (empty)       |

The five packages: `@abbacchio/otlp-core`, `@abbacchio/transport`, `@abbacchio/browser-transport`, `@abbacchio/api`, `@abbacchio/mcp`.

npm only lets you configure a package that already exists. For the first version of a new package, the workflow uses the `NPM_TOKEN` secret as a fallback: npm tries trusted publishing first and, if the package does not have it, uses the token.

The order for a new package:

1. Leave `NPM_TOKEN` in the repository's secrets (a granular token with write permission on the `@abbacchio` scope).
2. Publish with the tag. The new package goes out with the token.
3. Configure the package's trusted publisher on npmjs.com.
4. When the five packages have it, delete `NPM_TOKEN`. From then on everything is published without a token.

The packages cannot be built on Windows (`tsrs` has no binary for that platform), so publishing by hand from a Windows machine is not an option.

**PyPI** (on pypi.org, project `abbacchio-transport`: Settings → Publishing)

| Field            | Value         |
| ---------------- | ------------- |
| Owner            | `ironmussa`   |
| Repository name  | `abbacchio`   |
| Workflow name    | `release.yml` |
| Environment name | (empty)       |

The values are case-sensitive. If `release.yml` is renamed or the repository moves to another organization, both registries must be updated.

The `repository.url` field of each `package.json` must be `https://github.com/ironmussa/abbacchio`: npm compares it with the repository that publishes.

### Secrets (Settings → Secrets and variables → Actions)

`NPM_TOKEN` is only needed for the first version of a new package (see above). Once the five packages use trusted publishing, delete it.

## Rehearse without publishing

1. Go to **Actions → Release**
2. Click **"Run workflow"**

It runs the same tests, then builds and packs the npm and Python packages without publishing them.

## Troubleshooting

### The `verify` job fails

Some file has a version other than the tag's. The log says which. Run `bun scripts/bump-version.js <version>`, commit, and move the tag to that commit.

### npm answers 404 or 403 when publishing

- The package has no trusted publisher, or some field does not match exactly (`ironmussa`, `abbacchio`, `release.yml`).
- The package was never published and the `NPM_TOKEN` secret for its first version is missing (see above).
- `repository.url` in `package.json` does not point to `ironmussa/abbacchio`.

### PyPI rejects the publication

The project's trusted publisher does not point to `ironmussa/abbacchio` with `release.yml`.

### The `checks` job fails

It is the same that CI runs. Reproduce it locally with `bun run build`, `bun run lint`, `bun run format:check` and `bun run test`.

## Useful links

- [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers)
- [PyPI Trusted Publishing](https://docs.pypi.org/trusted-publishers/)
