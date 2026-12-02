/** Names that look like credentials: tests must never be able to spend money or touch real accounts. */
const SECRET_NAME = /API_?KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET/i;

/** Child-process env without the parent's vitest worker variables (used for installs). */
export function childEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (!key.startsWith('VITEST') && !key.startsWith('TINYPOOL')) env[key] = value;
  }
  return env;
}

/** Env for running the audited tests: childEnv() minus anything that looks like a credential. */
export function testEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = childEnv(source);
  for (const key of Object.keys(env)) {
    if (SECRET_NAME.test(key)) delete env[key];
  }
  return env;
}
