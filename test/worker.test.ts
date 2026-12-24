import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT, generateKeyPair, exportJWK, createLocalJWKSet } from 'jose';
import type { CryptoKey, JWTVerifyGetKey } from 'jose';
import { handle, prefixesFor, ISSUER, SITE_HOSTS } from '../src/credentials.ts';
import type { Claims, Deps } from '../src/credentials.ts';

const ENV = {
  ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
  API_TOKEN: 'api-token',
  PARENT_ACCESS_KEY_ID: 'parent',
  BUCKET: 'whatwg-sites',
  AUDIENCE: 'https://sts.whatwg.workers.dev',
  TTL_SECONDS: '900',
  SITE_TTL_SECONDS: '3600',
};

// Claims as GitHub sets them for a push to main in whatwg/fullscreen.
function claims(overrides: Record<string, unknown> = {}): Claims {
  const repository = overrides.repository ?? 'whatwg/fullscreen';
  return {
    repository,
    repository_owner: 'whatwg',
    repository_owner_id: '2226336',
    repository_id: '12345',
    ref: 'refs/heads/main',
    ref_type: 'branch',
    event_name: 'push',
    workflow_ref: `${repository}/.github/workflows/build.yml@refs/heads/main`,
    environment: 'production',
    repo_property_site: 'fullscreen.spec.whatwg.org',
    runner_environment: 'github-hosted',
    run_id: '1',
    run_attempt: '1',
    sha: 'abc',
    actor: 'foolip',
    ...overrides,
  };
}

let key: CryptoKeyPair, otherKey: CryptoKeyPair, jwks: JWTVerifyGetKey;
type CryptoKeyPair = { privateKey: CryptoKey; publicKey: CryptoKey };
before(async () => {
  key = await generateKeyPair('RS256');
  otherKey = await generateKeyPair('RS256');
  jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(key.publicKey)), kid: 'k1', alg: 'RS256' }] });
});

interface SignOptions {
  signingKey?: CryptoKey;
  issuer?: string | null;
  audience?: string | null;
  iat?: number;
  exp?: number;
}

async function sign(payload: Record<string, unknown>, options: SignOptions = {}): Promise<string> {
  const { signingKey = key.privateKey, issuer = ISSUER, audience = 'https://sts.whatwg.workers.dev' } = options;
  const iat = options.iat ?? Math.floor(Date.now() / 1000);
  const exp = options.exp ?? iat + 300;
  const alg = 'RS256';
  let jwt = new SignJWT(payload).setProtectedHeader({ alg, kid: 'k1' }).setIssuedAt(iat).setExpirationTime(exp);
  if (issuer) jwt = jwt.setIssuer(issuer);
  if (audience) jwt = jwt.setAudience(audience);
  return jwt.sign(signingKey);
}

function setup(apiResponse: unknown = { success: true, result: { accessKeyId: 'AK', secretAccessKey: 'SK', sessionToken: 'ST' } },
               apiStatus = 200) {
  const calls: { url: string; init: RequestInit & { headers: Record<string, string> }; body: any }[] = [];
  const logs: Record<string, any>[] = [];
  const deps: Deps = {
    jwks,
    fetch: async (url, init) => {
      calls.push({ url: String(url), init: init as RequestInit & { headers: Record<string, string> },
                   body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify(apiResponse), { status: apiStatus });
    },
    log: entry => logs.push(entry),
  };
  const request = (token: string | null, init: RequestInit = {}) => handle(new Request('https://x/', {
    method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {}, ...init,
  }), ENV, deps);
  return { calls, logs, request };
}

describe('issues credentials', () => {
  test('for a push to main, scoped to the repository\'s prefixes', async () => {
    const { calls, logs, request } = setup();
    const response = await request(await sign(claims()));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), {
      endpoint: 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com',
      bucket: 'whatwg-sites',
      prefixes: ['fullscreen.spec.whatwg.org/'],
      expiresInSeconds: 900,
      accessKeyId: 'AK',
      secretAccessKey: 'SK',
      sessionToken: 'ST',
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, 'https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/r2/temp-access-credentials');
    assert.equal(calls[0]!.init.headers.authorization, 'Bearer api-token');
    assert.deepEqual(calls[0]!.body, {
      bucket: 'whatwg-sites',
      parentAccessKeyId: 'parent',
      permission: 'object-read-write',
      prefixes: ['fullscreen.spec.whatwg.org/'],
      ttlSeconds: 900,
    });
    assert.equal(logs.length, 1);
    assert.deepEqual(logs[0]!.issued, ['fullscreen.spec.whatwg.org/']);
    assert.ok(!JSON.stringify(logs).includes('SK'), 'secrets are not logged');
  });

  test('a new standard only needs its site property', async () => {
    const { calls, request } = setup();
    const token = await sign(claims({ repository: 'whatwg/new-thing', repo_property_site: 'new-thing.spec.whatwg.org' }));
    assert.equal((await request(token)).status, 200);
    assert.deepEqual(calls[0]!.body.prefixes, ['new-thing.spec.whatwg.org/']);
  });

  test('the site property decides, not the repository\'s name (renaming changes nothing)', async () => {
    const { calls, request } = setup();
    const token = await sign(claims({ repository: 'whatwg/renamed' }));
    assert.equal((await request(token)).status, 200);
    assert.deepEqual(calls[0]!.body.prefixes, ['fullscreen.spec.whatwg.org/']);
  });

  test('whatwg.org gets its fixed list of hosts, for longer', async () => {
    const { calls, request } = setup();
    const response = await request(await sign(claims({ repository: 'whatwg/whatwg.org', repo_property_site: 'whatwg.org' })));
    assert.equal(response.status, 200);
    assert.deepEqual(calls[0]!.body.prefixes, ['whatwg.org/', 'forums.whatwg.org/', 'idea.whatwg.org/',
      'images.whatwg.org/', 'lists.whatwg.org/', 'n.whatwg.org/', 'resources.whatwg.org/', 'spec.whatwg.org/']);
    assert.equal(calls[0]!.body.ttlSeconds, 3600);
  });

  test('whatwg.org for repository_dispatch on main', async () => {
    const { request } = setup();
    const token = await sign(claims({ repository: 'whatwg/whatwg.org', repo_property_site: 'whatwg.org',
                                      event_name: 'repository_dispatch' }));
    assert.equal((await request(token)).status, 200);
  });

  test('with job_workflow_ref equal to workflow_ref', async () => {
    const { request } = setup();
    const token = await sign(claims({ job_workflow_ref: 'whatwg/fullscreen/.github/workflows/build.yml@refs/heads/main' }));
    assert.equal((await request(token)).status, 200);
  });
});

