import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile as execFileCallback } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { SignJWT, generateKeyPair, exportJWK, createLocalJWKSet } from 'jose';
import type { CryptoKey, JWTVerifyGetKey } from 'jose';
import { getCredentials, checkUrl, ActionError, AUDIENCE, DEFAULT_URL } from '../action/credentials.ts';
import type { CredentialsDeps } from '../action/credentials.ts';
import { prepareSites } from '../action/sites.ts';
import { deploy } from '../action/deploy.ts';
import { handle, ISSUER } from '../src/credentials.ts';
import type { Deps } from '../src/credentials.ts';
import type { CredentialsResponse } from '../action/protocol.d.ts';

const ROOT = path.join(import.meta.dirname, '..');
const execFile = promisify(execFileCallback);
const TOKEN_URL = 'https://pipelines.example/idtoken?api-version=2.0';
const GITHUB_ENV = { ACTIONS_ID_TOKEN_REQUEST_URL: TOKEN_URL, ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token' };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

type Handler = (request: Request) => Response | Promise<Response>;

interface FakeOptions {
  env?: Record<string, string>;
  token?: string | Handler;
  sts?: Handler;
}

// Credentials dependencies that answer the OIDC token request with `token`
// and the sts request with `sts(request)`, and record what happened.
function fakes({ env = {}, token = 'oidc-token', sts = () => assert.fail('no sts') }: FakeOptions = {}) {
  const requests: Request[] = [];
  const masked: string[] = [];
  const deps: CredentialsDeps = {
    env: { ...GITHUB_ENV, ...env },
    fetch: async (url, init = {}) => {
      const request = new Request(url, init);
      requests.push(request.clone());
      if (request.url.startsWith('https://pipelines.example/')) {
        return typeof token === 'function' ? token(request) : json({ value: token });
      }
      return sts(request);
    },
    mask: value => { masked.push(value); },
    url: DEFAULT_URL,
  };
  return { deps, requests, masked };
}

const CREDENTIALS: CredentialsResponse = {
  endpoint: 'https://acct.r2.cloudflarestorage.com', bucket: 'whatwg-sites', prefixes: ['dom.spec.whatwg.org/'],
  expiresInSeconds: 3600, accessKeyId: 'AK', secretAccessKey: 'SK', sessionToken: 'ST',
};

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-test-'));
}

describe('getCredentials', () => {
  test('asks GitHub for a token for the whatwg-sites audience, and sts for credentials', async () => {
    const { deps, requests, masked } = fakes({ sts: () => json(CREDENTIALS) });
    const credentials = await getCredentials(deps);
    const [tokenRequest, stsRequest] = requests as [Request, Request];
    assert.equal(new URL(tokenRequest.url).searchParams.get('audience'), AUDIENCE);
    assert.equal(new URL(tokenRequest.url).searchParams.get('api-version'), '2.0');
    assert.equal(tokenRequest.headers.get('authorization'), 'Bearer request-token');
    assert.equal(stsRequest.url, DEFAULT_URL);
    assert.equal(stsRequest.method, 'POST');
    assert.equal(stsRequest.headers.get('authorization'), 'Bearer oidc-token');
    assert.equal(stsRequest.body, null);
    assert.deepEqual(credentials, {
      accessKeyId: 'AK', secretAccessKey: 'SK', sessionToken: 'ST', endpoint: 'https://acct.r2.cloudflarestorage.com',
      prefixes: ['dom.spec.whatwg.org/'], expiresInSeconds: 3600,
    });
    assert.deepEqual(masked, ['oidc-token', 'SK', 'ST']);
  });

  test('only talks to sts over https, or http to the local machine', () => {
    checkUrl('https://sts.whatwg.workers.dev/');
    checkUrl('http://127.0.0.1:1234/sts');
    for (const url of ['http://sts.whatwg.workers.dev/', 'http://127.0.0.1.evil.example/', 'ftp://x/']) {
      assert.throws(() => checkUrl(url), ActionError, url);
    }
  });

  const failures: Record<string, [FakeOptions, RegExp]> = {
    'without id-token permission': [{ env: { ACTIONS_ID_TOKEN_REQUEST_URL: '' } }, /id-token: write/],
    'when GitHub gives no token': [{ token: () => json({}, 500) }, /OIDC token/],
    'when GitHub\'s answer isn\'t JSON': [{ token: () => new Response('<html>') }, /OIDC token/],
    'when sts refuses, with its reason': [{ sts: () => json({ error: 'only refs/heads/main deploys' }, 403) },
                                          /HTTP 403.*only refs\/heads\/main deploys/],
    'when sts fails without JSON': [{ sts: () => new Response('Bad Gateway', { status: 502 }) }, /HTTP 502.*Bad Gateway/],
    'when a field is missing': [{ sts: () => json({ ...CREDENTIALS, sessionToken: undefined }) }, /sessionToken/],
    'when a value has a line break': [{ sts: () => json({ ...CREDENTIALS, secretAccessKey: 'S\nK' }) }, /secretAccessKey/],
    'when the prefixes aren\'t strings': [{ sts: () => json({ ...CREDENTIALS, prefixes: [1] }) }, /prefixes/],
    'when GitHub\'s token has a line break': [{ token: 'a\n::stop-commands::x' }, /OIDC token/],
    'when sts redirects': [{ sts: () => Response.redirect('https://evil.example/', 302) }, /HTTP 302/],
  };
  for (const [name, [options, message]] of Object.entries(failures)) {
    test(`fails ${name}`, async () => {
      const { deps } = fakes({ sts: () => json(CREDENTIALS), ...options });
      await assert.rejects(getCredentials(deps), e => e instanceof ActionError && message.test(e.message));
    });
  }
});

