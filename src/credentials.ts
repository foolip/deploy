// Exchanges a GitHub Actions OIDC token for short-lived R2 credentials that
// can only write the sites the job's repository deploys. See ../README.md.
//
// Which sites those are comes from the repository's "site" custom property,
// which only organization owners can set, and which GitHub puts in the token
// as repo_property_site. Its value is either one standard's host, like
// "fullscreen.spec.whatwg.org", or "whatwg.org", which stands for the hosts in
// SITE_HOSTS. The repository's name doesn't matter, so renaming a repository
// can't change what it may write.
//
// Every GitHub repository's jobs get tokens signed by the same issuer, so the
// claim checks below are all that keeps anyone else out. They are exact
// comparisons against fixed values, and anything unexpected is refused.

import { jwtVerify } from 'jose';
import type { JWTPayload, JWTVerifyGetKey } from 'jose';
import type { CredentialsResponse, ErrorResponse } from '../action/protocol.d.ts';

export const ISSUER = 'https://token.actions.githubusercontent.com';
const OWNER = 'whatwg';
// The organization's ID doesn't change if an account with the name "whatwg"
// is ever created again.
const OWNER_ID = '2226336';
const BRANCH = 'refs/heads/main';
const WORKFLOW = '.github/workflows/build.yml';
// The job must use this GitHub environment, whose rules (main only, required
// reviewers) GitHub enforces before the job runs. The other checks don't rely
// on how the environment is configured.
const ENVIRONMENT = 'production';
const SITE_CLAIM = 'repo_property_site';
// The "site" value of whatwg/whatwg.org, which deploys several hosts: an
// explicit list, so that it can't take over any other *.whatwg.org host, now
// or later. Adding one is a change here.
const SITE_VALUE = 'whatwg.org';
export const SITE_HOSTS: readonly string[] = [
  'whatwg.org', 'forums.whatwg.org', 'idea.whatwg.org', 'images.whatwg.org', 'lists.whatwg.org',
  'n.whatwg.org', 'resources.whatwg.org', 'spec.whatwg.org',
];
// Any other "site" value must be a standard's host.
const STANDARD_HOST = /^[a-z0-9]+(-[a-z0-9]+)*\.spec\.whatwg\.org$/;
// The events that deploy: a push to main (re-running its run keeps the event),
// and for whatwg.org also repository_dispatch, which whatwg/sg sends it when it
// changes. Not workflow_dispatch, and never pull_request_target, whose runs
// have ref main too but are triggered by pull requests.
const EVENTS: readonly unknown[] = ['push'];
const SITE_EVENTS: readonly unknown[] = [...EVENTS, 'repository_dispatch'];
const PERMISSION = 'object-read-write';
// Standards upload in minutes; whatwg.org syncs ~88k files.
const MAX_TTL_SECONDS = 12 * 3600;
const API_TIMEOUT_MS = 10_000;

// The Worker's variables and secrets (see ../wrangler.jsonc). Each is checked
// before use.
export interface Env {
  ACCOUNT_ID?: string;
  API_TOKEN?: string;
  PARENT_ACCESS_KEY_ID?: string;
  BUCKET?: string;
  AUDIENCE?: string;
  // How long credentials last, in seconds: for a standard, and for whatwg.org.
  TTL_SECONDS?: string;
  SITE_TTL_SECONDS?: string;
}

export interface Deps {
  jwks: JWTVerifyGetKey;
  fetch: typeof fetch;
  log: (entry: Record<string, unknown>) => void;
}

// The claims are whatever a valid token carries, so each is compared, never
// trusted to have a type.
export type Claims = JWTPayload & Record<string, unknown>;

class Refused extends Error {}

// Returns the key prefixes the token's job may write, or throws Refused.
export function prefixesFor(claims: Claims): string[] {
  if (claims.repository_owner !== OWNER || claims.repository_owner_id !== OWNER_ID ||
      typeof claims.repository !== 'string' || !claims.repository.startsWith(`${OWNER}/`)) {
    throw new Refused(`${claims.repository} isn't a ${OWNER} repository`);
  }
  const site = claims[SITE_CLAIM];
  if (site !== SITE_VALUE && !(typeof site === 'string' && STANDARD_HOST.test(site))) {
    throw new Refused(`${claims.repository} has no valid "site" custom property (${site ?? 'none'})`);
  }
  if (claims.ref !== BRANCH || claims.ref_type !== 'branch') {
    throw new Refused(`only ${BRANCH} deploys, not ${claims.ref}`);
  }
  if (!(site === SITE_VALUE ? SITE_EVENTS : EVENTS).includes(claims.event_name)) {
    throw new Refused(`${claims.event_name} events don't deploy ${site}`);
  }
  if (claims.workflow_ref !== `${claims.repository}/${WORKFLOW}@${BRANCH}`) {
    throw new Refused(`only ${WORKFLOW} deploys, not ${claims.workflow_ref}`);
  }
  // A job in a reusable workflow, which might be from elsewhere, has its own
  // job_workflow_ref.
  if (claims.job_workflow_ref !== undefined && claims.job_workflow_ref !== claims.workflow_ref) {
    throw new Refused(`only jobs in ${WORKFLOW} itself deploy, not in ${claims.job_workflow_ref}`);
  }
  if (claims.environment !== ENVIRONMENT) {
    throw new Refused(`only the ${ENVIRONMENT} environment deploys, not ${claims.environment ?? 'none'}`);
  }
  if (claims.runner_environment !== 'github-hosted') {
    throw new Refused('only GitHub-hosted runners deploy');
  }
  return site === SITE_VALUE ? SITE_HOSTS.map(host => `${host}/`) : [`${site}/`];
}

