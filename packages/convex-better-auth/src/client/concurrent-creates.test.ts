/// <reference types="vite/client" />

import { afterEach, describe, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import { isUniqueViolation } from "@better-auth/core/db/internal";
import { betterAuth } from "better-auth/minimal";
import { emailOTP } from "better-auth/plugins/email-otp";
import { jwt } from "better-auth/plugins/jwt";
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from "jose";
import { getAuthConfigProvider } from "../auth-config.js";
import { api } from "../component/_generated/api.js";
import schema from "../component/schema.js";
import type { DataModel } from "../component/_generated/dataModel.js";
import { convex } from "../plugins/convex/index.js";
import { createClient } from "./index.js";

const ORIGIN = "http://localhost:3000";
const BASE = `${ORIGIN}/api/auth`;

// Better Auth lets a unique key pick the winner of concurrent creates: the
// loser recognizes the unique violation and reads the winner's row
// (createOrFindVerification), or retries with another value (device codes).
// These run Better Auth against the component's functions.
describe("concurrent creates", () => {
  const setup = (
    opts: {
      generateId?: "uuid";
      withJwt?: boolean;
      staticJwks?: string;
      // Runs instead of the component's create
      create?: (run: () => Promise<any>, args: any) => Promise<any>;
    } = {}
  ) => {
    vi.stubEnv("CONVEX_SITE_URL", ORIGIN);
    const t = convexTest(schema, import.meta.glob("../component/**/*.*s"));
    const ctx = {
      runQuery: t.query.bind(t),
      runMutation: (fn: any, args: any) => {
        const run = () => t.mutation(fn, args);
        return opts.create && args.input?.data ? opts.create(run, args) : run();
      },
    } as any;
    const client = createClient<DataModel>({ adapter: api.adapter } as any, {
      verbose: false,
    });
    const otps: string[] = [];
    const auth = betterAuth({
      baseURL: ORIGIN,
      secret: "concurrent-creates-test-secret-32-characters",
      database: client.adapter(ctx),
      emailAndPassword: { enabled: true },
      logger: { disabled: true },
      ...(opts.generateId
        ? { advanced: { database: { generateId: opts.generateId } } }
        : {}),
      plugins: [
        emailOTP({
          sendVerificationOTP: async ({ otp }) => {
            otps.push(otp);
          },
        }),
        convex({
          authConfig: { providers: [getAuthConfigProvider()] },
          jwks: opts.staticJwks,
        }),
        ...(opts.withJwt ? [jwt()] : []),
      ],
    });
    const rows = async () => (await auth.$context).adapter;
    const jwksRows = async () =>
      (await rows()).findMany<{ id: string; alg: string }>({ model: "jwks" });
    const signedIn = async () => {
      const res = await auth.handler(
        new Request(`${BASE}/sign-up/email`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            email: "user@example.com",
            password: "password-1234",
            name: "User",
          }),
        })
      );
      expect(res.status).toBe(200);
      const cookie = res.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; ");
      return async (path: string) => {
        const response = await auth.handler(
          new Request(`${BASE}${path}`, { headers: { cookie } })
        );
        expect(response.status, await response.clone().text()).toBe(200);
        return await response.json();
      };
    };
    return { auth, otps, rows, jwksRows, signedIn };
  };
  const kidOf = (token: string) => decodeProtectedHeader(token).kid;

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("reports a taken id or unique field as a unique violation Better Auth recognizes", async () => {
    const { rows } = setup();
    const adapter = await rows();
    const now = new Date();
    const verification = () =>
      adapter.create({
        model: "verification",
        data: {
          id: "Y2hvc2VuLWlk",
          identifier: "a",
          value: "b",
          expiresAt: now,
          createdAt: now,
          updatedAt: now,
        },
        forceAllowId: true,
      });
    await verification();
    const takenId = await verification().catch((error: unknown) => error);
    expect(isUniqueViolation(takenId)).toBe(true);

    const user = () =>
      adapter.create({
        model: "user",
        data: {
          name: "A",
          email: "taken@example.com",
          emailVerified: false,
          createdAt: now,
          updatedAt: now,
        },
      });
    await user();
    const takenEmail = await user().catch((error: unknown) => error);
    expect(isUniqueViolation(takenEmail)).toBe(true);
  });

  for (const generateId of [undefined, "uuid"] as const) {
    it(`sends the same valid code for concurrent email OTP requests${generateId ? ` with generateId: ${generateId}` : ""}`, async () => {
      const { auth, otps } = setup({ generateId });
      const post = (path: string, body: object) =>
        auth.handler(
          new Request(`${BASE}${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          })
        );
      const email = "otp@example.com";
      const sent = await Promise.all(
        [1, 2].map(() =>
          post("/email-otp/send-verification-otp", { email, type: "sign-in" })
        )
      );
      expect(sent.map((res) => res.status)).toEqual([200, 200]);
      expect(otps).toHaveLength(2);
      expect(otps[0]).toBe(otps[1]);
      const signIn = await post("/sign-in/email-otp", { email, otp: otps[0] });
      expect(signIn.status).toBe(200);
    });

    // Convex caches the JWKS for up to 10 minutes, so a second key created
    // after it was read signs tokens Convex rejects until the cache expires
    it(`creates one Convex key for concurrent first requests${generateId ? ` with generateId: ${generateId}` : ""}`, async () => {
      const { signedIn, jwksRows } = setup({ generateId });
      const get = await signedIn();
      const [a, b, session, published] = await Promise.all([
        get("/convex/token"),
        get("/convex/token"),
        get("/get-session"),
        get("/convex/jwks"),
      ]);
      expect(session.user.email).toBe("user@example.com");
      const keys = await jwksRows();
      expect(keys).toHaveLength(1);
      expect(kidOf(a.token)).toBe(keys[0]!.id);
      expect(kidOf(b.token)).toBe(keys[0]!.id);
      expect(published.keys.map((k: { kid: string }) => k.kid)).toEqual([
        keys[0]!.id,
      ]);
      for (const { token } of [a, b]) {
        await expect(
          jwtVerify(token, createLocalJWKSet(published), {
            algorithms: ["RS256"],
          })
        ).resolves.toBeTruthy();
      }
    });
  }

  it("signs with the stored key when a request that found none is late", async () => {
    let creates = 0;
    let release = () => {};
    const firstStored = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { signedIn, jwksRows } = setup({
      create: async (run, args) => {
        if (args.input.model !== "jwks") {
          return await run();
        }
        creates += 1;
        if (creates === 1) {
          const key = await run();
          release();
          return key;
        }
        await firstStored;
        return await run();
      },
    });
    const get = await signedIn();
    const late = Promise.all([get("/convex/token"), get("/convex/token")]);
    await firstStored;
    // What Convex caches when it validates the first token
    const cached = createLocalJWKSet(await get("/convex/jwks"));
    const tokens = [...(await late), await get("/convex/token")];
    expect(creates).toBe(2);
    for (const { token } of tokens) {
      await expect(jwtVerify(token, cached)).resolves.toBeTruthy();
    }
    expect(await jwksRows()).toHaveLength(1);
  });

  it("rotates to one new key, also when rotations and sign-ins overlap", async () => {
    const { auth, signedIn, jwksRows } = setup();
    const get = await signedIn();
    const before = kidOf((await get("/convex/token")).token);
    const [rotated] = await auth.api.rotateKeys();
    // A new kid, so nobody verifies with the old key under the same kid
    expect(rotated.id).not.toBe(before);
    expect((await jwksRows()).map((key) => key.id)).toEqual([rotated.id]);

    await Promise.all([
      auth.api.rotateKeys(),
      auth.api.rotateKeys(),
      get("/convex/token"),
    ]);
    const keys = await jwksRows();
    expect(keys).toHaveLength(1);
    expect(keys[0]!.id).not.toBe(rotated.id);
    expect(kidOf((await get("/convex/token")).token)).toBe(keys[0]!.id);
  });

  it("creates the next static JWKS while the current one is in use", async () => {
    const { auth } = setup();
    const staticJwks = JSON.stringify(await auth.api.getLatestJwks());
    const next = setup({ staticJwks });
    const [a, b] = await Promise.all([
      next.auth.api.getLatestJwks(),
      next.auth.api.getLatestJwks(),
    ]);
    expect(a[0].id).toBe(b[0].id);
    expect(a[0].publicKey).not.toBe(JSON.parse(staticJwks)[0].publicKey);
    expect(await next.jwksRows()).toHaveLength(1);
  });

  it("leaves the keys of Better Auth's jwt plugin alone", async () => {
    const { signedIn, jwksRows } = setup({ withJwt: true });
    const get = await signedIn();
    await get("/jwks");
    const [a, b] = await Promise.all([
      get("/convex/token"),
      get("/convex/token"),
    ]);
    expect(kidOf(a.token)).toBe(kidOf(b.token));
    const algs = (await jwksRows()).map((key) => key.alg).sort();
    expect(algs).toEqual(["EdDSA", "RS256"]);
  });

  it("still creates a key, with a warning, on a schema without jwks.customId", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { signedIn, jwksRows } = setup({
      create: async (run, args) => {
        if (args.input.model === "jwks" && args.input.data._id) {
          throw new Error(
            "Better Auth created a jwks with its own id, but the jwks table has no customId field. Regenerate the Better Auth schema."
          );
        }
        return await run();
      },
    });
    const get = await signedIn();
    const { token } = await get("/convex/token");
    expect((await jwksRows()).map((key) => key.id)).toEqual([kidOf(token)]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("Regenerate the Better Auth schema")
    );
  });

  it("doesn't hide other errors when storing the key", async () => {
    const { auth, jwksRows } = setup({
      create: async (run, args) => {
        if (args.input.model === "jwks") {
          throw new Error("write failed");
        }
        return await run();
      },
    });
    await expect(auth.api.getLatestJwks()).rejects.toThrow("write failed");
    expect(await jwksRows()).toHaveLength(0);
  });
});