describe('prepareSites', () => {
  test('a standard\'s artifact is its site, renamed after the host for upload.sh', () => {
    const renamed: [string, string][] = [];
    const sites = prepareSites('whatwg/dom', '/tmp/x/artifact', {
      listDirectories: () => assert.fail(), rename: (from, to) => { renamed.push([from, to]); },
    });
    assert.deepEqual(sites, { directories: ['/tmp/x/dom.spec.whatwg.org'] });
    assert.deepEqual(renamed, [['/tmp/x/artifact', '/tmp/x/dom.spec.whatwg.org']]);
  });

  test('whatwg.org\'s artifact has a directory per site', () => {
    const sites = prepareSites('whatwg/whatwg.org', '/tmp/x/artifact', {
      listDirectories: () => ['whatwg.org', 'resources.whatwg.org', 'n.whatwg.org'], rename: () => assert.fail(),
    });
    assert.deepEqual(sites, {
      directories: ['/tmp/x/artifact/n.whatwg.org', '/tmp/x/artifact/resources.whatwg.org', '/tmp/x/artifact/whatwg.org'],
    });
  });

  test('fails for another owner, or an empty whatwg.org artifact', () => {
    const deps = { listDirectories: () => [], rename: () => {} };
    assert.throws(() => prepareSites('evil/dom', '/tmp/x/artifact', deps), ActionError);
    assert.throws(() => prepareSites(undefined, '/tmp/x/artifact', deps), ActionError);
    assert.throws(() => prepareSites('whatwg/whatwg.org', '/tmp/x/artifact', deps), /no directories/);
  });
});

