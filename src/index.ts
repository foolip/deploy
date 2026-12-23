// Entry point of the sts Worker (security token service). See ../README.md.

import { createLocalJWKSet } from 'jose';
import type { JSONWebKeySet, JWTVerifyGetKey } from 'jose';
import { handle, ISSUER } from './credentials.ts';
import type { Env } from './credentials.ts';

const JWKS_URL = `${ISSUER}/.well-known/jwks`;

// GitHub's public keys, fetched for each request through Cloudflare's cache
// (successful responses for 5 minutes, errors not at all). Nothing is shared
// between requests: in a Worker, a request can't wait on I/O that another
// request started, which a key set cached in the isolate would do when
// deploys arrive at the same time. A new key from GitHub is picked up within
// those 5 minutes.
const githubKeys: JWTVerifyGetKey = async (header, token) => {
  const response = await fetch(JWKS_URL, {
    cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': 300, '300-599': 0 } },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  } as RequestInit);
  if (!response.ok) throw new Error(`${JWKS_URL}: HTTP ${response.status}`);
  return createLocalJWKSet(await response.json() as JSONWebKeySet)(header, token);
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handle(request, env, {
      jwks: githubKeys,
      fetch: (...args) => fetch(...args),
      log: entry => console.log(JSON.stringify(entry)),
    });
  },
};
