# sts

Short-lived credentials for deploying WHATWG sites to Cloudflare R2, without
upload secrets in GitHub. Two halves, kept together so they change and are
tested together:

- **The `sts` Worker** (a security token service): a GitHub Actions job sends
  it its OIDC token (a JWT, signed by GitHub, saying which repository, branch,
  event and workflow file the job runs), and gets back R2 credentials that
  expire after an hour and can only write that repository's hostnames in the
  `whatwg-sites` bucket.
- **The action** (`action.yml`), run as a workflow step before the deploy: it
  does the exchange and sets `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
  `AWS_SESSION_TOKEN` and `AWS_ENDPOINT_URL` for the steps after it.

The deploy scripts only see those `AWS_*` variables, the same as when someone
deploys by hand with an R2 API token. The sites themselves are served by the
`whatwg-sites` Worker in
[whatwg/misc-server](https://github.com/whatwg/misc-server/tree/main/cloudflare).

## Using the action

The credentials go to a separate deploy job, after the build job, so that none
of the build's tools and dependencies run while they exist, or can ask for an
OIDC token of their own:

```yaml
jobs:
  build:
    name: Build
    runs-on: ubuntu-24.04
    permissions:
      contents: read
    steps:
    # ... checkout and build into <host>/ ...
    - uses: actions/upload-artifact@v7
      if: github.ref == 'refs/heads/main'
      with:
        name: site
        path: <host>
        retention-days: 1
  deploy:
    name: Deploy
    needs: build
    if: github.ref == 'refs/heads/main'
    environment: production
    runs-on: ubuntu-24.04
    permissions:
      id-token: write
    steps:
    - uses: actions/download-artifact@v8
      with:
        name: site
        path: <host>
    - uses: whatwg/sts@main
      # whatwg/whatwg.org only:
      # with:
      #   hosts: whatwg.org *.whatwg.org
    - run: |
        curl --fail --silent --show-error --remote-name https://resources.whatwg.org/build/upload.sh
        bash upload.sh <host>
```

The `production` environment's rules decide whether the deploy job runs at
all: only from `main`, and only once a required reviewer approves it.
spec-factory's `factory.py --update-settings` sets it up for the standards;
whatwg/whatwg.org's is set up by hand. The `if:` skips the job for pull
requests (whose `github.ref` is `refs/pull/…/merge`), which the environment
would otherwise reject with a failure.
`hosts` is only for whatwg/whatwg.org: a word with `*` matches the
workspace's directory names. A standard always gets its own host.
`upload.sh` (in whatwg/whatwg.org) only needs the `AWS_*` variables, so the
same upload works by hand with an R2 API token.

## Who gets credentials

The Worker gives credentials only when all of these hold, by exact comparison
(see `src/credentials.ts`):

- the token is signed by GitHub Actions' key, for the audience `whatwg-sites`,
  and is at most 15 minutes old;
- the repository's owner is `whatwg`, by name and by ID (so a future account
  with that name doesn't match);
- the repository is `whatwg.org`, or a standard: its `standard` custom
  property is true (the token's `repo_property_standard` claim is `"true"`);
- the ref is the branch `refs/heads/main`, and the event is `push`,
  `workflow_dispatch` or `repository_dispatch` (not `pull_request_target`,
  whose runs also have the ref `main`);
- the workflow is `.github/workflows/build.yml` from that repository's `main`;
- the job uses the `production` environment;
- the runner is GitHub-hosted.

The environment is enforced by GitHub, as the repository configured it; the
other checks are sts's own, so they still hold if the environment is changed
or missing its rules (GitHub creates an environment a workflow names, without
rules, if it doesn't exist).

Every GitHub repository's jobs get tokens from the same issuer, so these checks
are what keeps everyone else out. `test/worker.test.ts` tries forged and
hostile tokens against them, and `test/action.test.ts` runs the action against
the Worker itself. Every issued and refused request is logged (in the Worker's
logs, with the repository and run ID).

What is trusted is each repository's `main`: anything merged there can deploy,
so protecting `main` (spec-factory's rulesets for the standards, by hand for
whatwg.org) is what makes "deployed" mean "reviewed". The same goes for this
repository's `main`, which decides who gets credentials: workflows use the
action from it, and only it may deploy the Worker. Keep write access here to
the few people who should have that power.

The hostnames follow from the repository: a standard's `whatwg/<name>` can only
write `<name>.spec.whatwg.org/`. `whatwg/whatwg.org` writes `whatwg.org` and
one-level `*.whatwg.org` hosts, and names the ones it wants in the request (its
directory names, as R2 can't scope credentials to a wildcard), never
`*.spec.whatwg.org`.

Which repositories are standards comes from the organization's `standard`
custom property, which GitHub puts in the token. Only organization owners can
set it, not repository admins, and nothing in sts needs to change for a new
standard: an organization owner sets the property on its repository.
spec-factory's `factory.py --check-settings` reports where the property
disagrees with whatwg/sg's `db.json`.

## Development

```sh
npm ci
npm test               # the Worker and the action, without network access
npm run typecheck      # tsc, for everything
npm run build:action   # compiles action/ into dist/, which is committed
npm run build          # bundles the Worker (dry run)
```

Everything is TypeScript, limited to syntax that can be erased: Node (22.18
and later) runs the `.ts` files directly, and wrangler bundles the Worker from
them. The action is the exception: GitHub runs it from the repository as
checked out, with plain Node and without `node_modules`, so `action/` is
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
   exceed it, and revoking it revokes all of them. Only its access key ID is
   needed, not the secret access key.
2. Create a Cloudflare API token that can create R2 temporary credentials
   (Account: Workers R2 Storage: Edit, to be narrowed if Cloudflare documents
   a smaller permission). Whether the R2 token's own token value works here is
   untested.
3. Set the Worker's secrets and deploy it:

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

Only `main` may deploy the Worker. A version built from any other branch would
run with the real secrets, so if deploys go through Workers Builds (Cloudflare's
Git integration, which needs no Cloudflare token in GitHub), turn off
non-production branch builds. `preview_urls: false` keeps a version that was
uploaded but not deployed from being reachable.

To be verified on the real account: that `aws s3 sync` and `aws s3 ls` work
with prefix-scoped credentials (they list the bucket with a prefix), and that
credentials scoped to `whatwg.org/` can't write `dom.spec.whatwg.org/`.