describe('deploy, with the Worker', () => {
  // The action against the Worker's own handler, with tokens signed by a
  // local key in place of GitHub's, and a fake Cloudflare API.
  let key: { privateKey: CryptoKey; publicKey: CryptoKey }, jwks: JWTVerifyGetKey;
  before(async () => {
    key = await generateKeyPair('RS256');
    jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(key.publicKey)), kid: 'k1', alg: 'RS256' }] });
  });

  // What GitHub would put in the token, for the audience that was asked for.
  function githubToken(repository: string, overrides: Record<string, unknown> = {}): Handler {
    return async (request: Request) => {
      const now = Math.floor(Date.now() / 1000);
      const value = await new SignJWT({
        repository, repository_owner: 'whatwg', repository_owner_id: '2226336', ref: 'refs/heads/main',
        ref_type: 'branch', event_name: 'push', workflow_ref: `${repository}/.github/workflows/build.yml@refs/heads/main`,
        environment: 'production', repo_property_standard: repository === 'whatwg/whatwg.org' ? 'false' : 'true',
        runner_environment: 'github-hosted', run_id: '1', ...overrides,
      }).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(ISSUER)
        .setAudience(new URL(request.url).searchParams.get('audience') ?? '').setIssuedAt(now).setExpirationTime(now + 300)
        .sign(key.privateKey);
      return json({ value });
    };
  }

  // Deploys the artifact in `artifact` (a directory) from `repository`.
  async function run(repository: string, artifact: string, overrides: Record<string, unknown> = {}) {
    const issued: string[][] = [];
    const uploads: { args: string[]; env: Record<string, string> }[] = [];
    const workerDeps: Deps = {
      jwks,
      fetch: async (_url, init) => {
        issued.push(JSON.parse(String(init?.body)).prefixes);
        return json({ success: true, result: { accessKeyId: 'AK', secretAccessKey: 'SK', sessionToken: 'ST' } });
      },
      log: () => {},
    };
    const env = { ACCOUNT_ID: '0123456789abcdef0123456789abcdef', API_TOKEN: 'api', PARENT_ACCESS_KEY_ID: 'parent',
                  BUCKET: 'whatwg-sites', AUDIENCE: 'whatwg-sites', TTL_SECONDS: '900', SITE_TTL_SECONDS: '3600' };
    const { deps } = fakes({
      env: { GITHUB_REPOSITORY: repository }, token: githubToken(repository, overrides),
      sts: request => handle(request, env, workerDeps),
    });
    const promise = deploy(artifact, {
      ...deps,
      listDirectories: directory =>
        fs.readdirSync(directory, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name),
      rename: (from, to) => fs.renameSync(from, to),
      upload: async (args, uploadEnv) => { uploads.push({ args, env: uploadEnv }); },
      log: () => {},
    });
    return { promise, issued, uploads };
  }

  test('a standard uploads its site, with --delete and the credentials', async () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, 'artifact'));
    const { promise, issued, uploads } = await run('whatwg/dom', path.join(dir, 'artifact'));
    await promise;
    assert.deepEqual(issued, [['dom.spec.whatwg.org/']]);
    assert.deepEqual(uploads, [{
      args: ['--delete', path.join(dir, 'dom.spec.whatwg.org')],
      env: { AWS_ACCESS_KEY_ID: 'AK', AWS_SECRET_ACCESS_KEY: 'SK', AWS_SESSION_TOKEN: 'ST',
             AWS_ENDPOINT_URL: 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com' },
    }]);
    fs.rmSync(dir, { recursive: true });
  });

  test('whatwg.org uploads each of its sites', async () => {
    const dir = tempDir();
    for (const host of ['whatwg.org', 'n.whatwg.org']) fs.mkdirSync(path.join(dir, 'artifact', host), { recursive: true });
    const { promise, issued, uploads } = await run('whatwg/whatwg.org', path.join(dir, 'artifact'));
    await promise;
    assert.equal(issued.length, 1);
    assert.deepEqual(uploads[0]!.args, ['--delete', path.join(dir, 'artifact', 'n.whatwg.org'),
                                        path.join(dir, 'artifact', 'whatwg.org')]);
    fs.rmSync(dir, { recursive: true });
  });

  test('whatwg.org can\'t upload a site it doesn\'t own, and uploads nothing then', async () => {
    const dir = tempDir();
    for (const host of ['whatwg.org', 'dom.spec.whatwg.org']) {
      fs.mkdirSync(path.join(dir, 'artifact', host), { recursive: true });
    }
    const { promise, uploads } = await run('whatwg/whatwg.org', path.join(dir, 'artifact'));
    await assert.rejects(promise, /don't cover: dom\.spec\.whatwg\.org/);
    assert.deepEqual(uploads, []);
    fs.rmSync(dir, { recursive: true });
  });

  const refused: Record<string, [string, Record<string, unknown>, RegExp]> = {
    'a job without the production environment': ['whatwg/dom', { environment: undefined },
                                                 /only the production environment deploys, not none/],
    'a repository that isn\'t a standard': ['whatwg/sg', { repo_property_standard: 'false' }, /isn't a standard/],
    'another branch': ['whatwg/dom', { ref: 'refs/heads/x' }, /only refs\/heads\/main deploys/],
  };
  for (const [name, [repository, overrides, message]] of Object.entries(refused)) {
    test(`${name} fails with the Worker's reason, before uploading anything`, async () => {
      const dir = tempDir();
      fs.mkdirSync(path.join(dir, 'artifact'));
      const { promise, issued, uploads } = await run(repository, path.join(dir, 'artifact'), overrides);
      await assert.rejects(promise, e => e instanceof ActionError && /HTTP 403/.test(e.message) && message.test(e.message));
      assert.deepEqual([issued, uploads], [[], []]);
      fs.rmSync(dir, { recursive: true });
    });
  }
});

// A fake `aws` that logs its arguments and the credentials it got, and
// answers `aws s3 ls` for keys containing "existing" as if they were there.
function fakeAws(dir: string): { bin: string; log: string } {
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'aws.log');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'aws'), `#!/bin/bash
echo "$AWS_ACCESS_KEY_ID $*" >> "${log}"
if [[ "$1 $2" == "s3 ls" && "$3" == *existing* ]]; then echo "PRE x"; fi
`, { mode: 0o755 });
  return { bin, log };
}

