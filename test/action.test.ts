import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile as execFileCallback } from 'node:child_process';
import { createHash } from 'node:crypto';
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
  endpoint: 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com', bucket: 'whatwg-sites', prefixes: ['dom.spec.whatwg.org/'],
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
      accessKeyId: 'AK', secretAccessKey: 'SK', sessionToken: 'ST', endpoint: 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com',
      prefixes: ['dom.spec.whatwg.org/'], expiresInSeconds: 3600,
    });
    assert.deepEqual(masked, ['oidc-token', 'SK', 'ST']);
  });

  test('only sends the token to the sts Worker, or the local machine', () => {
    checkUrl(DEFAULT_URL);
    checkUrl('http://127.0.0.1:1234/sts');
    for (const url of ['https://evil.example/', 'http://sts.whatwg.workers.dev/', 'https://sts.whatwg.workers.dev.evil.example/',
                       'http://127.0.0.1.evil.example/', 'ftp://127.0.0.1/']) {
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
    'when the endpoint isn\'t R2\'s': [{ sts: () => json({ ...CREDENTIALS, endpoint: 'https://evil.example' }) }, /endpoint/],
    'when there are no prefixes': [{ sts: () => json({ ...CREDENTIALS, prefixes: [] }) }, /prefixes/],
    'when a prefix isn\'t a host': [{ sts: () => json({ ...CREDENTIALS, prefixes: ['../x/'] }) }, /prefixes/],
  };
  for (const [name, [options, message]] of Object.entries(failures)) {
    test(`fails ${name}`, async () => {
      const { deps } = fakes({ sts: () => json(CREDENTIALS), ...options });
      await assert.rejects(getCredentials(deps), e => e instanceof ActionError && message.test(e.message));
    });
  }
});

