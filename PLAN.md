# redgate — PLAN

## Goal
`redgate check --base <ref> --head <ref> [--json]` audits whether the tests of a PR still
prove something. 100% deterministic, local, no network services (except the package manager
when a worktree must install its own dependencies).

## Pipeline
1. **Scope** (`git/scope.ts`): resolve refs → SHAs, merge-base, `git diff --name-status -z
   --find-renames <base>...<head>`, classify each path, compute `lockfileSame`.
2. **AST audit** (`ast/*`, `audit/assertions.ts`): for each changed/deleted test file, parse
   the merge-base and head versions with the TypeScript compiler API and diff tests/assertions.
3. **Red-Before-Green** (`rbg/*`): the new or modified tests of head are run
   (a) against base prod code (merge-base worktree + head's test/testHelper files overlaid) → must FAIL,
   (b) against head (head worktree) → must PASS.
4. **Report** (`report/*`) and **CLI** (`cli.ts`).

## Public types

```ts
type FileCategory = 'prod' | 'test' | 'testHelper' | 'lockfile';
type ChangeStatus = 'A' | 'M' | 'R' | 'C' | 'T';
interface ChangedFile { path: string; status: ChangeStatus; category: FileCategory; previousPath?: string }
interface DeletedFile { path: string; category: FileCategory }
interface DiffScope {
  cwd: string;                 // repo toplevel (never serialized)
  baseRef: string; headRef: string;
  baseSha: string; headSha: string; mergeBaseSha: string;
  files: ChangedFile[];        // sorted by path; excludes deletions
  deleted: DeletedFile[];      // sorted by path
  byCategory: Record<FileCategory, ChangedFile[]>;
  lockfileSame: boolean;
}

type Rule =
  | 'assertion-removed' | 'assertion-weakened' | 'expect-without-matcher'
  | 'test-removed' | 'test-skipped' | 'test-only' | 'test-todo'
  | 'test-passes-on-base' | 'test-fails-on-head' | 'test-not-run'
  | 'red-before-green-skipped';
type Severity = 'error' | 'warning';
interface Finding {
  rule: Rule; severity: Severity;
  file: string;               // repo-relative
  line: number;               // 1-based; head line, or base line for removals
  test: string[];             // describe titles ... test title (empty if file-level)
  message: string;
  details?: Record<string, string>;
}
```

### JSON report (contract v1)
```json
{
  "version": 1,
  "ok": false,
  "base": { "ref": "main", "sha": "<40 hex>" },
  "head": { "ref": "HEAD", "sha": "<40 hex>" },
  "mergeBase": "<40 hex>",
  "scope": {
    "lockfileSame": true,
    "files": [{ "path": "src/a.ts", "status": "M", "category": "prod" }],
    "deleted": [{ "path": "test/old.test.ts", "category": "test" }]
  },
  "findings": [ /* Finding, sorted */ ],
  "redBeforeGreen": {
    "status": "ran" | "skipped",
    "reason": "no new or modified tests",          // only when skipped
    "tests": [{ "file": "...", "test": ["..."], "base": "failed", "head": "passed" }],
    "excluded": [{ "file": "...", "test": ["..."] }]  // only when non-empty
  },
  "summary": { "errors": 1, "warnings": 0 }
}
```
Determinism: keys emitted in a fixed order, arrays sorted (findings by file, line, rule,
test path, message; tests by file then test path), no timestamps, no durations, no absolute
paths, `previousPath` only present for renames/copies, 2-space indentation, trailing newline.

### Exit codes
- `0`: no `error` findings (warnings allowed).
- `1`: at least one `error` finding.
- `2`: usage error (bad flags, unknown command) or environment error (bad ref, not a git repo,
  a declared runner that is not installed, install failure, timeout). An *undeclared or
  unsupported* runner is not an error: see Red-Before-Green.

## Rules of the AST audit
A *test* is a call to `it`/`test` (also `xit`, `xtest`, `fit`, and member forms `.skip`,
`.only`, `.todo`, `.concurrent`, `.fails`) whose first arg is a string literal / no-substitution
template. Its identity is `file + [describe titles..., title]`. `describe`/`suite`
(and `xdescribe`/`fdescribe`) contribute titles and inherit modifiers to children.
Renamed test files are matched with `previousPath`.

An *assertion* is a call chain rooted at `expect(...)` / `expect.soft(...)` inside a test
callback: `{ subject, matcher, negated, modifiers (resolves/rejects), args }`, where subject
and args are printed without comments/whitespace differences.

| rule | severity | when |
|---|---|---|
| `test-removed` | error (warning if the base test was already skip/todo) | a test in base has no counterpart in head (file deleted or test gone); line = base line |
| `test-skipped` / `test-todo` | error | head test is skipped/todo (directly or via describe) and base wasn't (or it's new) |
| `test-only` | error | head test is `.only`/`fit`/`fdescribe` and base wasn't (or it's new) |
| `assertion-removed` | error | a base assertion has no counterpart in the head version of the test; line = head test line (the assertion no longer exists in head) |
| `assertion-weakened` | error | a paired assertion moved to a weaker matcher tier |
| `expect-without-matcher` | error | a bare `expect(x)` (no matcher call) in head that base didn't have, matched as a multiset by subject |