describe('refuses', () => {
  const refused = {
    'another owner': { repository: 'evil/fullscreen', repository_owner: 'evil', repository_owner_id: '666' },
    'a renamed or recreated "whatwg" account': { repository_owner_id: '666' },
    'an owner ID as a number': { repository_owner_id: 2226336 },
    'a repository without the site property': { repository: 'whatwg/sg', repo_property_site: undefined },
    'an empty site property': { repo_property_site: '' },
    'a site outside whatwg.org': { repo_property_site: 'evil.example' },
    'a site that only ends like a standard\'s': { repo_property_site: 'fullscreen.spec.whatwg.org.evil.example' },
    'a site two levels below spec.whatwg.org': { repo_property_site: 'a.b.spec.whatwg.org' },
    'a one-level whatwg.org site other than whatwg.org': { repo_property_site: 'participate.whatwg.org' },
    'a site with a path': { repo_property_site: 'fullscreen.spec.whatwg.org/x' },
    'a site with uppercase': { repo_property_site: 'Fullscreen.spec.whatwg.org' },
    'a site as a list': { repo_property_site: ['fullscreen.spec.whatwg.org'] },
    'a site as a boolean': { repo_property_site: true },
    'the old standard property only': { repo_property_site: undefined, repo_property_standard: 'true' },
    'a missing repository': { repository: undefined },
    'another branch': { ref: 'refs/heads/evil' },
    'a branch named like main': { ref: 'refs/heads/main2' },
    'a tag named main': { ref: 'refs/tags/main', ref_type: 'tag' },
    'a pull request': { ref: 'refs/pull/1/merge', event_name: 'pull_request' },
    'pull_request_target (ref is main)': { event_name: 'pull_request_target' },
    'schedule': { event_name: 'schedule' },
    'another workflow file': { workflow_ref: 'whatwg/fullscreen/.github/workflows/evil.yml@refs/heads/main' },
    'a workflow from another branch': { workflow_ref: 'whatwg/fullscreen/.github/workflows/build.yml@refs/heads/evil' },
    'a reusable workflow from another repository': { workflow_ref: 'evil/x/.github/workflows/build.yml@refs/heads/main' },
    'a self-hosted runner': { runner_environment: 'self-hosted' },
    'repository_dispatch for a standard': { event_name: 'repository_dispatch' },
    'workflow_dispatch': { event_name: 'workflow_dispatch' },
    'a job in a reusable workflow from elsewhere': {
      job_workflow_ref: 'evil/x/.github/workflows/deploy.yml@refs/heads/main' },
    'a job in another workflow of the repository': {
      job_workflow_ref: 'whatwg/fullscreen/.github/workflows/other.yml@refs/heads/main' },
    'a job without an environment': { environment: undefined },
    'another environment': { environment: 'staging' },
    'an environment named like production': { environment: 'Production' },
  };
  for (const [name, overrides] of Object.entries(refused)) {
    test(name, async () => {
      const { calls, logs, request } = setup();
      const response = await request(await sign(claims(overrides)));
      assert.equal(response.status, 403);
      assert.equal(calls.length, 0);
      assert.equal(logs.length, 1);
      assert.ok(logs[0]!.refused);
    });
  }

  test('a request with a body', async () => {
    const { calls, request } = setup();
    const token = await sign(claims({ repository: 'whatwg/whatwg.org', repo_property_site: 'whatwg.org' }));
    assert.equal((await request(token, { body: '{"hosts": ["dom.spec.whatwg.org"]}' })).status, 400);
    assert.equal(calls.length, 0);
  });

  test('a body without a valid token is refused before it\'s read', async () => {
    const { calls, request } = setup();
    let pulled = 0;
    const body = new ReadableStream({ pull(controller) { pulled++; controller.enqueue(new Uint8Array(1 << 20)); } });
    const response = await request(null, { body, duplex: 'half' } as RequestInit);
    assert.equal(response.status, 401);
    assert.ok(pulled <= 1, `read ${pulled} chunks`);
    assert.equal(calls.length, 0);
  });

  const invalid: Record<string, SignOptions | (() => SignOptions)> = {
    'a token signed by another key': () => ({ signingKey: otherKey.privateKey }),
    'another issuer': { issuer: 'https://evil.example' },
    'no issuer': { issuer: null },
    'another audience': { audience: 'sts.amazonaws.com' },
    'the audience of another address': { audience: 'https://sts.whatwg.org' },
    'the old fixed audience': { audience: 'whatwg-sites' },
    'no audience': { audience: null },
    'an expired token': { iat: Math.floor(Date.now() / 1000) - 600, exp: Math.floor(Date.now() / 1000) - 300 },
    'an old token': { iat: Math.floor(Date.now() / 1000) - 3600, exp: Math.floor(Date.now() / 1000) + 300 },
  };
  for (const [name, options] of Object.entries(invalid)) {
    test(name, async () => {
      const { calls, request } = setup();
      const response = await request(await sign(claims(), typeof options === 'function' ? options() : options));
      assert.equal(response.status, 401);
      assert.equal(calls.length, 0);
    });
  }

  test('an unsigned token (alg none)', async () => {
    const { calls, request } = setup();
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const token = `${b64({ alg: 'none' })}.${b64({ ...claims(), iss: ISSUER, aud: 'https://sts.whatwg.workers.dev', iat: now, exp: now + 300 })}.`;
    assert.equal((await request(token)).status, 401);
    assert.equal(calls.length, 0);
  });

  test('a token with its claims changed after signing', async () => {
    const { calls, request } = setup();
    const [header, , signature] = (await sign(claims({ repository: 'evil/x', repository_owner: 'evil' }))).split('.');
    const now = Math.floor(Date.now() / 1000);
    const payload = Buffer.from(JSON.stringify({ ...claims(), iss: ISSUER, aud: 'https://sts.whatwg.workers.dev', iat: now, exp: now + 300 })).toString('base64url');
    assert.equal((await request(`${header}.${payload}.${signature}`)).status, 401);
    assert.equal(calls.length, 0);
  });

  test('no token', async () => {
    const { calls, request } = setup();
    assert.equal((await request(null)).status, 401);
    assert.equal(calls.length, 0);
  });

  test('GET', async () => {
    const { calls, request } = setup();
    assert.equal((await request(await sign(claims()), { method: 'GET' })).status, 405);
    assert.equal(calls.length, 0);
  });
});

