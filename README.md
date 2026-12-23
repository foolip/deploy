# deploy

Deploys WHATWG sites to the `whatwg-sites` Cloudflare R2 bucket from GitHub
Actions, without upload secrets in GitHub. The sites are served from the
bucket by the `whatwg-sites` Worker in
[whatwg/misc-server](https://github.com/whatwg/misc-server/tree/main/cloudflare).
Three parts, kept together so they change and are tested together:

- **The action** (`action.yml`): the whole deploy step. It downloads the
  build artifact, gets short-lived R2 credentials for this repository's sites
  in exchange for the job's OIDC token (a JWT, signed by GitHub, saying which
  repository, branch, event and workflow file the job runs), and runs
  `upload.sh` with them. The credentials never leave the action: they aren't
  written to `$GITHUB_ENV`, so no other step sees them.
- **The `sts` Worker** (a security token service): checks the OIDC token and
  returns R2 credentials that expire after 15 minutes (an hour for
  whatwg/whatwg.org) and can only write that repository's hostnames.
- **`upload.sh`**: uploads directories named after their hosts. It only needs
  the standard `AWS_*` variables, so deploying by hand works the same with an
  R2 API token.

## Using the action

The deploy is a job of its own, after the build job, so that none of the
build's tools and dependencies run while the credentials exist, or can ask for
an OIDC token of their own:

```yaml
jobs:
  build:
    name: Build
    runs-on: ubuntu-24.04
    permissions:
      contents: read
    steps:
    # ... checkout and build ...
    - uses: actions/upload-artifact@v7
      if: github.event_name == 'push' && github.ref == 'refs/heads/main'
      with:
        name: site
        path: dom.spec.whatwg.org   # whatwg/whatwg.org: whatwg.org and *.whatwg.org
        include-hidden-files: true
        retention-days: 1
  deploy:
    name: Deploy
    needs: build
    if: github.event_name == 'push' && github.ref == 'refs/heads/main'
    environment: production
    runs-on: ubuntu-24.04
    permissions:
      id-token: write
    steps:
    - uses: whatwg/deploy@main
```

The action works out the sites from the repository: a standard's artifact,
`whatwg/<name>`'s, is its site `<name>.spec.whatwg.org`, and whatwg/whatwg.org's
artifact has a directory per site, named after its host. Every site is synced
with deletes: whatever the build no longer produces is removed from the
bucket, except commit snapshots and review drafts, which are write-once and
only uploaded if they aren't there yet.

The `production` environment's rules decide whether the deploy job runs at
all: only from `main`, and only once a required reviewer approves it.
spec-factory's `factory.py --update-settings` sets it up for the standards;
whatwg/whatwg.org's is set up by hand. The `if:` limits the job to pushes to
`main` (for whatwg/whatwg.org, also `repository_dispatch`), which is all sts
accepts, so that pull requests and manual runs skip it instead of failing.

By hand, with an R2 API token, from a checkout of this repository:

```sh
export AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… \
       AWS_ENDPOINT_URL=https://<account ID>.r2.cloudflarestorage.com
bash upload.sh --delete path/to/dom.spec.whatwg.org
```

## Who gets credentials

The Worker gives credentials only when all of these hold, by exact comparison
(see `src/credentials.ts`):

- the token is signed by GitHub Actions' key, for the audience `whatwg-sites`,
  and is at most 15 minutes old;
- the repository's owner is `whatwg`, by name and by ID (so a future account
  with that name doesn't match);
