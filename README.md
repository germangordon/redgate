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

## Requirements of the audited repository

- Tests run with **Vitest** (`node_modules/.bin/vitest`).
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

- Only Vitest is supported for Red-Before-Green.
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

## Usar desde otro usuario

El repositorio no contiene rutas absolutas de ninguna máquina, así que funciona desde cualquier
usuario de macOS (o cualquier cuenta de GitHub con acceso al repo privado):

1. Autenticate con `gh auth login` (si es otra cuenta de GitHub, primero tiene que estar invitada
   como colaboradora del repo).
2. Cloná el repo:

   ```sh
   gh repo clone <usuario>/redgate ~/proyectos/redgate
   cd ~/proyectos/redgate
   ```

3. Instalá dependencias y corré los tests:

   ```sh
   npm install
   npm test
   ```

Para usar el comando `redgate` globalmente: `npm run build && npm link`.
