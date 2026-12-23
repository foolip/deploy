// Which sites a repository's build artifact holds, following the same rules
// as the sts Worker:
//
//   whatwg/<name>        a standard: the artifact is the site
//                        <name>.spec.whatwg.org
//   whatwg/whatwg.org    the artifact's top-level directories are the sites,
//                        named after their hosts (whatwg.org, n.whatwg.org, ...)

import path from 'node:path';
import { ActionError } from './credentials.ts';

const OWNER = 'whatwg';
const SITE_REPOSITORY = 'whatwg.org';

export interface Sites {
  // The directories to upload, each named after its host.
  directories: string[];
  // What to ask sts for: the hosts for whatwg/whatwg.org, nothing for a
  // standard (sts knows its host).
  hosts?: string[];
}

export interface SitesDeps {
  // The names of the directories in a directory.
  listDirectories: (directory: string) => string[];
  // Renames a directory.
  rename: (from: string, to: string) => void;
}

// `artifact` is where the artifact was downloaded, in a directory of its own.
export function prepareSites(repository: string | undefined, artifact: string, deps: SitesDeps): Sites {
  const name = repository?.startsWith(`${OWNER}/`) ? repository.slice(OWNER.length + 1) : null;
  if (!name) throw new ActionError(`${repository} isn't a ${OWNER} repository`);
  if (name === SITE_REPOSITORY) {
    const hosts = deps.listDirectories(artifact).sort();
    if (hosts.length === 0) throw new ActionError('The artifact has no directories (one per site, named after its host)');
    return { directories: hosts.map(host => path.join(artifact, host)), hosts };
  }
  // upload.sh takes the host from the directory's name.
  const directory = path.join(path.dirname(artifact), `${name}.spec.whatwg.org`);
  deps.rename(artifact, directory);
  return { directories: [directory] };
}