describe('upload.sh', () => {
  test('syncs each site, and uploads commit snapshots and review drafts only once', async () => {
    const dir = tempDir();
    const site = path.join(dir, 'dom.spec.whatwg.org');
    fs.mkdirSync(path.join(site, 'commit-snapshots', 'new'), { recursive: true });
    fs.mkdirSync(path.join(site, 'commit-snapshots', 'existing'), { recursive: true });
    fs.mkdirSync(path.join(site, 'review-drafts'), { recursive: true });
    fs.writeFileSync(path.join(site, 'review-drafts', '2026-01.html'), '');
    const { bin, log } = fakeAws(dir);
    await execFile('bash', [path.join(ROOT, 'upload.sh'), '--delete', `${site}/`], {
      env: { PATH: `${bin}:${process.env.PATH}`, AWS_ACCESS_KEY_ID: 'AK', AWS_SECRET_ACCESS_KEY: 'SK',
             AWS_ENDPOINT_URL: 'https://r2' },
    });
    const dest = 's3://whatwg-sites/dom.spec.whatwg.org';
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), [
      `AK s3 sync --delete ${site}/ ${dest}/ --exclude commit-snapshots/* --exclude review-drafts/*`,
      `AK s3 ls ${dest}/commit-snapshots/existing/`,
      `AK s3 ls ${dest}/commit-snapshots/new/`,
      `AK s3 sync ${site}/commit-snapshots/new/ ${dest}/commit-snapshots/new/`,
      `AK s3 ls ${dest}/review-drafts/2026-01.html`,
      `AK s3 cp ${site}/review-drafts/2026-01.html ${dest}/review-drafts/2026-01.html`,
    ]);
    fs.rmSync(dir, { recursive: true });
  });

  test('refuses to run without credentials or directories', async () => {
    await assert.rejects(execFile('bash', [path.join(ROOT, 'upload.sh'), 'x'], { env: { PATH: process.env.PATH } }),
                         /AWS_ACCESS_KEY_ID isn't set/);
    await assert.rejects(execFile('bash', [path.join(ROOT, 'upload.sh'), '--delete'], { env: { PATH: process.env.PATH } }),
                         /Usage/);
  });
});

describe('action.yml', () => {
  test('downloads the artifact and runs dist/index.js, which only imports Node built-ins and its own files', () => {
    const yml = fs.readFileSync(path.join(ROOT, 'action.yml'), 'utf8');
    assert.match(yml, /^ {2}using: composite$/m);
    assert.match(yml, /uses: actions\/download-artifact@/);
    assert.match(yml, /run: node "\$GITHUB_ACTION_PATH\/dist\/index\.js"/);
    for (const dir of ['action', 'dist']) {
      for (const file of fs.readdirSync(path.join(ROOT, dir))) {
        const source = fs.readFileSync(path.join(ROOT, dir, file), 'utf8');
        for (const [, specifier = ''] of source.matchAll(/^import (?!type ).* from '([^']+)';$/gm)) {
          assert.ok(specifier.startsWith('node:') || specifier.startsWith('./'), `${dir}/${file} imports ${specifier}`);
        }
      }
    }
  });

  test('dist/index.js deploys a standard\'s artifact with upload.sh, without $GITHUB_ENV', async () => {
    // A local stand-in for GitHub's token endpoint and sts, and a fake aws.
    const requests: string[] = [];
    const server = http.createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(request.method === 'GET' ? { value: 'oidc-token' } : CREDENTIALS));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const dir = tempDir();
    try {
      const artifact = path.join(dir, 'artifact');
      fs.mkdirSync(artifact);
      fs.writeFileSync(path.join(artifact, 'index.html'), '');
      const { bin, log } = fakeAws(dir);
      const { stdout } = await execFile(process.execPath, [path.join(ROOT, 'dist/index.js')], {
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_REPOSITORY: 'whatwg/dom',
          ARTIFACT: artifact,
          ACTIONS_ID_TOKEN_REQUEST_URL: `http://127.0.0.1:${port}/token?api-version=2.0`,
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token',
          STS_URL: `http://127.0.0.1:${port}/sts`,
        },
      });
      assert.match(stdout, /::add-mask::oidc-token\n::add-mask::SK\n::add-mask::ST\n/);
      assert.deepEqual(requests, ['GET /token?api-version=2.0&audience=whatwg-sites', 'POST /sts']);
      const site = path.join(dir, 'dom.spec.whatwg.org');
      assert.equal(fs.readFileSync(log, 'utf8').split('\n')[0],
                   `AK s3 sync --delete ${site}/ s3://whatwg-sites/dom.spec.whatwg.org/ ` +
                   '--exclude commit-snapshots/* --exclude review-drafts/*');
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true });
    }
  });
});
