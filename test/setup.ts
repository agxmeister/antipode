import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

// AD-24 guard: refuse to run any test against the Owner's real instance.
const configured = process.env['ANTIPOD_HOME'];
if (configured === undefined || configured === '') {
  throw new Error('ANTIPOD_HOME must point at a scratch directory when running tests');
}
const canonical = (path: string): string => (existsSync(path) ? realpathSync(path) : resolve(path));
if (canonical(configured) === canonical(join(homedir(), '.antipod'))) {
  throw new Error(`ANTIPOD_HOME resolves to the Owner's instance (${configured}); tests refuse to run`);
}

// AD-24 guard for the `anthropic-usage` reader (spec 1-16): a daemon booted without a fake `windowReader`
// (in process or as a child) runs `security` on PATH; the fake one first on PATH finds no Keychain item, so
// the Owner's credentials are never read. In process, the usage endpoint is refused outright as well.
const FAKE_SECURITY_DIR = resolve(import.meta.dirname, 'fixtures', 'fake-security');
process.env['PATH'] = `${FAKE_SECURITY_DIR}:${process.env['PATH'] ?? ''}`;
const realFetch = globalThis.fetch;
globalThis.fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (new URL(url).hostname === 'api.anthropic.com') return Promise.reject(new Error('tests never call api.anthropic.com'));
  return realFetch(input, init);
};
