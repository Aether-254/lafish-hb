// The mock LINUX DO Credit's accounts, apps and orders. Answers (status,
// words, shape) follow linux-do/credit at 7cae014, internal/apps/payment.
import { DurableObject } from "cloudflare:workers";
import { minorOf, money, signature } from "./epay";

/** 10 万亿 LDC: amounts stay exact as numbers, and so do sums of a few. */
export const MAX_BALANCE = 1_000_000_000_000_000;
const OPENING_BALANCE = 100_000;
const APPS_EACH = 20;
const ORDER_MINUTES = 10;
const SESSION_MS = 7 * 86_400_000;
const CODE_MS = 60_000;

/** What an app's next answers do, to try what a client makes of them. */
export const FAULTS = {
  "": "正常",
  quota: "分发都回“已超过每日限额”",
  busy: "都回 429",
  down: "都回 500，什么都没做",
  lost: "分发已经成功，但回 500（对方只能查单才知道）",
} as const;
export type Fault = keyof typeof FAULTS;

export type Person = { id: string; username: string; balance: number };
export type App = {
  client_id: string;
  client_secret: string;
  owner_id: string;
  name: string;
  fault: Fault;
};
export type Order = {
  id: number;
  client_id: string;
  out_trade_no: string | null;
  payer_id: string | null;
  payee_id: string;
  amount: number;
  status: "pending" | "success" | "refund";
  type: "payment" | "distribute";
  name: string;
  remark: string;
  return_url: string;
  notify_url: string;
  cashier: string | null;
  created_at: number;
  expires_at: number;
  trade_at: number;
};

export type Answer = {
  status: number;
  /** JSON. */
  body?: string;
  location?: string;
};

const reply = (status: number, body: object): Answer => ({
  status,
  body: JSON.stringify(body),
});
const err = (status: number, error_msg: string) =>
  reply(status, { error_msg, data: null });
const epayErr = (status: number, msg: string) =>
  reply(status, { code: -1, msg });

