// Which directories of the build artifact to upload, given the prefixes the
// credentials cover (which sts decides from the repository's "site" custom
// property):
//
//   one prefix        a standard: the artifact is that site
//   several prefixes  whatwg.org: the artifact's top-level directories are the
//                     sites, named after their hosts, and must all be covered

import path from 'node:path';
import { ActionError } from './credentials.ts';

export interface SitesDeps {
  // The names of the directories in a directory.
  listDirectories: (directory: string) => string[];
  // Renames a directory.
  rename: (from: string, to: string) => void;
}

// `artifact` is where the artifact was downloaded, in a directory of its own.
// Returns the directories to upload, each named after its host.
export function prepareSites(artifact: string, prefixes: readonly string[], deps: SitesDeps): string[] {
  const hosts = prefixes.map(prefix => prefix.replace(/\/$/, ''));
  if (hosts.length === 1) {
    // upload.sh takes the host from the directory's name.
    const directory = path.join(path.dirname(artifact), hosts[0]!);
    deps.rename(artifact, directory);
    return [directory];
  }
  const sites = deps.listDirectories(artifact).sort();
  if (sites.length === 0) throw new ActionError('The artifact has no directories (one per site, named after its host)');
  // Nothing is uploaded unless all of it can be.
  const uncovered = sites.filter(site => !hosts.includes(site));
  if (uncovered.length > 0) {
    throw new ActionError(`The artifact has sites the credentials don't cover: ${uncovered.join(', ')}`);
  }
  return sites.map(site => path.join(artifact, site));
}
