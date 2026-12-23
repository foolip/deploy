// The client side of sts: exchanges the job's OIDC token for R2 credentials.
// Everything it touches is passed in, so the tests can run it against the
// Worker itself.
//
// Only Node's built-in modules may be used in action/: the action runs from
// the repository as checked out, without node_modules. tsc compiles it into
// ../dist/, which is committed (npm run build:action).

import type { CredentialsRequest, CredentialsResponse, ErrorResponse } from './protocol.d.ts';

export const AUDIENCE = 'whatwg-sites'; // Must match AUDIENCE in wrangler.jsonc.
// Moves to https://sts.whatwg.org/ once the whatwg.org zone is on Cloudflare.
export const DEFAULT_URL = 'https://sts.whatwg.workers.dev/';
const FIELDS = ['accessKeyId', 'secretAccessKey', 'sessionToken', 'endpoint'] as const;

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

// `hosts` is only for whatwg/whatwg.org: a standard always gets its own host.
// Throws ActionError for anything that goes wrong.
export async function getCredentials({ env, fetch, mask, url }: CredentialsDeps,
                                     hosts?: string[]): Promise<Credentials> {
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    throw new ActionError('No OIDC token available: the job needs `permissions: id-token: write`');
  }
  const tokenUrl = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  tokenUrl.searchParams.set('audience', AUDIENCE);
  const tokenResponse = await fetch(tokenUrl, {
    headers: { authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
  });
  const token = (await tokenResponse.json().catch(() => null) as { value?: unknown } | null)?.value;
  if (!tokenResponse.ok || typeof token !== 'string' || token === '') {
    throw new ActionError(`Couldn't get an OIDC token from GitHub Actions (HTTP ${tokenResponse.status})`);
  }
  mask(token);

  const request: CredentialsRequest | null = hosts === undefined ? null : { hosts };
  const response = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: request === null ? '' : JSON.stringify(request),
  });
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
    if (typeof result[field] !== 'string' || result[field] === '') {
      throw new ActionError(`The response from ${url} has no valid ${field}`);
    }
  }
  const credentials = result as CredentialsResponse;
  mask(credentials.secretAccessKey);
  mask(credentials.sessionToken);
  return {
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
    sessionToken: credentials.sessionToken,
    endpoint: credentials.endpoint,
    prefixes: Array.isArray(credentials.prefixes) ? credentials.prefixes : [],
    expiresInSeconds: credentials.expiresInSeconds,
  };
}
