// hb-dev's test issuer of 三方积分: examples/points-issuer, with accounts and
// keys given only through the site's own sign-in (Faucet, below).
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

type Env = {
  LEDGER: DurableObjectNamespace<Ledger>;
  /** 最小单位，单位分（"100" = 整数积分）。 */
  STEP?: string;
  /** 积分名，只用在首页那一行字。 */
  POINTS_NAME?: string;
};

const MAX = 9_007_199_254_740_991n;

const ledgerOf = (env: Env) => env.LEDGER.get(env.LEDGER.idFromName("ledger"));

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/")
      return new Response(
        `${env.POINTS_NAME ?? "测试积分"}：hb-dev 的测试发行方。接口地址是本页地址加 hb，积分和密钥在测试站的水龙头领。\n`,
        { headers: { "Content-Type": "text/plain; charset=utf-8" } },
      );
    if (request.method === "POST" && pathname.startsWith("/hb/"))
      return ledgerOf(env).fetch(request);
    return json({ error: "not found" }, 404);
  },
};

/**
 * Only for the site's API, over its service binding: nobody reaches this
 * from outside, so the account is always the one signed in there.
 */
export class Faucet extends WorkerEntrypoint<Env> {
  grant(id: string, username: string, amount: number) {
    return ledgerOf(this.env).grant(id, username, amount);
  }
  account(id: string) {
    return ledgerOf(this.env).account(id);
  }
}

const json = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });

const AMOUNT = /^[1-9]\d{0,19}$/;

export class Ledger extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private readonly step: bigint;

  constructor(
    private readonly state: DurableObjectState,
    env: Env,
  ) {
    super(state, env);
    this.sql = state.storage.sql;
    this.step = BigInt(env.STEP ?? "100");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY, username TEXT NOT NULL, available TEXT NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS keys (
      key TEXT PRIMARY KEY, account_id TEXT NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS orders (
      out_trade_no TEXT PRIMARY KEY, trade_no TEXT NOT NULL, from_id TEXT NOT NULL,
      to_id TEXT NOT NULL, amount TEXT NOT NULL, remark TEXT, at INTEGER NOT NULL)`);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return json({ result: "bad_request" });
    }
    const key = (request.headers.get("Authorization") ?? "").replace(
      /^Bearer\s+/i,
      "",
    );
    const owner = this.one<{ account_id: string }>(
      "SELECT account_id FROM keys WHERE key=?",
      key,
    );
    const account = owner
      ? this.one<{ id: string; username: string; available: string }>(
          "SELECT * FROM accounts WHERE id=?",
          owner.account_id,
        )
      : null;
    if (!account) return json({ result: "key_invalid" });
    switch (url.pathname) {
      case "/hb/balance":
        return json({
          result: "ok",
          account: { id: Number(account.id), username: account.username },
          available: account.available,
        });
      case "/hb/query":
        return this.query(account.id, body);
      case "/hb/transfer":
        return this.transfer(account, body);
      default:
        return json({ error: "not found" }, 404);
    }
  }

  private one<T>(query: string, ...values: unknown[]): T | null {
    const rows = this.sql.exec(query, ...values).toArray();
    return (rows[0] as T | undefined) ?? null;
  }

  private query(fromId: string, body: Record<string, unknown>) {
    const order = this.one<{ trade_no: string; amount: string; to_id: string }>(
      "SELECT trade_no,amount,to_id FROM orders WHERE out_trade_no=? AND from_id=?",
      String(body.out_trade_no ?? ""),
      fromId,
    );
    if (!order) return json({ result: "not_found" });
    return json({
      result: "ok",
      trade_no: order.trade_no,
      amount: order.amount,
      to: { id: Number(order.to_id) },
    });
  }

  private transfer(
    from: { id: string; available: string },
    body: Record<string, unknown>,
  ) {
    const no = String(body.out_trade_no ?? "");
    const to = body.to as { id?: unknown } | undefined;
    const toId = String(to?.id ?? "");
    const amountText = String(body.amount ?? "");
    if (!/^[\w-]{1,64}$/.test(no) || !/^[1-9]\d{0,15}$/.test(toId))
      return json({ result: "bad_request" });
    if (!AMOUNT.test(amountText)) return json({ result: "bad_request" });
    const amount = BigInt(amountText);
    // The same order number again: the same order, never a second one.
    const existing = this.one<{
      trade_no: string;
      amount: string;
      to_id: string;
    }>("SELECT trade_no,amount,to_id FROM orders WHERE out_trade_no=?", no);
    if (existing)
      return existing.amount === amountText && existing.to_id === toId
        ? json({
            result: "ok",
            trade_no: existing.trade_no,
            amount: existing.amount,
            to: { id: Number(existing.to_id) },
          })
        : json({ result: "conflict" });
    if (amount > MAX || amount % this.step !== 0n)
      return json({ result: "bad_request" });
    const recipient = this.one<{ id: string; available: string }>(
      "SELECT id,available FROM accounts WHERE id=?",
      toId,
    );
    if (!recipient) return json({ result: "no_recipient" });
    if (BigInt(from.available) < amount)
      return json({ result: "insufficient" });
    const tradeNo = `D${Date.now().toString(36)}${crypto.randomUUID().slice(0, 8)}`;
    this.state.storage.transactionSync(() => {
      this.sql.exec(
        "UPDATE accounts SET available=? WHERE id=?",
        String(BigInt(from.available) - amount),
        from.id,
      );
      const now = this.one<{ available: string }>(
        "SELECT available FROM accounts WHERE id=?",
        toId,
      );
      this.sql.exec(
        "UPDATE accounts SET available=? WHERE id=?",
        String(BigInt(now?.available ?? "0") + amount),
        toId,
      );
      this.sql.exec(
        "INSERT INTO orders (out_trade_no,trade_no,from_id,to_id,amount,remark,at) VALUES (?,?,?,?,?,?,?)",
        no,
        tradeNo,
        from.id,
        toId,
        amountText,
        String(body.remark ?? "").slice(0, 100),
        Date.now(),
      );
    });
    return json({
      result: "ok",
      trade_no: tradeNo,
      amount: amountText,
      to: { id: Number(toId) },
    });
  }

  account(id: string) {
    return this.one<{ available: string; key: string }>(
      "SELECT available,key FROM accounts JOIN keys ON account_id=id WHERE id=?",
      id,
    );
  }

  /** 开户（或找回）、加积分；一个账户一把密钥，再来还是同一把。 */
  grant(id: string, username: string, amount: number) {
    if (
      !/^[1-9]\d{0,15}$/.test(id) ||
      !Number.isSafeInteger(amount) ||
      amount < 1
    )
      throw new Error("bad grant");
    return this.state.storage.transactionSync(() => {
      const before = this.one<{ available: string }>(
        "SELECT available FROM accounts WHERE id=?",
        id,
      );
      const available = String(
        BigInt(before?.available ?? "0") + BigInt(amount),
      );
      this.sql.exec(
        `INSERT INTO accounts (id,username,available) VALUES (?,?,?)
         ON CONFLICT(id) DO UPDATE SET username=excluded.username,available=excluded.available`,
        id,
        username,
        available,
      );
      let key = this.one<{ key: string }>(
        "SELECT key FROM keys WHERE account_id=?",
        id,
      )?.key;
      if (!key) {
        key = `dev_${crypto.randomUUID().replaceAll("-", "")}`;
        this.sql.exec(
          "INSERT INTO keys (key,account_id) VALUES (?,?)",
          key,
          id,
        );
      }
      return { available, key };
    });
  }
}
