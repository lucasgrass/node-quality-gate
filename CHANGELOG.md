# Changelog

All notable changes to this project are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project uses [Semantic Versioning](https://semver.org/).

Adopters copy files from `template/`; the version in the header of
`scripts/quality-gate/cli.mts` tells you which release your copy came from.

## [Unreleased]

## [0.3.0] - 2026-12-23

A pull request is now judged by the rules of the branch it targets. In 0.2 it
could pass by raising a limit, excluding a folder, pointing ESLint elsewhere,
silencing a rule with a comment or loosening the baseline along with its
setting. Those attempts are now tests (`test/bypass.test.mts`).

### Upgrading from 0.2

Run `node scripts/quality-gate/cli.mts upgrade`, then, in the same pull
request:

1. Apply the changes to your workflow (see "Workflow" below). `upgrade` does not
   edit it, and the comment job is a security fix.
2. Exclude `scripts/quality-gate` in `tsconfig.json`, unless its `include`
   leaves `scripts/` out: the new workflow runs `tsc`, and the gate is written
   for its own compiler settings. If your lint rules use type information, add
   the folder to ESLint's `ignores` too, or they fail to parse it.
3. Look at your config. Everything in it keeps working, which means that a
   config copied from the 0.2 template keeps two old defaults until you edit
   it: `"loosening": "warn"`, and `max-depth`, `max-lines` and
   `max-nested-callbacks`, which still block. Remove what you do not want to
   keep. `duplication.tolerance` is ignored with a note; remove it. If ESLint
   ignores generated folders, add them to `exclude`: files it does not lint are
   now measured for size and duplication. These edits apply after the merge.
4. Run `baseline` and commit it. The gate asks for it: the old file does not
   know how many lines are uncovered nor the violations that comments silenced.
   If a file that is already over a limit was never measured before, this
   records it.
5. Add the workflow, the gate and its config to `CODEOWNERS` with a required
   review. The gate cannot protect itself from a pull request that edits it.

The report lists at the top what the upgrade changes.

### Added

- The config and the baseline at the merge base judge the pull request. Its
  own versions are listed in the report as proposals, checked for consistency
  and in force after the merge. A change that moves sources and `eslint.args`
  together needs two pull requests; the manual explains it.
- "This pull request changes how it is checked", at the top of the report:
  edits to workflows, `CODEOWNERS`, the gate, its config, ESLint, `tsconfig`
  and test-runner configs, and lint, test and typecheck scripts.
- Tests: an added `.only` blocks; an added `.skip` and an existing test file
  that lost lines or was deleted warn (`tests`).
- Type escapes: more `any`, `@ts-ignore`, `@ts-expect-error` or `@ts-nocheck`
  in the changed files than before warns (`typeEscapes`).
- `package-lock.json`: a package from a new host, an entry that is not the
  package it is listed under, or a new checksum for the same download, blocks
  (`lockfile`). It compares with the `package.json` files of the repository,
  reads no other lockfile and asks no registry; the manual lists what that
  leaves unseen.
- A known dependency that now comes from another place (an alias, git, a URL, a
  folder) is reported with the new ones (`newDependencies`).
- A warning when ESLint did not lint a source file the change touches.
- Modes for what had none: `eslint.warnOnly`, `size.mode`, `duplication.mode`.
- Workflow: a `tsc --noEmit` step when there is a `tsconfig.json`.

### Changed

- **Comments no longer silence the quality rules.** The gate runs ESLint with
  `--no-inline-config`. Your own `lint` step is unaffected.
- **Lines coverage is a regression only when the percentage drops and more
  lines are uncovered than before.** Deleting tested code no longer fails.
- **`baseline.loosening` is `block` by default.** Room in the baseline that
  neither the base branch nor the code needs counts as loosening too.
- **A pull request has to leave a baseline that describes its code**, so that
  the next one and the base branch do not fail because of it. Moving code that
  is over a limit, deleting covered code or changing what ESLint counts asks
  for a run of `baseline`, without a flag. Improvements may still go unrecorded.
- `max-params` and `max-lines-per-function` warn. Duplicated fragments warn,
  only when the change adds one, and name both places.
- Messages give the file and lines, and what a correct fix does. Patch
  coverage lists the changed lines no test runs.
- A file the change does not touch is no longer compared with the baseline on
  a pull request, and a renamed one is compared with its record under the old
  name.
- The source files come from git instead of from ESLint's output, so size and
  duplication also see what ESLint ignores. Add generated code to `exclude`.
- The gate stops with exit code 2 instead of passing when nothing was
  analysed, when the coverage report is empty, and when a pull request's base
  branch cannot be reached (it was a skipped patch coverage before).
- Baseline format 2: `coverage.lines`, `coverage.uncovered`,
  `duplicatedFragments`, `oversized`, `ruleViolations`. Totals are no longer
  stored, so there is less to conflict on. Format 1 is still read.
- `reports/quality-gate.json`: `baselineSource` is now `judgedBy`; new
  `checkChanges`, `unlocked`, `notes`, `uncoveredLines` and `unlintedFiles`;
  `baseline` and `current` follow the new format; the entries of
  `duplicatedBlocks` have `copyOf`, and those of `newDependencies` have `was`.
- Workflow: the pull request comment is posted by a job of its own. The job
  that runs the pull request's code has a read-only token, does not leave it in
  the git config, and deletes `reports/` before it starts.
- Yarn workflow: Corepack is enabled before `setup-node`, which failed with
  Yarn 4 and its cache.

### Removed

- `max-depth`, `max-lines` and `max-nested-callbacks` from the default rules.
  They measure what `complexity` and the file size already do; list them in
  `eslint.qualityRules` to keep them.
- Functions and branches coverage, and the percentage of duplicated code,
  from the comparison and the report.
- Workflow: the step that printed a warning for high severity advisories.

## [0.2.0] - 2026-11-27

Copies of 0.1.x do not have `upgrade` yet: copy the new
`scripts/quality-gate/` over yours once, by hand. The config and the baseline
need no change; the two new checks are warnings unless you say otherwise.

### Added

- `upgrade` command: replaces `scripts/quality-gate/` with the latest release
  (or `--to <version>`), prints the changelog between the two versions and
  says whether the workflow templates changed. `upgrade --check` only reports
  whether another version is available.
- New files without tests: a source file the pull request creates that the
  coverage report lists with no line hit is reported
  (`untestedFiles`: `enabled`, `mode`).
- New dependencies: names the pull request adds to `dependencies`,
  `optionalDependencies` or `peerDependencies` of `package.json` are reported
  (`newDependencies`: `enabled`, `mode`, `sections`).
- `reports/quality-gate.json` has `untestedFiles` and `newDependencies`.

## [0.1.1] - 2026-11-26

No change in behaviour; a copy of 0.1.0 does not need to be updated.

### Changed

- Development dependencies updated (ESLint, typescript-eslint, Vitest).
- Dependabot no longer proposes a new major of `@types/node`: the types
  follow the oldest Node the gate supports.

## [0.1.0] - 2026-11-26

### Added

- First version of the ratchet quality gate: coverage, patch coverage,
  quality-rule violations, oversized files and duplication, compared
  against a committed baseline.
- One ready-to-copy GitHub Actions workflow per package manager
  (npm, pnpm, Yarn, Bun).
- `check` compares the baseline in the pull request with the one on the base
  branch: loosened values are reported (`baseline.loosening`: `warn` or
  `block`), and a deleted baseline no longer resets the gate.
- A warning when a changed source file is missing from the coverage report.
- `QG_INCLUDE_SELF=1` makes the gate measure its own folder; this repository
  now runs the gate on itself in CI.

### Changed

- The baseline file no longer has `generatedAt` and `commit`, so it only
  changes when a metric does. Files that still have them are read fine.
- `baseline` keeps the previous value of a number that got worse by less than
  its tolerance.
- Patch coverage uses paths relative to the folder where the gate runs, so it
  works from a package inside a monorepo.
