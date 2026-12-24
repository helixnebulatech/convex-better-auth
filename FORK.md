# Helix Nebula fork

Fork of [`get-convex/better-auth`](https://github.com/get-convex/better-auth),
published to npm as `@helixnebulatech/convex-better-auth` so our apps can use
the latest Better Auth without waiting for upstream releases.

| Fork    | Better Auth       | Based on                                                                       |
| ------- | ----------------- | ------------------------------------------------------------------------------ |
| 0.13.0  | `>=1.7.5 <1.8.0`  | upstream `0.12.5` + [#444](https://github.com/get-convex/better-auth/pull/444) |
| 0.13.2  | `>=1.7.5 <1.8.0`  | 0.13.0 + fixes audited from open upstream pull requests                        |
| 0.13.3  | `>=1.7.5 <1.8.0`  | 0.13.2 + security fixes                                                        |
| 0.13.4  | `>=1.7.5 <1.8.0`  | 0.13.3 + dates returned to Better Auth as `Date` objects                       |
| 0.13.5  | `>=1.7.5 <1.8.0`  | 0.13.4 + missing indexes, single row lookups without an index                  |
| 0.13.6  | `>=1.7.5 <1.8.0`  | 0.13.5 + upstream `0.12.6`, ids chosen by Better Auth, tested with 1.7.13      |
| 0.13.7  | `>=1.7.5 <1.8.0`  | 0.13.6 + fixes from a full review: JWT on sign-in, forwarded headers, adapter  |
| 0.13.8  | `>=1.7.5 <1.8.0`  | 0.13.7 + fixes from a security audit: `clientApi` output, adapter `in` clauses |
| 0.13.9  | `>=1.7.16 <1.8.0` | 0.13.8 + fixes backported and audited from upstream `0.12.7` and `0.13.0`      |
| 0.13.10 | `>=1.7.18 <1.8.0` | 0.13.9 + Better Auth 1.7.18, security notes on direct `auth.api` calls         |
| 0.13.11 | `>=1.7.25 <1.8.0` | 0.13.10 + Better Auth 1.7.25, CORS keeps the headers Better Auth exposes       |
| 0.13.12 | `>=1.7.31 <1.8.0` | 0.13.11 + Better Auth 1.7.31, one signing key, gradual key rotation            |

## Use it in an app

Install it under the upstream name with a package alias, so no imports change:

```sh
# npm
npm install @convex-dev/better-auth@npm:@helixnebulatech/convex-better-auth@^0.13.12 better-auth@~1.7.31
# pnpm
pnpm add @convex-dev/better-auth@npm:@helixnebulatech/convex-better-auth@^0.13.12 better-auth@~1.7.31
```

Then follow the
[0.13 migration guide](./docs/content/docs/migrations/migrate-to-0-13.mdx).

## How we decide

When a fix or a feature can be done in more than one way, we do what Better Auth
core or its official plugins do in the same situation, and we check it in their
source for the Better Auth version we support, not from memory. Where Convex
needs something Better Auth doesn't have, we follow the closest official plugin.
For example, the cross domain plugin hands an OAuth session back to the app that
started the flow because `oauth-popup` and `oauth-proxy` do, and only hands a
magic link session to `siteUrl` because no official plugin hands one to another
web origin.

- We can be stricter than Better Auth when its behaviour would be unsafe in a
  Convex setup, for example because the Convex site is always publicly
  reachable. We are never looser.
- Upstream fixes are compared against the same rule. When upstream and Better
  Auth disagree, we follow Better Auth.
- Every choice is written down where users and reviewers see it: the
  [security notes](./docs/content/docs/security.mdx) say which Better Auth
  behaviour each rule matches and where we are stricter, and the changeset says
  why the option was chosen over the others.

## Differences from upstream

- Better Auth 1.7.x support, from upstream PR #444.
- Strips `modelKey` (added in Better Auth 1.7.6) before calling component
  functions. Without this, most adapter calls fail validation on 1.7.6+.
- Native `consumeOne`. Better Auth's fallback guards on `_creationTime`, which
  the component rejects, so magic links, email OTP, one-time tokens and cross
  domain sign in all failed.
- Native `incrementOne`, a component function like upstream's, so rate limits
  and two factor lockouts don't fail under contention. Local Installs that don't
  export it yet fall back to Better Auth's compare-and-swap with a warning.
- Writes in query context are no-ops, from upstream PR #430, except
  `consumeOne`/`incrementOne`, which throw: a faked miss made callers such as
  `@better-auth/api-key` retry forever. Upstream reverted the whole change.
- Fixes audited from the open upstream pull requests. Each bug was reproduced
  with a failing test before it was fixed, and the fix was reviewed or rewritten
  where the upstream one was wrong or incomplete:
  - Adapter: `id` where clauses no longer match other models (#411), AND clauses
    combined with OR are applied (#404), unset optional fields match `null`
    (#425), `findMany` supports `offset` (#406), unique constraints cover
    renamed fields and table-level indexes (#430), and token lists use the
    unique index instead of a table scan (#314, without its extra index).
  - Schema: `rateLimit.lastRequest` index (#436).
  - Convex plugin: static JWKS with several keys or `expiresAt` (#428).
  - Cross domain: no spurious "No session found" log (#417).
  - React and SSR: auth kept during hydration and tokens cached per session
    (#431), `jwtCache` retries only on auth errors (#440),
    `usePreloadedAuthQuery` typed as `undefined` (#441).
  - Next.js and TanStack Start: hop-by-hop response headers stripped (#415),
    `x-forwarded-host` no longer sent to Convex (#423), `convexUrl` passed to
    the Next.js helpers (#359).
- Security fixes from our own audit, matching Better Auth's native behaviour:
  - Cross domain: OAuth sign-in and account linking are tied to the browser that
    started them (the state cookie check is back), and OAuth one-time tokens can
    only be redeemed by that browser. An OAuth session is only handed back to
    the app that started the flow, at `siteUrl` or an exact entry of
    `trustedOrigins`, like `oauth-popup`. A magic link session is only handed to
    `siteUrl`, and so is the session created when an email verification link
    signs the user in.
  - `jwtCache`: the cached JWT is verified, and `isAuthenticated()` always
    checks the session.
  - `verbose` header logs redact cookies and tokens, and `verbose` no longer
    turns on Better Auth's adapter debug logs, which print full rows. They have
    their own `debugLogs` option, as upstream.
  - The sign-in JWT no longer includes `returned: false` user and session
    fields.
  - Null comparisons match Better Auth's SQL adapters.
  - The Next.js example and docs snippets no longer expose other users' data.
  - The Convex JWT is signed only where Better Auth's `jwt` plugin signs, never
    on sign-in, so a plugin that holds a sign-in back, such as `twoFactor`,
    can't leave a JWT behind whatever the plugin order.
  - The component decides the origin Better Auth sees on every request, since a
    self-hosted Convex backend passes a client's `Host` and `x-forwarded-*`
    through: it sets the request URL, `Host` and `x-forwarded-*` to the app's
    origin when it's an exact trusted origin, and otherwise to
    `CONVEX_SITE_URL`, like upstream `0.12.7` (GHSA-9qq3-v9g3-cxhw), but
    matching full origins exactly. `getToken` takes the forwarded host only from
    the platform's headers.
  - The Convex JWT cookie is also cleared when a response expires the session
    cookie, as when `twoFactor` holds a sign-in back, so the previous user's JWT
    doesn't stay behind.
  - With `cors`, the routes add their exposed headers to the
    `Access-Control-Expose-Headers` Better Auth set, as its plugins do, instead
    of replacing it, so cross-origin clients can read `WWW-Authenticate`,
    `set-auth-token`, `set-auth-jwt` and `set-ott`.
  - The cross domain plugin hands out no one-time token when a
    `verification.create.before` hook keeps it or its verifier binding from
    being stored, as Better Auth's plugins do since 1.7.29.
  - Where the component behaves as Better Auth does on purpose (magic links
    aren't tied to a browser, adapter calls without a `where` clause), the
    [security notes](./docs/content/docs/security.mdx) document it. See
    [SECURITY.md](./SECURITY.md) to report a vulnerability.
- Indexes and lookups, from our own audit of the lookups Better Auth 1.7 and its
  official plugins make. A later review found lookups it missed, the OAuth
  provider's consent check and the SCIM lists, fixed in 0.13.7 (the SCIM plugin
  itself needs native transactions on Better Auth 1.7, so it can't be used):
  - Indexes for lookups that had none, such as the credential account lookup
    added in Better Auth 1.7 and listing a user's active sessions.
  - Schema generation indexes the fields Better Auth marks with `index: true`,
    keeps the field order of compound indexes, and skips indexes on fields a
    table doesn't have.
  - Single row lookups without an index read the whole table instead of stopping
    after 200 rows and reporting the row as missing.
  - `user.createdAt`, so the admin plugin's `listUsers` sorted by `createdAt`
    reads a page at a time, and a sort with an unindexed filter scans the sort
    field's index, checking the filter on each row, instead of sorting the whole
    table in one query.
- Upstream `0.12.6` merged, with its two security fixes adapted:
  - Forwarded host (GHSA-pgx2-m66h-x29f): taken, but the component matches the
    full origin (protocol and host) against the exact trusted origins, not only
    the host, and the framework handlers also drop an incoming
    `x-forwarded-proto`.
  - Cross domain one-time tokens (GHSA-j8qq-g9pm-v3c2): ours kept. Upstream
    hands tokens to any origin listed exactly in `trustedOrigins`, ours only to
    `siteUrl`.
- Ids chosen by Better Auth: since Better Auth 1.7.8, magic link and email OTP
  sign-in for unverified users, SIWE email claims and the OAuth provider's
  `private_key_jwt` replay check create rows with an id Better Auth picks and
  rely on the primary key to reject a duplicate. The `verification` and
  `oauthClientAssertion` tables keep that id in an indexed `customId` field, and
  the component enforces it like a primary key. The error says "unique
  constraint", as does the one for unique fields, so Better Auth recognizes it.
- Concurrent first requests create a single Convex signing key, with the same
  `customId` in the `jwks` table. Convex caches the JWKS and rejected tokens
  signed with the later keys.
- `rotateKeys({ body: { gradual: true } })` publishes the next signing key and
  signs with it once Convex has read it, so no request is rejected. It uses
  `createdAt`, `expiresAt` and a grace period, as Better Auth's `jwt` plugin
  does.
- JWT keys saved before the `alg` column get their algorithm from the key, as in
  Better Auth's `jwt` plugin since 1.7.31.
- Plugin endpoint keys are unique across Better Auth's official plugins, as
  theirs are. Better Auth merges every plugin's endpoints by key, so a shared
  key silently replaced the other plugin's endpoint:
  - Cross domain used `verifyOneTimeToken`, the key of Better Auth's
    `oneTimeToken` plugin, and its token storage. With both plugins, one of the
    two verify endpoints disappeared, and the official one could redeem an OAuth
    one-time token without the browser's verifier.
  - The Convex plugin used `getToken` and `getJwks`, the keys of Better Auth's
    `jwt` plugin, and `getOpenIdConfig`, the key of `oauthProvider`, which needs
    `jwt`. With either plugin, one of the token, JWKS or discovery endpoints
    disappeared, and without the Convex ones Convex can't validate its JWT.
- Database adapter behaviour matching Better Auth's SQL adapters: null unique
  fields don't conflict, `sortBy` is honoured without an index and with a range
  on another field, `createdAt` sorts by its stored value rather than
  `_creationTime`, renamed fields work in `sortBy` and `select`, and ids chosen
  by Better Auth are kept with `generateId: "uuid"`. A comparison with
  `undefined` matches no row, as Kysely binds it as `NULL`.
- Upstream `0.12.7` and `0.13.0`: both release Better Auth 1.7 support in
  parallel with this fork, and include fixes ported from it. Their tests were
  run against the fork, and what they found was fixed here:
  - Adapter: split pages are no longer read twice, `updateMany` updates a row
    the update moves within the index once, `in` lookups with `sortBy` order
    nulls like an index, and a second account with the same `providerId` and
    `accountId` is rejected (stricter than SQL, since Better Auth's account
    lookups throw on duplicates).
  - Request origin (GHSA-9qq3-v9g3-cxhw), `debugLogs`, the 2FA JWT cookie and
    query context atomic writes, above.
  - The Convex plugin's discovery document describes only what it serves, with
    the real signing algorithm.
  - Endpoint key `verifyCrossDomainOneTimeToken`, upstream's name, and
    `AuthClient` typed structurally, so clients with `inferAdditionalFields` are
    accepted. The cross domain client clears a rejected session unless its token
    changed in flight.
  - Not taken, since Better Auth behaves as the fork does: refusing `sortBy`
    without an index, refusing `offset` and compound unique indexes, turning off
    `session.cookieCache`, dropping ids chosen by Better Auth, and `ne` /
    `not_in` matching null. Upstream's cross domain plugin also hands sessions
    to any exact trusted origin; the fork keeps its stricter rules.
- Not taken: #400 (breaks existing data), #405 (no Better Auth flow uses it),
  #418 (breaks sync storage), #438 (caching the JWKS by default breaks key
  rotation), #445 (performance only).

## Sync with upstream

```sh
git remote add upstream https://github.com/get-convex/better-auth.git
git fetch upstream
git merge upstream/main
```

The package lives in `packages/convex-better-auth`, while upstream keeps it at
the repository root. Git follows the move for files changed on both sides
(`src/**`, `CHANGELOG.md`), so most merges apply as is. Files upstream adds at
the root under `src/` have to be moved by hand, and upstream changes to its
tooling (`package.json` scripts, ESLint, Prettier, pnpm, workflows) don't apply:
port what's needed to the Bun and Ultracite setup instead.

Keep `name`, `repository`, `homepage`, `bugs` and `publishConfig` in
`packages/convex-better-auth/package.json` on the fork values when resolving
conflicts. When upstream supports the Better Auth line we need, consider moving
apps back to `@convex-dev/better-auth`.

## Development

The repo follows the layout of the Vercel AI SDK and of
[better-auth-dbsc](https://github.com/helixnebulatech/better-auth-dbsc): a Bun
workspace with the published package in `packages/convex-better-auth`, built
with tsdown, type checked with tsrs, and linted and formatted with Ultracite
(oxlint and oxfmt). The examples, `e2e` and `docs` are workspace packages that
share one `bun.lock`, so a single `bun install` at the root sets everything up.
See [CONTRIBUTING.md](./CONTRIBUTING.md).

## Update Better Auth

Set the new version in `packages/convex-better-auth/package.json`
(`better-auth`, `@better-auth/core`, `@better-auth/test-utils`) and in each
example's `package.json`, then:

```sh
bun install
cd packages/convex-better-auth
bun x auth@<version> generate --output src/component/schema.ts
bun run build:codegen  # needs a Convex deployment (CONVEX_DEPLOYMENT)
cd ../..
bun run test && bun run check-types && bun run check
```

`bunfig.toml` blocks versions published less than 3 days ago, also on
`bun install --frozen-lockfile` in CI. To use a newer Better Auth release before
that, add the exact packages to `minimumReleaseAgeExcludes` in `bunfig.toml`,
and drop them once they're 3 days old:

```toml
[install]
minimumReleaseAgeExcludes = ["better-auth", "@better-auth/core"]
```

Check the Better Auth changelog for new adapter methods or arguments. The
component validators reject unknown fields, so a new adapter argument breaks
calls until the adapter strips or handles it.

## Release

Releases are published from GitHub Actions with
[Changesets](https://github.com/changesets/changesets), the same flow as Better
Auth and the Vercel AI SDK. npm
[trusted publishing](https://docs.npmjs.com/trusted-publishers) authenticates
the workflow with OIDC, so there is no npm token in the repo, and every version
ships with
[provenance](https://docs.npmjs.com/generating-provenance-statements).

1. Every pull request that changes `packages/convex-better-auth/src` adds a
   changeset with `bun run changeset`. The Verify Changesets check fails without
   one. Use `bun run changeset --empty` when a change does not need a release.
2. When changesets land on `main`, the Release workflow opens or updates a
   "chore: release" pull request. It bumps the version, syncs `src/version.ts`
   and writes `CHANGELOG.md`, with links to the pull requests.
3. Review the release pull request: check the version bump and the
   `CHANGELOG.md` entry. GitHub holds its "Test and lint" and "Verify
   Changesets" runs until someone approves them, because a bot opened the pull
   request. Approve them from the pull request checks ("Approve and run"), then
   approve the pull request once they pass.
4. Merge that pull request by hand. The Release workflow then builds, tests and
   packs the tarball in the `pack` job, and the `publish` job waits in the
   `Release` environment until you approve it and publishes that tarball. A
   separate "GitHub Release" job then creates the git tag and the GitHub release
   and attaches the provenance.

The jobs are split by what each one can do, so that a compromised dependency
can't both publish to npm and run in a job that holds the npm token:

| Job              | Can                                      | Runs project code                                |
| ---------------- | ---------------------------------------- | ------------------------------------------------ |
| `select-mode`    | read the repo                            | no (`--ignore-scripts`)                          |
| `version`        | push the release branch, open the PR     | yes: `changeset version`, `bun install`          |
| `pack`           | read the repo                            | yes: install, build, test                        |
| `publish`        | publish to npm (OIDC), only in `Release` | no: uploads `pack`'s tarball, `--ignore-scripts` |
| `GitHub Release` | create the tag and the release           | no: two scripts in `.github/scripts`             |

Better Auth and the Vercel AI SDK publish from a single job in their release
environment that also installs, builds and writes the tag (the AI SDK with
`contents: write`, Better Auth with a GitHub App token). Here the job holding
the npm token can't write to the repo and doesn't run install scripts or the
build, as in better-auth-dbsc, and the tag and release come from a job without
the npm token, as this fork did before. Snapshots also publish from the
environment, but build in the same job, as Better Auth's snapshots do; they only
reach the `snapshot` dist-tag.

npm only trusts the workflow when it runs in the `Release` environment, and the
environment only accepts `main` and needs a reviewer's approval. Started by
hand, a normal release only runs from `main`. The `if:` in the workflow only
prevents mistakes, as a branch can edit it. The environment's branch rule and
required reviewer are what stop a publish nobody approved.

To try a change before releasing it, run the Release workflow manually with
"snapshot" checked. It publishes `0.0.0-<sha>-<timestamp>` under the `snapshot`
dist-tag, which never replaces `latest`:

```sh
pnpm add @convex-dev/better-auth@npm:@helixnebulatech/convex-better-auth@snapshot
```

### Rules on `main`

A ruleset protects `main`:

- Changes land through pull requests, merged with squash. Direct pushes, force
  pushes and deleting the branch are blocked.
- Every pull request needs 1 approval, and the "Test and lint", "End-to-end
  tests" and "Verify Changesets" checks must pass.
- Commits must be signed. Squash merges are signed by GitHub.
- Repository admins can bypass the rules, but only inside a pull request. With a
  single maintainer this is how your own pull requests get merged, since GitHub
  doesn't let authors approve their own pull requests. GitHub records each
  bypass. Pull requests opened by a bot, such as "chore: release", can be
  approved normally.

### One-time setup

- In the GitHub repo settings, under Actions > General, allow GitHub Actions to
  create and approve pull requests.
- Publish the first version by hand with `npm publish`, as npm needs the package
  to exist before it can trust a publisher.
- Trust the Release workflow on npm. This needs npm 11.15 or later and 2FA on
  the npm account. The same setting is in the package settings on npmjs.com.

  ```sh
  npm trust github @helixnebulatech/convex-better-auth --repo helixnebulatech/convex-better-auth --file release.yml --env Release --allow-publish
  ```

- Create the `Release` environment under Settings > Environments, with yourself
  as a required reviewer and "Deployment branches and tags" limited to `main`.
  Publishing and snapshots then wait for that approval; opening the release pull
  request does not.
