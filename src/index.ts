// Entry point of the sts Worker (security token service). See ../README.md.

import { createRemoteJWKSet } from 'jose';
import { handle, ISSUER } from './credentials.ts';
import type { Env } from './credentials.ts';

// GitHub's public keys, which follow its key rotations by themselves: fetched
// on first use, cached for up to 10 minutes, and fetched again sooner when a
// token names a key ID that isn't in the cache (at most every 30 seconds).
// These are jose's defaults.
const jwks = createRemoteJWKSet(new URL(`${ISSUER}/.well-known/jwks`));

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handle(request, env, {
      jwks,
      fetch: (...args) => fetch(...args),
      log: entry => console.log(JSON.stringify(entry)),
    });
  },
};
