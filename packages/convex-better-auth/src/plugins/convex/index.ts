import type { BetterAuthPlugin, Session, User } from "better-auth";
import type { BetterAuthOptions } from "better-auth/minimal";
import {
  createAuthEndpoint,
  createAuthMiddleware,
  sessionMiddleware,
} from "better-auth/api";
import { parseSetCookieHeader } from "better-auth/cookies";
import { bearer as bearerPlugin } from "better-auth/plugins/bearer";
import { createJwk, jwt as jwtPlugin, signJWT } from "better-auth/plugins/jwt";
import type { JwtOptions, Jwk } from "better-auth/plugins/jwt";
import { omit } from "convex-helpers";
import type { AuthConfig, AuthProvider } from "convex/server";
import { z } from "zod";
import { getKeyAlg } from "../../utils/key-alg.js";
import type { KeyWithAlg } from "../../utils/key-alg.js";
import { VERSION } from "../../version.js";

export const JWT_COOKIE_NAME = "convex_jwt";

const getJwksAlg = (authProvider: AuthProvider) => {
  const isCustomJwt =
    "type" in authProvider && authProvider.type === "customJwt";
  if (isCustomJwt && authProvider.algorithm !== "RS256") {
    throw new Error("Only RS256 is supported for custom JWT with Better Auth");
  }
  return isCustomJwt ? "RS256" : "EdDSA";
};