describe('failures', () => {
  test('the Cloudflare API refusing gives 502, without credentials', async () => {
    const { request } = setup({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }, 403);
    const response = await request(await sign(claims()));
    assert.equal(response.status, 502);
    assert.equal((await response.json()).accessKeyId, undefined);
  });

  test('the Cloudflare API failing to answer gives 502', async () => {
    const deps = { jwks, fetch: async () => { throw new TypeError('network'); }, log: () => {} };
    const response = await handle(new Request('https://x/', {
      method: 'POST', headers: { authorization: `Bearer ${await sign(claims())}` } }), ENV, deps);
    assert.equal(response.status, 502);
  });

  const misconfigured: Record<string, Partial<typeof ENV>> = {
    'a missing secret': { API_TOKEN: '' },
    'an account ID that isn\'t one': { ACCOUNT_ID: 'evil.example/x' },
    'a TTL that isn\'t a number': { TTL_SECONDS: 'forever' },
    'a TTL too short': { TTL_SECONDS: '10' },
    'a TTL too long': { SITE_TTL_SECONDS: String(7 * 24 * 3600) },
    'a fractional TTL': { TTL_SECONDS: '900.5' },
  };
  for (const [name, overrides] of Object.entries(misconfigured)) {
    test(`${name} gives 500, without calling the API`, async () => {
      const response = await handle(new Request('https://x/', { method: 'POST' }), { ...ENV, ...overrides },
        { jwks, fetch: async () => assert.fail(), log: () => {} });
      assert.equal(response.status, 500);
    });
  }
});

describe('prefixesFor', () => {
  test('only gives prefixes ending in a hostname and /', () => {
    for (const site of ['dom.spec.whatwg.org', 'whatwg.org']) {
      for (const p of prefixesFor(claims({ repo_property_site: site }))) assert.match(p, /^([a-z0-9-]+\.)+[a-z]+\/$/);
    }
  });

  test('never gives whatwg.org a standard\'s host', () => {
    assert.ok(!SITE_HOSTS.some(host => host.endsWith('.spec.whatwg.org')));
  });
});
