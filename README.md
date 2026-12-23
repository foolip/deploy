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

```yaml
jobs:
  build:
    permissions:
      contents: read
      id-token: write
    steps:
    # ... checkout and build ...
    - name: Get R2 credentials
      if: github.ref == 'refs/heads/main'
      uses: whatwg/sts@main
      # whatwg/whatwg.org only:
      # with:
      #   hosts: whatwg.org *.whatwg.org
    - run: make deploy
```

`github.ref` is `refs/pull/…/merge` for pull requests, so they skip the step
and deploy nothing. `hosts` is only for whatwg/whatwg.org: a word with `*`
matches the workspace's directory names. A standard always gets its own host.

## Who gets credentials

The Worker gives credentials only when all of these hold, by exact comparison
(see `src/credentials.js`):

- the token is signed by GitHub Actions' key, for the audience `whatwg-sites`,
  and is at most 15 minutes old;
- the repository's owner is `whatwg`, by name and by ID (so a future account
  with that name doesn't match);
- the repository is `whatwg.org`, or `<name>` where `<name>.spec.whatwg.org`
  is a standard in whatwg/sg's `db.json`;
- the ref is the branch `refs/heads/main`, and the event is `push`,
  `workflow_dispatch` or `repository_dispatch` (not `pull_request_target`,
  whose runs also have the ref `main`);
- the workflow is `.github/workflows/build.yml` from that repository's `main`;
- the runner is GitHub-hosted.

Every GitHub repository's jobs get tokens from the same issuer, so these checks
are what keeps everyone else out. `test/worker.test.js` tries forged and
hostile tokens against them, and `test/action.test.js` runs the action against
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

The list of standards is read from whatwg/sg's `db.json` at build time:
wrangler runs `tools/standards.js` before building the Worker, which writes
`standards.json` (not committed). So a new standard can deploy once it's in
`db.json` and the Worker has been deployed again (`npm run deploy`, or retrying
the latest build in Workers Builds, since a change to whatwg/sg doesn't trigger
one). Nothing is needed in GitHub.

## Development

```sh
npm ci
npm test        # the Worker and the action, without network access
npm run build   # bundle the Worker (dry run); fetches db.json
```

The action runs from the repository as checked out, without `node_modules`, so
`action/` may only import Node's built-in modules (a test checks this). jose
and wrangler are only needed for the Worker and the tests.

## Setup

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
`action/credentials.js` (workflows use the action from `main`, so that's the
only client change), then turn off `workers_dev`.

Only `main` may deploy the Worker. A version built from any other branch would
run with the real secrets, so if deploys go through Workers Builds (Cloudflare's
Git integration, which needs no Cloudflare token in GitHub), turn off
non-production branch builds. `preview_urls: false` keeps a version that was
uploaded but not deployed from being reachable.

To be verified on the real account: that `aws s3 sync` and `aws s3 ls` work
with prefix-scoped credentials (they list the bucket with a prefix), and that
credentials scoped to `whatwg.org/` can't write `dom.spec.whatwg.org/`.