describe('prepareSites', () => {
  test('with one prefix, the artifact is that site, renamed after the host for upload.sh', () => {
    const renamed: [string, string][] = [];
    const directories = prepareSites('/tmp/x/artifact', ['dom.spec.whatwg.org/'], {
      listDirectories: () => assert.fail(), rename: (from, to) => { renamed.push([from, to]); },
    });
    assert.deepEqual(directories, ['/tmp/x/dom.spec.whatwg.org']);
    assert.deepEqual(renamed, [['/tmp/x/artifact', '/tmp/x/dom.spec.whatwg.org']]);
  });

  const prefixes = ['whatwg.org/', 'n.whatwg.org/', 'resources.whatwg.org/'];

  test('with several, the artifact has a directory per site, all of them covered', () => {
    const directories = prepareSites('/tmp/x/artifact', prefixes, {
      listDirectories: () => ['whatwg.org', 'resources.whatwg.org'], rename: () => assert.fail(),
    });
    assert.deepEqual(directories, ['/tmp/x/artifact/resources.whatwg.org', '/tmp/x/artifact/whatwg.org']);
  });

  test('fails for an empty artifact, or one with a site that isn\'t covered', () => {
    assert.throws(() => prepareSites('/tmp/x/artifact', prefixes, { listDirectories: () => [], rename: () => {} }),
                  /no directories/);
    assert.throws(() => prepareSites('/tmp/x/artifact', prefixes, {
      listDirectories: () => ['whatwg.org', 'dom.spec.whatwg.org'], rename: () => {},
    }), /don't cover: dom\.spec\.whatwg\.org/);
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
        environment: 'production',
        repo_property_site: repository === 'whatwg/whatwg.org' ? 'whatwg.org' : `${repository.slice(7)}.spec.whatwg.org`,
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
                  BUCKET: 'whatwg-sites', AUDIENCE, TTL_SECONDS: '900', SITE_TTL_SECONDS: '3600' };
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
    'a repository without a site': ['whatwg/sg', { repo_property_site: undefined }, /no valid "site" custom property/],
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

// A fake R2 behind a fake `aws`. `objects` maps keys to their ETags (an MD5,
// or a multipart ETag). It logs each command and the names of the variables it
// got, answers listings in the format of the real one (or "None"), and
// records what each upload sent (key → MD5 of the content) and what each
// delete deleted.
interface FakeAws { bin: string; log: string; calls(): string[]; uploaded(): Record<string, string>; deleted(): string[] }
function fakeAws(dir: string, objects: Record<string, string> = {},
                 { failListing = false, failDelete = false } = {}): FakeAws {
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'aws.log');
  const uploads = path.join(dir, 'uploads');
  const deletes = path.join(dir, 'deletes');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(dir, 'objects'),
                   Object.entries(objects).map(([key, etag]) => `${key}\t"${etag}"\n`).join(''));
  fs.writeFileSync(path.join(bin, 'aws'), `#!/bin/bash
set -o errexit
echo "$AWS_ACCESS_KEY_ID $*" >> "${log}"
env | cut -d= -f1 | sort > "${path.join(dir, 'aws.env')}"
cp "$AWS_CONFIG_FILE" "${path.join(dir, 'aws.config')}"
case "$1 $2" in
"s3api list-objects-v2")
  ${failListing ? 'echo "An error occurred (AccessDenied)" >&2; exit 255' : ''}
  LINES=$(grep -F -- "$6" "${path.join(dir, 'objects')}" || true)
  echo "\${LINES:-None}"
  ;;
"s3 cp")
  SOURCE=\${*: -2:1}
  DEST=\${*: -1}
  DEST=\${DEST#s3://whatwg-sites/}
  (cd "$SOURCE" && find . -type f | sort | while read -r FILE; do
    printf '%s\\t%s\\t%s\\n' "$DEST\${FILE#./}" "$(md5sum < "$FILE" | cut -c1-32)" "$( [[ -L "$FILE" ]] && echo link || echo file )"
  done) >> "${uploads}"
  ;;
"s3api delete-objects")
  jq -r '.Objects[].Key' "\${6#file://}" >> "${deletes}"
  ${failDelete ? `echo '{"Errors": [{"Key": "x", "Code": "AccessDenied"}]}'` : "echo '{}'"}
  ;;
esac
`, { mode: 0o755 });
  const read = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : [];
  return {
    bin, log,
    calls: () => read(log),
    uploaded: () => Object.fromEntries(read(uploads).map(line => {
      const [key = '', md5 = '', kind = ''] = line.split('\t');
      assert.equal(kind, 'file', `${key} was uploaded as a regular file`);
      return [key, md5];
    })),
    deleted: () => read(deletes).sort(),
  };
}

const md5 = (content: string) => createHash('md5').update(content).digest('hex');

// Writes files (path → content) into a directory.
function writeFiles(directory: string, files: Record<string, string>) {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
    fs.writeFileSync(path.join(directory, file), content);
  }
}

const AWS_ENV = { AWS_ACCESS_KEY_ID: 'AK', AWS_SECRET_ACCESS_KEY: 'SK', AWS_ENDPOINT_URL: 'https://r2' };

function uploadSh(args: string[], aws: FakeAws | undefined, env: Record<string, string> = AWS_ENV) {
  const PATH = aws ? `${aws.bin}:${process.env.PATH}` : process.env.PATH;
  return execFile('bash', [path.join(ROOT, 'upload.sh'), ...args], { env: { PATH, ...env } });
}

describe('upload.sh', () => {
  test('uploads only new and changed files, and deletes what is gone, except commit snapshots and review drafts', async () => {
    const dir = tempDir();
    const site = path.join(dir, 'dom.spec.whatwg.org');
    writeFiles(site, {
      'index.html': 'same',
      'changed.html': 'new content',
      'new.html': 'new',
      'sub dir/file name.css': 'spaces',
      'multipart.pdf': 'big',
      'commit-snapshots/new/index.html': 'new snapshot',
      'commit-snapshots/half/index.html': 'half',
      'commit-snapshots/half/image.png': 'png',
      'commit-snapshots/done/index.html': 'rebuilt, so not quite the same',
      'review-drafts/2026-01.html': 'new draft',
      'review-drafts/2025-07.html': 'old draft',
    });
    const aws = fakeAws(dir, {
      'dom.spec.whatwg.org/index.html': md5('same'),
      'dom.spec.whatwg.org/changed.html': md5('old content'),
      'dom.spec.whatwg.org/gone.html': md5('gone'),
      'dom.spec.whatwg.org/multipart.pdf': `${md5('big')}-2`,
      'dom.spec.whatwg.org/commit-snapshots/half/index.html': md5('half'),
      'dom.spec.whatwg.org/commit-snapshots/done/index.html': md5('done'),
      'dom.spec.whatwg.org/commit-snapshots/old/index.html': md5('old snapshot'),
      'dom.spec.whatwg.org/review-drafts/2025-07.html': md5('old draft, before an edit'),
      'dom.spec.whatwg.org/review-drafts/2024-01.html': md5('older draft'),
    });
    const { stdout } = await uploadSh(['--delete', `${site}/`], aws);
    assert.deepEqual(aws.calls().map(call => call.split(' ').slice(0, 3).join(' ')),
                     ['AK s3api list-objects-v2', 'AK s3 cp', 'AK s3api delete-objects']);
    assert.deepEqual(aws.uploaded(), {
      'dom.spec.whatwg.org/changed.html': md5('new content'),
      'dom.spec.whatwg.org/commit-snapshots/half/image.png': md5('png'),
      'dom.spec.whatwg.org/commit-snapshots/new/index.html': md5('new snapshot'),
      'dom.spec.whatwg.org/multipart.pdf': md5('big'),
      'dom.spec.whatwg.org/new.html': md5('new'),
      'dom.spec.whatwg.org/review-drafts/2026-01.html': md5('new draft'),
      'dom.spec.whatwg.org/sub dir/file name.css': md5('spaces'),
    });
    assert.deepEqual(aws.deleted(), ['dom.spec.whatwg.org/gone.html']);
    assert.match(stdout, /dom\.spec\.whatwg\.org: 7 uploaded, 1 deleted, 4 unchanged or already in R2\n/);
    // Uploaded in one part, so that the ETag is the MD5 next time too.
    assert.match(fs.readFileSync(path.join(dir, 'aws.config'), 'utf8'), /multipart_threshold = 4GB/);
    fs.rmSync(dir, { recursive: true });
  });

  test('uploads nothing when nothing changed, and without --delete deletes nothing', async () => {
    const dir = tempDir();
    const site = path.join(dir, 'n.whatwg.org');
    writeFiles(site, { 'index.html': 'same' });
    const aws = fakeAws(dir, { 'n.whatwg.org/index.html': md5('same'), 'n.whatwg.org/gone.html': md5('gone') });
    const { stdout } = await uploadSh([site], aws);
    assert.deepEqual(aws.calls().map(call => call.split(' ').slice(0, 3).join(' ')), ['AK s3api list-objects-v2']);
    assert.match(stdout, /0 uploaded, 0 deleted, 1 unchanged/);
    fs.rmSync(dir, { recursive: true });
  });

  test('with --dry-run, only lists R2 and says what it would do', async () => {
    const dir = tempDir();
    const site = path.join(dir, 'n.whatwg.org');
    writeFiles(site, { 'index.html': 'new' });
    const aws = fakeAws(dir, { 'n.whatwg.org/index.html': md5('old'), 'n.whatwg.org/gone.html': md5('gone') });
    const { stdout } = await uploadSh(['--delete', '--dry-run', site], aws);
    assert.deepEqual(aws.calls().map(call => call.split(' ').slice(0, 3).join(' ')), ['AK s3api list-objects-v2']);
    assert.match(stdout, /^would upload: n\.whatwg\.org\/index\.html\nwould delete: n\.whatwg\.org\/gone\.html\n/m);
    assert.match(stdout, /1 uploaded, 1 deleted, 0 unchanged or already in R2 \(dry run\)/);
    fs.rmSync(dir, { recursive: true });
  });

  test('lists only the site, not others whose names start the same', async () => {
    const dir = tempDir();
    const site = path.join(dir, 'n.whatwg.org');
    writeFiles(site, { 'index.html': 'same' });
    const aws = fakeAws(dir, { 'n.whatwg.org/index.html': md5('same') });
    await uploadSh(['--delete', site], aws);
    assert.match(aws.calls()[0] ?? '', / --prefix n\.whatwg\.org\/ /);
    fs.rmSync(dir, { recursive: true });
  });

  test('deletes in batches of 1000', async () => {
    const dir = tempDir();
    const site = path.join(dir, 'n.whatwg.org');
    writeFiles(site, { 'index.html': 'same' });
    const objects: Record<string, string> = {};
    for (let i = 0; i < 2500; i++) objects[`n.whatwg.org/old/${i}.html`] = md5('old');
    const aws = fakeAws(dir, objects);
    await uploadSh(['--delete', site], aws);
    assert.equal(aws.calls().filter(call => call.includes(' delete-objects ')).length, 3);
    assert.equal(aws.deleted().length, 2500);
    fs.rmSync(dir, { recursive: true });
  });

  test('uploads a symlink to a file in its own directory as a copy, also in a snapshot', async () => {
    const dir = tempDir();
    const site = path.join(dir, 'lists.whatwg.org');
    writeFiles(site, { '043915.html': 'message', 'commit-snapshots/abc/a.html': 'a' });
    fs.symlinkSync('043915.html', path.join(site, '001642.html'));
    fs.symlinkSync('a.html', path.join(site, 'commit-snapshots', 'abc', 'b.html'));
    const aws = fakeAws(dir, { 'lists.whatwg.org/043915.html': md5('message') });
    await uploadSh(['--delete', site], aws);
    assert.deepEqual(aws.uploaded(), {
      'lists.whatwg.org/001642.html': md5('message'),
      'lists.whatwg.org/commit-snapshots/abc/a.html': md5('a'),
      'lists.whatwg.org/commit-snapshots/abc/b.html': md5('a'),
    });
    fs.rmSync(dir, { recursive: true });
  });

  test('fails, without uploading or deleting anything, when R2 can\'t be listed', async () => {
    const dir = tempDir();
    const site = path.join(dir, 'dom.spec.whatwg.org');
    writeFiles(site, { 'commit-snapshots/abc/index.html': '' });
    const aws = fakeAws(dir, {}, { failListing: true });
    await assert.rejects(uploadSh(['--delete', site], aws), /couldn't list/);
    assert.deepEqual(aws.calls().map(call => call.split(' ')[2]), ['list-objects-v2']);
    fs.rmSync(dir, { recursive: true });
  });

  test('fails when R2 doesn\'t delete everything', async () => {
    const dir = tempDir();
    const site = path.join(dir, 'n.whatwg.org');
    writeFiles(site, { 'index.html': '' });
    const aws = fakeAws(dir, { 'n.whatwg.org/gone.html': md5('gone') }, { failDelete: true });
    await assert.rejects(uploadSh(['--delete', site], aws), /couldn't delete from s3:\/\/whatwg-sites\/n\.whatwg\.org\/: .*AccessDenied/);
    fs.rmSync(dir, { recursive: true });
  });

  const refused: Record<string, [(dir: string) => string[], RegExp]> = {
    'no directories': [() => ['--delete'], /Usage/],
    'an unknown option': [dir => ['--force', dir], /Usage/],
    'the root directory (which would be an empty host)': [() => ['--delete', '/'], /isn't named after a whatwg.org host/],
    'a directory not named after a whatwg.org host': [dir => [dir], /isn't named after a whatwg.org host/],
    'a directory that doesn\'t exist': [dir => [path.join(dir, 'nope.whatwg.org')], /isn't a directory/],
    ...Object.fromEntries(Object.entries({
      'outside the site': '/proc/self/environ',
      'up a directory': '../index.html',
      'down a directory': 'sub/index.html',
      'to a directory': 'sub',
      'to a symlink': 'ok',
      'to nothing': 'nope',
    }).map(([name, target]) => [`a site with a symlink ${name}`, [(dir: string) => {
      const site = path.join(dir, 'n.whatwg.org');
      writeFiles(site, { 'index.html': '', 'sub/index.html': '' });
      fs.symlinkSync('index.html', path.join(site, 'ok'));
      fs.symlinkSync(target, path.join(site, 'x'));
      return [site];
    }, /x isn't a symlink to a file in the same directory/] as [(dir: string) => string[], RegExp]])),
    ...Object.fromEntries(Object.entries({ newline: 'a\nb', tab: 'a\tb', backslash: 'a\\b' }).map(([name, file]) =>
      [`a file with a ${name} in its name`, [(dir: string) => {
        writeFiles(path.join(dir, 'n.whatwg.org'), { [file]: '' });
        return [path.join(dir, 'n.whatwg.org')];
      }, /has a newline, tab or backslash in its name/] as [(dir: string) => string[], RegExp]])),
    'an empty site with --delete': [dir => {
      fs.mkdirSync(path.join(dir, 'n.whatwg.org', 'empty'), { recursive: true });
      return ['--delete', path.join(dir, 'n.whatwg.org')];
    }, /no files/],
  };
  for (const [name, [args, message]] of Object.entries(refused)) {
    test(`refuses ${name}, before uploading anything`, async () => {
      const dir = tempDir();
      const aws = fakeAws(dir);
      await assert.rejects(uploadSh(args(dir), aws), message);
      assert.deepEqual(aws.calls(), [], 'aws wasn\'t run');
      fs.rmSync(dir, { recursive: true });
    });
  }

  test('refuses to run without credentials', async () => {
    await assert.rejects(uploadSh(['n.whatwg.org'], undefined, {}), /AWS_ACCESS_KEY_ID isn't set/);
  });
});

describe('action.yml', () => {
  test('downloads the artifact and runs action/index.ts, which only imports Node built-ins and its own files', () => {
    const yml = fs.readFileSync(path.join(ROOT, 'action.yml'), 'utf8');
    assert.match(yml, /^ {2}using: composite$/m);
    assert.match(yml, /uses: actions\/download-artifact@[0-9a-f]{40} #.*\n {4}if: inputs\.path == ''\n/);
    assert.match(yml, /ARTIFACT: \$\{\{ inputs\.path \|\| format\('\{0\}\/whatwg-deploy\/artifact', runner\.temp\) \}\}/);
    assert.match(yml, /run: node "\$GITHUB_ACTION_PATH\/action\/index\.ts"/);
    for (const dir of ['action']) {
      for (const file of fs.readdirSync(path.join(ROOT, dir))) {
        const source = fs.readFileSync(path.join(ROOT, dir, file), 'utf8');
        for (const [, specifier = ''] of source.matchAll(/^import (?!type ).* from '([^']+)';$/gm)) {
          assert.ok(specifier.startsWith('node:') || specifier.startsWith('./'), `${dir}/${file} imports ${specifier}`);
        }
      }
    }
  });

  test('action/index.ts, run by Node as it is, deploys a standard\'s artifact with upload.sh, without $GITHUB_ENV', async () => {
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
      const aws = fakeAws(dir);
      const { stdout } = await execFile(process.execPath, [path.join(ROOT, 'action/index.ts')], {
        env: {
          PATH: `${aws.bin}:${process.env.PATH}`,
          GITHUB_REPOSITORY: 'whatwg/dom',
          ARTIFACT: artifact,
          ACTIONS_ID_TOKEN_REQUEST_URL: `http://127.0.0.1:${port}/token?api-version=2.0`,
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token',
          STS_URL: `http://127.0.0.1:${port}/sts`,
        },
      });
      assert.match(stdout, /::add-mask::oidc-token\n::add-mask::SK\n::add-mask::ST\n/);
      assert.deepEqual(requests, [`GET /token?api-version=2.0&audience=${encodeURIComponent(AUDIENCE)}`, 'POST /sts']);
      assert.deepEqual(aws.uploaded(), { 'dom.spec.whatwg.org/index.html': md5('') });
      // upload.sh and aws get the credentials, but not the OIDC request token.
      const env = fs.readFileSync(path.join(dir, 'aws.env'), 'utf8').split('\n');
      assert.ok(env.includes('AWS_SESSION_TOKEN'));
      assert.ok(!env.some(name => name.startsWith('ACTIONS_')), env.join(' '));
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true });
    }
  });
});