- the repository is `whatwg.org`, or a standard: its `standard` custom
  property is true (the token's `repo_property_standard` claim is `"true"`);
- the ref is the branch `refs/heads/main`, and the event is `push` (re-running
  its run keeps the event), or for whatwg/whatwg.org also `repository_dispatch`
  (which whatwg/sg sends it when it changes); not `workflow_dispatch`, and
  never `pull_request_target`, whose runs also have the ref `main`;
- the workflow is `.github/workflows/build.yml` from that repository's `main`,
  and the job is in it, not in a reusable workflow it calls (if the token has
  a `job_workflow_ref`, it equals the `workflow_ref`);
- the job uses the `production` environment;
- the runner is GitHub-hosted;
- the request has no body: the token is all a job sends.

The environment is enforced by GitHub, as the repository configured it; the
other checks are sts's own, so they still hold if the environment is changed
or missing its rules (GitHub creates an environment a workflow names, without
rules, if it doesn't exist).

Every GitHub repository's jobs get tokens from the same issuer, so these checks
are what keeps everyone else out. `test/worker.test.ts` tries forged and
hostile tokens against them, and `test/action.test.ts` runs the action against
the Worker itself, and `upload.sh` against a fake `aws`. Every issued and
refused request is logged (in the Worker's logs, with the repository and run
ID).

What is trusted is each repository's `main`: anything merged there can deploy,
so protecting `main` (spec-factory's rulesets for the standards, by hand for
whatwg.org) is what makes "deployed" mean "reviewed". The same goes for this
repository's `main`, which decides who gets credentials: workflows use the
action from it, and only it may deploy the Worker. Keep write access here to
the few people who should have that power, and protect `main` with a ruleset:
pull requests with a review, no force pushes, and the `Test` check required
(it fails if the committed `dist/`, which is what GitHub runs, doesn't match
`action/`).

Two things that a `main`-only rule doesn't stop, which the environment's
required reviewers do: anyone with write access can re-run an old `push` run,
which deploys that old commit again, or send whatwg/whatwg.org a
`repository_dispatch`. Neither needs a merge, but both wait for a reviewer's
approval. whatwg/whatwg.org's workflow doesn't use the dispatch's payload.

The hostnames follow from the repository: a standard's `whatwg/<name>` can only
write `<name>.spec.whatwg.org/`. whatwg/whatwg.org writes the fixed list of
hosts in `SITE_HOSTS` (`src/credentials.ts`), so it can't take over any other
`*.whatwg.org` host; adding one is a change here. The action checks that the
credentials cover every directory in the artifact before uploading anything.

Which repositories are standards comes from the organization's `standard`
custom property, which GitHub puts in the token. Only organization owners can
set it, not repository admins, and nothing in sts needs to change for a new
standard: an organization owner sets the property on its repository.
spec-factory's `factory.py --check-settings` reports where the property
disagrees with whatwg/sg's `db.json`.

## Development

```sh
npm ci
npm test               # the Worker, the action and upload.sh, without network access
npm run typecheck      # tsc, for everything
npm run build:action   # compiles action/ into dist/, which is committed
npm run build          # bundles the Worker (dry run)
```

Everything is TypeScript, limited to syntax that can be erased: Node (22.18
and later) runs the `.ts` files directly, and wrangler bundles the Worker from
them. The action is the exception: GitHub runs it from the repository as
checked out (after setting up Node 24), without `node_modules`, so `action/` is
compiled into `dist/` (committed, and CI fails if it's out of date), and may
only import Node's built-in modules (a test checks this). jose and wrangler
are only needed for the Worker and the tests.

## Setup

One-time, in the whatwg GitHub organization (by an owner):

1. Create the custom property `standard` (Settings → Custom properties), of
   type true/false, that only organization actors can set: repository admins
   must not be able to, or they could make any repository a standard.
2. Include it in Actions OIDC tokens (organization settings for OIDC custom
   properties, or the REST API's `orgs/whatwg/actions/oidc/customization/properties/repo`).
3. Set it to true on each standard's repository.

One-time, in the `whatwg` Cloudflare account:

1. Create an R2 API token with **Object Read & Write** on `whatwg-sites` only.
   This is the parent the temporary credentials are derived from: they can't
   exceed it, and revoking it revokes all of them. Its token value is
   `API_TOKEN`, which the Worker uses to create the temporary credentials, and
   its access key ID is `PARENT_ACCESS_KEY_ID`; its secret access key isn't
   needed. If the API refuses that token, don't fall back to an account-wide
   token (Workers R2 Storage: Edit can change and delete every bucket in the
   account, and create unrestricted credentials) without looking for the
   narrowest permission that works.
2. Set the Worker's secrets and deploy it:

   ```sh
   npx wrangler secret put ACCOUNT_ID
   npx wrangler secret put API_TOKEN
   npx wrangler secret put PARENT_ACCESS_KEY_ID
   npm run deploy
   ```

It is served at `https://sts.whatwg.workers.dev/`, the action's default. Once
the whatwg.org zone is on Cloudflare, it moves to `https://sts.whatwg.org/`:
add that as a Custom Domain in `wrangler.jsonc`, change `DEFAULT_URL` in
`action/credentials.ts` (workflows use the action from `main`, so that's the
only client change), then turn off `workers_dev`.

Only `main` may build or deploy the Worker: a version built from any other
branch would run with the real secrets. The simplest way is for a Cloudflare
account admin to run `npm run deploy` from `main`. If deploys go through
Workers Builds (Cloudflare's Git integration, which needs no Cloudflare token
in GitHub), set it to build `main` only, with non-production branch builds
off, in the dashboard. Settings in this repository, like `preview_urls`,
don't protect against a branch, which can change them.

To be verified on the real account, before going live:

- that the parent R2 token's value works as `API_TOKEN`;
- that `aws s3 sync` and `aws s3 ls` work with prefix-scoped credentials
  (they list the bucket with a prefix);
- that credentials scoped to `dom.spec.whatwg.org/` can't touch anything
  outside it with any S3 operation, in either direction: `PutObject`,
  `DeleteObject`, `DeleteObjects`, multipart uploads, and `CopyObject` (whose
  source is another key);
- what the token's claims look like for a real `push` and
  `repository_dispatch` run: `repo_property_standard`, `environment` and
  `job_workflow_ref`.
