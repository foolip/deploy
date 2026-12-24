// Entry point of the action (see ../action.yml, which runs it with the
// runner's Node after downloading the build artifact).

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_URL } from './credentials.ts';
import { deploy } from './deploy.ts';

const UPLOAD = path.join(import.meta.dirname, '..', 'upload.sh');
// What upload.sh and the AWS CLI get from this process's environment, besides
// the credentials: not the OIDC request token, nor any AWS_* setting of the job.
const PASSED_ENV = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL'];

// Text in a workflow command (::error:: etc.) can't contain line breaks, or
// what follows them could be read as commands of its own.
function escape(text: string): string {
  return text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

try {
  console.log(`Running on Node ${process.versions.node}`);
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  // 22.18 is the first to strip types by default; this file wouldn't even
  // parse on older versions, but the message is for those that do.
  if (major < 22 || (major === 22 && minor < 18)) throw new Error(`Node ${process.versions.node} is too old, 22.18 is needed`);
  const artifact = process.env.ARTIFACT;
  if (!artifact) throw new Error('ARTIFACT isn\'t set');
  await deploy(artifact, {
    env: process.env,
    fetch,
    mask: value => console.log(`::add-mask::${value}`),
    // STS_URL is for tests, and only accepted for the local machine.
    url: process.env.STS_URL || DEFAULT_URL,
    listDirectories: directory =>
      fs.readdirSync(directory, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name),
    rename: (from, to) => fs.renameSync(from, to),
    upload: (args, credentials) => new Promise((resolve, reject) => {
      const env: Record<string, string> = { ...credentials };
      for (const name of PASSED_ENV) {
        const value = process.env[name];
        if (value !== undefined) env[name] = value;
      }
      const child = spawn('bash', [UPLOAD, ...args], { stdio: 'inherit', env });
      child.on('error', reject);
      child.on('exit', code => code === 0 ? resolve() : reject(new Error(`upload.sh exited with ${code}`)));
    }),
    log: message => console.log(escape(message)),
  });
} catch (e) {
  console.log(`::error::${escape(e instanceof Error ? e.message : String(e))}`);
  process.exitCode = 1;
}
