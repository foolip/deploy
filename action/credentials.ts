// The client side of sts: exchanges the job's OIDC token for R2 credentials.
// Everything it touches is passed in, so the tests can run it against the
// Worker itself.
//
// Only Node's built-in modules may be used in action/: the action runs from
// the repository as checked out, without node_modules. tsc compiles it into
// ../dist/, which is committed (npm run build:action).

import type { CredentialsResponse, ErrorResponse } from './protocol.d.ts';

// Moves to https://sts.whatwg.org/ once the whatwg.org zone is on Cloudflare.
export const DEFAULT_URL = 'https://sts.whatwg.workers.dev/';
// The tokens are for the Worker at that address and no other, so that they
// can't be used anywhere else, including at an old address after a move.
// Must match AUDIENCE in wrangler.jsonc.
export const AUDIENCE = new URL(DEFAULT_URL).origin;
const FIELDS = ['accessKeyId', 'secretAccessKey', 'sessionToken', 'endpoint'] as const;
const TIMEOUT_MS = 30_000;

export class ActionError extends Error {}

export interface CredentialsDeps {
  // ACTIONS_ID_TOKEN_REQUEST_URL and _TOKEN, set by GitHub with id-token:
  // write.
  env: Readonly<Record<string, string | undefined>>;
  fetch: typeof fetch;
  // Hides a value in the job's log.
  mask: (value: string) => void;
  // The sts Worker.
  url: string;
}

export interface Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  endpoint: string;
  prefixes: string[];
  expiresInSeconds: number;
}

// The OIDC token only goes to the sts Worker, or to the local machine (for
// tests): nothing else can be made to receive it.
export function checkUrl(url: string): void {
  const { protocol, hostname } = new URL(url);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(hostname) && ['http:', 'https:'].includes(protocol);
  if (url !== DEFAULT_URL && !local) throw new ActionError(`${url} isn't the sts Worker`);
}

// Each request fails on a redirect, and after TIMEOUT_MS.
function options() {
  return { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) } as const;
}

const ENDPOINT = /^https:\/\/[0-9a-f]{32}\.r2\.cloudflarestorage\.com$/;

// Throws ActionError for anything that goes wrong.
export async function getCredentials({ env, fetch, mask, url }: CredentialsDeps): Promise<Credentials> {
  checkUrl(url);
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    throw new ActionError('No OIDC token available: the job needs `permissions: id-token: write`');
  }
  const tokenUrl = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  tokenUrl.searchParams.set('audience', AUDIENCE);
  const tokenResponse = await fetch(tokenUrl, {
    ...options(),
    headers: { authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
  }).catch(e => { throw new ActionError(`Couldn't get an OIDC token from GitHub Actions: ${e}`); });
  const token = (await tokenResponse.json().catch(() => null) as { value?: unknown } | null)?.value;
  if (!tokenResponse.ok || typeof token !== 'string' || !/^[\w.-]+$/.test(token)) {
    throw new ActionError(`Couldn't get an OIDC token from GitHub Actions (HTTP ${tokenResponse.status})`);
  }
  mask(token);

  const response = await fetch(url, {
    ...options(),
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  }).catch(e => { throw new ActionError(`Couldn't reach ${url}: ${e}`); });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {}
  if (!response.ok) {
    throw new ActionError(`${url} refused (HTTP ${response.status}): ${(body as Partial<ErrorResponse> | null)?.error ?? text}`);
  }
  const result = (body ?? {}) as Partial<Record<keyof CredentialsResponse, unknown>>;
  for (const field of FIELDS) {
    const value = result[field];
    // No line breaks, as the values are masked line by line in the log.
    if (typeof value !== 'string' || value === '' || /[\r\n]/.test(value)) {
      throw new ActionError(`The response from ${url} has no valid ${field}`);
    }
  }
  if (!ENDPOINT.test(result.endpoint as string)) {
    throw new ActionError(`The response from ${url} has an endpoint that isn't R2's: ${result.endpoint}`);
  }
  if (!Array.isArray(result.prefixes) || result.prefixes.length === 0 ||
      !result.prefixes.every(p => typeof p === 'string' && /^[a-z0-9.-]+\/$/.test(p)) ||
      typeof result.expiresInSeconds !== 'number') {
    throw new ActionError(`The response from ${url} has no valid prefixes or expiresInSeconds`);
  }
  const credentials = result as CredentialsResponse;
  mask(credentials.secretAccessKey);
  mask(credentials.sessionToken);
  return {
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
    sessionToken: credentials.sessionToken,
    endpoint: credentials.endpoint,
    prefixes: credentials.prefixes,
    expiresInSeconds: credentials.expiresInSeconds,
  };
}
