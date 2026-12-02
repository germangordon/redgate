import { describe, expect, it } from 'vitest';
import { childEnv, testEnv } from '../../src/rbg/env.js';

const SAMPLE = {
  PATH: '/usr/bin',
  HOME: '/home/someone',
  NODE_ENV: 'test',
  GITHUB_TOKEN_SCOPE: 'x',
  VITEST: 'true',
  VITEST_WORKER_ID: '1',
  ANTHROPIC_API_KEY: 'k',
  ANTHROPIC_AUTH_TOKEN: 'k',
  OPENAI_API_KEY: 'k',
  GEMINI_API_KEY: 'k',
  GOOGLE_APIKEY: 'k',
  AWS_SECRET_ACCESS_KEY: 'k',
  MY_SERVICE_ACCESS_TOKEN: 'k',
  stripe_secret: 'k',
};

describe('childEnv', () => {
  it('removes the parent vitest worker variables and keeps everything else', () => {
    const env = childEnv(SAMPLE);
    expect(env.VITEST).toBeUndefined();
    expect(env.VITEST_WORKER_ID).toBeUndefined();
    expect(env.PATH).toBe('/usr/bin');
    expect(env.OPENAI_API_KEY).toBe('k');
  });
});

describe('testEnv', () => {
  it('never passes API keys, auth/access tokens or secrets to the tests', () => {
    expect(Object.keys(testEnv(SAMPLE)).sort()).toEqual(['GITHUB_TOKEN_SCOPE', 'HOME', 'NODE_ENV', 'PATH']);
  });

  it('defaults to process.env', () => {
    process.env.REDGATE_PROBE_API_KEY = 'secret';
    try {
      expect(testEnv().REDGATE_PROBE_API_KEY).toBeUndefined();
      expect(testEnv().PATH).toBe(process.env.PATH);
    } finally {
      delete process.env.REDGATE_PROBE_API_KEY;
    }
  });
});
