// Entry point of the action (see ../action.yml, which runs the compiled
// ../dist/index.js): gets R2 credentials and sets them as environment
// variables for the job's later steps.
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
    const githubEnv = process.env.GITHUB_ENV;
    if (!githubEnv)
        throw new Error('GITHUB_ENV isn\'t set');
    fs.appendFileSync(githubEnv, Object.entries(variables).map(([name, value]) => `${name}=${value}\n`).join(''));
    console.log(`Got R2 credentials for ${prefixes.join(' ')}, valid for ${expiresInSeconds} seconds`);
}
catch (e) {
    console.log(`::error::${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
}
