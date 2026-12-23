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
      (await rows()).findMany<{
        id: string;
        alg: string;
        expiresAt?: Date | null;
      }>({ model: "jwks" });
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

  // rotateKeys({ body: { gradual: true } }): Convex caches the JWKS for up to 10
  // minutes, so the next key is published before anything is signed with it
  describe("gradual rotation", () => {
    const MINUTE = 60 * 1000;
    const gradual = { body: { gradual: true } };
    const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
    const started = async (opts?: Parameters<typeof setup>[0]) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const test = setup(opts);
      const get = await test.signedIn();
      const sign = async () => (await get("/convex/token")).token as string;
      const jwks = async () => await get("/convex/jwks");
      const published = async () =>
        (await jwks()).keys.map((key: { kid: string }) => key.kid);
      const current = kidOf(await sign())!;
      return { ...test, get, sign, jwks, published, current };
    };

    afterEach(() => {
      vi.useRealTimers();
    });

    it("never signs with a key a 10 minute old JWKS doesn't have", async () => {
      const { auth, sign, jwks, current } = await started();
      // As Convex does: read again only once the copy is 10 minutes old. The
      // worst case is a rotation right after it was read.
      let cached = { at: Date.now(), keys: createLocalJWKSet(await jwks()) };
      const tokens: { token: string; at: number }[] = [];
      const rejected = async (keys: typeof cached.keys) => {
        const unexpired = tokens.filter(
          ({ at }) => Date.now() - at < 15 * MINUTE
        );
        const results = await Promise.allSettled(
          unexpired.map(({ token }) => jwtVerify(token, keys))
        );
        return results.filter((result) => result.status === "rejected");
      };
      await auth.api.rotateKeys(gradual);
      const kids = new Set<string>();
      for (let minute = 0; minute <= 40; minute += 2) {
        if (Date.now() - cached.at >= 10 * MINUTE) {
          cached = { at: Date.now(), keys: createLocalJWKSet(await jwks()) };
        }
        const token = await sign();
        kids.add(kidOf(token)!);
        tokens.push({ token, at: Date.now() });
        expect(await rejected(cached.keys), `minute ${minute}`).toEqual([]);
        later(2 * MINUTE);
      }
      expect(kids.size).toBe(2);
      expect([...kids][0]).toBe(current);
    });

    it("publishes both keys, then switches, then drops the old one", async () => {
      const { auth, sign, published, jwksRows, current } = await started();
      const [next] = await auth.api.rotateKeys(gradual);
      expect(next.id).not.toBe(current);
      expect(next.alg).toBe("RS256");
      expect((await published()).sort()).toEqual([current, next.id].sort());
      expect(kidOf(await sign())).toBe(current);

      later(11 * MINUTE - 1000);
      expect(kidOf(await sign())).toBe(current);
      later(1000);
      expect(kidOf(await sign())).toBe(next.id);
      // The last JWTs of the old key are valid for 15 minutes
      later(15 * MINUTE);
      expect(await published()).toContain(current);
      later(MINUTE + 1000);
      expect(await published()).toEqual([next.id]);
      expect(kidOf(await sign())).toBe(next.id);

      // The next rotation deletes the row
      const [third] = await auth.api.rotateKeys(gradual);
      expect((await jwksRows()).map((key) => key.id).sort()).toEqual(
        [next.id, third.id].sort()
      );
      expect(kidOf(await sign())).toBe(next.id);
      later(11 * MINUTE);
      expect(kidOf(await sign())).toBe(third.id);
    });

    it("waits delaySeconds, for deployments with another cache time", async () => {
      const { auth, sign, current } = await started();
      const [next] = await auth.api.rotateKeys({
        body: { gradual: true, delaySeconds: 3600 },
      });
      later(59 * MINUTE);
      expect(kidOf(await sign())).toBe(current);
      later(MINUTE);
      expect(kidOf(await sign())).toBe(next.id);

      for (const delaySeconds of [0, -1, 1.5]) {
        await expect(
          auth.api.rotateKeys({ body: { gradual: true, delaySeconds } })
        ).rejects.toThrow();
      }
      await expect(
        auth.api.rotateKeys({ body: { delaySeconds: 60 } })
      ).rejects.toThrow("delaySeconds needs gradual: true");
      expect(kidOf(await sign())).toBe(next.id);
    });

    for (const generateId of [undefined, "uuid"] as const) {
      it(`starts one rotation for concurrent and repeated calls${generateId ? ` with generateId: ${generateId}` : ""}`, async () => {
        const { auth, sign, jwksRows, current } = await started({ generateId });
        const results = await Promise.all([
          auth.api.rotateKeys(gradual),
          auth.api.rotateKeys(gradual),
          sign(),
          auth.api.rotateKeys(gradual),
        ]);
        expect(kidOf(results[2])).toBe(current);
        const next = results[0][0].id;
        expect(results[1][0].id).toBe(next);
        expect(results[3][0].id).toBe(next);
        expect(await jwksRows()).toHaveLength(2);

        // Halfway, a repeated call doesn't move the switch
        later(6 * MINUTE);
        expect((await auth.api.rotateKeys(gradual))[0].id).toBe(next);
        expect(await jwksRows()).toHaveLength(2);
        later(5 * MINUTE + 1000);
        expect(kidOf(await sign())).toBe(next);
      });
    }

    it("replaces both keys at once with rotateKeys() during a rotation", async () => {
      const { auth, sign, published, current } = await started();
      const [next] = await auth.api.rotateKeys(gradual);
      const [key] = await auth.api.rotateKeys();
      expect([current, next.id]).not.toContain(key.id);
      expect(await published()).toEqual([key.id]);
      expect(kidOf(await sign())).toBe(key.id);
    });

    it("keeps the current key when the next one can't be stored", async () => {
      let fail = false;
      const { auth, sign, jwksRows, current } = await started({
        create: async (run, args) => {
          if (fail && args.input.model === "jwks") {
            throw new Error("write failed");
          }
          return await run();
        },
      });
      fail = true;
      await expect(auth.api.rotateKeys(gradual)).rejects.toThrow(
        "write failed"
      );
      later(60 * MINUTE);
      expect(kidOf(await sign())).toBe(current);
      const [row] = await jwksRows();
      expect(row!.expiresAt ?? null).toBeNull();
      fail = false;
      const [next] = await auth.api.rotateKeys(gradual);
      expect(next.id).not.toBe(current);
      expect(kidOf(await sign())).toBe(current);
    });

    it("recovers when a rotation stopped before storing the next key", async () => {
      const { auth, rows, sign, jwksRows, current } = await started();
      const expire = async (ms: number) =>
        (await rows()).update({
          model: "jwks",
          where: [{ field: "id", value: current }],
          update: { expiresAt: new Date(Date.now() + ms) },
        });
      await expire(MINUTE);
      // Called again in time: a full rotation
      const [next] = await auth.api.rotateKeys(gradual);
      expect(next.id).not.toBe(current);
      later(10 * MINUTE);
      expect(kidOf(await sign())).toBe(current);
      await auth.api.rotateKeys();

      // Not called again: the next request creates the key, only one
      const [last] = await jwksRows();
      await (
        await rows()
      ).update({
        model: "jwks",
        where: [{ field: "id", value: last!.id }],
        update: { expiresAt: new Date(Date.now() - 1000) },
      });
      const [a, b] = await Promise.all([sign(), sign()]);
      expect(kidOf(a)).toBe(kidOf(b));
      expect(kidOf(a)).not.toBe(last!.id);
      expect((await auth.api.getLatestJwks())[0].id).toBe(kidOf(a));
      expect(await jwksRows()).toHaveLength(2);
    });

    it("creates the first key when there's none", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { auth, signedIn, jwksRows } = setup();
      const [key] = await auth.api.rotateKeys(gradual);
      const get = await signedIn();
      expect(kidOf((await get("/convex/token")).token)).toBe(key.id);
      expect(await jwksRows()).toHaveLength(1);
    });

    it("leaves the keys of Better Auth's jwt plugin alone", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { auth, signedIn, jwksRows } = setup({ withJwt: true });
      const get = await signedIn();
      // Before the Convex key exists, or the jwt plugin uses that one
      await get("/jwks");
      await get("/convex/token");
      await auth.api.rotateKeys(gradual);
      later(60 * MINUTE);
      await auth.api.rotateKeys(gradual);
      const other = (await jwksRows()).filter((key) => key.alg === "EdDSA");
      expect(other).toHaveLength(1);
      expect(other[0]!.expiresAt ?? null).toBeNull();
    });

    it("works on a schema without jwks.customId", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { auth, sign, jwksRows, current } = await started({
        create: async (run, args) => {
          if (args.input.model === "jwks" && args.input.data._id) {
            throw new Error("the jwks table has no customId field");
          }
          return await run();
        },
      });
      const [next] = await auth.api.rotateKeys(gradual);
      expect(await jwksRows()).toHaveLength(2);
      expect(kidOf(await sign())).toBe(current);
      later(11 * MINUTE);
      expect(kidOf(await sign())).toBe(next.id);
    });

    it("fails with a static JWKS", async () => {
      const { auth } = setup();
      const staticJwks = JSON.stringify(await auth.api.getLatestJwks());
      const next = setup({ staticJwks });
      await expect(next.auth.api.rotateKeys(gradual)).rejects.toThrow(
        "Gradual rotation needs the JWKS from the database"
      );
      expect(await next.jwksRows()).toHaveLength(0);
    });
  });
});
