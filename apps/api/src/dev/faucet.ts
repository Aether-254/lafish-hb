// hb-dev only: the faucet of a public test site. Someone signed in takes
// test 🐟额, test 三方积分, and test Credit (LDC) a few times a day, joins or
// leaves PLUS, and is signed in at serverless Credit (payments/credit.ts).
// Admins can toggle switches, per-claim amounts, and daily limits.
// Everything answers 404 unless DEV_FAUCET is "true", and always on the
// production site.
import { Hono } from "hono";
import { ActivityError } from "../activities/errors";
import { isAdministrator } from "../admin/authorization";
import { getOptionalSession, requireProtectedMutation } from "../auth/session";
import { adjustBalance } from "../balance/ledger";
import type { ApiBindings, ApiContext } from "../env";
import { creditOrigin, mockCredit } from "../payments/credit";
import { faucetPage } from "./page";

type Kind = "fish" | "points" | "credit";

type FaucetRule = {
  enabled: boolean;
  amountMinor: number;
  perDay: number;
};

type FaucetConfig = Record<Kind, FaucetRule>;

const DEFAULT_CONFIG: FaucetConfig = {
  fish: { enabled: true, amountMinor: 5000, perDay: 3 },
  points: { enabled: true, amountMinor: 100000, perDay: 3 },
  credit: { enabled: true, amountMinor: 10000, perDay: 3 },
};

const KINDS: Kind[] = ["fish", "points", "credit"];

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

const formatMinor = (minor: number) =>
  `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, "0")}`;

function parseAmountMinor(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const match = /^(\d{1,10})(?:\.(\d{1,2}))?$/.exec(String(value).trim());
  if (!match) return null;
  const minor =
    Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return minor > 0 && Number.isSafeInteger(minor) ? minor : null;
}

async function loadConfig(env: ApiBindings): Promise<FaucetConfig> {
  const cfg: FaucetConfig = {
    fish: { ...DEFAULT_CONFIG.fish },
    points: { ...DEFAULT_CONFIG.points },
    credit: { ...DEFAULT_CONFIG.credit },
  };
  try {
    const res = await env.DB.prepare(
      "SELECT kind, enabled, amount_minor, per_day FROM dev_faucet_config",
    ).all<{
      kind: string;
      enabled: number;
      amount_minor: number;
      per_day: number;
    }>();
    for (const row of res.results ?? []) {
      if (row.kind === "fish" || row.kind === "points" || row.kind === "credit") {
        cfg[row.kind] = {
          enabled: Number(row.enabled) === 1,
          amountMinor: Number(row.amount_minor),
          perDay: Number(row.per_day),
        };
      }
    }
  } catch {
    // Table may not exist yet in unit tests that skip 9003 migration.
  }
  return cfg;
}

async function userIdentity(env: ApiBindings, userId: string) {
  return env.DB.prepare(
    "SELECT provider, external_id, display_name FROM users WHERE id=?",
  )
    .bind(userId)
    .first<{ provider: string; external_id: string; display_name: string }>();
}

/**
 * Counts one of today's, in one statement (two at once never pass the
 * limit), then adds; when the adding fails, the count is given back.
 */
