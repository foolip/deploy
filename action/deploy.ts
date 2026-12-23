// What the action does once the build artifact is downloaded: gets R2
// credentials for this repository's sites and runs upload.sh with them. The
// credentials only exist in this process and the upload's: they're never
// written to $GITHUB_ENV, so no other step sees them.

import { getCredentials } from './credentials.ts';
import type { CredentialsDeps } from './credentials.ts';
import { prepareSites } from './sites.ts';
import type { SitesDeps } from './sites.ts';

export interface DeployDeps extends CredentialsDeps, SitesDeps {
  // Runs upload.sh with these arguments and these AWS_* variables.
  upload: (args: string[], credentials: Record<string, string>) => Promise<void>;
  log: (message: string) => void;
}

export async function deploy(artifact: string, deps: DeployDeps): Promise<void> {
  const credentials = await getCredentials(deps);
  deps.log(`Got R2 credentials for ${credentials.prefixes.join(' ')}, valid for ${credentials.expiresInSeconds} seconds`);
  const directories = prepareSites(artifact, credentials.prefixes, deps);
  // Every site is synced with --delete: what the build no longer produces
  // goes, except commit snapshots and review drafts, which upload.sh never
  // deletes.
  await deps.upload(['--delete', ...directories], {
    AWS_ACCESS_KEY_ID: credentials.accessKeyId,
    AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
    AWS_SESSION_TOKEN: credentials.sessionToken,
    AWS_ENDPOINT_URL: credentials.endpoint,
  });
}
