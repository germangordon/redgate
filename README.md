# redgate

Deterministic CLI that audits the **integrity of the tests in a pull request**. It runs entirely
locally (no external APIs or servers) and answers three questions:

1. **Scope**: which files changed between base and head, and what kind of file each one is
   (`prod`, `test`, `testHelper`, `lockfile`).
2. **Assertion diff (AST)**: did the PR remove or weaken assertions (`toBe` → `toBeDefined`,
   `toEqual` → `toBeTruthy`, adding `.not`), delete tests, mark them `.skip` / `.only` / `.todo`,
   or leave an `expect(...)` without a matcher?
3. **Red-Before-Green**: every new or modified test is run against base production code (it must
   **fail**) and against head (it must **pass**). A new test that already passes on base proves
   nothing and is reported.

## Usage

```sh
redgate check --base <ref> --head <ref> [--json]
```

- `--base` defaults to `HEAD~1`, `--head` to `HEAD`. Base is compared through the merge-base,
  like `git diff base...head`.
- `--json` prints a stable report (contract version 1): fixed key order, sorted arrays,
  no timestamps, no absolute paths. Two runs on the same commits are byte-identical.

| exit code | meaning |
|---|---|
| `0` | no violations (warnings allowed) |
| `1` | at least one violation |
| `2` | usage or environment error (bad flag, unknown ref, not a git repo, vitest missing, install failure, timeout) |

Example: a PR that hides a bug by weakening an assertion and adds a test for behavior
that already worked:

```text
findings:
  error    test-passes-on-base  test/format.test.js:3  formats with two decimals
           test passes against the base production code, so it does not prove the change
  error    test-passes-on-base  test/price.test.js:4  applyDiscount > 10% off
           test passes against the base production code, so it does not prove the change
  error    assertion-weakened  test/price.test.js:5  applyDiscount > 10% off
           assertion weakened: expect(applyDiscount(200, 10)).toBe(180) -> expect(applyDiscount(200, 10)).toBeDefined()

red-before-green: ran 2 tests
  test/format.test.js  formats with two decimals  base: passed  head: passed
  test/price.test.js  applyDiscount > 10% off  base: passed  head: passed

FAIL: 3 errors, 0 warnings
```

## GitHub Action

Run redgate on every pull request:

```yaml
# .github/workflows/redgate.yml
name: redgate
on: pull_request
permissions:
  contents: read
jobs:
  redgate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0          # redgate needs the base and head commits
      - uses: actions/setup-node@v4
        with:
          node-version: 22        # redgate needs Node.js >= 22
          cache: npm
      - run: npm ci               # Red-Before-Green reuses these node_modules
      - uses: germangordon/redgate@v1.1.0
```

The report is printed in the job log and in the job summary; the step fails when redgate finds
violations (exit 1) or cannot run (exit 2). Inputs: `base`, `head` (default to the pull request's
SHAs) and `working-directory`. No secrets are needed, and tests never receive credentials.

## Acknowledging intentional changes

Sometimes a finding is on purpose: a test removed together with the feature it covered, or a
test that documents behavior that already existed. Declare it in the message of any commit of
the pull request:

```text
Remove the triage section from the prompt

Redgate-Allow: test-removed tests/unit/prompts.spec.ts :: SHARED_SYSTEM_PROMPT > contains triage heuristics
Redgate-Allow: test-passes-on-base tests/unit/prompts.spec.ts
```

`Redgate-Allow: <rule> <file> [:: <describe> > <test>]`. Without `::` it covers every finding of
that rule in the file. The finding stays in the report as a warning marked "acknowledged", so the
decision is visible in review and kept in git history.

## Configuration (optional)

In the audited project's `package.json` (read from the head commit):

```json
{
  "redgate": {
    "run": ["tests/unit/"],
    "passOnBase": "warning"
  }
}
```

- `run`: files or folders whose new/modified tests Red-Before-Green may execute. Others are listed
  as excluded and never run, which is how tests that call paid APIs stay out of the audit.
- `passOnBase`: `"error"` (default) or `"warning"` for a new test that already passes on base;
  `"warning"` suits projects that add tests for code that already existed.

Tests are always executed **without credentials**: environment variables that look like API keys,
auth/access tokens or secrets are removed from the test processes.

## Requirements of the audited repository

- Tests run with **Vitest** or **Playwright Test**, declared in `package.json` (Vitest is preferred
  when both are). Without a supported runner the AST findings are still reported and
  Red-Before-Green is skipped with a warning.
- If lockfiles are identical between base and head, redgate reuses the repository's
  `node_modules` (install dependencies before running). Otherwise it installs inside each
  worktree with the package manager of the root lockfile (`npm ci`, `pnpm install
  --frozen-lockfile`, `yarn install --frozen-lockfile`).
- Worktrees are created in the OS temp directory and always removed, even on failure or Ctrl-C;
  orphans left by a killed run are cleaned up at the start of the next run.

## Development

```sh
npm install
npm run typecheck   # tsc --noEmit
npm test            # vitest run (real git repos in the OS temp dir, no mocks)
npm run build       # tsup -> dist/cli.js
```

Design, JSON contract, edge cases and decisions are in [`PLAN.md`](PLAN.md); rules for
contributors (human or AI) are in [`CLAUDE.md`](CLAUDE.md).

## Known limitations

- Only Vitest and Playwright Test are supported for Red-Before-Green (no Jest).
- Tests with dynamic names (`test.each`, template literals with substitutions) are not tracked;
  tests excluded by the Vitest config are reported as `test-not-run` warnings.
- Assertions are recognized only for `expect(...)` chains written inside the test body
  (not `assert.*`, and not expectations hidden inside helper functions).
- A test moved to another file (without a git rename) shows up as removed + new.
- Weakening is judged by matcher tier only: `toEqual({ a: 1, b: 2 })` → `toEqual({})` is not
  detected as weaker.
- Monorepos: classification works at any depth, but dependency provisioning only uses the root
  lockfile and the root `node_modules`.
- Red-Before-Green runs the head versions of changed test and helper files on top of base;
  changes to the Vitest config itself are not overlaid.
