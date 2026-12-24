---
"@helixnebulatech/convex-better-auth": patch
---

The `better-auth` peer range is now `>=1.7.31 <1.8.0`, up from `>=1.7.25`.
Install `better-auth@~1.7.31`, and the same version of any `@better-auth/*`
package. The component functions and the plugin options don't change. The schema
gets an optional, indexed `jwks.customId` field: with Local Install, regenerate
it. See
[Upgrading to 0.13.12](https://github.com/helixnebulatech/convex-better-auth/blob/main/docs/content/docs/migrations/migrate-to-0-13.mdx#upgrading-to-01312).

**Concurrent first requests create one signing key.** On a deployment without a
Convex signing key, each concurrent request created its own, as Better Auth's
`jwt` plugin does. That plugin reads the keys again to verify, but Convex caches
the JWKS for up to 10 minutes, so when it read it between two inserts, it
rejected every later JWT with `InvalidAuthHeader` until the cache expired.
Better Auth 1.7.31 creates 3072 bit RSA keys, which take about three times
longer to generate, and with them 17 of the 22 end-to-end tests failed. The key
is now created the way Better Auth handles this race elsewhere
(`createOrFindVerification`, `reserveVerificationValue` and the OAuth provider's
`private_key_jwt` replay check): with a fixed id (`forceAllowId`) that the
component enforces in the same transaction as the insert, and a request that
finds it taken signs with the stored key. The `kid` is still the row's own id,
so it changes on rotation. Keeping 2048 bit keys was rejected, since the race
also happens with them and they'd be weaker than Better Auth's. So was a new
component function, which every Local Install would have to export. A Local
Install schema without the field works as before, with a warning. Better Auth's
`jwt` plugin doesn't use that id, so if it's set to the same algorithm it can
still store another key: with several, the Convex JWT is signed with the newest
one that is at least 11 minutes old, which Convex has read, or else the oldest.

**Signing keys can be rotated without rejected requests.**
`auth.api.rotateKeys()` deletes the old key and signs with the new one at once,
so Convex rejects new JWTs until its cached JWKS expires, up to 10 minutes. The
new `auth.api.rotateKeys({ body: { gradual: true } })` publishes both keys,
signs with the old one for 11 more minutes and then with the new one, and stops
publishing the old one when its last JWTs have expired. `delaySeconds` changes
the wait, for deployments with a longer cache. `rotateKeys()` without options
works as before, and is still the one to use for a leaked key. The state is kept
in the fields Better Auth's `jwt` plugin uses, so there's no new schema field or
scheduled job: the new key's `createdAt` is the time it starts signing, and the
old key gets it as `expiresAt`, plus a grace period. Storing the new key is the
only write that decides the switch, so overlapping rotations keep the first
time, `rotateKeys()` in the middle of one doesn't bring it forward, and if it
fails nothing changes. If the call fails later, while setting the old key's
`expiresAt`, the switch still happens and calling it again finishes the
rotation. Setting the old key's `expiresAt` first was tried and rejected, as it
takes two writes and an undo that can cross with another rotation. The grace
period is the JWT lifetime plus a minute, or at least Better Auth's 30 days with
a custom `jwt.definePayload`, since that can return its own `exp`. Better Auth
signs with the new key right away, which works for it because it reads the keys
again to verify. Two alternatives were rejected: sending a shorter
`Cache-Control` with the JWKS, which would override the cache time of the
deployment, and always publishing a second key in advance, which every app would
carry even if it never rotates. See
[Rotating the signing key](https://github.com/helixnebulatech/convex-better-auth/blob/main/docs/content/docs/api/convex-plugin.mdx#rotating-the-signing-key).

**Unique violations are recognized by Better Auth.** Since 1.7.28, email and
phone OTP requests for the same address at the same time rely on
`isUniqueViolation` to send the same code, and device codes retry on it. It
looks for "unique constraint" in the error message, which the component's errors
for a taken id or unique field didn't have, so the second request failed with
a 500. The errors now start with `Unique constraint failed:` and keep the rest
of their text.

**The cross domain plugin no longer hands out what a verification hook kept from
being stored.** `createVerificationValue` returns `null` when a
`databaseHooks.verification.create.before` hook returns `false`, and the plugin
ignored it. If a hook blocked only the verifier binding of an OAuth one-time
token, the token was still stored and handed out, and
`/cross-domain/one-time-token/verify` redeemed it without the verifier, from any
browser. Now no token is handed out when the token or its binding isn't stored:
the callback keeps Better Auth's redirect without `?ott=`, removes a binding
stored without its token, and logs an error. That's what Better Auth's
`oneTimeToken` plugin does in its after hook since 1.7.29 (it skips the
`set-ott` header). The two OAuth start writes follow Better Auth too:
`/sign-in/social` and `/link-social` fail with `FAILED_TO_CREATE_VERIFICATION`
when the pending start isn't stored, as `magicLink` and the other endpoints do,
and `/cross-domain/oauth/start`, a top-level navigation, redirects to the error
callback URL with `state_generation_error`, Better Auth's code for an OAuth
state it couldn't store. They already failed closed later (`Invalid state`, or
no session handed off); failing at the write says why. Requiring the binding at
redemption was considered instead, but magic link tokens have no binding, so the
token can't tell which flow it came from; refusing to hand it out covers both.

**JWT keys saved without an algorithm get it from the key, as in Better Auth.**
Since 1.7.30 and 1.7.31, Better Auth's `jwt` plugin reads the algorithm of a key
saved before the `alg` column from its curve (`EdDSA` for Ed25519, `ES256` for
P-256, `ES512` for P-521), and RS256 for RSA keys unless the configured
algorithm is PS256. The `convex` plugin still counted every such key as the
algorithm Convex uses. With EdDSA keys from before a switch to a `customJwt`
RS256 provider (or the other way round), `getLatestJwks` could export an old key
labelled with the wrong algorithm, and `rotateKeys` deleted keys that weren't
Convex's. The plugin and the static JWKS in `getAuthConfigProvider` now use the
same rule; Better Auth doesn't export its `getKeyAlg`, so it's copied.

**Tested with Better Auth 1.7.26 to 1.7.31**, with the unit tests and the
end-to-end tests on a local Convex backend. Nothing else needed a change:

- The new adapter tests in `@better-auth/test-utils` 1.7.31 pass: `contains`,
  `starts_with` and `ends_with` match `%` and `_` literally, and a `where`
  mixing AND and OR applies as (AND group) AND (OR group). Its case-insensitive
  suite isn't run, since the adapter rejects `mode: "insensitive"`.
- `findMany` with `select` drops unselected fields in Better Auth's adapter
  factory (1.7.31), which the adapter uses.
- The compact cookie cache is read only when its text matches what the server
  signed (1.7.31); the cross domain plugin passes the cookie through unchanged.
- User deletion and session revocation report failure when the row survives
  (1.7.28); the adapter deletes the row and the existing revocation tests pass.
- New RSA keys are 3072 bits (1.7.31), which Convex accepts for RS256.
- The component schema generated with `auth@1.7.31` only adds `jwks.customId`.

**Dependencies:** `jose` is now `^6.3.1` and `type-fest` `^6.0.3`, which is only
used inside the package, so the published types are the same. `convex-helpers`
stays at `^0.1.135`: it's tested with 0.1.140, but from 0.1.137 it asks for
Convex 1.49, and with the lower range apps on Convex 1.46 to 1.48 can install
0.1.136. The peer ranges of `convex` and `react` don't change.
