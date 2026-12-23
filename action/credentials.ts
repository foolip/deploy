// The client side of sts, run by action.yml in a GitHub Actions job: exchanges
// the job's OIDC token for R2 credentials. Everything it touches is passed in,
// so the tests can run it against the Worker itself.
//
// Only Node's built-in modules may be used here: the action runs from the
// repository as checked out, without node_modules. tsc compiles action/ into
// ../dist/, which is committed (npm run build:action).

import type { CredentialsRequest, CredentialsResponse, ErrorResponse } from './protocol.ts';

export const AUDIENCE = 'whatwg-sites'; // Must match AUDIENCE in wrangler.jsonc.
// Moves to https://sts.whatwg.org/ once the whatwg.org zone is on Cloudflare.
export const DEFAULT_URL = 'https://sts.whatwg.workers.dev/';
const FIELDS = ['accessKeyId', 'secretAccessKey', 'sessionToken', 'endpoint'] as const;

export class ActionError extends Error {}

// Expands the hosts input, like "whatwg.org *.whatwg.org", into hostnames: a
// word with * matches the names of `directories` (any characters but /), a
// word that matches nothing is dropped, and other words are kept as they are.
export function expandHosts(input: string, directories: readonly string[]): string[] {
  const hosts: string[] = [];
  const add = (host: string) => { if (!hosts.includes(host)) hosts.push(host); };
  for (const word of input.split(/\s+/).filter(Boolean)) {
    if (!word.includes('*')) {
      add(word);
      continue;
    }
    const pattern = new RegExp(`^${word.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`);
    for (const name of [...directories].sort()) {
      if (pattern.test(name)) add(name);
    }
  }
  if (hosts.length === 0) throw new ActionError(`hosts "${input}" matches nothing`);
  return hosts;
}

export interface Deps {
  // ACTIONS_ID_TOKEN_REQUEST_URL and _TOKEN (set by GitHub with id-token:
  // write), INPUT_HOSTS and INPUT_URL (the inputs).
  env: Readonly<Record<string, string | undefined>>;
  fetch: typeof fetch;
  // The names of the directories in the workspace.
  directories: () => string[];
  // Hides a value in the job's log.
  mask: (value: string) => void;
}

export interface Result {
  variables: {
    AWS_ACCESS_KEY_ID: string;
    AWS_SECRET_ACCESS_KEY: string;
    AWS_SESSION_TOKEN: string;
    AWS_ENDPOINT_URL: string;
  };
  prefixes: string[];
  expiresInSeconds: number;
}

// Throws ActionError for anything that goes wrong.
export async function getCredentials({ env, fetch, directories, mask }: Deps): Promise<Result> {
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

  const hostsInput = (env.INPUT_HOSTS ?? '').trim();
  const request: CredentialsRequest | null = hostsInput === '' ? null : { hosts: expandHosts(hostsInput, directories()) };
  const url = env.INPUT_URL || DEFAULT_URL;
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
    const value = result[field];
    // A line break would let the response add other variables to $GITHUB_ENV.
    if (typeof value !== 'string' || value === '' || /[\r\n]/.test(value)) {
      throw new ActionError(`The response from ${url} has no valid ${field}`);
    }
  }
  const credentials = result as CredentialsResponse;
  mask(credentials.secretAccessKey);
  mask(credentials.sessionToken);
  return {
    variables: {
      AWS_ACCESS_KEY_ID: credentials.accessKeyId,
      AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
      AWS_SESSION_TOKEN: credentials.sessionToken,
      AWS_ENDPOINT_URL: credentials.endpoint,
    },
    prefixes: Array.isArray(credentials.prefixes) ? credentials.prefixes : [],
    expiresInSeconds: credentials.expiresInSeconds,
  };
}
