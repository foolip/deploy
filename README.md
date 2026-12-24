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
        path: dom.spec.whatwg.org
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

whatwg/whatwg.org's sites are almost all files in the repository (1.4 GB,
mostly the lists.whatwg.org and forums.whatwg.org archives), so its artifact
holds only what the build generates, and its deploy job checks out the
repository, adds the artifact to it, and deploys that with the `path` input.
A checkout runs nothing from the repository, so this doesn't run any of the
build's tools either:

```yaml
    steps:
    - uses: actions/checkout@v6
      with:
        path: repository
        persist-credentials: false
    - run: mkdir site && mv repository/whatwg.org repository/*.whatwg.org site/
    - uses: actions/download-artifact@v8
      with:
        name: generated
        path: site
    - uses: whatwg/deploy@main
      with:
        path: site
```

Which sites a repository deploys comes from its `site` custom property (see
below), and the action follows what sts grants: a standard's artifact is its
one site, and whatwg/whatwg.org's has a directory per site, named after its
host, each of which must be covered. Only new and changed files are
uploaded: R2's ETag of an object uploaded in one part (which `upload.sh`
makes sure of, up to 4 GB) is its MD5, so `upload.sh` lists the site and
compares. Every site is deployed with deletes: whatever the build no longer
produces is removed from the bucket, except commit snapshots and review
drafts. Those are write-once (R2 lock rules), so of each, only the files that
aren't in R2 yet are uploaded: re-running a deploy uploads nothing again, a
deploy that failed half-way is completed, and a later change to a published
review draft is not uploaded. A symlink is uploaded as a copy of what it
points to, and is only allowed to a regular file in its own directory (the
lists.whatwg.org archive has those).

The `production` environment's rules decide whether the deploy job runs at
all: only from `main`, and only once a required reviewer approves it, and
administrators can't bypass the rules, which is GitHub's default.
spec-factory's `factory.py --update-settings` sets it up for the standards,
with their editors as reviewers, who may approve deploys of their own changes
(an editor merging their own pull request approves its deploy too).
whatwg/whatwg.org's is set up by hand, with the organization's admins as
reviewers and "Prevent self-review" on, so that another admin approves each
of its deploys, including those for whatwg/sg changes. The `if:` limits the job to pushes to
`main` (for whatwg/whatwg.org, also `repository_dispatch`), which is all sts
accepts, so that pull requests and manual runs skip it instead of failing.

By hand, with an R2 API token, from a checkout of this repository (it needs
the AWS CLI and jq):

```sh
export AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… \
       AWS_ENDPOINT_URL=https://<account ID>.r2.cloudflarestorage.com
bash upload.sh --delete --dry-run path/to/dom.spec.whatwg.org   # what it would upload and delete
bash upload.sh --delete path/to/dom.spec.whatwg.org
```

## Who gets credentials

The Worker gives credentials only when all of these hold, by exact comparison
(see `src/credentials.ts`):

- the token is signed by GitHub Actions' key, for the audience `whatwg-sites`,
  and is at most 15 minutes old;
- the repository's owner is `whatwg`, by name and by ID (so a future account
  with that name doesn't match);
- the repository has a valid `site` custom property (the token's
  `repo_property_site` claim): a standard's host like
  `fullscreen.spec.whatwg.org`, or `whatwg.org` for whatwg/whatwg.org;
- the ref is the branch `refs/heads/main`, and the event is `push` (re-running
  its run keeps the event), or for `site: whatwg.org` also `repository_dispatch`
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
action from it, and only it may deploy the Worker. Only the organization's
admins have write access here, and `main` is protected with a ruleset:
pull requests with a review, no force pushes, and the `Test` check required.

Two things that a `main`-only rule doesn't stop, which the environment's
required reviewers do: anyone with write access can re-run an old `push` run,
which deploys that old commit again, or send whatwg/whatwg.org a
`repository_dispatch`. Neither needs a merge, but both wait for a reviewer's
approval. whatwg/whatwg.org's workflow doesn't use the dispatch's payload.

What a repository may write comes from its `site` custom property, which only
organization owners can set, not repository admins, and which GitHub puts in
the token. A standard's value is its host, and it can only write that host's
prefix. The value `whatwg.org` stands for the fixed list of hosts in
`SITE_HOSTS` (`src/credentials.ts`), so whatwg/whatwg.org can't take over any
other `*.whatwg.org` host; adding one is a change here. The repository's name
plays no part, so renaming a repository (which its admins can do) doesn't
change what it may write. A new standard needs nothing here: an organization
owner sets its `site`. spec-factory's `factory.py --check-settings` reports
where the property disagrees with whatwg/sg's `db.json`, or where two
repositories have the same value. The action checks that the credentials
cover every directory in the artifact before uploading anything.

## Changing this repository

Every deploy runs the action from `main` (`uses: whatwg/deploy@main`), and
the `sts` Worker is deployed from `main` by Workers Builds, so a change here
takes effect everywhere on the next deploy. That's deliberate: a fix, or
moving sts to `sts.whatwg.org`, is one change here rather than one in every
repository. Pinning the action to a commit would mean a Dependabot pull
request in every repository for each change. So `main` is guarded instead:

- Only the organization's admins have write access.
- `main` is protected: changes go through pull requests with a review, no
  force pushes, and the `Test` check required, which also gates the Workers
  Builds deploy of sts (its build command runs the tests).