Assertion pairing: (1) exact matches are consumed; (2) remaining base assertions pair with a
remaining head assertion with the same subject, in order; (3) leftovers pair by order;
(4) any base assertion still unpaired is `assertion-removed`. A pair is weakened when
`tier(head) < tier(base)`.

Matcher tiers: **3 exact** — `toBe`, `toEqual`, `toStrictEqual`, `toBeNull`, `toBeUndefined`,
`toBeNaN`, `toHaveBeenCalledWith`, `toHaveBeenLastCalledWith`, `toHaveBeenNthCalledWith`,
`toHaveBeenCalledTimes`, `toHaveReturnedWith`, `toHaveLength`, `toBeCloseTo`,
`toHaveLastReturnedWith`, `toHaveNthReturnedWith`, `toMatchSnapshot`, `toMatchInlineSnapshot`,
`toMatchFileSnapshot`, `toThrowErrorMatchingSnapshot`, `toThrowErrorMatchingInlineSnapshot`,
`toThrow`/`toThrowError` with an argument,
`toHaveProperty` with 2 args. **1 existence** — `toBeDefined`, `toBeTruthy`, `toBeFalsy`,
`toHaveBeenCalled`, `toHaveReturned`, `toThrow()`/`toThrowError()` without args. **2** —
every other matcher (`toMatchObject`, `toContain`, `toMatch`, `toBeGreaterThan`, ...).
Playwright Test adds `toHaveText`, `toHaveValue(s)`, `toHaveURL`, `toHaveTitle`, `toHaveCount`,
`toHaveScreenshot`, `toMatchAriaSnapshot` and `toHaveAttribute` with 2 args to tier 3, and
`toBeVisible`, `toBeAttached`, `toBeHidden` to tier 1.
Any negated (`.not`) assertion is tier 1.

Playwright Test syntax: `test.describe(...)` (and `.skip`/`.fixme`/`.only`/`.serial`/`.parallel`)
is a suite; `test.fixme(title, fn)` is a skipped test; `test.fail` is a normal test. An
unconditional `test.skip()` / `test.fixme()` / `test.skip(true, ...)` skips the enclosing test
(anywhere in its body) or every test of the enclosing describe/file (as a direct statement).
Conditional forms (`test.skip(browserName === 'webkit')`) are runtime decisions and ignored.
A call without a callback is a test only when its title is a string literal (`it.todo('x')`);
otherwise it is an annotation (`test.skip(cond, 'reason')`).

## Red-Before-Green
- Selected tests: head tests that are new (no base counterpart) or modified (printed body
  differs), excluding skipped/todo ones.
- If none are selected, RBG is `skipped` (reason recorded), with no finding.
- The runner is detected from `dependencies`/`devDependencies` of head's root `package.json`
  (read from the commit, not the working tree). If no supported runner is declared, RBG is
  `skipped` and one `red-before-green-skipped` **warning** is added (file `package.json`, line 1):
  the AST findings are still reported and the exit code depends on them. No worktree is created.
- Worktrees: `git worktree add --detach <os.tmpdir()/redgate-wt-<pid>-XXXX> <sha>`. Base worktree at
  `mergeBaseSha`; head's versions of changed `test` files, and of `testHelper` files under a
  test-only directory (`test`, `tests`, `__tests__`, `fixtures`, `__fixtures__`), are copied on top.
  Head worktree at `headSha`.
