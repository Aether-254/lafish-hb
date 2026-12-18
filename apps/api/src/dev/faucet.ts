// hb-dev only: the faucet of a public test site. Someone signed in takes
// test 🐟额 and test 三方积分 a few times a day, joins or leaves PLUS, and is
// signed in at the mock Credit (payments/credit.ts).
// Everything answers 404 unless DEV_FAUCET is "true", and always on the
// production site.
import { Hono } from "hono";
import { ActivityError } from "../activities/errors";
import { getOptionalSession, requireProtectedMutation } from "../auth/session";
import { adjustBalance } from "../balance/ledger";
import type { ApiBindings, ApiContext } from "../env";
import { creditOrigin, mockCredit } from "../payments/credit";
import { faucetPage } from "./page";

/** Each kind: how much at a time, how often a day (Beijing time). */
const FAUCET = {
  fish: { amount: "50.00", perDay: 3 },
  points: { amount: 1000, perDay: 3 },
} as const;
type Kind = keyof typeof FAUCET;

/** Not a user: the ledger's "who did it" for what the faucet adds. */
const ACTOR = "hb-dev-faucet";

function faucetOn(env: ApiBindings) {
  return (
    env.DEV_FAUCET === "true" &&
    env.APP_ORIGIN !== undefined &&
    env.APP_ORIGIN !== "https://hb.lafi.sh"
  );
}

const today = () =>
  new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);

/**
 * Counts one of today's, in one statement (two at once never pass the
 * limit), then adds; when the adding fails, the count is given back.
 */
async function taking<T>(
  env: ApiBindings,
  userId: string,
  kind: Kind,
  add: () => Promise<T>,
) {
  const day = today();
  const { perDay } = FAUCET[kind];
  const row = await env.DB.prepare(
    `INSERT INTO dev_faucet (user_id,kind,day,count) VALUES (?1,?2,?3,1)
      ON CONFLICT(user_id,kind,day) DO UPDATE SET count=count+1 WHERE count<?4
      RETURNING count`,
  )
    .bind(userId, kind, day, perDay)
    .first<{ count: number }>();
  if (!row)
    throw new ActivityError(
      429,
      "FAUCET_DRY",
      `今天已经领过 ${perDay} 次了，明天再来。`,
    );
  try {
    return await add();
  } catch (error) {
    await env.DB.prepare(
      "UPDATE dev_faucet SET count=count-1 WHERE user_id=? AND kind=? AND day=? AND count>0",
    )
      .bind(userId, kind, day)
      .run();
    throw error;
  }
}

async function stateOf(env: ApiBindings, userId: string) {
  const [used, account, member, person] = await env.DB.batch<
    Record<string, unknown>
  >([
    env.DB.prepare(
      "SELECT kind,count FROM dev_faucet WHERE user_id=? AND day=?",
    ).bind(userId, today()),
    env.DB.prepare(
      "SELECT available_minor FROM balance_accounts WHERE user_id=?",
    ).bind(userId),
    env.DB.prepare("SELECT 1 FROM balance_members WHERE user_id=?").bind(
      userId,
    ),
    env.DB.prepare("SELECT external_id FROM users WHERE id=?").bind(userId),
  ]);
  const linuxDoId = String(person?.results[0]?.external_id ?? "");
  const left = (kind: Kind) =>
    FAUCET[kind].perDay -
    Number(used?.results.find((row) => row.kind === kind)?.count ?? 0);
  const minor = Number(account?.results[0]?.available_minor ?? 0);
  return {
    plus: (member?.results.length ?? 0) > 0,
    fish: {
      available: (minor / 100).toFixed(2),
      each: FAUCET.fish.amount,
      left: left("fish"),
    },
    points: {
      each: String(FAUCET.points.amount),
      left: left("points"),
      open: env.POINTS !== undefined,
    },
    linuxDoId,
    account: (await env.POINTS?.account(linuxDoId)) ?? null,
    credit: mockCredit(env) ? creditOrigin(env) : null,
  };
}

export const devRoutes = new Hono<ApiContext>()
  .use("/dev/*", async (c, next) => {
    if (!faucetOn(c.env)) return c.notFound();
    c.header("Cache-Control", "no-store");
    return next();
  })
  .get("/dev/faucet", (c) => {
    const nonce = crypto.randomUUID();
    c.header(
      "Content-Security-Policy",
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    );
    return c.html(faucetPage(nonce));
  })
  .get("/dev/state", async (c) => {
    const session = await getOptionalSession(c);
    if (!session) return c.json({ user: null });
    return c.json({
      user: { username: session.user.username },
      csrfToken: session.csrfToken,
      ...(await stateOf(c.env, session.user.id)),
    });
  })
  .post("/dev/fish", async (c) => {
    const { user } = await requireProtectedMutation(c);
    await taking(c.env, user.id, "fish", () =>
      adjustBalance(c.env, ACTOR, user.id, {
        requestId: crypto.randomUUID(),
        direction: "add",
        amount: FAUCET.fish.amount,
        reason: "测试站水龙头",
      }),
    );
    return c.json(await stateOf(c.env, user.id));
  })
  // 开通 and 退出 PLUS; doing either twice changes nothing.
  .put("/dev/plus", async (c) => {
    const { user } = await requireProtectedMutation(c);
    await c.env.DB.prepare(
      "INSERT INTO balance_members (user_id,created_at) VALUES (?,?) ON CONFLICT(user_id) DO NOTHING",
    )
      .bind(user.id, Date.now())
      .run();
    return c.json(await stateOf(c.env, user.id));
  })
  .delete("/dev/plus", async (c) => {
    const { user } = await requireProtectedMutation(c);
    await c.env.DB.prepare("DELETE FROM balance_members WHERE user_id=?")
      .bind(user.id)
      .run();
    return c.json(await stateOf(c.env, user.id));
  })
  // The account and key at the test issuer, for whoever is signed in here.
  .post("/dev/points", async (c) => {
    const { user } = await requireProtectedMutation(c);
    const issuer = c.env.POINTS;
    if (!issuer)
      throw new ActivityError(503, "NO_ISSUER", "这里没有接测试积分。");
    const row = await c.env.DB.prepare(
      "SELECT external_id FROM users WHERE id=?",
    )
      .bind(user.id)
      .first<{ external_id: string }>();
    if (!row)
      throw new ActivityError(404, "USER_NOT_FOUND", "没有找到你的账号。");
    await taking(c.env, user.id, "points", () =>
      issuer.grant(row.external_id, user.username, FAUCET.points.amount * 100),
    );
    return c.json(await stateOf(c.env, user.id));
  })
  // Who is signed in here, to the mock Credit's /callback with a code.
  .get("/dev/credit", async (c) => {
    const state = c.req.query("state") ?? "";
    const mock = mockCredit(c.env);
    if (!mock || !/^[\w-]{1,64}$/.test(state)) return c.notFound();
    const session = await getOptionalSession(c);
    if (!session)
      return c.redirect(
        `/api/auth/login?returnTo=${encodeURIComponent(`/api/dev/credit?state=${state}`)}`,
      );
    const row = await c.env.DB.prepare(
      "SELECT external_id FROM users WHERE id=?",
    )
      .bind(session.user.id)
      .first<{ external_id: string }>();
    if (!row) return c.notFound();
    const to = new URL("/callback", mock.origin);
    to.searchParams.set(
      "code",
      await mock.service.signIn(row.external_id, session.user.username),
    );
    to.searchParams.set("state", state);
    return c.redirect(to.href);
  });