// Id the first Convex key of an algorithm is created with, so that the
// component rejects a second one. Any fixed id works, it's never published: the
// component keeps it in customId and the kid is the row's own id. UUIDs, since
// Better Auth replaces any other id with `generateId: "uuid"`.
const CONVEX_KEY_ID: Record<ReturnType<typeof getJwksAlg>, string> = {
  EdDSA: "68735cb4-73c7-57ff-938d-12b69e24c86a",
  RS256: "9b505796-3378-529b-ba00-0552055c2c2c",
};
// Id for the key that follows another one, the same for concurrent requests.
// Derived like the ids above, as the old key can still hold one of them.
const nextConvexKeyId = async (alg: string, previousId: string) => {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`convex-signing-key:${alg}:${previousId}`)
  );
  const hex = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `5${hex.slice(13, 16)}`,
    `a${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
};

// Convex caches the JWKS for up to 10 minutes, plus a minute of margin
const JWKS_READ_SECONDS = 60 * 11;
// Clocks of Convex and of the server can differ a bit
const CLOCK_TOLERANCE_SECONDS = 60;
// Better Auth's default for how long an expired key is still published
const DEFAULT_GRACE_PERIOD_SECONDS = 60 * 60 * 24 * 30;

const isLiveKey = (key: Jwk) => !key.expiresAt || key.expiresAt > new Date();

// Key to sign with, from keys sorted newest first. Better Auth takes the newest
// live key, as it reads the keys again to verify, but Convex may not have read
// it yet. So a key that a gradual rotation stores for later, with a createdAt
// in the future, waits until then. And if there are several, such as one that
// Better Auth's jwt plugin stored with the same algorithm, it's the newest that
// Convex has read for sure, or else the oldest.
const pickSigningKey = (keys: Jwk[]): Jwk | undefined => {
  const live = keys.filter(isLiveKey);
  const started = live.filter((key) => key.createdAt <= new Date());
  const readSince = new Date(Date.now() - JWKS_READ_SECONDS * 1000);
  return (
    started.find((key) => key.createdAt <= readSince) ??
    started[started.length - 1] ??
    live[live.length - 1]
  );
};

// Module state only lasts for one function run on Convex
let didWarnCustomIdMissing = false;

// JWKS rows from the Convex adapter, and so from a static JWKS, hold dates as
// epoch millis, Better Auth's jwt plugin expects Date objects
const parseJwkDates = (key: Jwk): Jwk => ({
  ...key,
  createdAt: new Date(key.createdAt),
  ...(key.expiresAt != null ? { expiresAt: new Date(key.expiresAt) } : {}),
});

const parseAuthConfig = (authConfig: AuthConfig, opts: { jwks?: string }) => {
  const providerConfigs = authConfig.providers.filter(
    (provider) => provider.applicationID === "convex"
  );
  if (providerConfigs.length > 1) {
    throw new Error(
      "Multiple auth providers with applicationID 'convex' detected. Please use only one."
    );
  }
  const providerConfig = providerConfigs[0];
  if (!providerConfig) {
    throw new Error(
      "No auth provider with applicationID 'convex' found. Please add one to your auth config."
    );
  }
  if (!("type" in providerConfig) || providerConfig.type !== "customJwt") {
    return providerConfig;
  }

  const isDataUriJwks = providerConfig.jwks?.startsWith("data:text/");

  if (isDataUriJwks && !opts.jwks) {
    throw new Error(
      "Static JWKS detected in auth config, but missing from Convex plugin"
    );
  }
  if (!isDataUriJwks && opts.jwks) {
    // eslint-disable-next-line no-console
    console.warn(
      "Static JWKS provided to Convex plugin, but not to auth config. This adds an unnecessary network request for token verification."
    );
  }
  return providerConfig;
};

// The adapter hands dates to Better Auth as Date objects. JSON would turn them
// into ISO strings in the JWT, so keep them as epoch milliseconds, as they are
// stored in Convex and as the claims have always been.
const datesToMillis = (value: unknown): any => {
  if (value instanceof Date) {
    return value.getTime();
  }
  if (Array.isArray(value)) {
    return value.map(datesToMillis);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, datesToMillis(item)])
    );
  }
  return value;
};

// Whether a response expires a cookie, as Better Auth's expireCookie does:
// an empty value with Max-Age=0
const expiresCookie = (
  headers: Headers | undefined,
  name: string | undefined
) => {
  if (!name || !headers) {
    return false;
  }
  const expired = (entry: string) => {
    const [pair = "", ...attributes] = entry.split(";");
    return (
      pair.trim() === `${name}=` &&
      attributes.some((attribute) => /^\s*max-age=0\s*$/i.test(attribute))
    );
  };
  if (headers.getSetCookie().some(expired)) {
    return true;
  }
  // With crossDomain listed before this plugin, its after hook has already
  // moved the cookies to Set-Better-Auth-Cookie
  const moved = headers.get("set-better-auth-cookie");
  if (!moved) {
    return false;
  }
  const cookie = parseSetCookieHeader(moved).get(name);
  return Boolean(cookie && !cookie.value && cookie["max-age"] === 0);
};

export const convex = (opts: {
  /**
   * @param {AuthConfig} authConfig - Auth config from your Convex project.
   *
   * Typically found in `convex/auth.config.ts`.
   *
   * @example
   * ```ts
   * // convex/auth.config.ts
   * export default {
   *   providers: [getAuthConfigProvider({ jwks: process.env.JWKS })],
   * } satisfies AuthConfig;
   * ```
   *
   * @example
   * ```ts
   * // convex/auth.ts
   * import authConfig from './auth.config';
   * export const createAuth = (ctx: GenericCtx<DataModel>) => {
   *   return betterAuth({
   *     // ...
   *     plugins: [convex({ authConfig })],
   *   });
   * };
   * ```
   */
  authConfig: AuthConfig;
  /**
   * @param {Object} jwt - JWT options.
   * @param {number} jwt.expirationSeconds - JWT expiration seconds. Use this, not an `exp` in the payload.
   * @param {Function} jwt.definePayload - Function to define the JWT payload. `sessionId` and `iat` are added automatically.
   */
  jwt?: {
    expirationSeconds?: number;
    definePayload?: (session: {
      user: User & Record<string, any>;
      session: Session & Record<string, any>;
    }) => Promise<Record<string, any>> | Record<string, any> | undefined;
  };
  /**
   * @deprecated Use jwt.expirationSeconds instead.
   */
  jwtExpirationSeconds?: number;
  /**
   * @param {string} jwks - Optional static JWKS to avoid fetching from the database.
   *
   * This should be a stringified document from the Better Auth JWKS table. You
   * can create one in the console.
   *
   * @example
   * ```ts
   * // convex/auth.ts
   * export const rotateKeys = internalAction({
   *   args: {},
   *   handler: async (ctx) => {
   *     const auth = createAuth(ctx)
   *     return await auth.api.rotateKeys()
   *   },
   * })
   * ```
   * Run the action and set the JWKS environment variable
   *
   * ```bash
   * npx convex run auth:rotateKeys | npx convex env set JWKS
   * ```
   * Then use it in your auth config and Better Auth options:
   *
   * ```ts
   * // convex/auth.config.ts
   * export default {
   *   providers: [getAuthConfigProvider({ jwks: process.env.JWKS })],
   * } satisfies AuthConfig;
   *
   * // convex/auth.ts
   * export const createAuth = (ctx: GenericCtx<DataModel>) => {
   *   return betterAuth({
   *     // ...
   *     plugins: [convex({ authConfig, jwks: process.env.JWKS })],
   *   });
   * };
   * ```
   */
  jwks?: string;
  /**
   * @param {boolean} jwksRotateOnTokenGenerationError - Whether to rotate the JWKS on token generation error.
   *
   * Does nothing if a static JWKS is provided.
   *
   * Handles error that occurs when existing JWKS key does not match configured
   * algorithm, which will be common for 0.10 upgrades switching from EdDSA to RS256.
   *
   * @default false
   */
  jwksRotateOnTokenGenerationError?: boolean;
  /**
   * @param {BetterAuthOptions} options - Better Auth options. Not required,
   * currently used to pass the basePath to the OpenID configuration.
   */
  options?: BetterAuthOptions;
}) => {
  const jwtExpirationSeconds =
    opts.jwt?.expirationSeconds ?? opts.jwtExpirationSeconds ?? 60 * 15;
  // How long a replaced key is still published. Better Auth's default is 30
  // days, but it's only needed until the last JWTs signed with it expire. A
  // custom payload can set its own exp, so then it's at least the default.
  const keyGraceSeconds = Math.max(
    jwtExpirationSeconds + CLOCK_TOLERANCE_SECONDS,
    opts.jwt?.definePayload ? DEFAULT_GRACE_PERIOD_SECONDS : 0
  );
  const providerConfig = parseAuthConfig(opts.authConfig, opts);

  const jwtOptions = {
    jwt: {
      issuer: `${process.env.CONVEX_SITE_URL}`,
      audience: "convex",
      expirationTime: `${jwtExpirationSeconds}s`,
      definePayload: async ({ user, session }) => ({
        ...datesToMillis(
          opts.jwt?.definePayload
            ? await opts.jwt.definePayload({ user, session })
            : omit(user, ["id", "image"])
        ),
        sessionId: session.id,
        iat: Math.floor(Date.now() / 1000),
      }),
    },
    jwks: {
      keyPairConfig: {
        alg: getJwksAlg(providerConfig),
      },
      ...(opts.jwks ? {} : { gracePeriod: keyGraceSeconds }),
    },
  } satisfies JwtOptions;
  const jwks: Jwk[] | undefined = opts.jwks
    ? JSON.parse(opts.jwks).map(parseJwkDates)
    : undefined;
  const alg = jwtOptions.jwks.keyPairConfig.alg;
  // The jwks table can also hold keys of Better Auth's jwt plugin, used by
  // oauthProvider, in another algorithm.
  const isConvexKey = (key: KeyWithAlg) => getKeyAlg(key, alg) === alg;
  const findConvexKeys = async (ctx: {
    context: { adapter: { findMany: (args: any) => Promise<unknown> } };
  }) =>
    (
      (await ctx.context.adapter.findMany({
        model: "jwks",
        sortBy: { field: "createdAt", direction: "desc" },
      })) as Jwk[]
    )
      .filter(isConvexKey)
      .map(parseJwkDates);
  // Stores a new Convex key, or returns the one a concurrent request stored
  // first. Better Auth's jwt plugin reads the keys and creates one if there's
  // none, so concurrent first requests create several. It can afford that, as
  // it reads the keys again to verify, but Convex caches the JWKS for up to 10
  // minutes and rejects tokens signed with a key created after it was read.
  // Same steps as Better Auth's createOrFindVerification: a fixed id makes the
  // first insert win, and the others read the winner.
  const createConvexKey = async (
    webKey: Omit<Jwk, "id">,
    ctx: Parameters<typeof createJwk>[0],
    // The key this one follows, and when it starts signing
    {
      previous,
      createdAt = new Date(),
    }: { previous?: Jwk; createdAt?: Date } = {}
  ): Promise<Jwk> => {
    const { adapter } = ctx.context;
    const data = { ...webKey, createdAt };
    const createRow = (id?: string) =>
      adapter.create<Omit<Jwk, "id">, Jwk>({
        model: "jwks",
        data: { ...data, ...(id ? { id } : {}) } as typeof data,
        ...(id ? { forceAllowId: true } : {}),
      });
    // The Convex adapter only checks the chosen id. Others make it the row's
    // id, so a rotated key would keep the kid of the old one.
    if (adapter.id !== "convex") {
      return await createRow();
    }
    const id = previous
      ? await nextConvexKeyId(alg, previous.id)
      : CONVEX_KEY_ID[alg];
    try {
      return await createRow(id);
    } catch (error) {
      const keys = await findConvexKeys(ctx);
      const stored = keys.find(
        (key) =>
          isLiveKey(key) && (!previous || key.createdAt > previous.createdAt)
      );
      if (stored) {
        return stored;
      }
      // The id is held by an expired key
      const [newest] = keys;
      if (newest && newest.id !== previous?.id) {
        return await createConvexKey(webKey, ctx, {
          previous: newest,
          createdAt,
        });
      }
      // Local Install schemas generated before jwks had customId
      if (!/has no customId field/.test(String(error))) {
        throw error;
      }
      if (!didWarnCustomIdMissing) {
        didWarnCustomIdMissing = true;
        // eslint-disable-next-line no-console
        console.warn(
          "[convex-better-auth] The jwks table has no customId field, so concurrent requests can create several signing keys, and Convex rejects tokens signed with the later ones for up to 10 minutes. Regenerate the Better Auth schema (Local Install)."
        );
      }
      return await createRow();
    }
  };
  const jwt = jwtPlugin({
    ...jwtOptions,
    adapter: {
      createJwk: async (webKey, ctx) => {
        if (opts.jwks) {
          throw new Error("Not implemented");
        }
        return await createConvexKey(webKey, ctx);
      },
      getJwks: async (ctx) => {
        if (opts.jwks) {
          return jwks;
        }
        // TODO: remove when date parsing for jwks adapter is fixed upstream
        const keys: Jwk[] = await ctx.context.adapter.findMany<Jwk>({
          model: "jwks",
          sortBy: {
            field: "createdAt",
            direction: "desc",
          },
        });
        return keys.map(parseJwkDates);
      },
    },
  });
  const deleteConvexKeys = async (
    ctx: Parameters<typeof findConvexKeys>[0] & {
      context: { adapter: { deleteMany: (args: any) => Promise<unknown> } };
    }
  ) => {
    const ids = (await findConvexKeys(ctx)).map((key) => key.id);
    if (ids.length > 0) {
      await ctx.context.adapter.deleteMany({
        model: "jwks",
        where: [{ field: "id", operator: "in", value: ids }],
      });
    }
  };
  // With alg set, Better Auth doesn't default the static key to EdDSA.
  // Dates as millis, since Convex functions can't return Date objects.
  const exportKey = (key: Jwk | undefined) => datesToMillis([{ ...key, alg }]);
  // Latest Convex key, created if there's none, for static JWKS output
  const latestConvexKey = async (ctx: Parameters<typeof createJwk>[0]) => {
    const newest = async () => (await findConvexKeys(ctx)).find(isLiveKey);
    let key = await newest();
    if (!key) {
      // Not jwt.options: with a static JWKS, this creates the next one
      await createJwk(ctx, {
        ...jwtOptions,
        adapter: { createJwk: (webKey) => createConvexKey(webKey, ctx) },
      });
      key = await newest();
    }
    return exportKey(key);
  };
  // Publishes the next key while the current one keeps signing, so Convex has
  // read it by the time tokens are signed with it. Storing the next key, with
  // the time it starts signing as its createdAt, is all it takes: concurrent
  // rotations get the key and time stored first, and if it fails nothing
  // changes. The keys it replaces then get that time as expiresAt, as in Better
  // Auth's key rotation, and are published for gracePeriod after it. If only
  // that fails, the call throws but the switch still happens: the old key stays
  // published until another call gives it its expiresAt.
  const rotateGradually = async (
    ctx: Parameters<typeof createJwk>[0],
    delaySeconds: number
  ) => {
    const { adapter } = ctx.context;
    const current = (await findConvexKeys(ctx)).find(isLiveKey);
    if (!current) {
      return await latestConvexKey(ctx);
    }
    // Already rotating: changing when the next key starts signing could be too
    // early for Convex
    const next =
      current.createdAt > new Date()
        ? current
        : await createJwk(ctx, {
            ...jwtOptions,
            adapter: {
              // Runs once the key pair is generated, which can take seconds
              createJwk: (webKey) =>
                createConvexKey(webKey, ctx, {
                  previous: current,
                  createdAt: new Date(Date.now() + delaySeconds * 1000),
                }),
            },
          });
    // Read again, as rotateKeys() can have replaced the keys in the meantime
    const keys = await findConvexKeys(ctx);
    const stored = keys.find((key) => key.id === next.id);
    if (!stored) {
      return await latestConvexKey(ctx);
    }
    const replaced = keys.filter(
      (key) =>
        isLiveKey(key) &&
        key.createdAt < stored.createdAt &&
        key.expiresAt?.getTime() !== stored.createdAt.getTime()
    );
    if (replaced.length > 0) {
      await adapter.updateMany({
        model: "jwks",
        where: [
          { field: "id", operator: "in", value: replaced.map((key) => key.id) },
        ],
        update: { expiresAt: stored.createdAt },
      });
    }
    // Convex no longer gets these, but Better Auth's jwt plugin may have signed
    // with them too: without a key of its own algorithm, it takes the latest.
    // It publishes them for 30 days by default.
    const rowGraceSeconds = Math.max(
      keyGraceSeconds,
      DEFAULT_GRACE_PERIOD_SECONDS
    );
    const unused = keys.filter(
      (key) =>
        key.expiresAt &&
        key.expiresAt.getTime() + rowGraceSeconds * 1000 < Date.now()
    );
    if (unused.length > 0) {
      await adapter.deleteMany({
        model: "jwks",
        where: [
          { field: "id", operator: "in", value: unused.map((key) => key.id) },
        ],
      });
    }
    return exportKey(stored);
  };
  // Signs the Convex JWT for a session, as Better Auth's jwt plugin does in
  // getJwtToken. The algorithm is pinned, as oauthProvider does, so a key of
  // another algorithm in the table isn't used.
  const signConvexJwt = async (
    ctx: Parameters<typeof signJWT>[0],
    session: { user: User & Record<string, any>; session: Session }
  ) =>
    await signJWT(ctx, {
      options: opts.jwks
        ? jwt.options
        : {
            ...jwt.options,
            adapter: {
              ...jwt.options.adapter,
              getJwks: async () => {
                const key = pickSigningKey(await findConvexKeys(ctx));
                // Without expiresAt, so Better Auth doesn't find it expired a
                // moment later and creates another key
                return key ? [{ ...key, expiresAt: undefined }] : [];
              },
            },
          },
      payload: {
        iat: Math.floor(Date.now() / 1000),
        ...(await jwtOptions.jwt.definePayload(session)),
        sub: session.user.id,
      },
      signingAlgorithm: alg,
    });
  // Bearer plugin converts the session token to a cookie
  // for cross domain social login after code verification,
  // and is required for the headers() helper to work.
  const bearer = bearerPlugin();
  const schema = {
    user: {
      fields: { userId: { type: "string", required: false, input: false } },
    } as const,
    ...jwt.schema,
  };

  return {
    id: "convex",
    version: VERSION,
    init: (ctx) => {
      const { options, logger: _logger } = ctx;
      if (options.basePath !== "/api/auth" && !opts.options?.basePath) {
        // eslint-disable-next-line no-console
        console.warn(
          `Better Auth basePath set to ${options.basePath} but no basePath is set in the Convex plugin. This is probably a mistake.`
        );
      }
      if (
        opts.options?.basePath &&
        options.basePath !== opts.options?.basePath
      ) {
        // eslint-disable-next-line no-console
        console.warn(
          `Better Auth basePath ${options.basePath} does not match Convex plugin basePath ${opts.options?.basePath}. This is probably a mistake.`
        );
      }
    },
    hooks: {
      before: [
        ...bearer.hooks.before,
        // In query context, no writes can succeed. No-op adapter write
        // methods and session refresh to prevent errors from fire-and-forget
        // side effects in Better Auth plugins (session cleanup, expired
        // api-key deletion, org state correction, etc.).
        {
          matcher: (ctx) => {
            return !ctx.context.adapter.options?.isRunMutationCtx;
          },
          handler: createAuthMiddleware(async (ctx) => {
            ctx.query = { ...ctx.query, disableRefresh: true };
            ctx.context.internalAdapter.deleteSession = async (
              ..._args: any[]
            ) => {
              //skip
            };
            const knownSafePaths = new Set(["/api-key/list", "/api-key/get"]);
            const noopWrite = (method: string) => {
              return async (..._args: any[]) => {
                if (ctx.path && !knownSafePaths.has(ctx.path)) {
                  // eslint-disable-next-line no-console
                  console.warn(
                    `[convex-better-auth] Write operation "${method}" skipped in query context for ${ctx.path}`
                  );
                }
                return 0;
              };
            };
            ctx.context.adapter.create = noopWrite("create") as any;
            ctx.context.adapter.update = noopWrite("update") as any;
            ctx.context.adapter.updateMany = noopWrite("updateMany") as any;
            ctx.context.adapter.delete = noopWrite("delete") as any;
            ctx.context.adapter.deleteMany = noopWrite("deleteMany") as any;
            // The other writes above are side effects whose callers don't
            // depend on them (session cleanup, deleting an expired key), so
            // skipping them leaves the read the caller asked for intact.
            // consumeOne and incrementOne decide the caller's next step:
            // returning a row would accept a token or a request without
            // recording it, and null, a miss, makes some callers retry
            // forever (@better-auth/api-key rate limiting). So they fail, as
            // the adapter does for writes outside a mutation.
            const atomicWriteInQuery = (method: string) => async () => {
              throw new Error(
                `[convex-better-auth] "${method}" can't run in a query${ctx.path ? ` (${ctx.path})` : ""}. Call this Better Auth endpoint from a mutation, an action or an HTTP action.`
              );
            };
            ctx.context.adapter.consumeOne = atomicWriteInQuery("consumeOne");
            ctx.context.adapter.incrementOne =
              atomicWriteInQuery("incrementOne");
            return { context: ctx };
          }),
        },
      ],
      after: [
        {
          // Like Better Auth's jwt plugin, which signs only in /token and in
          // a /get-session hook, never on sign-in. A sign-in hook would sign
          // before a later plugin such as twoFactor could cancel the session.
          matcher: (ctx) => ctx.path === "/get-session",
          handler: createAuthMiddleware(async (ctx) => {
            const jwtCookie = ctx.context.createAuthCookie(JWT_COOKIE_NAME, {
              maxAge: jwtExpirationSeconds,
            });
            // The response, not ctx.context.session: getSession sets the
            // context before rejecting an expired session, and the response
            // holds the session as returned to the client.
            const returned = ctx.context.returned as
              | { session?: Session; user?: User }
              | null
              | undefined;
            if (!returned?.session || !returned.user) {
              ctx.setCookie(jwtCookie.name, "", {
                ...jwtCookie.attributes,
                maxAge: 0,
              });
              return;
            }
            try {
              const token = await signConvexJwt(ctx, {
                session: returned.session,
                user: returned.user,
              });
              ctx.setCookie(jwtCookie.name, token, jwtCookie.attributes);
            } catch {
              // Signing needs a key, and in query context a missing key
              // can't be created. /convex/token signs one when asked.
            }
          }),
        },
        {
          // Sign-out, any request that starts a new session, such as a
          // sign-in or a 2FA verification, and any response that expires
          // the session cookie: drop the JWT of the previous session, as
          // Better Auth's deleteSessionCookie drops the cookies derived from
          // the session (session_data, account_data). twoFactor holds a
          // sign-in that way, clearing newSession, so with twoFactor before
          // this plugin the new session isn't visible here.
          // /get-session or /convex/token sets the new one. /get-session
          // handles its own cookie above.
          matcher: (ctx) => {
            return Boolean(
              ctx.path?.startsWith("/sign-out") ||
              ctx.path?.startsWith("/delete-user") ||
              (ctx.path !== "/get-session" &&
                (ctx.context.newSession ||
                  expiresCookie(
                    ctx.context.responseHeaders,
                    ctx.context.authCookies?.sessionToken.name
                  )))
            );
          },
          handler: createAuthMiddleware(async (ctx) => {
            const jwtCookie = ctx.context.createAuthCookie(JWT_COOKIE_NAME, {
              maxAge: 0,
            });
            ctx.setCookie(jwtCookie.name, "", jwtCookie.attributes);
          }),
        },
      ],
    },
    // Endpoint keys are unique across Better Auth's plugins, as theirs are.
    // Better Auth merges every plugin's endpoints by key, so a shared key
    // (getToken and getJwks in the jwt plugin, getOpenIdConfig in
    // oauth-provider) silently replaces the other plugin's endpoint.
    endpoints: {
      getConvexOpenIdConfig: createAuthEndpoint(
        "/convex/.well-known/openid-configuration",
        {
          method: "GET",
          metadata: {
            isAction: false,
          },
          // TODO: properly type this
        },
        async (ctx) => {
          // OpenID Connect discovery for the tokens /convex/token issues.
          // Convex reads only `issuer` and `jwks_uri`, the rest is what the
          // spec requires. The plugin isn't an authorization server, so no
          // authorization, token or userinfo endpoint is listed (the
          // oidcProvider plugin that served /oauth2/* is gone since Better
          // Auth 1.7), and the algorithm is the one the JWT is signed with.
          return ctx.json({
            issuer: `${process.env.CONVEX_SITE_URL}`,
            jwks_uri: `${process.env.CONVEX_SITE_URL}${opts.options?.basePath ?? "/api/auth"}/convex/jwks`,
            response_types_supported: ["id_token"],
            subject_types_supported: ["public"],
            id_token_signing_alg_values_supported: [alg],
            // Claims every token carries: those the jwt plugin always sets,
            // and iat and sessionId from definePayload above. The rest of
            // the payload depends on definePayload (by default the user's
            // fields), so it isn't listed.
            claims_supported: ["sub", "iss", "aud", "exp", "iat", "sessionId"],
          });
        }
      ),
      getConvexJwks: createAuthEndpoint(
        "/convex/jwks",
        {
          method: "GET",
          metadata: {
            openapi: {
              description: "Get the JSON Web Key Set",
              responses: {
                "200": {
                  description: "JSON Web Key Set retrieved successfully",
                  content: {
                    "application/json": {
                      schema: {
                        type: "object",
                        properties: {
                          keys: {
                            type: "array",
                            description: "Array of public JSON Web Keys",
                            items: {
                              type: "object",
                              properties: {
                                kid: {
                                  type: "string",
                                  description:
                                    "Key ID uniquely identifying the key, corresponds to the 'id' from the stored Jwk",
                                },
                                kty: {
                                  type: "string",
                                  description:
                                    "Key type (e.g., 'RSA', 'EC', 'OKP')",
                                },
                                alg: {
                                  type: "string",
                                  description:
                                    "Algorithm intended for use with the key (e.g., 'EdDSA', 'RS256')",
                                },
                                use: {
                                  type: "string",
                                  description:
                                    "Intended use of the public key (e.g., 'sig' for signature)",
                                  enum: ["sig"],
                                  nullable: true,
                                },
                                n: {
                                  type: "string",
                                  description:
                                    "Modulus for RSA keys (base64url-encoded)",
                                  nullable: true,
                                },
                                e: {
                                  type: "string",
                                  description:
                                    "Exponent for RSA keys (base64url-encoded)",
                                  nullable: true,
                                },
                                crv: {
                                  type: "string",
                                  description:
                                    "Curve name for elliptic curve keys (e.g., 'Ed25519', 'P-256')",
                                  nullable: true,
                                },
                                x: {
                                  type: "string",
                                  description:
                                    "X coordinate for elliptic curve keys (base64url-encoded)",
                                  nullable: true,
                                },
                                y: {
                                  type: "string",
                                  description:
                                    "Y coordinate for elliptic curve keys (base64url-encoded)",
                                  nullable: true,
                                },
                              },
                              required: ["kid", "kty", "alg"],
                            },
                          },
                        },
                        required: ["keys"],
                      },
                    },
                  },
                },
              },
            },
          },
        },
        async (ctx) => {
          const getKeys = async () =>
            (
              await jwt.endpoints.getJwks({
                ...ctx,
                asResponse: false,
                returnHeaders: false,
                returnStatus: false,
              })
            ).keys.filter(isConvexKey);
          // Only the keys Convex JWTs are signed with
          let keys = await getKeys();
          if (keys.length === 0 && !opts.jwks) {
            await createJwk(ctx, jwt.options);
            keys = await getKeys();
          }
          return ctx.json({ keys });
        }
      ),
      getLatestJwks: createAuthEndpoint(
        // This path is inaccessible due to SERVER_ONLY: true, it's here to
        // avoid errors that occur in all matchers when path is undefined.
        "/convex/latest-jwks",
        {
          isAction: true,
          method: "POST",
          metadata: {
            SERVER_ONLY: true,
            openapi: {
              description:
                "Delete and regenerate JWKS, and return the new JWKS for static usage",
            },
          },
        },
        async (ctx) => {
          return await latestConvexKey(ctx);
        }
      ),
      rotateKeys: createAuthEndpoint(
        // This path is inaccessible due to SERVER_ONLY: true, it's here to
        // avoid errors that occur in all matchers when path is undefined.
        "/convex/rotate-keys",
        {
          isAction: true,
          method: "POST",
          body: z
            .object({
              /**
               * Keep signing with the current key until Convex has read the new
               * one, so no request is rejected. Not for a leaked key, which
               * stays valid until its last JWTs expire.
               */
              gradual: z.boolean().optional(),
              /**
               * With `gradual`, seconds until the new key signs. Has to be
               * longer than Convex caches the JWKS (10 minutes by default).
               *
               * @default 660
               */
              delaySeconds: z.number().int().positive().optional(),
            })
            .refine((body) => body.gradual || body.delaySeconds === undefined, {
              message: "delaySeconds needs gradual: true",
            })
            .optional(),
          metadata: {
            SERVER_ONLY: true,
            openapi: {
              description:
                "Replace the signing key, at once or gradually, and return the new JWKS for static usage",
            },
          },
        },
        async (ctx) => {
          if (ctx.body?.gradual) {
            if (opts.jwks) {
              throw new Error(
                "Gradual rotation needs the JWKS from the database, but the Convex plugin has a static one. Call rotateKeys() without gradual and update the static JWKS."
              );
            }
            return await rotateGradually(
              ctx,
              ctx.body.delaySeconds ?? JWKS_READ_SECONDS
            );
          }
          // Keys of other plugins, such as Better Auth's jwt plugin, stay
          await deleteConvexKeys(ctx);
          return await latestConvexKey(ctx);
        }
      ),
      getConvexToken: createAuthEndpoint(
        "/convex/token",
        {
          method: "GET",
          requireHeaders: true,
          use: [sessionMiddleware],
          metadata: {
            openapi: {
              description: "Get a JWT token",
              responses: {
                200: {
                  description: "Success",
                  content: {
                    "application/json": {
                      schema: {
                        type: "object",
                        properties: {
                          token: {
                            type: "string",
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        async (ctx) => {
          const runEndpoint = async () => {
            const token = await signConvexJwt(ctx, ctx.context.session);
            const jwtCookie = ctx.context.createAuthCookie(JWT_COOKIE_NAME, {
              maxAge: jwtExpirationSeconds,
            });
            ctx.setCookie(jwtCookie.name, token, jwtCookie.attributes);
            return ctx.json({ token });
          };
          try {
            return await runEndpoint();
          } catch (error: any) {
            // If alg config has changed and no longer matches one or more keys,
            // roll the keys
            if (!opts.jwks && error?.code === "ERR_JOSE_NOT_SUPPORTED") {
              if (opts.jwksRotateOnTokenGenerationError) {
                await deleteConvexKeys(ctx);
                return await runEndpoint();
              }
              // eslint-disable-next-line no-console
              console.error(
                "Try temporarily setting jwksRotateOnTokenGenerationError: true on the Convex Better Auth plugin."
              );
            }
            throw error;
          }
        }
      ),
    },
    schema,
  } satisfies BetterAuthPlugin;
};