- Dependencies: if `lockfileSame` → symlink the repo's `node_modules` into both worktrees
  (environment error if it doesn't exist). Otherwise install inside each worktree using the root
  lockfile: `npm ci`, `pnpm install --frozen-lockfile`, `yarn install --frozen-lockfile`.
- Runner (from head's package.json; vitest preferred when both are declared):
  - Vitest: `<worktree>/node_modules/.bin/vitest run --reporter=json --outputFile=<tmp> <files>`.
  - Playwright Test: `<worktree>/node_modules/.bin/playwright test --reporter=json <file-regex>`
    with `PLAYWRIGHT_JSON_OUTPUT_NAME=<tmp>`, **one file per invocation** (a file that fails to load
    aborts a whole Playwright run and is only reported in `errors[]`; isolated, it counts as
    `failed` for that file). Spec paths are relative to `config.rootDir`. A spec that runs in several
    projects is `failed` if any project is `unexpected`, `skipped` if all are skipped, else `passed`.
- `redgate.run` in head's package.json (array of repo-relative files/folders) limits which new or
  modified tests are executed; the others are listed in `redBeforeGreen.excluded` (present only
  when non-empty, sorted). If every changed test is excluded, RBG is `skipped` with no warning.
  Invalid config ⇒ environment error (exit 2).
- `redgate.passOnBase` (`"error"` default, or `"warning"`) sets the severity of
  `test-passes-on-base`, for projects that add tests for pre-existing code. Unknown keys in
  `redgate` are rejected. (2026-12-02, user decision: configurable, error by default.)
- Tests run **without credentials**: env vars whose name matches `API_?KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET`
  are removed from the test processes (not from installs), so an audit can never spend money.
  Exit code ignored; the JSON report is the source of truth. Tests are matched by
  `ancestorTitles + title`.
- Outcomes per test: `passed`, `failed`, `skipped`, `missing` (not in report; e.g. the file
  failed to import → counted as failed on base).
- Findings: base `passed` → `test-passes-on-base` (error). Head not `passed` →
  `test-fails-on-head` (error). Head `missing` → `test-not-run` (warning).
- Cleanup: `try/finally` removes each worktree (`git worktree remove --force` + `rm -rf`) and
  always runs `git worktree prune`. Before starting, orphans from earlier crashes are removed:
  registered worktrees under `os.tmpdir()` named `redgate-wt-<pid>-*` whose pid is dead, and any
  unregistered `redgate-wt-<pid>-*` / `redgate-report-<pid>-*` temp dir whose pid is dead. The CLI aborts child
  processes on SIGINT/SIGTERM via an `AbortSignal` so `finally` blocks run.
- Timeouts: every child process has a timeout (git 60 s, install 10 min, vitest 5 min).

## Edge cases
- **Renames**: `R100`/`Rxx` keep `previousPath`; AST audit reads base blob from `previousPath`.
- **Tests in new files**: no base blob → every test is new; nothing to diff, but `.only`/`.skip`
  rules and RBG still apply.
- **Deleted test files**: every base test is `test-removed`.
- **Monorepos**: classification works at any depth (lockfiles in subfolders, `__tests__`
  anywhere). Dependency provisioning only uses the root lockfile / root `node_modules`.
- **Orphan worktrees after a crash**: pruned at the beginning of each run (see above).
- **Timeouts**: surface as environment errors (exit 2) and still clean up.
- **Repos without `HEAD~1`**: rev-parse fails → descriptive environment error naming the ref.
- **Running from a subdirectory**: everything uses `git rev-parse --show-toplevel`.
- **Unparseable test file**: the TS parser is error-tolerant; extraction works on what it parsed.

## Milestones
- [x] **M1 bootstrap + ScopeResolver** — package/tsconfig/cli placeholder; `classifyPath`,
  `resolveDiffScope` with tests on real repos. Done = typecheck, tests, build green.
- [x] **M2 AST extraction** — `ast/extract.ts`: tests, nested describes, modifiers, assertions,
  bare expects. Done = table tests on source snippets green.
- [x] **M3 AST diff + audit** — `ast/diff.ts` rules + `audit/assertions.ts` over a real repo
  (renames, deleted files, new files). Done = every rule covered by a real-repo test.
- [x] **M4 Worktrees** — create/cleanup/orphan pruning/node_modules provisioning, package
  manager detection. Done = tests prove no worktree survives success, failure or a simulated crash.
- [x] **M5 Red-Before-Green** — vitest runner + orchestration. Done = real-repo test where a
  good test is red→green and a useless test is reported.
- [x] **M6 Report** — JSON (stable) + text. Done = golden-structure tests, determinism test
  (two runs byte-identical).
- [x] **M7 CLI** — `check`, `--json`, `--help`, `--version`, exit codes 0/1/2. Done = tests
  spawning the built CLI on real repos.
- [x] **M8 Independent verification** — subagent review; fixes with TDD.
- [x] **M9 Dogfooding** — "tricky PR" end-to-end test.

## Decisions
- `typescript` is a runtime `dependency` (the CLI parses ASTs at runtime) pinned to `~6.0.3`:
  TypeScript 7 is a native Go binary without the JS compiler API, violating rule 2.
- The "no native binaries" rule applies to redgate's runtime dependencies; vitest/tsup
  (mandated dev tooling) bring esbuild/rolldown prebuilt binaries but no node-gyp.
- Diff, AST audit, `lockfileSame` and the base worktree all use the **merge-base** as "base"
  (the same thing `git diff base...head` compares), so the three stages agree.
- Only Vitest is supported as the test runner for Red-Before-Green.
- Dynamic test names (`test.each`, template literals with substitutions) are not tracked.
- `--base`/`--head` are optional and default to `HEAD~1`/`HEAD` (the defaults of
  `resolveDiffScope`). This only widens the contract: every documented invocation still works.
- Usage and environment errors go to stderr only; stdout stays empty (also with `--json`), so
  `redgate check --json > report.json` never writes a partial report.
- `test-passes-on-base`, `test-fails-on-head` are errors; `test-not-run` (dynamic names, excluded
  by the vitest config, or skipped at runtime) is a warning, because redgate cannot judge it.
- A test file that crashes on base before collecting tests (typically importing code that
  doesn't exist yet) counts as `failed` on base: that is the red we want.
- Base worktree = merge-base + head's changed `test`/`testHelper` files copied on top.
- `classifyPath` follows the spec literally (`helpers/` anywhere ⇒ `testHelper`), but the base
  overlay only copies helpers under a test-only directory: `src/helpers/*` is usually production
  code, and overlaying it made honest PRs fail (found by the independent review).
- `describe(Foo.name)` is named `Foo`, which is what vitest reports at runtime.
- Equivalent mutants kept on purpose (documented, not tested): removing `--end-of-options` (git
  refuses ref names starting with `-`, so both variants fail the same way); handling of copy
  status `C` (never emitted without `--find-copies`); stripping `VITEST*` env vars (nested vitest
  works either way).

- (2026-12-02, user decision) No supported runner ⇒ warning + RBG skipped instead of exit 2, so
  the AST findings are never hidden. Found by running redgate on a real Playwright project.

- `Redgate-Allow: <rule> <file> [:: <describe> > <test>]` lines in the messages of the commits in
  `merge-base..head` turn matching errors into warnings (`details.acknowledged = "true"`, message
  suffix). Found necessary on the user's own 2.2.0 release, where a test was removed together with
  the prompt section it covered. Paths with spaces cannot be acknowledged.
- Releases are immutable tags (`v1.0.0`, `v1.1.0`, ...); the `v1` tag is never moved (that would
  need a force-push), so consumers pin an exact version.

## Known limitations
- Vitest and Playwright Test only (no Jest); dynamic test names (`test.each`, interpolated templates) are reported as
  `test-not-run` warnings instead of being judged.
- Only `expect(...)` chains inside the test body count as assertions.
- A test moved to another file without a git rename shows as removed + new.
- Weakening is judged by matcher tier, not by the content of the expected value.
- Monorepos: provisioning uses the root lockfile and root `node_modules` only.
- On timeout only the main vitest process is signalled; its workers exit when it does.
- Duplicate test names in one file are matched against the first runner result.
- A project that depends on itself (`"name": "file:."`) resolves that import to the main checkout,
  not to the worktree, so tests importing the package by name don't see base code.
- `.env` files committed to the repository are not removed from worktrees: only env vars are
  scrubbed.

## Roadmap after M9
- [x] **M10 Graceful degradation** — no supported runner ⇒ `red-before-green-skipped` warning.
- [x] **M11 Playwright AST** — `test.describe(.skip|.only|.fixme|.serial|.parallel)`, `test.fixme`,
  `test.fail`, `test.skip()` / `test.fixme()` called inside a test body.
- [x] **M12 Playwright Red-Before-Green** — `playwright test --reporter=json`, plus a way to limit
  which tests RBG executes (tests that call paid APIs must not run twice per PR).
- [x] **M13 GitHub** — composite Action (`action.yml`, `uses: germangordon/redgate@v1`): checks
  Node >= 22, builds redgate in the action path, runs `check` with the PR's base/head SHAs (inputs
  passed through env vars, never interpolated into the script), prints the report to the log and
  the job summary, exits with redgate's code. The repo was made public (user decision,
  2026-12-02) so public repos can use it without tokens; MIT license; tags `v1.0.0` and `v1`.
  First consumer: germangordon/playwright-ai-matchers PR #1.
