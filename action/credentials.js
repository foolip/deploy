// The client side of sts, run by action.yml in a GitHub Actions job: exchanges
// the job's OIDC token for R2 credentials. Everything it touches is passed in,
// so the tests can run it against the Worker itself.
//
// Only Node's built-in modules may be used here: the action runs from the
// repository as checked out, without node_modules.

export const AUDIENCE = 'whatwg-sites'; // Must match AUDIENCE in wrangler.jsonc.
// Moves to https://sts.whatwg.org/ once the whatwg.org zone is on Cloudflare.
export const DEFAULT_URL = 'https://sts.whatwg.workers.dev/';
const FIELDS = ['accessKeyId', 'secretAccessKey', 'sessionToken', 'endpoint'];

export class ActionError extends Error {}

// Expands the hosts input, like "whatwg.org *.whatwg.org", into hostnames: a
// word with * matches the names of `directories` (any characters but /), a
// word that matches nothing is dropped, and other words are kept as they are.
export function expandHosts(input, directories) {
  const hosts = [];
  const add = host => { if (!hosts.includes(host)) hosts.push(host); };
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

// deps: {
//   env: the environment (ACTIONS_ID_TOKEN_REQUEST_URL/_TOKEN, INPUT_HOSTS, INPUT_URL),
//   fetch,
//   directories: () => the names of the directories in the workspace,
//   mask: value => hide value in the job's log,
// }
// Returns { variables: { AWS_ACCESS_KEY_ID, ... }, prefixes, expiresInSeconds },
// or throws ActionError.
export async function getCredentials({ env, fetch, directories, mask }) {
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    throw new ActionError('No OIDC token available: the job needs `permissions: id-token: write`');
  }
  const tokenUrl = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  tokenUrl.searchParams.set('audience', AUDIENCE);
  const tokenResponse = await fetch(tokenUrl, {
    headers: { authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
  });
  const token = (await tokenResponse.json().catch(() => null))?.value;
  if (!tokenResponse.ok || typeof token !== 'string' || token === '') {
    throw new ActionError(`Couldn't get an OIDC token from GitHub Actions (HTTP ${tokenResponse.status})`);
  }
  mask(token);

  const hostsInput = (env.INPUT_HOSTS ?? '').trim();
  const body = hostsInput === '' ? '' : JSON.stringify({ hosts: expandHosts(hostsInput, directories()) });
  const url = env.INPUT_URL || DEFAULT_URL;
  const response = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body,
  });
  const text = await response.text();
  let result = null;
  try {
    result = JSON.parse(text);
  } catch {}
  if (!response.ok) {
    throw new ActionError(`${url} refused (HTTP ${response.status}): ${result?.error ?? text}`);
  }
  for (const field of FIELDS) {
    if (typeof result?.[field] !== 'string' || result[field] === '' || /[\r\n]/.test(result[field])) {
      throw new ActionError(`The response from ${url} has no valid ${field}`);
    }
  }
  mask(result.secretAccessKey);
  mask(result.sessionToken);
  return {
    variables: {
      AWS_ACCESS_KEY_ID: result.accessKeyId,
      AWS_SECRET_ACCESS_KEY: result.secretAccessKey,
      AWS_SESSION_TOKEN: result.sessionToken,
      AWS_ENDPOINT_URL: result.endpoint,
    },
    prefixes: result.prefixes,
    expiresInSeconds: result.expiresInSeconds,
  };
}
