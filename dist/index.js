// Entry point of the action (see ../action.yml, which runs the compiled
// ../dist/index.js after downloading the build artifact).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_URL } from './credentials.js';
import { deploy } from './deploy.js';
const UPLOAD = path.join(import.meta.dirname, '..', 'upload.sh');
// Text in a workflow command (::error:: etc.) can't contain line breaks, or
// what follows them could be read as commands of its own.
function escape(text) {
    return text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}
try {
    const artifact = process.env.ARTIFACT;
    if (!artifact)
        throw new Error('ARTIFACT isn\'t set');
    await deploy(artifact, {
        env: process.env,
        fetch,
        mask: value => console.log(`::add-mask::${value}`),
        // STS_URL is for tests; getCredentials only accepts https, or http to the
        // local machine.
        url: process.env.STS_URL || DEFAULT_URL,
        listDirectories: directory => fs.readdirSync(directory, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name),
        rename: (from, to) => fs.renameSync(from, to),
        upload: (args, env) => new Promise((resolve, reject) => {
            const child = spawn('bash', [UPLOAD, ...args], { stdio: 'inherit', env: { ...process.env, ...env } });
            child.on('error', reject);
            child.on('exit', code => code === 0 ? resolve() : reject(new Error(`upload.sh exited with ${code}`)));
        }),
        log: message => console.log(escape(message)),
    });
}
catch (e) {
    console.log(`::error::${escape(e instanceof Error ? e.message : String(e))}`);
    process.exitCode = 1;
}
