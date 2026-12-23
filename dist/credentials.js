// The client side of sts: exchanges the job's OIDC token for R2 credentials.
// Everything it touches is passed in, so the tests can run it against the
// Worker itself.
//
// Only Node's built-in modules may be used in action/: the action runs from
// the repository as checked out, without node_modules. tsc compiles it into
// ../dist/, which is committed (npm run build:action).
export const AUDIENCE = 'whatwg-sites'; // Must match AUDIENCE in wrangler.jsonc.
// Moves to https://sts.whatwg.org/ once the whatwg.org zone is on Cloudflare.
export const DEFAULT_URL = 'https://sts.whatwg.workers.dev/';
const FIELDS = ['accessKeyId', 'secretAccessKey', 'sessionToken', 'endpoint'];
export class ActionError extends Error {
}
// `hosts` is only for whatwg/whatwg.org: a standard always gets its own host.
// Throws ActionError for anything that goes wrong.
export async function getCredentials({ env, fetch, mask, url }, hosts) {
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
    const request = hosts === undefined ? null : { hosts };
    const response = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: request === null ? '' : JSON.stringify(request),
    });
    const text = await response.text();
    let body = null;
    try {
        body = JSON.parse(text);
    }
    catch { }
    if (!response.ok) {
        throw new ActionError(`${url} refused (HTTP ${response.status}): ${body?.error ?? text}`);
    }
    const result = (body ?? {});
    for (const field of FIELDS) {
        if (typeof result[field] !== 'string' || result[field] === '') {
            throw new ActionError(`The response from ${url} has no valid ${field}`);
        }
    }
    const credentials = result;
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
