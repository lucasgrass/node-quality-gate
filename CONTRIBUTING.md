# Contributing

Thanks for taking the time. This project is deliberately small; the goal is
a gate anyone can read in one sitting, so simplicity wins over features.

## Ground rules

- The gate in `template/scripts/quality-gate/` must keep **zero runtime
  dependencies** and run on Node 22.18+ without a build step. That means
  erasable TypeScript only: no `enum`, no `namespace`, no parameter
  properties, `import type` for types.
- Workflows in `template/.github/workflows/` pin every action to a full
  commit SHA with a `# vX.Y.Z` comment. Dependabot keeps them current
  (`.github/dependabot.yml` also watches the template workflows).
- Behaviour changes need a test in `test/` and a line in `CHANGELOG.md`.
- A way to pass the gate without improving the code is a bug. Reproduce it in
  `test/bypass.test.mts` as a pull request that must fail, then fix it.
- The gate gives the same verdict for the same commit: no network access in
  `check`, and no calls to an AI model.

## Setup

```sh
npm ci
npm run check      # typecheck + lint + unit tests
npm run test:e2e   # runs the template against example/ end to end
```

The gate runs on its own source in CI. To see what it will say, and to lock
in an improvement:

```sh
npm run test:coverage
QG_INCLUDE_SELF=1 npm run gate -- check      # or: baseline
```

## Commits and pull requests

- Conventional Commits in English: `feat:`, `fix:`, `docs:`, `test:`,
  `chore:`, `ci:`; scope when it helps (`feat(duplication): ...`).
- Keep pull requests focused. Describe what changes for someone who copied
  an earlier version of the template.

## Reporting problems

Open an issue with the output of `node scripts/quality-gate/cli.mts doctor`,
your `quality-gate.config.json` and, when relevant, the generated
`reports/quality-gate.md`.
