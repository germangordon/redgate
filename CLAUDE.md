# redgate — project memory

Deterministic CLI that audits the integrity of the tests in a PR: scope of changes,
AST diff of assertions, and Red-Before-Green execution in git worktrees.
See `PLAN.md` for the design, milestones and decisions.

## Commands
- `npm run typecheck` — `tsc --noEmit` over `src` and `test`
- `npm test` — `vitest run` (integration tests create real git repos in `os.tmpdir()`)
- `npm run build` — `tsup` bundle of `src/cli.ts` into `dist/cli.js`
- Gate before every commit of implementation: `npm run typecheck && npm test && npm run build`

## Strict rules (non-negotiable)
1. Stack: Node.js >= 22, TypeScript `strict`, native ESM, Vitest, tsup.
2. No runtime dependency with native binaries or node-gyp. The only runtime dependency is
   `typescript`, pinned to `~6.0.x` because TypeScript 7 is the native Go port (platform
   binaries, no JS compiler API). Never upgrade it to 7. Everything else: `node:*` APIs.
   (vitest/tsup pull esbuild/rolldown binaries, but they are dev-only tools mandated by the stack.)
3. Processes: only `execFile` promisified, via `src/exec.ts` (`run()`). Never `exec`, never
   `shell: true`, never build command strings. Same for npm/pnpm/yarn/vitest.
   User refs are resolved with `git rev-parse --verify --end-of-options <ref>^{commit}`.
4. Tests: never mock `git` or `child_process`. Integration tests build real repos in
   `os.tmpdir()` via `test/helpers/repo.ts` and delete them in `afterEach`.
5. No `// TODO`, no truncated code, no unjustified `any`, no `@ts-ignore`.
6. No absolute paths of this machine anywhere (code, tests, config, docs). Repo-relative only.
   Temp repos and worktrees live in `os.tmpdir()`, never inside the repo.

## Architecture
```
src/
  cli.ts                 argv parsing, exit codes (0 ok, 1 violations, 2 usage/env error)
  exec.ts                run(): the single execFile wrapper (timeouts, abort signal, buffers)
  errors.ts              RedgateError (usage | environment) -> exit code 2
  git/git.ts             low-level git helpers (resolveCommit, showFile, lsTree, toplevel)
  git/scope.ts           classifyPath + resolveDiffScope (Milestone 1)
  ast/extract.ts         parse a test file -> tests, modifiers, assertions (TS compiler API)
  ast/diff.ts            compare base/head extractions -> findings
  audit/assertions.ts    run the AST diff over a DiffScope (reads blobs with git show)
  rbg/worktree.ts        worktree lifecycle, orphan cleanup, node_modules provisioning
  rbg/vitest.ts          run vitest with the JSON reporter, parse per-test results
  rbg/redBeforeGreen.ts  orchestrates base/head runs of new or modified tests
  report/types.ts        public report types (JSON contract, version 1)
  report/json.ts         stable JSON serialization (sorted, no timestamps/abs paths)
  report/text.ts         human-readable report
  check.ts               runCheck(): scope -> AST audit -> RBG -> Report
test/                    mirrors src/; test/helpers/ has the real-git repo builder
```

## Conventions
- ESM imports with explicit `.js` extensions (NodeNext). `import type` for types (verbatimModuleSyntax).
- All paths inside reports are repo-relative with `/` separators.
- Commits: `test(<area>): ...` for red tests, `feat(<area>): ...` for implementation,
  `fix(<area>)`, `docs: ...`, `chore: ...`. Never force-push.
- Git is invoked with `LC_ALL=C` and `GIT_TERMINAL_PROMPT=0` so output is stable.

## Learned gotchas
- macOS `os.tmpdir()` is a symlink (`/var` -> `/private/var`); always `fs.realpath` temp dirs
  before comparing with paths reported by git or vitest.
- Vitest's JSON reporter (`--reporter=json --outputFile=<f>`) reports absolute *realpaths*
  in `testResults[].name`; per-test `ancestorTitles` + `title` + `status`
  (`passed`/`failed`/`skipped`/`pending`/`todo`). A file that fails to import has
  `status: failed`, a `message` and no `assertionResults`. Nested vitest works even with the
  parent's `VITEST*` env vars; redgate strips them anyway for isolation.
- Worktrees live in `os.tmpdir()/redgate-wt-<pid>-XXXX`; orphan cleanup only removes those
  whose pid is no longer alive, so concurrent runs never delete each other's worktrees.
- `test/cli.test.ts` builds `dist/cli.js` with tsup in `beforeAll` and spawns it with
  `process.execPath`, so CLI tests always exercise the real bundle.
- Integration fixtures that need vitest call `repo.linkNodeModules()` (symlink to redgate's own
  `node_modules`, gitignored in the fixture) and have no lockfile, so `lockfileSame` is true.
- `npm ci` with a lockfile that has zero deps leaves no trace; use a local `file:` dependency
  when a test must prove that an install actually happened.
- Timeout detection: Node sets `error.killed` when it kills a child on timeout, but vitest traps
  SIGTERM and exits with a code, so `error.signal` is null. Use `killed` (minus the maxBuffer
  case), never `signal === 'SIGTERM'`.
- Every temp dir redgate creates is `redgate-(wt|report)-<pid>-XXXX`; keep the pid in new ones
  so orphan cleanup can find them.
- Validate regression tests by mutation: break the code on purpose, check the test goes red,
  restore with `git checkout -- <file>`.
- Playwright Test JSON: a file that fails to load aborts the WHOLE run (no suites, only
  `errors[]` with `location.file`), hence one invocation per file. Spec `file` is relative to
  `config.rootDir` (the config's testDir), and CLI file args are regexes (escape them).
- Test processes get `testEnv()` (no API keys/tokens/secrets); installs get `childEnv()`.
- Tests that sweep dead-pid temp dirs race with other test files running redgate in parallel:
  assert outcomes (dir gone), not which call removed it.
- Releases are immutable tags (`v1.0.0`, `v1.1.0`, ...). Never move a tag such as `v1`: that is a
  force-push. Consumers pin the exact version in `uses: germangordon/redgate@vX.Y.Z`.
- In zsh, `"$ref:path"` applies a history modifier to `$ref`; write `"${ref}:path"`.