const hex = (bytes: number) =>
  [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

/** Trade numbers are long numbers, as Credit's are. */
const FIRST_TRADE_NO = 1_000_000_000_000;
const tradeNo = (id: number) => String(FIRST_TRADE_NO + id);
/** "2026-12-18 20:00:00", in Beijing time. */
const timeText = (at: number) =>
  new Date(at + 8 * 3_600_000).toISOString().slice(0, 19).replace("T", " ");

class Refused extends Error {}

export class Bank extends DurableObject<object> {
  private readonly sql: SqlStorage;

  constructor(
    private readonly state: DurableObjectState,
    env: object,
  ) {
    super(state, env);
    this.sql = state.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS people (
        id TEXT PRIMARY KEY, username TEXT NOT NULL, balance INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY, person_id TEXT NOT NULL, kind TEXT NOT NULL,
        expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS apps (
        client_id TEXT PRIMARY KEY, client_secret TEXT NOT NULL,
        owner_id TEXT NOT NULL, name TEXT NOT NULL, fault TEXT NOT NULL DEFAULT '');
      CREATE INDEX IF NOT EXISTS apps_owner ON apps (owner_id);
      CREATE TABLE IF NOT EXISTS orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT, client_id TEXT NOT NULL,
        out_trade_no TEXT, payer_id TEXT, payee_id TEXT NOT NULL,
        amount INTEGER NOT NULL, status TEXT NOT NULL, type TEXT NOT NULL,
        name TEXT NOT NULL, remark TEXT NOT NULL, return_url TEXT NOT NULL,
        notify_url TEXT NOT NULL, cashier TEXT UNIQUE, created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL, trade_at INTEGER NOT NULL,
        UNIQUE (client_id, out_trade_no));
      CREATE INDEX IF NOT EXISTS orders_payer ON orders (payer_id, id);
      CREATE INDEX IF NOT EXISTS orders_payee ON orders (payee_id, id);
    `);
  }

  private one<T>(query: string, ...values: SqlStorageValue[]): T | null {
    return (
      (this.sql.exec(query, ...values).toArray()[0] as T | undefined) ?? null
    );
  }
  private person(id: string) {
    return this.one<Person>("SELECT * FROM people WHERE id=?", id);
  }
  private app(clientId: string) {
    return this.one<App>("SELECT * FROM apps WHERE client_id=?", clientId);
  }
  private keyed(clientId: string, secret: string) {
    const app = this.app(clientId);
    return app && app.client_secret === secret ? app : null;
  }
  private move(from: string, to: string, amount: number) {
    this.sql.exec(
      "UPDATE people SET balance=balance-? WHERE id=?",
      amount,
      from,
    );
    this.sql.exec(
      "UPDATE people SET balance=MIN(balance+?,?) WHERE id=?",
      amount,
      MAX_BALANCE,
      to,
    );
  }

  // Signing in: the test site says who, once, for a minute.

  /** Opens the account the first time. */
  signIn(id: string, username: string) {
    if (!/^[1-9]\d{0,19}$/.test(id) || !username) throw new Error("bad person");
    this.sql.exec(
      `INSERT INTO people (id,username,balance) VALUES (?,?,?)
       ON CONFLICT(id) DO UPDATE SET username=excluded.username`,
      id,
      username,
      OPENING_BALANCE,
    );
    this.sql.exec("DELETE FROM sessions WHERE expires_at<?", Date.now());
    return this.issue(id, "code", CODE_MS);
  }
  private issue(personId: string, kind: "code" | "session", ms: number) {
    const token = hex(32);
    this.sql.exec(
      "INSERT INTO sessions (token,person_id,kind,expires_at) VALUES (?,?,?,?)",
      token,
      personId,
      kind,
      Date.now() + ms,
    );
    return token;
  }
  private holder(token: string, kind: "code" | "session") {
    const id = this.one<{ person_id: string }>(
      "SELECT person_id FROM sessions WHERE token=? AND kind=? AND expires_at>?",
      token,
      kind,
      Date.now(),
    )?.person_id;
    return id ? this.person(id) : null;
  }
  redeem(code: string) {
    const person = this.holder(code, "code");
    if (!person) return null;
    this.sql.exec("DELETE FROM sessions WHERE token=?", code);
    return this.issue(person.id, "session", SESSION_MS);
  }
  signOut(token: string) {
    this.sql.exec("DELETE FROM sessions WHERE token=?", token);
  }

  // The pages.

  home(token: string) {
    const person = this.holder(token, "session");
    if (!person) return null;
    const mine = (column: "payer_id" | "payee_id") =>
      this.sql
        .exec(
          `SELECT * FROM orders WHERE ${column}=? ORDER BY id DESC LIMIT 30`,
          person.id,
        )
        .toArray() as Order[];
    return {
      person,
      apps: this.sql
        .exec("SELECT * FROM apps WHERE owner_id=? ORDER BY rowid", person.id)
        .toArray() as App[],
      orders: [...mine("payer_id"), ...mine("payee_id")]
        .sort((a, b) => b.id - a.id)
        .slice(0, 30),
    };
  }
  cashier(token: string, no: string) {
    const order = this.one<Order>("SELECT * FROM orders WHERE cashier=?", no);
    return {
      person: this.holder(token, "session"),
      order,
      app: order ? (this.app(order.client_id)?.name ?? "") : "",
      expired: order !== null && order.expires_at <= Date.now(),
    };
  }

  /** A form on the pages; null when it worked, or what went wrong. */
  act(token: string, action: string, form: Record<string, string>) {
    const person = this.holder(token, "session");
    if (!person) return "先登录。";
    switch (action) {
      case "balance": {
        const amount = form.amount === "0" ? 0 : minorOf(form.amount);
        if (amount === null || amount > MAX_BALANCE)
          return "填 0 到 10 万亿（10000000000000），最多两位小数。";
        this.sql.exec(
          "UPDATE people SET balance=? WHERE id=?",
          amount,
          person.id,
        );
        return null;
      }
      case "app": {
        const name = (form.name ?? "").trim();
        if (!name || Array.from(name).length > 20)
          return "应用名称要 1 到 20 个字。";
        const count = this.one<{ n: number }>(
          "SELECT COUNT(*) AS n FROM apps WHERE owner_id=?",
          person.id,
        );
        if ((count?.n ?? 0) >= APPS_EACH) return `最多 ${APPS_EACH} 个应用。`;
        this.sql.exec(
          "INSERT INTO apps (client_id,client_secret,owner_id,name) VALUES (?,?,?,?)",
          hex(32),
          hex(32),
          person.id,
          name,
        );
        return null;
      }
      case "fault": {
        const fault = form.fault ?? "";
        if (!Object.hasOwn(FAULTS, fault)) return "没有这一种。";
        this.sql.exec(
          "UPDATE apps SET fault=? WHERE client_id=? AND owner_id=?",
          fault,
          form.client_id ?? "",
          person.id,
        );
        return null;
      }
      case "pay":
        return this.pay(person, form.order_no ?? "");
      default:
        return "没有这一种操作。";
    }
  }
  private pay(person: Person, no: string) {
    return this.state.storage.transactionSync(() => {
      const order = this.one<Order>("SELECT * FROM orders WHERE cashier=?", no);
      if (order?.status !== "pending") return "订单不存在或已完成";
      const now = Date.now();
      if (order.expires_at <= now) return "订单已过期";
      if (person.balance < order.amount) return "余额不足";
      this.sql.exec(
        "UPDATE orders SET status='success',payer_id=?,trade_at=? WHERE id=?",
        person.id,
        now,
        order.id,
      );
      this.move(person.id, order.payee_id, order.amount);
      return null;
    });
  }

  // The merchants' API.

  distribute(clientId: string, secret: string, text: string): Answer {
    const app = this.keyed(clientId, secret);
    if (!app) return err(401, "认证失败");
    const fault = this.faulty(app);
    if (fault) return fault;
    let body: Record<string, unknown>;
    try {
      // A user_id past 2^53 keeps its digits.
      body = JSON.parse(
        text.replace(/("user_id"\s*:\s*)(\d+)/, '$1"$2"'),
      ) as Record<string, unknown>;
    } catch {
      return err(400, "invalid request");
    }
    const recipientId = String(body?.user_id ?? "");
    const username = body?.username;
    const no = body?.out_trade_no ?? null;
    const remark = body?.remark ?? "";
    if (
      !/^[1-9]\d{0,19}$/.test(recipientId) ||
      typeof username !== "string" ||
      !username ||
      (no !== null && (typeof no !== "string" || no.length > 64 || !no)) ||
      typeof remark !== "string" ||
      Array.from(remark).length > 100
    )
      return err(400, "invalid request");
    const amount = minorOf(body.amount);
    if (amount === null)
      return err(
        400,
        /\.\d{3,}$/.test(String(body.amount))
          ? "金额小数位数不能超过2位"
          : "金额必须大于0",
      );
    let id: number;
    try {
      id = this.state.storage.transactionSync(() => {
        const recipient = this.person(recipientId);
        if (recipient?.username !== username) throw new Refused("收款人不存在");
        const merchant = this.person(app.owner_id);
        if (!merchant) throw new Refused("商户信息不存在");
        if (recipient.id === merchant.id) throw new Refused("不能转账给自己");
        if (app.fault === "quota") throw new Refused("已超过每日限额");
        if (
          no !== null &&
          this.one(
            "SELECT 1 FROM orders WHERE client_id=? AND out_trade_no=?",
            app.client_id,
            no,
          )
        )
          throw new Refused(
            'ERROR: duplicate key value violates unique constraint "idx_orders_client_merchant_order" (SQLSTATE 23505)',
          );
        if (merchant.balance < amount) throw new Refused("余额不足");
        const order = this.insert({
          client_id: app.client_id,
          out_trade_no: no,
          payer_id: merchant.id,
          payee_id: recipient.id,
          amount,
          status: "success",
          type: "distribute",
          name: "商户分发",
          remark,
          return_url: "",
          notify_url: "",
          cashier: null,
        });
        this.move(merchant.id, recipient.id, amount);
        return order.id;
      });
    } catch (error) {
      if (error instanceof Refused) return err(400, error.message);
      throw error;
    }
    if (app.fault === "lost") return err(500, "mock: the answer was lost");
    return reply(200, {
      error_msg: "",
      data: { trade_no: tradeNo(id), out_trade_no: no },
    });
  }

  /** The answer of an app set to fail before anything is done. */
  private faulty(app: App): Answer | null {
    if (app.fault === "busy") return err(429, "mock: 请求过于频繁");
    if (app.fault === "down") return err(500, "mock: down");
    return null;
  }

  private insert(
    order: Omit<Order, "id" | "created_at" | "expires_at" | "trade_at">,
  ) {
    const now = Date.now();
    return this.one<Order>(
      `INSERT INTO orders (client_id,out_trade_no,payer_id,payee_id,amount,status,type,
        name,remark,return_url,notify_url,cashier,created_at,expires_at,trade_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`,
      order.client_id,
      order.out_trade_no,
      order.payer_id,
      order.payee_id,
      order.amount,
      order.status,
      order.type,
      order.name,
      order.remark,
      order.return_url,
      order.notify_url,
      order.cashier,
      now,
      now + ORDER_MINUTES * 60_000,
      now,
    ) as Order;
  }

  /** 易支付下单 (MD5): to the cashier at `origin`. */
  submit(form: Record<string, string>, origin: string): Answer {
    if (form.type !== "epay") return err(400, "不支持的请求类型");
    const app = this.app(form.pid ?? "");
    const amount = minorOf(form.money);
    const no = form.out_trade_no ?? "";
    const name = form.name ?? "";
    const urls = [form.return_url ?? "", form.notify_url ?? ""];
    if (
      !app ||
      amount === null ||
      !no ||
      no.length > 64 ||
      !name ||
      Array.from(name).length > 64 ||
      urls.some((url) => url && (url.length > 100 || !/^https?:\/\//.test(url)))
    )
      return err(401, "invalid request");
    // Credit takes 10.00 and 10 alike.
    const signed = [money(amount), String(amount / 100)].map((text) =>
      signature({ ...form, money: text }, app.client_secret),
    );
    if (!signed.includes((form.sign ?? "").toLowerCase()))
      return err(401, "签名验证失败");
    const fault = this.faulty(app);
    if (fault) return fault;
    const existing = this.one<Order>(
      "SELECT * FROM orders WHERE client_id=? AND out_trade_no=?",
      app.client_id,
      no,
    );
    if (existing) {
      if (existing.status !== "pending") return err(400, "订单状态不允许支付");
      if (existing.expires_at <= Date.now()) return err(400, "订单已过期");
      if (
        existing.name !== name ||
        existing.amount !== amount ||
        existing.return_url !== urls[0] ||
        existing.notify_url !== urls[1]
      )
        return err(409, "同一业务订单号的订单信息不一致");
    }
    const order =
      existing ??
      this.insert({
        client_id: app.client_id,
        out_trade_no: no,
        payer_id: null,
        payee_id: app.owner_id,
        amount,
        status: "pending",
        type: "payment",
        name,
        remark: "",
        return_url: urls[0] ?? "",
        notify_url: urls[1] ?? "",
        cashier: hex(24),
      });
    return {
      status: 302,
      location: `${origin}/paying?order_no=${order.cashier}`,
    };
  }

  query(params: Record<string, string>): Answer {
    const { pid, key, out_trade_no: no } = params;
    if (!pid || !key || !no || no.length > 64)
      return epayErr(400, "invalid request");
    const app = this.keyed(pid, key);
    if (!app) return epayErr(400, "商户信息不存在");
    if (app.fault === "busy") return epayErr(429, "mock: 请求过于频繁");
    if (app.fault === "down") return epayErr(500, "mock: down");
    const order = this.one<Order>(
      "SELECT * FROM orders WHERE client_id=? AND out_trade_no=?",
      pid,
      no,
    );
    if (!order) return epayErr(404, "订单不存在或已完成");
    return reply(200, {
      code: 1,
      msg: "查询订单号成功！",
      trade_no: tradeNo(order.id),
      out_trade_no: order.out_trade_no,
      type: order.type === "payment" ? "epay" : "",
      pid: order.client_id,
      addtime: timeText(order.created_at),
      endtime: timeText(order.trade_at),
      name: order.name,
      money: money(order.amount),
      status: order.status === "success" ? 1 : 0,
    });
  }

  /** The whole of a paid order, back to who paid it. */
  refund(params: Record<string, string>): Answer {
    const amount = minorOf(params.money);
    if (!params.pid || !params.key || !params.trade_no || amount === null)
      return epayErr(400, "invalid request");
    const app = this.keyed(params.pid, params.key);
    if (!app) return epayErr(400, "商户信息不存在");
    return this.state.storage.transactionSync(() => {
      const order = this.one<Order>(
        `SELECT * FROM orders WHERE id=? AND client_id=? AND amount=?
          AND status='success' AND type='payment'`,
        Number(params.trade_no) - FIRST_TRADE_NO,
        app.client_id,
        amount,
      );
      if (!order?.payer_id) return epayErr(200, "订单不存在或已完成");
      this.sql.exec("UPDATE orders SET status='refund' WHERE id=?", order.id);
      this.move(order.payee_id, order.payer_id, order.amount);
      return reply(200, { code: 1, msg: "退款成功" });
    });
  }
}