function ttl(value: string): number | null {
  const seconds = Number(value);
  return Number.isInteger(seconds) && seconds >= 60 && seconds <= MAX_TTL_SECONDS ? seconds : null;
}

// Whether the request has a body, without reading more than its first chunk.
async function hasBody(request: Request): Promise<boolean> {
  if (request.body === null) return false;
  const reader = request.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return false;
      if (value.byteLength > 0) return true;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

function json(status: number, body: CredentialsResponse | ErrorResponse): Response {
  return new Response(JSON.stringify(body, null, 2) + '\n', {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

function errorCode(e: unknown): string {
  return (e as { code?: string })?.code ?? (e instanceof Error ? e.message : String(e));
}

export async function handle(request: Request, env: Env, deps: Deps): Promise<Response> {
  if (request.method !== 'POST') {
    return json(405, { error: 'POST a GitHub Actions OIDC token as Authorization: Bearer <token>' });
  }
  const { ACCOUNT_ID, API_TOKEN, PARENT_ACCESS_KEY_ID, BUCKET, AUDIENCE, TTL_SECONDS, SITE_TTL_SECONDS } = env;
  const config = { ACCOUNT_ID, API_TOKEN, PARENT_ACCESS_KEY_ID, BUCKET, AUDIENCE, TTL_SECONDS, SITE_TTL_SECONDS };
  const bad = Object.entries(config).filter(([, value]) => !value).map(([key]) => key);
  if (ACCOUNT_ID && !/^[0-9a-f]{32}$/.test(ACCOUNT_ID)) bad.push('ACCOUNT_ID');
  if (TTL_SECONDS && ttl(TTL_SECONDS) === null) bad.push('TTL_SECONDS');
  if (SITE_TTL_SECONDS && ttl(SITE_TTL_SECONDS) === null) bad.push('SITE_TTL_SECONDS');
  if (bad.length > 0 || !ACCOUNT_ID || !API_TOKEN || !PARENT_ACCESS_KEY_ID || !BUCKET || !AUDIENCE ||
      !TTL_SECONDS || !SITE_TTL_SECONDS) {
    deps.log({ error: `missing or invalid: ${bad.join(', ')}` });
    return json(500, { error: 'misconfigured' });
  }

  const match = /^Bearer (\S+)$/i.exec(request.headers.get('authorization') ?? '');
  if (!match) return json(401, { error: 'no bearer token' });

  let claims: Claims;
  try {
    ({ payload: claims } = await jwtVerify<Record<string, unknown>>(match[1]!, deps.jwks, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'iat'],
      maxTokenAge: '15m',
      clockTolerance: 30,
    }));
  } catch (e) {
    deps.log({ refused: 'invalid token', reason: errorCode(e) });
    return json(401, { error: `invalid token (${(e as { code?: string })?.code ?? 'unknown'})` });
  }

  // The token is all a request has. Checked only now, so that nobody without
  // a valid token can make the Worker read a body.
  if (await hasBody(request)) {
    return json(400, { error: 'the request has no body, only the token' });
  }

  let prefixes: string[];
  try {
    prefixes = prefixesFor(claims);
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    deps.log({ refused: e.message, repository: claims.repository, run_id: claims.run_id, workflow_ref: claims.workflow_ref,
               environment: claims.environment, site: claims[SITE_CLAIM] });
    return json(403, { error: e.message });
  }

  const ttlSeconds = ttl(claims[SITE_CLAIM] === SITE_VALUE ? SITE_TTL_SECONDS : TTL_SECONDS)!;
  type ApiResult = {
    success?: boolean;
    errors?: unknown;
    result?: { accessKeyId?: unknown; secretAccessKey?: unknown; sessionToken?: unknown };
  };
  let response: Response;
  let result: ApiResult | null;
  try {
    response = await deps.fetch(
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/r2/temp-access-credentials`, {
        method: 'POST',
        headers: { authorization: `Bearer ${API_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          bucket: BUCKET,
          parentAccessKeyId: PARENT_ACCESS_KEY_ID,
          permission: PERMISSION,
          prefixes,
          ttlSeconds,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
    result = await response.json().catch(() => null) as ApiResult | null;
  } catch (e) {
    deps.log({ error: 'temp-access-credentials failed', reason: errorCode(e) });
    return json(502, { error: 'couldn\'t create credentials' });
  }
  const { accessKeyId, secretAccessKey, sessionToken } = result?.result ?? {};
  if (!response.ok || !result?.success || typeof accessKeyId !== 'string' || !accessKeyId ||
      typeof secretAccessKey !== 'string' || !secretAccessKey || typeof sessionToken !== 'string' || !sessionToken) {
    deps.log({ error: 'temp-access-credentials failed', status: response.status, errors: result?.errors });
    return json(502, { error: 'couldn\'t create credentials' });
  }

  deps.log({
    issued: prefixes, repository: claims.repository, run_id: claims.run_id,
    run_attempt: claims.run_attempt, sha: claims.sha, event: claims.event_name, actor: claims.actor,
    environment: claims.environment,
  });
  return json(200, {
    endpoint: `https://${ACCOUNT_ID}.r2.cloudflarestorage.com`,
    bucket: BUCKET,
    prefixes,
    expiresInSeconds: ttlSeconds,
    accessKeyId,
    secretAccessKey,
    sessionToken,
  });
}