async function taking<T>(
  env: ApiBindings,
  userId: string,
  kind: Kind,
  rule: FaucetRule,
  add: () => Promise<T>,
) {
  if (!rule.enabled) {
    throw new ActivityError(403, "FAUCET_CLOSED", "这项水龙头已暂时关闭。");
  }
  if (rule.perDay < 1) {
    throw new ActivityError(429, "FAUCET_DRY", "今日可领次数为 0。");
  }
  const day = today();
  const row = await env.DB.prepare(
    `INSERT INTO dev_faucet (user_id,kind,day,count) VALUES (?1,?2,?3,1)
      ON CONFLICT(user_id,kind,day) DO UPDATE SET count=count+1 WHERE count<?4
      RETURNING count`,
  )
    .bind(userId, kind, day, rule.perDay)
    .first<{ count: number }>();
  if (!row)
    throw new ActivityError(
      429,
      "FAUCET_DRY",
      `今天已经领过 ${rule.perDay} 次了，明天再来。`,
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
  const [cfg, batch] = await Promise.all([
    loadConfig(env),
    env.DB.batch<Record<string, unknown>>([
      env.DB.prepare(
        "SELECT kind,count FROM dev_faucet WHERE user_id=? AND day=?",
      ).bind(userId, today()),
      env.DB.prepare(
        "SELECT available_minor FROM balance_accounts WHERE user_id=?",
      ).bind(userId),
      env.DB.prepare("SELECT 1 FROM balance_members WHERE user_id=?").bind(
        userId,
      ),
      env.DB.prepare(
        "SELECT provider, external_id FROM users WHERE id=?",
      ).bind(userId),
    ]),
  ]);
  const [used, account, member, person] = batch;
  const linuxDoId = String(person?.results[0]?.external_id ?? "");
  const provider = String(person?.results[0]?.provider ?? "linux_do");
  const isAdmin = isAdministrator(env, provider, linuxDoId);
  const left = (kind: Kind) =>
    Math.max(
      0,
      cfg[kind].perDay -
        Number(used?.results.find((row) => row.kind === kind)?.count ?? 0),
    );
  const minor = Number(account?.results[0]?.available_minor ?? 0);
  const mock = mockCredit(env);
  const [pointsAccount, creditBalance] = await Promise.all([
    env.POINTS?.account(linuxDoId) ?? Promise.resolve(null),
    mock ? mock.service.balance(linuxDoId).catch(() => null) : Promise.resolve(null),
  ]);
  return {
    isAdmin,
    plus: (member?.results.length ?? 0) > 0,
    fish: {
      enabled: cfg.fish.enabled,
      available: formatMinor(minor),
      each: formatMinor(cfg.fish.amountMinor),
      perDay: cfg.fish.perDay,
      left: left("fish"),
    },
    points: {
      enabled: cfg.points.enabled,
      each: String(Math.floor(cfg.points.amountMinor / 100)),
      perDay: cfg.points.perDay,
      left: left("points"),
      open: env.POINTS !== undefined,
    },
    creditFaucet: {
      enabled: cfg.credit.enabled,
      available: creditBalance?.available ?? null,
      each: formatMinor(cfg.credit.amountMinor),
      perDay: cfg.credit.perDay,
      left: left("credit"),
      open: mock !== null,
    },
    linuxDoId,
    account: pointsAccount,
    credit: mock ? creditOrigin(env) : null,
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
    const cfg = await loadConfig(c.env);
    await taking(c.env, user.id, "fish", cfg.fish, () =>
      adjustBalance(c.env, ACTOR, user.id, {
        requestId: crypto.randomUUID(),
        direction: "add",
        amount: formatMinor(cfg.fish.amountMinor),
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
    const row = await userIdentity(c.env, user.id);
    if (!row)
      throw new ActivityError(404, "USER_NOT_FOUND", "没有找到你的账号。");
    const cfg = await loadConfig(c.env);
    await taking(c.env, user.id, "points", cfg.points, () =>
      issuer.grant(row.external_id, user.username, cfg.points.amountMinor),
    );
    return c.json(await stateOf(c.env, user.id));
  })
  // Claim Credit (LDC) from the faucet into serverless Credit.
  .post("/dev/credit-claim", async (c) => {
    const { user } = await requireProtectedMutation(c);
    const mock = mockCredit(c.env);
    if (!mock)
      throw new ActivityError(503, "NO_CREDIT", "这里没有接测试 Credit。");
    const row = await userIdentity(c.env, user.id);
    if (!row)
      throw new ActivityError(404, "USER_NOT_FOUND", "没有找到你的账号。");
    const cfg = await loadConfig(c.env);
    await taking(c.env, user.id, "credit", cfg.credit, () =>
      mock.service.grant(row.external_id, user.username, cfg.credit.amountMinor),
    );
    return c.json(await stateOf(c.env, user.id));
  })
  // Admin-only: update faucet switches, per-claim amounts, and daily limits.
  .put("/dev/config", async (c) => {
    const { user } = await requireProtectedMutation(c);
    const row = await userIdentity(c.env, user.id);
    if (!row || !isAdministrator(c.env, row.provider, row.external_id)) {
      throw new ActivityError(403, "FORBIDDEN", "只有管理员可以修改水龙头配置。");
    }
    const body = (await c.req.json().catch(() => ({}))) as Partial<
      Record<Kind, { enabled?: boolean; amount?: string | number; perDay?: number }>
    >;
    const now = Date.now();
    const statements: D1PreparedStatement[] = [];
    for (const kind of KINDS) {
      const item = body[kind];
      if (!item) continue;
      const enabled = item.enabled ? 1 : 0;
      const amountMinor = parseAmountMinor(item.amount);
      const perDay = Math.trunc(Number(item.perDay));
      if (amountMinor === null || Number.isNaN(perDay) || perDay < 0 || perDay > 1000) {
        throw new ActivityError(
          400,
          "INVALID_CONFIG",
          `${kind} 的数量或次数无效（数量需大于 0，次数 0-1000）。`,
        );
      }
      statements.push(
        c.env.DB.prepare(
          `INSERT INTO dev_faucet_config (kind, enabled, amount_minor, per_day, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT(kind) DO UPDATE SET enabled=?2, amount_minor=?3, per_day=?4, updated_at=?5`,
        ).bind(kind, enabled, amountMinor, perDay, now),
      );
    }
    if (statements.length > 0) await c.env.DB.batch(statements);
    return c.json(await stateOf(c.env, user.id));
  })
  // Who is signed in here, to serverless Credit's /callback with a code.
  .get("/dev/credit", async (c) => {
    const state = c.req.query("state") ?? "";
    const mock = mockCredit(c.env);
    if (!mock || !/^[\w-]{1,64}$/.test(state)) return c.notFound();
    const session = await getOptionalSession(c);
    if (!session)
      return c.redirect(
        `/api/auth/login?returnTo=${encodeURIComponent(`/api/dev/credit?state=${state}`)}`,
      );
    const row = await userIdentity(c.env, session.user.id);
    if (!row) return c.notFound();
    const isAdmin = isAdministrator(c.env, row.provider, row.external_id);
    const to = new URL("/callback", mock.origin);
    to.searchParams.set(
      "code",
      await mock.service.signIn(row.external_id, session.user.username, {
        isAdmin,
        nickname: row.display_name || session.user.username,
      }),
    );
    to.searchParams.set("state", state);
    return c.redirect(to.href);
  });
