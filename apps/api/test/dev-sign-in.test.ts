import { describe, expect, it } from "vitest";
import { maySignIn } from "../src/auth/oauth";

const person = (trustLevel: number | null, externalId = "7") => ({
  externalId,
  trustLevel,
});

describe("hb-dev's minimum trust level", () => {
  it("lets anyone in where it is not set", () => {
    expect(maySignIn({}, person(0))).toBe(true);
    expect(maySignIn({}, person(null))).toBe(true);
  });

  it("turns away those below it, and those whose level is unknown", () => {
    const env = { DEV_MIN_TRUST_LEVEL: "2", ADMIN_LINUX_DO_IDS: "1, 42" };
    expect(maySignIn(env, person(1))).toBe(false);
    expect(maySignIn(env, person(null))).toBe(false);
    expect(maySignIn(env, person(2))).toBe(true);
    expect(maySignIn(env, person(4))).toBe(true);
    expect(maySignIn(env, person(0, "42"))).toBe(true);
    expect(maySignIn(env, person(0, "4"))).toBe(false);
  });
});