- The action pins the one action it uses (`actions/download-artifact`) to a
  commit, and Dependabot updates it after a week's cooldown.

To roll back, revert the change on `main`. The next deploy uses the reverted
action, and Workers Builds redeploys sts. For sts, going back to its previous
version (`npx wrangler rollback`, or the Worker's Deployments in the
dashboard) is quicker.

## Incidents

If credentials or a deploy may have been misused:

1. **Stop new credentials.** Delete sts's `API_TOKEN` secret
   (`npx wrangler secret delete API_TOKEN`). sts then fails every request, so
   every deploy fails, until the secret is set again.
2. **Revoke what was issued.** Revoke the parent R2 token in the Cloudflare
   dashboard (R2 → Manage API tokens). Every temporary credential derived
   from it stops working at once; without this, they stay valid for up to
   their lifetime (15 minutes, an hour for whatwg/whatwg.org). Create a new
   parent token and set `API_TOKEN` and `PARENT_ACCESS_KEY_ID` to it when
   resuming.
3. **Find what changed.** Each deploy's log in GitHub Actions lists every
   file it uploaded and deleted. R2 itself has no history: what was
   overwritten or deleted is gone (see the backups question in whatwg/misc-server).
4. **Restore.** Almost everything in the bucket is built from git, so
   re-running the latest deploy of a site's `main` (with the environment's
   approval) uploads it again and, with `--delete`, removes anything else.
   Re-running an older run deploys that older commit. Commit snapshots and
   review drafts can't have been overwritten or deleted (the lock rules), but
   files added under them are locked too; removing those needs the lock rule
   disabled briefly by an account admin. What no repository builds (such as
   books.idea.whatwg.org and figures.idea.whatwg.org) can only come from a
   copy kept elsewhere. The Worker caches responses for a minute and listings
   for five, so a restore shows up within that time.

## Development

```sh
npm ci
npm test               # the Worker, the action and upload.sh, without network access
npm run typecheck      # tsc, for everything
npm run build          # bundles the Worker (dry run)
```

Everything is TypeScript, limited to syntax that can be erased: Node (22.18
and later) runs the `.ts` files directly, and wrangler bundles the Worker from
them. The action runs from the repository as checked
out, with the runner's own Node (22.23 on `ubuntu-24.04`; it refuses anything
before 22.18) and without `node_modules`, so `action/` may only import Node's
built-in modules (a test checks this), and deploy jobs need `ubuntu-24.04` or
later. CI tests with the runner's Node too. jose and wrangler
are only needed for the Worker and the tests.

## Setup

One-time, in the whatwg GitHub organization (by an owner):

1. Create the custom property `site` (Settings → Custom properties), of type
   string, that only organization actors can set: repository admins must not
   be able to, or they could deploy to any site. Give it the regex
   `^([a-z0-9]+(-[a-z0-9]+)*\.spec\.whatwg\.org|whatwg\.org)$`, so that GitHub
   refuses any other value.
2. Include it in Actions OIDC tokens (organization settings for OIDC custom
   properties, or the REST API's `orgs/whatwg/actions/oidc/customization/properties/repo`).
3. Set it on each standard's repository to its host, and on
   whatwg/whatwg.org to `whatwg.org`.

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
2. Set the Worker's secrets and deploy it once by hand:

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

After that, the Worker is deployed with **Workers Builds** (Cloudflare's Git
integration: Workers & Pages → sts → Settings → Builds), so that every merge
to `main` deploys it, with no Cloudflare token stored in GitHub. Cloudflare's
GitHub app reads the repository; install it for this repository and
whatwg/misc-server only.

- Production branch: `main`. Non-production branch builds: **off**. A version
  built from any other branch would run with the real secrets, and settings in
  this repository, like `preview_urls`, don't protect against a branch, which
  can change them.
- Root directory: the repository's root.
- Build command: `npm ci && npm run typecheck && npm test`, so a failing test
  stops the deploy. Deploy command: `npx wrangler deploy`.
- The tests run the `.ts` files with Node, which needs 22.18 or later:
  `.node-version` asks for 24 (or set `NODE_VERSION` in the build's settings).
- Secrets aren't part of a build: the ones set with `wrangler secret put`
  stay.

To be verified on the real account, before going live:

- that the parent R2 token's value works as `API_TOKEN`;
- that `upload.sh`'s `list-objects-v2`, `cp` and `delete-objects` work with
  prefix-scoped credentials (it lists the bucket with the site's prefix);
- that R2's ETag of an object the AWS CLI uploaded in one part is its MD5, so
  that a second deploy of the same build uploads nothing;
- that credentials scoped to `dom.spec.whatwg.org/` can't touch anything
  outside it with any S3 operation, in either direction: `PutObject`,
  `DeleteObject`, `DeleteObjects`, multipart uploads, and `CopyObject` (whose
  source is another key);
- what the token's claims look like for a real `push` and
  `repository_dispatch` run: `repo_property_site`, `environment` and
  `job_workflow_ref`. If `job_workflow_ref` is always there, make sts require
  it (it's only checked when present);
- that prefix-scoped credentials can't list or read other prefixes either;
- that the `site` property has no default value, and isn't copied to forks or
  to repositories created from a template (spec-factory's `--check-settings
  --all` reports any repository with a value it shouldn't have).
