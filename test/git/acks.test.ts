import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyAcknowledgements, readAcknowledgements } from '../../src/git/acks.js';
import type { Finding } from '../../src/report/types.js';
import { createRepo, type TestRepo } from '../helpers/repo.js';

let repo: TestRepo;

beforeEach(async () => {
  repo = await createRepo();
});

afterEach(async () => {
  await repo.cleanup();
});

const finding = (f: Partial<Finding>): Finding => ({
  rule: 'test-removed',
  severity: 'error',
  file: 'tests/a.spec.ts',
  line: 3,
  test: ['suite', 'old'],
  message: 'test removed',
  ...f,
});

describe('readAcknowledgements', () => {
  it('reads Redgate-Allow trailers from the commits between merge-base and head only', async () => {
    await repo.write('a.txt', '1\n');
    await repo.git('add', '-A');
    await repo.git('commit', '-q', '-m', 'old\n\nRedgate-Allow: test-only tests/ignored.spec.ts');
    const base = (await repo.git('rev-parse', 'HEAD')).trim();
    await repo.write('a.txt', '2\n');
    await repo.git('add', '-A');
    await repo.git(
      'commit',
      '-q',
      '-m',
      'drop triage\n\nThe section was removed on purpose.\n\nRedgate-Allow: test-removed tests/a.spec.ts :: suite > old\nredgate-allow:   test-passes-on-base   tests/b.spec.ts  ',
    );
    const head = (await repo.git('rev-parse', 'HEAD')).trim();

    expect(await readAcknowledgements(repo.dir, base, head)).toEqual([
      { rule: 'test-passes-on-base', file: 'tests/b.spec.ts', test: undefined },
      { rule: 'test-removed', file: 'tests/a.spec.ts', test: ['suite', 'old'] },
    ]);
  });

  it('ignores malformed trailers and unknown rules', async () => {
    await repo.write('a.txt', '1\n');
    const base = await repo.commit('base');
    await repo.write('a.txt', '2\n');
    await repo.git('add', '-A');
    await repo.git('commit', '-q', '-m', 'x\n\nRedgate-Allow:\nRedgate-Allow: not-a-rule tests/a.spec.ts\nRedgate-Allow: test-removed');
    const head = (await repo.git('rev-parse', 'HEAD')).trim();

    expect(await readAcknowledgements(repo.dir, base, head)).toEqual([]);
  });
});

describe('applyAcknowledgements', () => {
  it('turns a matching error into a warning marked as acknowledged', () => {
    const [f] = applyAcknowledgements([finding({})], [{ rule: 'test-removed', file: 'tests/a.spec.ts', test: ['suite', 'old'] }]);
    expect(f).toEqual(
      finding({
        severity: 'warning',
        message: 'test removed (acknowledged with Redgate-Allow)',
        details: { acknowledged: 'true' },
      }),
    );
  });

  it('an acknowledgement without a test name covers every test of that rule in the file', () => {
    const out = applyAcknowledgements(
      [finding({ test: ['a'] }), finding({ test: ['b'] }), finding({ rule: 'test-only', test: ['c'] })],
      [{ rule: 'test-removed', file: 'tests/a.spec.ts', test: undefined }],
    );
    expect(out.map((f) => f.severity)).toEqual(['warning', 'warning', 'error']);
  });

  it('does not touch findings of another file, rule or test, nor warnings', () => {
    const ack = [{ rule: 'test-removed' as const, file: 'tests/a.spec.ts', test: ['suite', 'old'] }];
    const inputs = [
      finding({ file: 'tests/z.spec.ts' }),
      finding({ rule: 'test-skipped' }),
      finding({ test: ['suite', 'other'] }),
      finding({ severity: 'warning', rule: 'test-not-run' }),
    ];
    expect(applyAcknowledgements(inputs, ack)).toEqual(inputs);
  });
});
