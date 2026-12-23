// Entry point of the action (see ../action.yml): gets R2 credentials and sets
// them as environment variables for the job's later steps.

import fs from 'node:fs';
import { getCredentials } from './credentials.js';

try {
  const { variables, prefixes, expiresInSeconds } = await getCredentials({
    env: process.env,
    fetch,
    // Actions run in the workspace.
    directories: () => fs.readdirSync('.', { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name),
    mask: value => console.log(`::add-mask::${value}`),
  });
  fs.appendFileSync(process.env.GITHUB_ENV,
    Object.entries(variables).map(([name, value]) => `${name}=${value}\n`).join(''));
  console.log(`Got R2 credentials for ${prefixes.join(' ')}, valid for ${expiresInSeconds} seconds`);
} catch (e) {
  console.log(`::error::${e.message}`);
  process.exitCode = 1;
}
