import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SignJWT, generateKeyPair, exportJWK, createLocalJWKSet } from 'jose';
import { getCredentials, expandHosts, ActionError, AUDIENCE, DEFAULT_URL } from '../action/credentials.js';
import { handle, standardHosts, ISSUER } from '../src/credentials.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN_URL = 'https://pipelines.example/idtoken?api-version=2.0';
const GITHUB_ENV = { ACTIONS_ID_TOKEN_REQUEST_URL: TOKEN_URL, ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token' };
const WHATWG_ORG_DIRECTORIES = ['.github', 'whatwg.org', 'forums.whatwg.org', 'n.whatwg.org', 'resources.whatwg.org',
                                'node_modules'];

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

// Runs getCredentials with the given environment, answering the OIDC token
// request with `token` and the sts request with `sts(request)`.
async function run({ env = {}, token = 'oidc-token', sts, directories = [] } = {}) {
  const requests = [];
  const masked = [];
  const result = await getCredentials({
    env: { ...GITHUB_ENV, ...env },
    fetch: async (url, init = {}) => {
      const request = new Request(url, init);
      requests.push(request.clone());
      if (request.url.startsWith('https://pipelines.example/')) {
        return typeof token === 'function' ? token(request) : json({ value: token });
      }
      return sts(request);
    },
    directories: () => directories,
    mask: value => masked.push(value),
  });
  return { result, requests, masked };
}

const CREDENTIALS = {
  endpoint: 'https://acct.r2.cloudflarestorage.com', bucket: 'whatwg-sites', prefixes: ['dom.spec.whatwg.org/'],
  expiresInSeconds: 3600, accessKeyId: 'AK', secretAccessKey: 'SK', sessionToken: 'ST',
};

describe('getCredentials', () => {
  test('asks GitHub for a token for the whatwg-sites audience, and sts for credentials', async () => {
    const { result, requests, masked } = await run({ sts: () => json(CREDENTIALS) });
    const [tokenRequest, stsRequest] = requests;
    assert.equal(new URL(tokenRequest.url).searchParams.get('audience'), AUDIENCE);
    assert.equal(new URL(tokenRequest.url).searchParams.get('api-version'), '2.0');
    assert.equal(tokenRequest.headers.get('authorization'), 'Bearer request-token');
    assert.equal(stsRequest.url, DEFAULT_URL);
    assert.equal(stsRequest.method, 'POST');
    assert.equal(stsRequest.headers.get('authorization'), 'Bearer oidc-token');
    assert.equal(await stsRequest.text(), '');
    assert.deepEqual(result.variables, {
      AWS_ACCESS_KEY_ID: 'AK', AWS_SECRET_ACCESS_KEY: 'SK', AWS_SESSION_TOKEN: 'ST',
      AWS_ENDPOINT_URL: 'https://acct.r2.cloudflarestorage.com',
    });
    assert.deepEqual(masked, ['oidc-token', 'SK', 'ST']);
  });

  test('sends the hosts input, expanded against the workspace\'s directories', async () => {
    const { requests } = await run({
      env: { INPUT_HOSTS: ' whatwg.org  *.whatwg.org ' }, directories: WHATWG_ORG_DIRECTORIES,
      sts: () => json(CREDENTIALS),
    });
    assert.deepEqual(JSON.parse(await requests[1].text()),
                     { hosts: ['whatwg.org', 'forums.whatwg.org', 'n.whatwg.org', 'resources.whatwg.org'] });
  });

  test('uses the url input', async () => {
    const { requests } = await run({ env: { INPUT_URL: 'https://sts.example/' }, sts: () => json(CREDENTIALS) });
    assert.equal(requests[1].url, 'https://sts.example/');
  });

  const failures = {
    'without id-token permission': [{ env: { ACTIONS_ID_TOKEN_REQUEST_URL: '' } }, /id-token: write/],
    'when GitHub gives no token': [{ token: () => json({}, 500) }, /OIDC token/],
    'when GitHub\'s answer isn\'t JSON': [{ token: () => new Response('<html>') }, /OIDC token/],
    'when sts refuses, with its reason': [{ sts: () => json({ error: 'only refs/heads/main deploys' }, 403) },
                                          /HTTP 403.*only refs\/heads\/main deploys/],
    'when sts fails without JSON': [{ sts: () => new Response('Bad Gateway', { status: 502 }) }, /HTTP 502.*Bad Gateway/],
    'when a field is missing': [{ sts: () => json({ ...CREDENTIALS, sessionToken: undefined }) }, /sessionToken/],
    'when a field could inject a line into $GITHUB_ENV': [
      { sts: () => json({ ...CREDENTIALS, accessKeyId: 'AK\nBASH_ENV=/tmp/evil' }) }, /accessKeyId/],
    'when the hosts input matches nothing': [{ env: { INPUT_HOSTS: '*.nope' }, sts: () => assert.fail() }, /matches nothing/],
  };
  for (const [name, [options, message]] of Object.entries(failures)) {
    test(`fails ${name}`, async () => {
      await assert.rejects(run({ sts: () => json(CREDENTIALS), ...options }),
                           e => e instanceof ActionError && message.test(e.message));
    });
  }
});

describe('expandHosts', () => {
  test('keeps plain words and expands * against directory names, sorted, without duplicates', () => {
    assert.deepEqual(expandHosts('whatwg.org *.whatwg.org whatwg.org', WHATWG_ORG_DIRECTORIES),
                     ['whatwg.org', 'forums.whatwg.org', 'n.whatwg.org', 'resources.whatwg.org']);
  });

  test('treats other characters literally', () => {
    assert.deepEqual(expandHosts('*.whatwg.org', ['nXwhatwgXorg', 'n.whatwg.org']), ['n.whatwg.org']);
    assert.deepEqual(expandHosts('(*)', ['(a)', 'a']), ['(a)']);
  });

  test('throws when nothing is left', () => {
    assert.throws(() => expandHosts('*.whatwg.org', ['other']), ActionError);
    assert.throws(() => expandHosts('   ', []), ActionError);
  });
});

describe('with the Worker', () => {
  // The action against the Worker's own handler, with tokens signed by a
  // local key in place of GitHub's, and a fake Cloudflare API.
  let key, jwks;
  before(async () => {
    key = await generateKeyPair('RS256');
    jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(key.publicKey)), kid: 'k1', alg: 'RS256' }] });
  });

  // What GitHub would put in the token, for the audience that was asked for.
  function githubToken(repository, overrides = {}) {
    return async request => {
      const now = Math.floor(Date.now() / 1000);
      const value = await new SignJWT({
        repository, repository_owner: 'whatwg', repository_owner_id: '2226336', ref: 'refs/heads/main',
        ref_type: 'branch', event_name: 'push', workflow_ref: `${repository}/.github/workflows/build.yml@refs/heads/main`,
        runner_environment: 'github-hosted', run_id: '1', ...overrides,
      }).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(ISSUER)
        .setAudience(new URL(request.url).searchParams.get('audience')).setIssuedAt(now).setExpirationTime(now + 300)
        .sign(key.privateKey);
      return json({ value });
    };
  }

  function worker() {
    const issued = [];
    const env = { ACCOUNT_ID: 'acct', API_TOKEN: 'api', PARENT_ACCESS_KEY_ID: 'parent', BUCKET: 'whatwg-sites',
                  AUDIENCE: 'whatwg-sites', TTL_SECONDS: '3600' };
    const deps = {
      jwks,
      standards: standardHosts({ workstreams: [{ standards: [{ href: 'https://dom.spec.whatwg.org/' }] }] }),
      fetch: async (url, init) => {
        issued.push(JSON.parse(init.body).prefixes);
        return json({ success: true, result: { accessKeyId: 'AK', secretAccessKey: 'SK', sessionToken: 'ST' } });
      },
      log: () => {},
    };
    return { issued, sts: request => handle(request, env, deps) };
  }

  test('a standard gets credentials for its host', async () => {
    const { issued, sts } = worker();
    const { result } = await run({ token: githubToken('whatwg/dom'), sts });
    assert.deepEqual(result.prefixes, ['dom.spec.whatwg.org/']);
    assert.equal(result.variables.AWS_ENDPOINT_URL, 'https://acct.r2.cloudflarestorage.com');
    assert.deepEqual(issued, [['dom.spec.whatwg.org/']]);
  });

  test('whatwg.org gets credentials for the hosts from its hosts input', async () => {
    const { issued, sts } = worker();
    const { result } = await run({
      token: githubToken('whatwg/whatwg.org'), sts,
      env: { INPUT_HOSTS: 'whatwg.org *.whatwg.org' }, directories: WHATWG_ORG_DIRECTORIES,
    });
    const expected = ['whatwg.org/', 'forums.whatwg.org/', 'n.whatwg.org/', 'resources.whatwg.org/'];
    assert.deepEqual(result.prefixes, expected);
    assert.deepEqual(issued, [expected]);
  });

  test('another branch fails with the Worker\'s reason', async () => {
    const { issued, sts } = worker();
    await assert.rejects(run({ token: githubToken('whatwg/dom', { ref: 'refs/heads/x' }), sts }),
                         /HTTP 403.*only refs\/heads\/main deploys/);
    assert.deepEqual(issued, []);
  });

  test('a token for another audience fails', async () => {
    const { sts } = worker();
    const token = githubToken('whatwg/dom');
    const otherAudience = request => {
      const url = new URL(request.url);
      url.searchParams.set('audience', 'sts.amazonaws.com');
      return token(new Request(url));
    };
    await assert.rejects(run({ token: otherAudience, sts }), /HTTP 401/);
  });
});

describe('action.yml', () => {
  test('runs action/index.js, which only imports Node built-ins and its own files', () => {
    const yml = fs.readFileSync(path.join(ROOT, 'action.yml'), 'utf8');
    assert.match(yml, /^ {2}using: node24$/m);
    assert.match(yml, /^ {2}main: action\/index\.js$/m);
    for (const file of fs.readdirSync(path.join(ROOT, 'action'))) {
      const source = fs.readFileSync(path.join(ROOT, 'action', file), 'utf8');
      for (const [, specifier] of source.matchAll(/^import .* from '([^']+)';$/gm)) {
        assert.ok(specifier.startsWith('node:') || specifier.startsWith('./'), `${file} imports ${specifier}`);
      }
    }
  });
});
