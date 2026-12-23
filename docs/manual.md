# node-quality-gate manual

A ratchet-style quality gate for Node repositories. It measures a few things
on every pull request, compares them with a committed baseline and fails only
when something gets **worse**. Nothing has to be perfect to adopt it; it just
cannot regress. It also looks for what a change does to pass without being
better: silenced rules, looser limits, skipped tests, type escapes.

- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Installation](#installation)
- [Commands](#commands)
- [What counts as a regression](#what-counts-as-a-regression)
- [Configuration reference](#configuration-reference)
- [Whose rules judge a pull request](#whose-rules-judge-a-pull-request)
- [The baseline file](#the-baseline-file)
- [The workflow, step by step](#the-workflow-step-by-step)
- [Patch coverage](#patch-coverage)
- [New files without tests](#new-files-without-tests)
- [New dependencies](#new-dependencies)
- [package-lock.json](#package-lockjson)
- [Tests](#tests)
- [Type escapes](#type-escapes)
- [Protecting the gate itself](#protecting-the-gate-itself)
- [Duplication](#duplication)
- [ESLint notes](#eslint-notes)
- [Package manager notes](#package-manager-notes)
- [Adopting in a legacy repository](#adopting-in-a-legacy-repository)
- [Monorepos](#monorepos)
- [Updating your copy](#updating-your-copy)
- [Troubleshooting](#troubleshooting)

## How it works

```
npm ci ─► audit critical ─► lint ─► tsc --noEmit ─► test:coverage ─► quality-gate check ─► artifacts ─► PR comment
          (blocks)          (blocks) (if tsconfig)  (lcov.info)      (the ratchet)                      (its own job)
```

`quality-gate check` reads the coverage report, runs ESLint, measures the
source files and compares the result with `quality-gate.baseline.json` as it
is on the base branch. It then reads the diff of the pull request for the
things a baseline cannot record. [What counts as a
regression](#what-counts-as-a-regression) has the full list.

- A finding **blocks** (it is a regression, the exit code is 1) or **warns**
  (it is listed). Each check has a setting for that.
- Improvements never fail the gate; they are listed so you can lock them in by
  updating the baseline. Code that moves does ask for that update. The baseline lives in your repository, so every
  change to the bar is visible in a pull request diff.
- The source files are the ones git knows (tracked, or untracked and not
  ignored) with a JavaScript or TypeScript extension, plus any other file
  ESLint linted (`.vue`, `.svelte`), minus `exclude`. Keep `coverage/` and
  `reports/` in `.gitignore`.
- The gate is a script: no service, no AI model, no network access (except
  the `upgrade` command). The same commit always gets the same verdict.

## Requirements

- **Node.js 22.18 or newer** (24 LTS recommended). The gate is TypeScript that
  Node runs directly, without a build step. On older Node, run it with
  `npx tsx scripts/quality-gate/cli.mts ...` instead. Bun 1.2+ also runs it.
- **ESLint 9 or newer** with a flat config (`eslint.config.js`). The gate runs
  ESLint itself to count quality-rule violations.
- A test runner that writes **lcov**: Jest, Vitest, c8, `node --test`, Bun.
- `git` and the base branch with its history available when the gate runs (the
  workflows use `fetch-depth: 0` for that). On a pull request, or with
  `--base`, the gate stops with exit code 2 when it cannot reach the base
  branch, because it would have to judge the change by the change's own rules.
  In a local run without `origin/main` it does that and says so.

## Installation

### 1. Copy the files

From the `template/` folder of this repository into the root of your project:

| From `template/` | To your project | Purpose |
|---|---|---|
| `scripts/quality-gate/` | `scripts/quality-gate/` | the gate (16 small files, no dependencies) |
| `quality-gate.config.json` | `quality-gate.config.json` | limits and tolerances; every key is optional |
| `.github/workflows/quality-gate.<pm>.yml` | `.github/workflows/quality-gate.yml` | pick `npm`, `pnpm`, `yarn` or `bun` |
| `.github/dependabot.yml` | `.github/dependabot.yml` | keeps the pinned actions current (merge with yours if you have one) |

One-liner alternatives: clone this repository and `cp -R`, or
`npx degit lucasgrass/node-quality-gate/template /tmp/qg && cp -R /tmp/qg/. .`
(then delete the workflows you do not use).

Leave the gate out of your type check. It is written for its own compiler
settings and needs `@types/node`; with the `tsconfig.json` of `tsc --init` or
of a framework it does not compile. If your `include` covers `scripts/`, or
there is none, add:

```jsonc
// tsconfig.json; "exclude" replaces the default, so name node_modules too
"exclude": ["node_modules", "scripts/quality-gate"]
```

If your ESLint picks up `scripts/`, that is fine: the files are strict
TypeScript with no `any`. The exception is lint rules that use type
information (`projectService`, `recommendedTypeChecked`): they cannot parse a
file `tsconfig.json` leaves out, so add `scripts/quality-gate/` to ESLint's
`ignores`. The gate always excludes itself from its own measurements.

### 2. Add the scripts the workflow calls

The workflow runs `lint` and `test:coverage`. Name them exactly like that or
edit the workflow.

```jsonc
{
  "scripts": {
    "lint": "eslint .",
    "test:coverage": "vitest run --coverage"
  }
}
```

Add `coverage/` and `reports/` to `.gitignore`: the gate measures every source
file git does not ignore, and coverage reports contain JavaScript.

`test:coverage` must write `coverage/lcov.info` (or set `coverage.lcov` in the
config). Per runner:

| Runner | Setting |
|---|---|
| Vitest | `coverage: { provider: 'v8', reporter: ['text', 'lcov'] }` in `vitest.config.ts`; script `vitest run --coverage` |
| Jest | `coverageReporters: ['text', 'lcov']` in the Jest config; script `jest --coverage` |
| c8 | `c8 --reporter=text --reporter=lcov <your test command>` |
| `node --test` | `node --test --experimental-test-coverage --test-reporter=spec --test-reporter-destination=stdout --test-reporter=lcov --test-reporter-destination=coverage/lcov.info` (create `coverage/` first, Node does not) |
| Bun | `bun test --coverage --coverage-reporter=lcov` (Bun writes `coverage/lcov.info`; it cannot emit `json-summary`, which is why the gate reads lcov) |

### 3. Check the environment

```sh
npm run lint
npm run test:coverage
node scripts/quality-gate/cli.mts doctor
```

It verifies the Node version, the config, the coverage report, that ESLint
runs, that the base branch is reachable and the baseline schema. Fix anything
marked `FAIL`.

### 4. Write the first baseline and commit it

```sh
node scripts/quality-gate/cli.mts baseline
git add quality-gate.baseline.json
```

Commit the baseline together with the copied files and open a pull request.
From then on every pull request runs the gate.

### 5. Make the check required

In the repository settings, add the "Quality gate" check to the branch
protection (or ruleset) of `main`. Without that the gate is advisory: it turns
red but a merge is still possible.

Then give the files that define the checks an owner, as described in
[Protecting the gate itself](#protecting-the-gate-itself). Without that a
pull request can edit the workflow and never run the gate.

## Commands

```
node scripts/quality-gate/cli.mts <command> [options]
```

| Command | What it does | Exit code |
|---|---|---|
| `check` | Measures, compares with the baseline of the base branch, writes `reports/quality-gate.md` and `.json`, appends the job summary and prints annotations in GitHub Actions | 0 pass, 1 regressions |
| `baseline` | Measures and writes `quality-gate.baseline.json`. Refuses if the result would be worse than the baseline of the base branch | 0 written, 1 refused |
| `doctor` | Checks the environment before the first run | 0 ok, 2 problems |
| `upgrade` | Replaces `scripts/quality-gate/` with the latest release of the template, downloaded from GitHub. See [Updating your copy](#updating-your-copy) | 0 done or nothing to do, 2 could not download |

| Option | Meaning |
|---|---|
| `--config <path>` | Config file (default `quality-gate.config.json`; defaults apply when it is missing) |
| `--base <ref>` | Git ref of the branch the change targets, whose config and baseline judge it (default: `origin/<GITHUB_BASE_REF>` on pull requests, else `patchCoverage.baseRef`) |
| `--allow-regression` | Let `baseline` record values worse than the ones it has, on purpose |
| `--to <version>` | The version `upgrade` installs (default: the latest release) |
| `--check` | With `upgrade`: only say whether another version is available |
| `--version`, `--help` | |

Exit code 2 means a usage or environment problem (missing coverage report,
invalid config, ESLint could not run, base branch not fetched, nothing to
analyse), never a quality verdict. It fails the job all the same: a run that
measured nothing is not a pass.

Environment variables: `QG_ESLINT_COMMAND` overrides `eslint.command` (the
pnpm, Yarn and Bun workflows use it); `QG_INCLUDE_SELF=1` makes the gate
measure its own folder too (this repository uses it to run the gate on
itself); `GITHUB_BASE_REF`, `GITHUB_ACTIONS` and
`GITHUB_STEP_SUMMARY` are read when present.

## What counts as a regression

Compared with the baseline:

| Check | Rule | Default | Setting |
|---|---|---|---|
| Lines coverage | the percentage drops more than `coverage.tolerance` **and** more lines are uncovered than before | blocks | |
| Quality rules | the total of a rule grows, or a file the baseline knows has more of it | blocks for `complexity`; warns for `max-lines-per-function` and `max-params` | `eslint.warnOnly` |
| File size | a file crosses `size.maxLines` or `size.maxBytes`, or one already over them grows | blocks | `size.mode` |
| Duplicated fragments | there are more than before, and one of them is on lines the change adds | warns | `duplication.mode` |
| Baseline loosened | the baseline in the change records something worse than the one on the base branch, or more than the code needs | blocks | `baseline.loosening` |
| Baseline behind the code | the change leaves something unrecorded that a later pull request would be blamed for; see [The baseline file](#the-baseline-file) | blocks | |
| Baseline removed | | blocks | |

Read from the diff:

| Check | Rule | Default | Setting |
|---|---|---|---|
| Patch coverage | below `patchCoverage.threshold`; skipped under `minLines` coverable lines | warns | `patchCoverage.mode` |
| New files without tests | a source file the change creates is in the coverage report with no line hit | warns | `untestedFiles.mode` |
| New dependencies | a new name in one of `newDependencies.sections`, or a known one that now comes from another place | warns | `newDependencies.mode` |
| Focused tests | an added `.only` | blocks | `tests.only` |
| Skipped tests | an added `.skip`, `.todo`, `xit`, `{ skip: true }`... | warns | `tests.skipped` |
| Existing tests | a test file lost or rewrote lines, or was deleted | warns | `tests.changed` |
| Type escapes | more `any` and `@ts-*` comments in the changed files than before | warns | `typeEscapes.mode` |
| `package-lock.json` | a new host, an entry that is not the package it is listed under, or a new checksum for the same download | blocks | `lockfile.mode` |
| Unmeasured files | a changed source file is missing from the coverage report while files next to it are covered | warns | |
| Unlinted files | ESLint skipped a source file the change touches or the baseline knows | warns | |

Every message names the file and lines, and what a correct fix does:

```
complexity (limit 20) violations went from 0 to 1: `src/api.ts:37` (0 -> 1). Split the function or remove branches until every piece is within the limit
```

Three rules keep the comparison fair:

- **Deleting tested code is not a regression.** It lowers the percentage, but
  leaves no more untested lines than there were. The lower percentage has to
  be recorded, and `baseline` does that without a flag.
- **A file the change does not touch is not its problem.** When its numbers
  differ from the baseline, the measurement changed or an earlier change went
  unrecorded; the author of this change is told so in a warning and not asked
  to fix it. A run on the base branch itself compares everything.
- **Moving code is not a regression.** A renamed file is compared with its
  record under the old name, and a new file counts only through the total of
  each rule. What moved has to be recorded in its new place: run `baseline`,
  again without a flag.

## Configuration reference

`quality-gate.config.json`, every key optional. Unknown keys are an error, so
typos cannot silently disable a check. Keys that existed in an earlier version
are ignored with a note in the report. A change to this file takes effect
after it is merged; see [Whose rules judge a pull
request](#whose-rules-judge-a-pull-request).

```json
{
  "coverage": { "lcov": "coverage/lcov.info", "tolerance": 0.1 },
  "patchCoverage": {
    "enabled": true,
    "mode": "warn",
    "threshold": 80,
    "minLines": 20,
    "baseRef": "origin/main"
  },
  "untestedFiles": { "enabled": true, "mode": "warn" },
  "newDependencies": {
    "enabled": true,
    "mode": "warn",
    "sections": ["dependencies", "optionalDependencies", "peerDependencies"]
  },
  "tests": {
    "enabled": true,
    "only": "block",
    "skipped": "warn",
    "changed": "warn",
    "files": [
      "**/*.test.*", "**/*.spec.*", "**/*.cy.*", "**/*-test.*", "**/*_test.*", "**/test-*.*", "**/test.*",
      "**/__tests__/**", "**/__snapshots__/**", "**/test/**", "**/tests/**"
    ]
  },
  "typeEscapes": { "enabled": true, "mode": "warn" },
  "lockfile": { "enabled": true, "mode": "block" },
  "eslint": {
    "command": "npx eslint",
    "args": ["."],
    "qualityRules": { "complexity": 20, "max-lines-per-function": 50, "max-params": 3 },
    "warnOnly": ["max-lines-per-function", "max-params"]
  },
  "size": { "mode": "block", "maxLines": 400, "maxBytes": 40000 },
  "duplication": { "mode": "warn", "minLines": 10, "minTokens": 100 },
  "baseline": { "loosening": "block" },
  "exclude": ["**/*.test.*", "**/*.spec.*", "**/*.d.ts", "**/__snapshots__/**"]
}
```

| Key | Default | Meaning |
|---|---|---|
| `coverage.lcov` | `coverage/lcov.info` | Path of the lcov report |
| `coverage.tolerance` | `0.1` | Percentage points lines coverage may drop before it can be a regression (absorbs rounding noise) |
| `patchCoverage.enabled` | `true` | Measure coverage of the changed lines |
| `patchCoverage.mode` | `"warn"` | `"warn"` lists it under Warnings; `"block"` makes it a regression |
| `patchCoverage.threshold` | `80` | Minimum percentage of changed, instrumented lines that must be covered (SonarQube's default) |
| `patchCoverage.minLines` | `20` | Skip the check when fewer changed lines are coverable (SonarQube's rule for small changes) |
| `patchCoverage.baseRef` | `"origin/main"` | Base branch outside pull requests |
| `untestedFiles.enabled` | `true` | Look for new source files without a single covered line |
| `untestedFiles.mode` | `"warn"` | `"warn"` lists them under Warnings; `"block"` makes them a regression |
| `newDependencies.enabled` | `true` | Compare `package.json` with the one on the base branch |
| `newDependencies.mode` | `"warn"` | `"warn"` lists the new dependencies under Warnings; `"block"` makes them a regression |
| `newDependencies.sections` | `dependencies`, `optionalDependencies`, `peerDependencies` | The sections of `package.json` that are watched; add `"devDependencies"` to watch those too |
| `tests.enabled` | `true` | Look at what the change does to tests |
| `tests.only` | `"block"` | Mode for an added `.only` |
| `tests.skipped` | `"warn"` | Mode for an added `.skip`, `.todo` and the like |
| `tests.changed` | `"warn"` | Mode for existing test files that lost lines or were deleted |
| `tests.files` | the names Vitest, Jest, Cypress and `node --test` look for, and snapshots | Which files are tests |
| `typeEscapes.enabled` / `.mode` | `true` / `"warn"` | Compare `any` and `@ts-*` comments in the changed files with the base branch |
| `lockfile.enabled` / `.mode` | `true` / `"block"` | Check the entries the change adds to `package-lock.json` |
| `eslint.command` | `"npx eslint"` | How to start ESLint; `pnpm exec eslint`, `yarn eslint`, `bunx eslint` |
| `eslint.args` | `["."]` | What to lint; the gate appends its own options and the rules |
| `eslint.qualityRules` | `complexity` 20, `max-lines-per-function` 50, `max-params` 3 | Rules counted as quality violations, each with its option (`true` for rules without options). Any ESLint rule works, `max-depth` for instance |
| `eslint.warnOnly` | `max-lines-per-function`, `max-params` | Rules of `qualityRules` that warn instead of blocking |
| `size.maxLines` / `size.maxBytes` | `400` / `40000` | A file over either limit is oversized |
| `size.mode` | `"block"` | `"warn"` lists oversized files under Warnings |
| `duplication.mode` | `"warn"` | `"block"` makes a new copy a regression |
| `duplication.minLines` | `10` | Window size in normalized code lines (SonarQube uses 10) |
| `duplication.minTokens` | `100` | Minimum tokens in a window for it to count (SonarQube uses 100) |
| `baseline.loosening` | `"block"` | What `check` does when the baseline in the change is looser than the one on the base branch: `"block"` fails, `"warn"` lists each loosened value under Warnings |
| `exclude` | tests, `.d.ts`, snapshots | Globs (`**`, `*`, `?`) of files ignored by the violation, size, duplication and type-escape checks, and lockfiles that are fixtures. Coverage is whatever your runner reports |

## Whose rules judge a pull request

The ones of the base branch. The gate reads `quality-gate.config.json` and
`quality-gate.baseline.json` at the merge base (with `git show`) and judges
the change with them. The versions in the pull request are a proposal: they
are checked, listed in the report, and apply once merged. So a pull request
cannot raise a limit, exclude a folder, point ESLint elsewhere or switch a
check to `warn` to get itself through.

In practice:

- **Changing the config takes effect in the next pull request.** Send it on
  its own; the report lists every setting that differs. If the new settings
  count things differently (`eslint.args`, a rule, a limit, `exclude`), run
  `baseline` in the same pull request: the gate also measures with the new
  config and requires the committed baseline to describe the result.
- **Settings that must change together with the code** need two steps. To move
  the sources from `lib/` to `src/` with `"args": ["lib"]`, first merge
  `"args": ["lib", "src"]` (a folder that does not exist is not an error),
  then move them. The exception is `coverage.lcov`: when the file is not where
  the base branch expects it, the path in the change is used.
- **The first pull request** has no config or baseline on the base branch to
  be judged by, so its own are used, and the report says so. The same happens
  when a pull request moves the package to another folder. Either way the
  report lists the workflows and configs that already existed and were edited.
- **ESLint and compiler settings are not covered by this.** The gate runs with
  the `eslint.config.js` of the pull request. It passes its own rules on the
  command line, where the config cannot switch them off, ignores
  `eslint-disable` and other comments, and warns when a file it should see was
  not linted. A config can still change how ESLint reads a file (a processor,
  another parser), so an edit to it is listed at the top of the report and
  belongs in `CODEOWNERS`.

## The baseline file

`quality-gate.baseline.json` is generated; do not edit it by hand.

```json
{
  "schemaVersion": 2,
  "tool": "node-quality-gate 0.3.0",
  "coverage": { "lines": 9.09, "uncovered": 20 },
  "duplicatedFragments": 0,
  "oversized": {},
  "ruleViolations": { "src/legacy.ts": { "max-params": 1 } }
}
```

It holds numbers only, no timestamp and no commit, so running `baseline`
twice on the same code writes the same bytes and the file changes only when a
metric does.

When to update it:

- **Your pull request improves a metric.** The report lists the improvements
  and the job prints a notice. Run `baseline` and commit the file in the same
  pull request; the bar moves up with the code.
- **The gate asks for it**, because the code needs something the file does not
  have: code over a limit moved to another file, covered code was deleted, the
  gate's config or the ESLint config now counts something else, an upgrade of
  ESLint counts differently, or a record got lost in a merge. `baseline`
  writes it without `--allow-regression`. Left out, the base branch would fail
  after the merge, or the next pull request to touch that file would.
- **You need to loosen it on purpose** (a vendored file, a generated module).
  `baseline` refuses and lists what would get worse; rerun it with
  `--allow-regression` and say why in the pull request. The gate still fails,
  with `Baseline loosened: ...`, so the exception needs someone who may bypass
  the required check. Prefer `exclude` for generated code.

If a pull request does not update the baseline after improving things, nothing
fails; the next pull request simply has some slack. One corner is worth
knowing: when coverage improved without being recorded and a later pull request
deletes covered code, the uncovered lines that arrived in between are counted
as its own. If they are not, `--allow-regression` is the right answer there.

**A pull request cannot lower its own bar.** Comparing with the base branch's
baseline means the one in the pull request decides nothing about the pull
request itself. What it says is checked too:

- a regression it records is reported as `Baseline loosened: ...`;
- room it leaves that neither the base branch nor the code needs is reported
  the same way, so a file edited by hand does not prepare the next change;
- deleting it, or leaving it behind the code, fails.

Put the other way round, every number in it lies between what the code has and
what the base branch recorded, or is what the code has.

`"baseline": { "loosening": "warn" }` turns the first two into warnings. That
suits a team where everybody may approve an exception; it does not suit one
where coding agents open the pull requests, because `--allow-regression` is
one command away.

**A drop inside the tolerance does not move the bar.** `baseline` keeps the
previous percentage when coverage got worse by less than the tolerance, so
rewriting the file on every pull request cannot walk coverage down 0.1 point
at a time. Writing the lower value by hand counts as loosening.

Two pull requests can each drop coverage by less than the tolerance and add up
to more once both are merged. The base branch then fails, and so does every
pull request after it, whatever it changes. Test the lines that arrived, or
record the lower value with `--allow-regression` and an approval.

**Merge conflicts.** Two pull requests that change numbers of the same file
conflict in the baseline. Merge the base branch, resolve by running `baseline`
again and commit the result; the file is generated, never merge it by hand.
`baseline` does not mind the conflict markers. A record lost in the merge is
noticed, and asked for.

## The workflow, step by step

The four workflows in `template/.github/workflows/` have the same shape:

1. **Install** with the lockfile frozen (`npm ci`, `pnpm install --frozen-lockfile`, `yarn install --immutable`, `bun install --frozen-lockfile`).
2. **Audit, critical** with the package manager's own `--audit-level`/`--severity` flag. Fails the job.
3. **Lint** with your own `lint` script. Lint errors fail here, before the gate.
4. **Typecheck** with `tsc --noEmit`, only when there is a `tsconfig.json` at the root. Test runners and bundlers strip types without checking them, so nothing else in the pipeline would notice. With project references, change it to `tsc -b --noEmit`; if you already check types in `lint` or `build`, delete the step.
5. **Tests with coverage**, writing `coverage/lcov.info`.
6. **Quality gate**: `check`. Writes the reports, the job summary and the annotations.
7. **Artifacts**: `coverage/` and `reports/` (the Markdown and JSON reports plus the raw ESLint JSON), uploaded even on failure.
8. **Sticky pull request comment**, in a second job, via `actions/github-script`: one comment per pull request, updated in place (it is found by the hidden `<!-- node-quality-gate -->` marker). Runs even when the gate failed; when there is no report it says how the job ended. The first job starts by deleting `reports/`, so a report somebody committed is never posted as the one of this run. Skipped on pull requests from forks, where the token is read-only; the job summary still shows everything.

Hygiene baked in: every action is pinned to a full commit SHA with the version
in a comment (Dependabot keeps them current), `concurrency` cancels superseded
runs, and `timeout-minutes` stops runaway jobs. The first job runs code from
the pull request (its dependencies, its tests), so its token can only read the
repository and is not left in the git config (`persist-credentials: false`).
The comment needs `pull-requests: write`, and that is why it is a job of its
own: it checks nothing out and only reads the artifact.

Limits the gate respects: at most 10 error and 10 warning annotations per
step (the rest are in the summary), a 1 MiB job summary and a 65,536-character
comment, truncated with a note when needed.

## Patch coverage

Project-wide coverage can be gamed: adding a lot of trivially tested code
raises the percentage while the risky change stays untested. Patch coverage
looks only at the lines the pull request added or changed, the way Codecov's
`patch` status and SonarQube's "new code" conditions do.

How it is computed: `git diff -U0 <merge-base>` gives the added line ranges
per file; the `DA:` records of the lcov report say which of those lines are
instrumented and executed. Files git does not track yet (local runs before a
commit) count as entirely new. Lines the coverage report does not know
(comments, types, files outside the coverage `include`) are not counted.

That last rule has a blind spot. Most runners report only the files the tests
loaded, so a new module without any test is in neither the project totals nor
the patch coverage. Two things close it:

- Tell the runner which files exist: `coverage.include: ['src/**']` in Vitest,
  `collectCoverageFrom: ['src/**/*.{ts,js}']` in Jest, `--all` in c8,
  `--test-coverage-include='src/**'` in `node --test`. Untested files then
  count as 0%.
- The gate warns when a changed source file is missing from the report while
  another file in the same directory tree is covered. A file with types only triggers it too; that is
  why it is a warning and never blocks.

Following SonarQube, the check is skipped when fewer than `minLines` (20)
changed lines are coverable, so a small fix is not failed over one line.

The report lists the changed lines no test runs, as `src/api.ts:10-14, 20`,
also when the check passes or is skipped.

It starts as a **warning** so legacy repositories can adopt the gate without
rewriting their tests first. When the team is ready, set
`"patchCoverage": { "mode": "block" }`.

## New files without tests

Patch coverage is a percentage over the whole pull request, so one new module
that no test touches can hide behind well-tested changes elsewhere, and under
`minLines` coverable lines the check does not run at all. This check looks at
each file on its own: a source file the pull request **creates** (or that git
does not track yet) that the coverage report lists with lines to cover and
none of them hit.

```
1 new file has no line covered by a test: src/billing/refund.ts
```

Only files the report mentions can be judged. A new file that is absent from
the report gets the "missing from the coverage report" warning described
under [Patch coverage](#patch-coverage) instead; list your sources in the
runner's coverage `include` and both cases become this one. Modified files
are left to patch coverage, and files matched by `exclude` are ignored.

It is a warning by default. `"untestedFiles": { "mode": "block" }` makes it a
regression; `"enabled": false` turns it off.

## New dependencies

A dependency is code nobody in the repository wrote or reviewed, and it is
the cheapest line of a pull request to add: one entry in `package.json`. It
is also where coding agents go wrong in a specific way, by installing a
package for something the standard library does, or one whose name is
slightly off. The gate compares `package.json` in the pull request with the
one at the merge base and lists every name that is new, and every known name
that now stands for another package, repository, URL or folder:

```
2 new dependencies in `package.json`: `left-pad@^1.3.0` (dependencies), `react@>=18` (peerDependencies). Confirm each one is needed and is the package you meant
1 dependency in `package.json` now comes from another place: `express@npm:other@^1.0.0` (dependencies, was `^5.0.0`). Confirm it is the package you meant
```

- Watched sections: `dependencies`, `optionalDependencies` and
  `peerDependencies`. Add `"devDependencies"` to `newDependencies.sections`
  if you want those reported too.
- A new version of a dependency you already have is not reported, so
  Dependabot pull requests stay quiet. A dependency moved from
  `devDependencies` to `dependencies` is, because it now ships.
- The `package.json` read is the one in the folder where the gate runs. A
  package that is new in the pull request has nothing to be compared with and
  is skipped.
- The list is also in `reports/quality-gate.json`, under `newDependencies`;
  `was` is the earlier version of a known name and `null` for a new one.

It is a warning by default: the reviewer sees it in the pull request comment
and decides. `"newDependencies": { "mode": "block" }` makes it a regression,
which suits repositories where a new dependency needs an explicit approval
(someone allowed to bypass the required check).

## package-lock.json

`npm ci` installs what the lockfile says. It does not ask whether the address
in `resolved` belongs to the package it is listed under, and nobody reads that
part of a diff, so an edited entry is a quiet way to bring in other code. The
gate reads the entries the change adds or edits, offline, and reports:

- **A host the package did not come from before.** For a package that is new,
  a registry the lockfile on the base branch did not use for anything. A site
  that only served a git dependency or a tarball does not count as one.
- **An entry that is not the package it is listed under:** a
  `node_modules/express` whose address is that of another package or another
  version, that is an alias nobody asked for, or that links to a folder which
  is neither a workspace with that name nor a `file:` dependency.
- **Another checksum for the same download.**

What was asked for is read from the `package.json` files in the repository (the
root, its workspaces and `overrides`), never from the copy the lockfile keeps
of them. Aliases (`npm:other@1`), scoped packages, git, URL and `file:`
dependencies, workspaces, links and bundled packages are understood. Moving to
a private registry changes the host of every entry and is reported once, with
the packages; that pull request needs an approval, or `"lockfile": { "mode":
"warn" }` merged before it.

It asks no registry, so it can tell whether the lockfile is consistent and not
whether it is true. It cannot see:

- **what a new package asks for.** Packages ask for aliases and git
  repositories of their own, and what the lockfile says about a package that
  was not in it before has to be believed. For one that was, the list on the
  base branch is used;
- **which commit of a git dependency is installed**, as long as the repository
  is the one `package.json` names;
- **a checksum that is wrong from the start, or was removed.** npm checks the
  first and does not mind the second. `.npmrc`, which says where packages come
  from, is listed at the top of the report when it changes;
- **the hosts in the first lockfile** of a repository or folder.

`npm audit signatures` (commented out in the npm workflow) verifies the
downloads themselves. Only `package-lock.json` and `npm-shrinkwrap.json` with a
`packages` section (npm 7 and newer) are read, and one that goes back to the
old format is reported. `pnpm-lock.yaml`, `yarn.lock` and `bun.lock` are **not
covered**. A lockfile that is a test fixture can go into `exclude`.

## Tests

A failing test can be made to pass by changing the code or by changing the
test, and only the diff shows which. The gate looks at the test files
(`tests.files`) in it:

- **Focused tests.** An added `.only` (or `fit`, `fdescribe`) keeps the rest
  of the file, or of the suite, from running while everything looks green. It
  blocks.
- **Skipped tests.** An added `.skip`, `.skipIf`, `.todo`, `.fails`, `xit`,
  `t.skip()` or `{ skip: true }` warns, with the lines.
- **Existing tests.** A test file that lost or rewrote lines, was deleted, or
  was renamed to something that is not a test, warns with the number of lines.
  Commenting a test out loses its lines. Adding cases, comments, imports or
  indentation does not. There is nothing
  wrong with changing a test when the behaviour changed; the warning tells the
  reviewer that this one is not independent evidence.

Only what the change adds counts, so a repository full of skipped tests has
nothing to clean up first.

The files are read as text and not parsed, so a test that is still there and no
longer does anything goes unnoticed: a `return;` at the top, an `if (false)`
around the body, a weaker assertion in a new helper. A drop in coverage may
give it away; a reviewer will.

## Type escapes

`any`, `@ts-ignore`, `@ts-expect-error` and `@ts-nocheck` make a type error go
away without fixing it. The gate counts them in the source files the change
touches, before and after, and warns when the total grew, with the lines of
the new ones. Moving one from a file to another is not growth. `any` is
counted where a type goes, by pattern and not by parsing; names like
`expect.any` or `z.any()` are not mistaken for it.

Files matched by `exclude` are not counted, so tests are not by default.
`"typeEscapes": { "mode": "block" }` makes growth a regression.

These checks, like patch coverage, new files and new dependencies, read the
diff and add nothing to `quality-gate.baseline.json`.

## Protecting the gate itself

Everything above holds as long as the gate runs. The workflow, the scripts it
calls and the gate itself come from the pull request, so a pull request can
edit them: drop the step, replace the script with `exit 0`, write its own
coverage report. No script inside the repository can prevent that. Two things
help:

- **The report says so.** When a change touches a workflow, `CODEOWNERS`, the
  gate, its config, an ESLint, `tsconfig` or test-runner config, `.npmrc`, or a
  `lint`, `test` or `typecheck` script in `package.json`, the first thing in
  the report is "This pull request changes how it is checked", with the list.
  It goes by file name: a file of yours that `eslint.config.js` imports is not
  recognised. And it is written by the gate of that pull request, so it catches
  the ordinary case, not somebody determined.
- **A required review stops it.** Put those files in `CODEOWNERS` and turn on
  "Require review from Code Owners" in the branch protection:

  ```
  # .github/CODEOWNERS
  /.github/                    @your-org/maintainers
  /scripts/quality-gate/       @your-org/maintainers
  /quality-gate.config.json    @your-org/maintainers
  /eslint.config.js            @your-org/maintainers
  /tsconfig.json               @your-org/maintainers
  /vitest.config.ts            @your-org/maintainers
  ```

  Leave `quality-gate.baseline.json` out: ordinary pull requests update it,
  and a loosened one already fails.

If you need more than that, run the workflow from somewhere the pull request
cannot edit: a ruleset with a required workflow from another repository, on
GitHub organizations that have it.

## Duplication

The detector is built in, so there is nothing to install, and it follows the
parameters SonarQube uses for JavaScript and TypeScript:

1. Each file is normalized line by line: comments, blank lines, `import`/
   `require` lines and lines made only of punctuation (`}`, `]);`) are
   dropped; whitespace is collapsed; strings, templates and regular expressions
   are replaced by a placeholder; identical consecutive lines are collapsed.
2. Every window of `minLines` (10) consecutive normalized lines that contains
   at least `minTokens` (100) tokens is hashed.
3. A hash that occurs in two places is a clone. Overlapping and adjacent clone
   windows merge into one block.
4. **Fragments** is the number of duplicated blocks. A finding needs more of
   them than the baseline has, with one on lines the change adds; it names
   both places, so the reader can go straight to the code to reuse.

What it catches: copy-pasted blocks, including ones that were re-indented,
re-commented or had their strings edited. What it does not catch: a copy that
was reformatted onto a different number of lines, or one where identifiers
were renamed. That is the trade-off for having no parser; for a ratchet the
number only has to be stable, and it is.

Tuning: lower `minTokens` (50) to be closer to jscpd's defaults and catch
smaller blocks; raise `minLines` for a quieter signal. If you need token-level
detection, install [jscpd](https://github.com/kucherenko/jscpd) and run it in
your `lint` script with its own `--threshold`; the gate's duplication check can
stay as a second opinion or be ignored.

## ESLint notes

- The gate runs ESLint with **your** configuration and appends
  `--rule "<rule>: [1, <option>]"` for every entry of `qualityRules`, so the
  rules are measured at warning level even if your config does not enable
  them. Your own `lint` step is unaffected.
- That run also has `--no-inline-config`: `eslint-disable` and
  `/* eslint rule: "off" */` comments do not hide a violation from the gate.
  They keep working in your `lint` step. Violations that were silenced when
  you adopted the gate are in the baseline like any other.
- Only the `qualityRules` are counted. A file ESLint cannot parse counts as
  not linted, and fails your `lint` step.
- A source file ESLint does not lint (ignored in `eslint.config.js`, outside
  `eslint.args`) still counts for size and duplication, and is reported when
  the change touches it. If it is generated, add it to `exclude`.
- **Bulk suppressions** (`eslint-suppressions.json`, ESLint 9.24+): if you
  ratchet a rule through suppressions, keep it out of `qualityRules`. The gate
  runs its rules as warnings, which suppressions do not apply to, and ESLint
  stops with code 2 when an entry is unused. The two mechanisms
  differ: suppressions only work for rules configured as `error` and exit
  with code 2 when an entry becomes unused; the gate works with warnings and
  reports a table with deltas.
- The gate needs the flat config (`eslint.config.js`). It passes
  `--no-warn-ignored`, which the legacy `.eslintrc` mode rejects.
- oxlint and Biome are not supported in this version; their JSON formats
  differ and their quality rules do not take the same options.

## Package manager notes

| | npm | pnpm | Yarn 2+ | Bun |
|---|---|---|---|---|
| Install | `npm ci` | `pnpm install --frozen-lockfile` | `yarn install --immutable` | `bun install --frozen-lockfile` |
| Audit | `npm audit --audit-level=<level>` | `pnpm audit --audit-level=<level>` | `yarn npm audit --severity <level>` | `bun audit --audit-level=<level>` (Bun 1.2.21+) |
| ESLint command | `npx eslint` | `pnpm exec eslint` | `yarn eslint` | `bunx eslint` |
| Runs the gate with | `node` | `node` | `node` | `bun` |

- **npm**: `npm audit signatures` (commented out in the workflow) verifies
  registry signatures and provenance attestations of the installed packages.
- **pnpm**: `pnpm/action-setup` reads the version from `packageManager` in
  `package.json`; add `with: version: 10` if you do not pin one.
- **Yarn 2+** needs Corepack. The workflow enables it before `setup-node`,
  because that action asks Yarn for its cache folder, and the Node that comes
  with GitHub's runners has it. On a runner whose own Node is 25 or newer, add
  `npm i -g corepack` before `corepack enable`.
- **Yarn 1 (classic)**: `yarn audit --level` filters the output but the exit
  code is always a bitmask of every severity found (1 info, 2 low, 4 moderate,
  8 high, 16 critical). Use `yarn audit || [ $(( $? & 16 )) -eq 0 ]` to fail
  only on critical, and `& 24` for high and critical.
- **Bun**: `bun test --coverage --coverage-reporter=lcov` writes
  `coverage/lcov.info`. Bun's own `coverageThreshold` does not fail the run
  when only the lcov reporter is enabled; the gate's coverage rules cover that.

## Adopting in a legacy repository

1. Copy the files, run the tests with coverage and then `doctor`; fix the
   environment, not the code.
2. Run `baseline`. It records today's numbers, however bad: 7% coverage and
   483 violations are a valid starting point (that is where the original
   pipeline started).
3. Open the pull request with the files and the baseline. Make the check
   required.
4. From now on every pull request must not make things worse. Improvements
   are locked in by updating the baseline in the pull request that made them.
5. When the team wants more, tighten one knob at a time: `patchCoverage.mode`
   to `block`, a lower `complexity`, a smaller `maxLines`. A lower limit finds
   more violations in the code you have; run `baseline` in that pull request
   to record them.

## Monorepos

This version measures one package at a time: the config, baseline and
reports live in the folder where the command runs. Copy `scripts/quality-gate/`
once at the root and run `node ../../scripts/quality-gate/cli.mts check` from
each package. A single aggregated gate is on the roadmap.

In the workflow, use a pair of jobs per package. `working-directory` applies to
`run` steps only, so everything else needs the path, and what the pairs share
needs a name of its own. For `packages/api`:

```yaml
jobs:
  api:
    name: Quality gate (api)
    defaults:
      run:
        working-directory: packages/api
    steps:
      # checkout, setup-node, install, audit, lint as in the template
      - name: Typecheck
        if: hashFiles('packages/api/tsconfig.json') != ''
        run: npx --no-install tsc --noEmit
      # tests with coverage, then:
      - name: Quality gate
        run: node ../../scripts/quality-gate/cli.mts check
      - name: Upload reports
        if: always()
        uses: actions/upload-artifact@... # as in the template
        with:
          name: quality-gate-api
          path: |
            packages/api/coverage/
            packages/api/reports/
          if-no-files-found: ignore

  comment-api:
    needs: api
    # As in the template, with: RESULT from needs.api.result, the artifact
    # quality-gate-api, and a marker of its own, '<!-- node-quality-gate api -->'.
    # Two jobs with the same marker overwrite each other's comment.
```

The path of the report in the comment job stays `artifact/reports/quality-gate.md`:
the artifact starts at the folder its paths have in common.

Source files, tests and dependencies are read inside that folder. Changes to
how the pull request is checked (workflows, `CODEOWNERS`, configs) and
`package-lock.json` are read in the whole repository.

## Updating your copy

The first line of `scripts/quality-gate/cli.mts` and of each workflow states
the template version; `node scripts/quality-gate/cli.mts --version` prints it.

```sh
node scripts/quality-gate/cli.mts upgrade --check   # is there a newer release?
node scripts/quality-gate/cli.mts upgrade           # install it
node scripts/quality-gate/cli.mts upgrade --to 0.3.0
```

`upgrade` asks GitHub for the latest release of this repository, downloads
its `template/scripts/quality-gate/` and writes it over yours. Then it prints:

- the [CHANGELOG](../CHANGELOG.md) entries between your version and the new
  one, which is where config and baseline changes are announced;
- whether the workflow templates changed in more than their version stamp.
  Your workflow is never touched, because you edited it (script names, Node
  version); when the template did change, the command links to the diff
  between the two releases so you can apply what applies.

What it does not do: it does not commit, it does not edit your config or your
baseline, and it does not delete files (a file the template dropped is named
so you can remove it). Everything is downloaded before anything is written,
so a failed download leaves your copy as it was. The result is an ordinary
diff: review it, run `check`, commit it in a pull request.

The command needs network access to `api.github.com` and
`raw.githubusercontent.com` and sends nothing about your repository. Releases
0.1.0 and 0.1.1 do not have it: update those once by hand, copying the new
`scripts/quality-gate/` over yours.

New config keys always have a default and retired ones are ignored with a note,
so an old `quality-gate.config.json` keeps working. The baseline of 0.1 and 0.2
is still read, and the pull request that upgrades is asked to rewrite it with
`baseline`. The
[CHANGELOG](../CHANGELOG.md) says what else to look at.

## Troubleshooting

**`coverage report not found at coverage/lcov.info`** — the `test:coverage`
script did not run or writes elsewhere. Check the reporter settings above or
set `coverage.lcov`.

**`ESLint exited with code 2`** — ESLint could not run: a configuration error,
a rule in `qualityRules` it does not know, unused bulk suppressions, or
`--no-warn-ignored` with the legacy config mode. Run the printed command by
hand. If a new version of ESLint dropped a rule you list, remove it from
`qualityRules` in a pull request before the one that upgrades ESLint.

**`no merge base with origin/main`** — the base branch is not fetched, or
without its history. In the workflow, keep `fetch-depth: 0`; locally, run
`git fetch origin main` or pass `--base`.

**`nothing was analysed`** — ESLint linted none of the source files:
`eslint.args` points at a folder with no files, the ESLint config ignores
everything, or `exclude` is too broad. When the pull request is the one that
moves the sources, see [Whose rules judge a pull
request](#whose-rules-judge-a-pull-request).

**`coverage/lcov.info lists no file`** — the tests ran without measuring
anything. Check the runner's coverage `include`.

**I fixed the config in my pull request and nothing changed** — the config of
the base branch judges it. Merge the config change first.

**The baseline "does not describe the code of this change"** — the code needs a
record the file does not have; the message names it. Run `baseline` and commit
the file; it needs no flag. [The baseline file](#the-baseline-file) lists the
reasons.

**The baseline "is behind the code in files this change does not touch"** — an
earlier pull request was merged without its record, or two that were fine on
their own met on the base branch. It is a warning. Run `baseline` in a pull
request of its own, which also turns the base branch green again. This is
about files; coverage that met the same way is explained under [The baseline
file](#the-baseline-file).

**I made ESLint read a folder it ignored, fixed what `lint` found there, and
the gate calls the old violations new** — the change touches files that have no
record to compare with, and `baseline` refuses. Use two pull requests: fix the
lint errors while the folder is still ignored, then stop ignoring it and run
`baseline`.

**`tsc` reports errors in `scripts/quality-gate/`** — exclude the folder in
`tsconfig.json`; see [Installation](#installation).

**`SyntaxError` or `Unknown file extension ".mts"`** — Node is older than
22.18. Upgrade, or run `npx tsx scripts/quality-gate/cli.mts`.

**The comment never appears on pull requests from forks** — expected; the
token is read-only there. The job summary and the artifacts have the report.
