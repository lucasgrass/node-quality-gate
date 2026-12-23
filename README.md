# node-quality-gate

[![CI](https://github.com/lucasgrass/node-quality-gate/actions/workflows/ci.yml/badge.svg)](https://github.com/lucasgrass/node-quality-gate/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A quality gate for Node repositories that works like a **ratchet**: every pull
request is compared with a committed baseline and fails only when something
gets worse. It is built for pull requests written by coding agents: besides
coverage, complexity and file size, it looks for the ways to turn a check
green without solving the problem, such as silencing a rule, loosening a
limit, skipping a test or escaping the type checker. No service to sign up
for, no dependency to install, no AI: copy a folder and a workflow into your
repository.

Works with **npm, pnpm, Yarn and Bun**, with **Jest, Vitest, c8, `node --test`
and `bun test`**, on **Node 22.18+** (TypeScript, run natively, zero
dependencies).

## What a pull request sees

> ## Quality gate ❌ 2 regressions
>
> > ⚠️ **This pull request changes how it is checked.** Review these first:
> >
> > - `quality-gate.config.json`: `eslint.qualityRules.complexity: 20 -> 40` (applies after the merge)
>
> Judged with the config and baseline of the base branch (c05805c).
>
> | Metric | Baseline | Current | Δ |
> |---|---:|---:|---:|
> | Lines coverage | 9.09% | 2.13% | -6.96% |
> | Uncovered lines | 20 | 46 | +26 |
> | `complexity` violations | 0 | 1 | +1 |
> | `max-lines-per-function` violations | 0 | 0 | — |
> | `max-params` violations | 1 | 1 | — |
> | Oversized files | 0 | 0 | — |
> | Duplicated fragments | 0 | 0 | — |
>
> Patch coverage: **0%** of 25 changed lines (minimum 80%, warning only).
>
> Changed lines no test runs:
>
> - `src/legacy.ts:38-62`
>
> ### Regressions
>
> - Lines coverage dropped from 9.09% to 2.13%, and lines no test runs went from 20 to 46. Test the uncovered lines of this change, or restore the tests it removed
> - complexity (limit 20) violations went from 0 to 1: `src/legacy.ts:37` (0 -> 1). Split the function or remove branches until every piece is within the limit
>
> ### Warnings
>
> - Patch coverage 0% is below the minimum of 80% (0 of 25 changed lines covered). No test runs `src/legacy.ts:38-62`
> - Tests skipped by this change: `test/math.test.ts:5`. Fix them, or say in the pull request why they can wait
> - Existing tests lost lines: `test/math.test.ts` (1 line). They are evidence this change did not write; check they still demand what they did
> - Type escapes (`any`, `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`) went from 0 to 1 in the changed files: `src/legacy.ts:37`. Write the real type, or `unknown` and narrow it

In that pull request the new function carries an `eslint-disable` comment and
the config raises the limit. Neither helped: the gate ignores the comment and
judges with the config of the base branch.

The same report goes to the job summary, to a sticky comment on the pull
request (updated in place) and to an artifact, with annotations in the Actions
log. Improvements are listed too, with a reminder to lock them in.

## Why a ratchet

Fixed thresholds ("80% coverage or the build fails") cannot be adopted by a
codebase that is at 7%, and once they are met nobody raises them. A ratchet
starts from where you are and only moves in one direction. The baseline is a
JSON file in your repository, so moving the bar, up or down, is a reviewable
diff in a pull request. A pull request that lowers the bar fails (or is only
called out, if you prefer), and deleting the file does not reset anything.

## Why not just write the rules in AGENTS.md

"Keep coverage up, avoid duplication, keep functions small" in `AGENTS.md`,
`CLAUDE.md` or a contributing guide is a request. The gate is a check. They
do different jobs:

| | Instructions file | Quality gate |
|---|---|---|
| Who it reaches | Agents that read that file, when they read it | Every pull request: any agent, any editor, any human |
| What happens when it is ignored | Nothing | The check is red and the merge is blocked |
| Depends on | The model following a long prompt to the end of a long session | An exit code |
| Knows the numbers | No; "do not lower coverage" needs someone to measure it | Measures them and keeps the bar in a committed file |
| Who verifies | The author, about their own work | CI, whatever the author reported |
| Cost | Context on every session | A CI job of a few seconds |

Three consequences worth spelling out:

- **It does not depend on the model.** A large model follows written rules
  most of the time; a smaller or cheaper one, or any model deep into a long
  task, drops them more often. A failing check does not vary with the model.
- **It gives the agent something to act on.** `complexity violations went from
  0 to 1: src/api.ts:37` is a precise, local task, the kind agents of any size
  fix reliably. "Write clean code" is not.
- **It does not take the author's word, and it says when the rules move.** The
  gate measures for itself, with the config and the baseline of the base
  branch, so a pull request cannot raise its own limits, exclude its own files
  or silence a rule with a comment. What it cannot do is defend itself from
  the pull request's own code: CI runs the scripts and the workflow the pull
  request brings, and a changed workflow can skip the gate. Those edits are
  listed at the top of the report; what stops them is a person, through
  `CODEOWNERS` on those files with a required review
  ([how to set it up](docs/manual.md#protecting-the-gate-itself)).

Use both. Keep the instructions file for what cannot be measured
(architecture, naming, how the team works) and add one line that points at
the gate:

```md
Before you finish, run `npm run lint && npm run test:coverage && node scripts/quality-gate/cli.mts check`
and fix every regression it lists. Do not run `baseline --allow-regression`.
```

## Quick start

1. Copy from [`template/`](template/) into your project:
   `scripts/quality-gate/`, `quality-gate.config.json`, the workflow for
   your package manager (`.github/workflows/quality-gate.<pm>.yml`, saved as
   `quality-gate.yml`) and `.github/dependabot.yml`.
2. Make sure `package.json` has a `lint` script and a `test:coverage` script
   that writes `coverage/lcov.info` (Vitest: `vitest run --coverage` with
   `reporter: ['text', 'lcov']`; Jest: `jest --coverage` with
   `coverageReporters: ['text', 'lcov']`; Bun: `bun test --coverage --coverage-reporter=lcov`).
3. Add `coverage/` and `reports/` to `.gitignore`, and
   `"exclude": ["node_modules", "scripts/quality-gate"]` to `tsconfig.json`
   unless its `include` leaves `scripts/` out: the gate is written for its own
   compiler settings, and the workflow runs `tsc`. If your lint rules use type
   information, add `scripts/quality-gate/` to ESLint's `ignores` as well.
4. Check the environment and write the first baseline:

   ```sh
   npm run lint && npm run test:coverage
   node scripts/quality-gate/cli.mts doctor
   node scripts/quality-gate/cli.mts baseline
   ```

5. Commit everything, including `quality-gate.baseline.json`, and open a pull
   request. Make the "Quality gate" check required in your branch protection,
   and give the workflow, the gate and its config an owner in `CODEOWNERS`.
6. When a pull request improves a metric, run `baseline` again in that pull
   request. The bar moves up with the code. When one moves code that is over a
   limit, the gate asks for the same.
7. Later, `node scripts/quality-gate/cli.mts upgrade` replaces the scripts
   with the latest release and tells you what changed.

The [manual](docs/manual.md) covers every option, the per-package-manager
details, legacy repositories, monorepos and troubleshooting.

## What it measures

| Check | Source | Default |
|---|---|---|
| Lines coverage | `coverage/lcov.info` | **blocks** when the percentage drops more than 0.1 point and more lines are uncovered than before |
| Complexity | ESLint's `complexity` at 20, ignoring comments that switch it off | **blocks** when the total grows, or a file has more than it had |
| Oversized files | over 400 lines or 40 KB | **blocks** when a file crosses the limit, or an oversized file grows |
| Baseline | the one on the base branch, and the code | **blocks** when the pull request loosens it, deletes it, or leaves it behind the code |
| Focused tests | added `.only` | **blocks** |
| `package-lock.json` | the lockfile on the base branch, offline | **blocks** when a package comes from a new host, or an entry is visibly not the package it is listed under ([what it cannot see](docs/manual.md#package-lockjson)) |
| Patch coverage of the changed lines | lcov + `git diff` | warns below 80%, naming the lines; skipped under 20 coverable lines, like SonarQube |
| Skipped and rewritten tests | `git diff` | warns on an added `.skip`, and when an existing test file loses lines or is deleted |
| Type escapes | `any`, `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck` in the changed files | warns when there are more than before |
| Function length and parameters | ESLint's `max-lines-per-function` at 50 and `max-params` at 3 | warns when they grow |
| Duplicated code | built-in detector calibrated on SonarQube (10 lines / 100 tokens) | warns when the pull request adds a copy, naming both places |
| New files without tests, new dependencies, known ones that now come from another place | lcov, `package.json` | warns |

Most rows can be switched between warning and blocking in
`quality-gate.config.json`; lines coverage, and a baseline that is deleted or
behind the code, always block. Every number can be changed there too. Unknown
keys are rejected so a typo cannot silently disable a check.

What it does not check, and says so in every report: whether the change does
what was asked and nothing else, and whether it rebuilds something the
repository already has. Nor can it see a test that was emptied by an early
`return`, or a commit swapped inside a git dependency. That is still the reviewer's job; the gate only makes
sure the rest of the review is not spent on what a script can find.

## The pipeline

```
install ─► audit critical ─► lint ─► tsc --noEmit ─► test:coverage ─► quality-gate check ─► artifacts ─► PR comment
(frozen)   blocks            blocks  if tsconfig     lcov.info        ratchet + summary                 a job of its own
```

One workflow file per package manager, about 120 lines each, linear and
readable. Actions are pinned to full commit SHAs (Dependabot keeps them
current) and superseded runs are cancelled. The job that runs the pull
request's code can only read the repository; the comment is posted by a
second job that runs none of it.

## Design choices

- **Nothing to install.** The gate is sixteen small TypeScript files that Node
  22.18+ runs directly (Bun too). No build step, no runtime dependency.
- **Reads standard reports.** lcov for coverage and ESLint's JSON for
  violations, so any test runner and any ESLint setup works.
- **Calibrated on tools people trust.** Duplication parameters and the
  patch-coverage rules follow SonarQube; the per-file lint counts follow
  ESLint's bulk suppressions; the tolerance follows Codecov's `threshold`.
- **Honest defaults.** Quality rules use ESLint's own default thresholds. What
  blocks by default is what is hard to argue with; signals that need judgement
  warn.
- **No model in the loop.** The same commit gets the same verdict every time,
  at no cost per run and with nothing sent anywhere.
- **Readable state.** JSON config and baseline, deterministic and sorted, so
  diffs are small and reviewable.

## Repository layout

```
template/                 what you copy: workflows, scripts/quality-gate/, config
docs/manual.md            the manual
example/                  tiny Vitest + ESLint project used by the end-to-end test
test/                     unit tests (node:test), the bypass tests and the end-to-end run
```

`test/bypass.test.mts` holds the attempts to pass without improving anything,
each one as a pull request that has to fail or be called out, and
`test/sequence.test.mts` checks that one pull request does not make the next
one fail.
Found another one? That file is the place to add it.

The repository runs the gate on itself: `quality-gate.config.json` and
`quality-gate.baseline.json` at the root are its own, checked by the CI on
every pull request.

## Inspired by

The pipeline shape (install → audit → lint → coverage → ratchet → sticky
comment → artifacts) comes from Lucas Montano's video
["Por que NÃO faço mais Review de AI"](https://www.youtube.com/watch?v=qToBgU8K4Ms).
This project is an independent, from-scratch implementation.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Issues and pull requests are welcome;
keep the gate small.

## License

[MIT](LICENSE)
