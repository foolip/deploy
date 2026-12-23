// What the action does once the build artifact is downloaded: gets R2
// credentials for this repository's sites and runs upload.sh with them. The
// credentials only exist in this process and the upload's: they're never
// written to $GITHUB_ENV, so no other step sees them.

import { getCredentials } from './credentials.ts';
import type { CredentialsDeps } from './credentials.ts';
import { prepareSites } from './sites.ts';
import type { SitesDeps } from './sites.ts';

export interface DeployDeps extends CredentialsDeps, SitesDeps {
  // Runs upload.sh with these arguments and extra environment variables.
  upload: (args: string[], env: Record<string, string>) => Promise<void>;
  log: (message: string) => void;
}

export async function deploy(artifact: string, deps: DeployDeps): Promise<void> {
  const sites = prepareSites(deps.env.GITHUB_REPOSITORY, artifact, deps);
  const credentials = await getCredentials(deps, sites.hosts);
  deps.log(`Got R2 credentials for ${credentials.prefixes.join(' ')}, valid for ${credentials.expiresInSeconds} seconds`);
  // Every site is synced with --delete: what the build no longer produces
  // goes, except commit snapshots and review drafts, which upload.sh never
  // deletes.
  await deps.upload(['--delete', ...sites.directories], {
    AWS_ACCESS_KEY_ID: credentials.accessKeyId,
    AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
    AWS_SESSION_TOKEN: credentials.sessionToken,
    AWS_ENDPOINT_URL: credentials.endpoint,
  });
}
