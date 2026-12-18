import { DurableObject } from "cloudflare:workers";
import {
  beijingDate,
  beijingDayStartMs,
  hashPayKey,
  hex,
  isoTime,
  MAX_BALANCE,
  minorOf,
  minorOfNonNegative,
  money,
  signature,
  timeText,
  validUrl,
} from "./epay";
import { initSchema, OPENING_BALANCE } from "./schema";

const ORDER_MINUTES = 10;
const SESSION_MS = 7 * 86_400_000;
const CODE_MS = 120_000;
const OAUTH_STATE_MS = 600_000;
const RED_ENVELOPE_EXPIRE_MS = 24 * 3_600_000;
const FIRST_TRADE_NO = 1_000_000_000_000;

export type Fault = "" | "quota" | "busy" | "down" | "lost" | "custom";

export type NotifyPayload = {
  url: string;
  params: Record<string, string>;
};

export type Answer = {
  status: number;
  body?: string;
  location?: string;
  cookies?: string[];
  notify?: NotifyPayload;
  raw?: { contentType: string; bytes: Uint8Array };
};

type UserRow = {
  id: string;
  username: string;
  nickname: string;
  avatar_url: string;
  trust_level: number;
  pay_key_hash: string;
  pay_score: number;
  total_receive: number;
  total_payment: number;
  total_community: number;
  community_balance: number;
  available_balance: number;
  pending_balance: number;
  is_active: number;
  is_admin: number;
  daily_limit_override: number | null;
  last_login_at: number;
  created_at: number;
  updated_at: number;
};

type PayConfigRow = {
  id: number;
  level: number;
  min_score: number;
  max_score: number | null;
  daily_limit: number | null;
  fee_rate: string;
  score_rate: string;
  distribute_rate: string;
  created_at: number;
  updated_at: number;
};

type ApiKeyRow = {
  id: number;
  user_id: string;
  client_id: string;
  client_secret: string;
  app_name: string;
  app_homepage_url: string;
  app_description: string;
  redirect_uri: string;
  notify_url: string;
  public_key: string;
  test_mode: number;
  fault: string;
  fault_status: number | null;
  fault_message: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
};

type PaymentLinkRow = {
  id: number;
  merchant_api_key_id: number;
  token: string;
  amount: number;
  product_name: string;
  remark: string;
  total_limit: number | null;
  user_limit: number | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
};

type OrderRow = {
  id: number;
  order_no: string;
  order_name: string;
  merchant_order_no: string | null;
  client_id: string;
  payer_user_id: string | null;
  payee_user_id: string;
  amount: number;
  status: string;
  type: string;
  payment_type: string;
  remark: string;
  return_url: string;
  notify_url: string;
  cashier_token: string | null;
  payment_link_id: number | null;
  payee_transfer_status: string;
  payee_transfer_at: number;
  trade_time: number;
  expires_at: number;
  created_at: number;
  updated_at: number;
};

type RedEnvelopeRow = {
  id: number;
  creator_id: string;
  type: string;
  total_amount: number;
  remaining_amount: number;
  total_count: number;
  remaining_count: number;
  greeting: string;
  status: string;
  cover_upload_id: string;
  heterotypic_upload_id: string;
  expires_at: number;
  created_at: number;
  updated_at: number;
};

type SignInExtra = {
  isAdmin?: boolean;
  trustLevel?: number;
  nickname?: string;
  avatarUrl?: string;
};

class Refused extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

const ok = (data: unknown = null, cookies?: string[], notify?: NotifyPayload): Answer => ({
  status: 200,
  body: JSON.stringify({ error_msg: "", data }),
  cookies,
  notify,
});

const err = (status: number, error_msg: string): Answer => ({
  status,
  body: JSON.stringify({ error_msg, data: null }),
});

const epayReply = (status: number, body: object): Answer => ({
  status,
  body: JSON.stringify(body),
});

const epayErr = (status: number, msg: string): Answer =>
  epayReply(status, { code: -1, msg });

export class Bank extends DurableObject<object> {
  private readonly sql: SqlStorage;

  constructor(
    private readonly state: DurableObjectState,
    env: object,
  ) {
    super(state, env);
    this.sql = state.storage.sql;
    initSchema(this.sql);
  }

  private one<T>(query: string, ...values: SqlStorageValue[]): T | null {
    return (
      (this.sql.exec(query, ...values).toArray()[0] as T | undefined) ?? null
    );
  }

  private all<T>(query: string, ...values: SqlStorageValue[]): T[] {
    return this.sql.exec(query, ...values).toArray() as T[];
  }

  private user(id: string): UserRow | null {
    return this.one<UserRow>("SELECT * FROM users WHERE id=?", id);
  }

  private sysConfig(key: string, fallback = ""): string {
    return (
      this.one<{ value: string }>("SELECT value FROM system_configs WHERE key=?", key)
        ?.value ?? fallback
    );
  }

  private allowlist(): string[] {
    return this.sysConfig("dev_tools_allowlist", "")
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  private canUseDevTools(u: UserRow): boolean {
    return u.is_admin === 1 || this.allowlist().includes(u.id);
  }

  private payConfigFor(score: number): PayConfigRow {
    const configs = this.all<PayConfigRow>(
      "SELECT * FROM user_pay_configs ORDER BY min_score ASC",
    );
    for (let i = configs.length - 1; i >= 0; i--) {
      const c = configs[i];
      if (c && score >= c.min_score && (c.max_score === null || score <= c.max_score)) {
        return c;
      }
    }
    return (
      configs[0] ?? {
        id: 1,
        level: 0,
        min_score: 0,
        max_score: null,
        daily_limit: 50000,
        fee_rate: "0",
        score_rate: "0",
        distribute_rate: "0",
        created_at: Date.now(),
        updated_at: Date.now(),
      }
    );
  }

  private effectiveDailyLimit(u: UserRow, cfg: PayConfigRow): number | null {
    if (u.daily_limit_override !== null && u.daily_limit_override !== undefined) {
      return u.daily_limit_override < 0 ? null : u.daily_limit_override;
    }
    return cfg.daily_limit;
  }

  private spentTodayMinor(userId: string): number {
    const start = beijingDayStartMs();
    const row = this.one<{ total: number }>(
      `SELECT COALESCE(SUM(amount), 0) AS total FROM credit_orders
       WHERE payer_user_id=? AND status='success' AND created_at>=?`,
      userId,
      start,
    );
    return Number(row?.total ?? 0);
  }

  private remainQuotaMinor(u: UserRow, cfg: PayConfigRow): number | null {
    const limit = this.effectiveDailyLimit(u, cfg);
    if (limit === null) return null;
    const spent = this.spentTodayMinor(u.id);
    return Math.max(0, limit * 100 - spent);
  }

  private formatPayConfig(cfg: PayConfigRow) {
    return {
      id: String(cfg.id),
      level: cfg.level,
      min_score: cfg.min_score,
      max_score: cfg.max_score,
      daily_limit: cfg.daily_limit,
      fee_rate: cfg.fee_rate,
      score_rate: cfg.score_rate,
      distribute_rate: cfg.distribute_rate,
      created_at: isoTime(cfg.created_at),
      updated_at: isoTime(cfg.updated_at),
    };
  }

  private formatUser(u: UserRow) {
    const cfg = this.payConfigFor(u.pay_score);
    const limit = this.effectiveDailyLimit(u, cfg);
    const remain = this.remainQuotaMinor(u, cfg);
    return {
      id: u.id,
      username: u.username,
      nickname: u.nickname || u.username,
      trust_level: u.trust_level,
      avatar_url: u.avatar_url || "",
      total_receive: money(u.total_receive),
      total_payment: money(u.total_payment),
      total_community: money(u.total_community),
      community_balance: money(u.community_balance),
      available_balance: money(u.available_balance),
      pending_balance: money(u.pending_balance),
      pay_score: u.pay_score,
      is_pay_key: Boolean(u.pay_key_hash),
      is_admin: u.is_admin === 1,
      dev_tools_enabled: this.canUseDevTools(u),
      remain_quota: remain === null ? "999999999.00" : money(remain),
      pay_level: cfg.level,
      daily_limit: limit,
    };
  }

  private checkPayKey(u: UserRow, payKey: string) {
    if (!u.pay_key_hash) throw new Refused("请先设置安全密码", 400);
    if (hashPayKey(u.id, payKey) !== u.pay_key_hash) {
      throw new Refused("安全密码错误", 400);
    }
  }

  private moveBalance(fromId: string, toId: string, amount: number, feeMinor = 0) {
    const net = Math.max(0, amount - feeMinor);
    this.sql.exec(
      `UPDATE users SET available_balance=available_balance-?, total_payment=total_payment+?, updated_at=? WHERE id=?`,
      amount,
      amount,
      Date.now(),
      fromId,
    );
    this.sql.exec(
      `UPDATE users SET available_balance=MIN(available_balance+?,?), total_receive=total_receive+?, updated_at=? WHERE id=?`,
      net,
      MAX_BALANCE,
      net,
      Date.now(),
      toId,
    );
  }

  private refundBalance(fromPayeeId: string, toPayerId: string, amount: number) {
    this.sql.exec(
      `UPDATE users SET available_balance=MAX(0, available_balance-?), updated_at=? WHERE id=?`,
      amount,
      Date.now(),
      fromPayeeId,
    );
    this.sql.exec(
      `UPDATE users SET available_balance=MIN(available_balance+?,?), updated_at=? WHERE id=?`,
      amount,
      MAX_BALANCE,
      Date.now(),
      toPayerId,
    );
  }

  private insertOrder(data: {
    order_name: string;
    merchant_order_no?: string | null;
    client_id?: string;
    payer_user_id?: string | null;
    payee_user_id: string;
    amount: number;
    status: string;
    type: string;
    payment_type?: string;
    remark?: string;
    return_url?: string;
    notify_url?: string;
    cashier_token?: string | null;
    payment_link_id?: number | null;
    expires_at?: number;
  }): OrderRow {
    const now = Date.now();
    const tempNo = `TMP-${hex(12)}`;
    const row = this.one<OrderRow>(
      `INSERT INTO credit_orders
        (order_no, order_name, merchant_order_no, client_id, payer_user_id, payee_user_id,
         amount, status, type, payment_type, remark, return_url, notify_url, cashier_token,
         payment_link_id, payee_transfer_status, payee_transfer_at, trade_time, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?)
       RETURNING *`,
      tempNo,
      data.order_name,
      data.merchant_order_no ?? null,
      data.client_id ?? "",
      data.payer_user_id ?? null,
      data.payee_user_id,
      data.amount,
      data.status,
      data.type,
      data.payment_type ?? (data.type === "payment" ? "epay" : ""),
      data.remark ?? "",
      data.return_url ?? "",
      data.notify_url ?? "",
      data.cashier_token ?? null,
      data.payment_link_id ?? null,
      data.status === "success" ? now : 0,
      data.status === "success" ? now : 0,
      data.expires_at ?? now + ORDER_MINUTES * 60_000,
      now,
      now,
    )!;
    const orderNo = String(FIRST_TRADE_NO + row.id);
    this.sql.exec("UPDATE credit_orders SET order_no=? WHERE id=?", orderNo, row.id);
    row.order_no = orderNo;
    return row;
  }

  private formatOrder(o: OrderRow) {
    const payer = o.payer_user_id ? this.user(o.payer_user_id) : null;
    const payee = this.user(o.payee_user_id);
    const app = o.client_id
      ? this.one<ApiKeyRow>("SELECT * FROM merchant_api_keys WHERE client_id=?", o.client_id)
      : null;
    const dispute = this.one<{
      id: number;
      status: string;
      reason: string;
      created_at: number;
      updated_at: number;
    }>("SELECT id, status, reason, created_at, updated_at FROM disputes WHERE order_id=? ORDER BY id DESC LIMIT 1", o.id);
    return {
      id: String(o.id),
      order_no: o.order_no,
      order_name: o.order_name,
      merchant_order_no: o.merchant_order_no ?? "",
      payer_user_id: o.payer_user_id ?? "",
      payee_user_id: o.payee_user_id,
      payer_username: payer?.username ?? "",
      payer_avatar_url: payer?.avatar_url ?? "",
      payee_username: payee?.username ?? "",
      payee_avatar_url: payee?.avatar_url ?? "",
      amount: money(o.amount),
      status: o.status,
      type: o.type,
      remark: o.remark,
      client_id: o.client_id,
      return_url: o.return_url,
      notify_url: o.notify_url,
      trade_time: o.trade_time ? isoTime(o.trade_time) : isoTime(o.created_at),
      expires_at: isoTime(o.expires_at),
      created_at: isoTime(o.created_at),
      updated_at: isoTime(o.updated_at),
      app_name: app?.app_name ?? "",
      app_homepage_url: app?.app_homepage_url ?? "",
      app_description: app?.app_description ?? "",
      redirect_uri: app?.redirect_uri ?? "",
      dispute_id: dispute ? String(dispute.id) : undefined,
      dispute_status: dispute?.status,
      dispute_reason: dispute?.reason,
      dispute_created_at: dispute ? isoTime(dispute.created_at) : null,
      dispute_updated_at: dispute ? isoTime(dispute.updated_at) : null,
      payment_type: o.payment_type,
      payee_transfer_status: o.payee_transfer_status || "completed",
      payee_transfer_at: o.payee_transfer_at ? isoTime(o.payee_transfer_at) : isoTime(o.created_at),
    };
  }

  private expirePendingOrders() {
    const now = Date.now();
    this.sql.exec(
      "UPDATE credit_orders SET status='expired', updated_at=? WHERE status='pending' AND expires_at<=?",
      now,
      now,
    );
  }

  private expireRedEnvelopes() {
    const now = Date.now();
    const expired = this.all<RedEnvelopeRow>(
      "SELECT * FROM red_envelopes WHERE status='active' AND expires_at<=?",
      now,
    );
    for (const re of expired) {
      this.sql.exec(
        "UPDATE red_envelopes SET status='expired', updated_at=? WHERE id=?",
        now,
        re.id,
      );
      if (re.remaining_amount > 0) {
        this.sql.exec(
          "UPDATE users SET available_balance=MIN(available_balance+?,?), updated_at=? WHERE id=?",
          re.remaining_amount,
          MAX_BALANCE,
          now,
          re.creator_id,
        );
        this.insertOrder({
          order_name: "红包过期退回",
          payer_user_id: re.creator_id,
          payee_user_id: re.creator_id,
          amount: re.remaining_amount,
          status: "success",
          type: "red_envelope_refund",
          remark: re.greeting,
        });
      }
    }
  }

  // ==================== Service Binding (hb-dev-api) ====================

  signIn(id: string, username: string, extra?: SignInExtra): string {
    if (!/^[1-9]\d{0,19}$/.test(id) || !username) throw new Error("bad person");
    const now = Date.now();
    const existing = this.user(id);
    if (!existing) {
      this.sql.exec(
        `INSERT INTO users
          (id, username, nickname, avatar_url, trust_level, available_balance, is_admin, last_login_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        username,
        extra?.nickname || username,
        extra?.avatarUrl || "",
        extra?.trustLevel ?? 2,
        OPENING_BALANCE,
        extra?.isAdmin ? 1 : 0,
        now,
        now,
        now,
      );
    } else {
      this.sql.exec(
        `UPDATE users SET username=?, nickname=COALESCE(NULLIF(?, ''), nickname),
         avatar_url=COALESCE(NULLIF(?, ''), avatar_url),
         trust_level=COALESCE(?, trust_level),
         is_admin=CASE WHEN ?=1 THEN 1 ELSE is_admin END,
         last_login_at=?, updated_at=? WHERE id=?`,
        username,
        extra?.nickname ?? "",
        extra?.avatarUrl ?? "",
        extra?.trustLevel ?? null,
        extra?.isAdmin ? 1 : 0,
        now,
        now,
        id,
      );
    }
    this.sql.exec("DELETE FROM credit_sessions WHERE expires_at<?", now);
    return this.issueSession(id, id, "code", CODE_MS);
  }

  grant(id: string, username: string, amountMinor: number): { available: string } {
    if (!/^[1-9]\d{0,19}$/.test(id) || !username || amountMinor <= 0) {
      throw new Error("invalid grant");
    }
    const now = Date.now();
    return this.state.storage.transactionSync(() => {
      const existing = this.user(id);
      if (!existing) {
        this.sql.exec(
          `INSERT INTO users (id, username, nickname, available_balance, total_receive, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          id,
          username,
          username,
          Math.min(OPENING_BALANCE + amountMinor, MAX_BALANCE),
          amountMinor,
          now,
          now,
        );
      } else {
        this.sql.exec(
          `UPDATE users SET username=?, available_balance=MIN(available_balance+?,?), total_receive=total_receive+?, updated_at=? WHERE id=?`,
          username,
          amountMinor,
          MAX_BALANCE,
          amountMinor,
          now,
          id,
        );
      }
      this.insertOrder({
        order_name: "测试站水龙头领取",
        payer_user_id: null,
        payee_user_id: id,
        amount: amountMinor,
        status: "success",
        type: "community",
        remark: "hb-dev 水龙头",
      });
      const updated = this.user(id)!;
      return { available: money(updated.available_balance) };
    });
  }

  balance(id: string): { available: string } | null {
    const u = this.user(id);
    return u ? { available: money(u.available_balance) } : null;
  }

  // ==================== Sessions & OAuth ====================

  private issueSession(userId: string, realUserId: string, kind: "code" | "session", ms: number): string {
    const token = hex(32);
    this.sql.exec(
      "INSERT INTO credit_sessions (token, user_id, real_user_id, kind, expires_at) VALUES (?, ?, ?, ?, ?)",
      token,
      userId,
      realUserId,
      kind,
      Date.now() + ms,
    );
    return token;
  }

  private sessionRow(token: string, kind: "code" | "session") {
    if (!token) return null;
    return this.one<{ token: string; user_id: string; real_user_id: string }>(
      "SELECT token, user_id, real_user_id FROM credit_sessions WHERE token=? AND kind=? AND expires_at>?",
      token,
      kind,
      Date.now(),
    );
  }

  private requireAuth(token: string): { user: UserRow; realUserId: string; token: string } {
    const sess = this.sessionRow(token, "session");
    if (!sess) throw new Refused("未登录", 401);
    const u = this.user(sess.user_id);
    if (!u || !u.is_active) throw new Refused("账号不可用", 401);
    return { user: u, realUserId: sess.real_user_id, token: sess.token };
  }

  private requireAdmin(token: string) {
    const ctx = this.requireAuth(token);
    if (ctx.user.is_admin !== 1) throw new Refused("需要管理员权限", 403);
    return ctx;
  }

  hasSession(token: string): boolean {
    return this.sessionRow(token, "session") !== null;
  }

  createOAuthLoginUrl(siteOrigin: string): Answer {
    const now = Date.now();
    this.sql.exec("DELETE FROM oauth_states WHERE expires_at<?", now);
    const state = hex(16);
    this.sql.exec(
      "INSERT INTO oauth_states (state, expires_at) VALUES (?, ?)",
      state,
      now + OAUTH_STATE_MS,
    );
    const url = new URL("/api/dev/credit", siteOrigin);
    url.searchParams.set("state", state);
    return ok(url.href);
  }

  oauthCallback(state: string, code: string, cookieName: string): Answer {
    if (!state || !code) return err(400, "缺少 state 或 code");
    const st = this.one<{ state: string }>(
      "SELECT state FROM oauth_states WHERE state=? AND expires_at>?",
      state,
      Date.now(),
    );
    if (!st) return err(400, "登录状态已过期，请重新登录");
    this.sql.exec("DELETE FROM oauth_states WHERE state=?", state);
    const codeRow = this.sessionRow(code, "code");
    if (!codeRow) return err(400, "授权码无效或已过期");
    this.sql.exec("DELETE FROM credit_sessions WHERE token=?", code);
    const sessionToken = this.issueSession(codeRow.user_id, codeRow.real_user_id, "session", SESSION_MS);
    return ok(null, [
      `${cookieName}=${sessionToken}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_MS / 1000)}`,
    ]);
  }

  logout(token: string, cookieName: string): Answer {
    if (token) this.sql.exec("DELETE FROM credit_sessions WHERE token=?", token);
    return ok(null, [`${cookieName}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`]);
  }

  userInfo(token: string): Answer {
    try {
      const { user } = this.requireAuth(token);
      return ok(this.formatUser(user));
    } catch (e) {
      return this.handleErr(e);
    }
  }

  // ==================== User ====================

  updatePayKey(token: string, body: Record<string, unknown>): Answer {
    try {
      const { user } = this.requireAuth(token);
      const payKey = String(body.pay_key ?? "");
      if (!/^\d{6}$/.test(payKey)) return err(400, "安全密码必须为6位数字");
      this.sql.exec(
        "UPDATE users SET pay_key_hash=?, updated_at=? WHERE id=?",
        hashPayKey(user.id, payKey),
        Date.now(),
        user.id,
      );
      return ok(null);
    } catch (e) {
      return this.handleErr(e);
    }
  }

  getPublicAccounts(token: string): Answer {
    try {
      const { realUserId } = this.requireAuth(token);
      const rows = this.all<UserRow>(
        `SELECT u.* FROM public_account_bindings b
         JOIN users u ON u.id = b.public_user_id
         WHERE b.user_id=? AND u.is_active=1`,
        realUserId,
      );
      return ok({
        public_accounts: rows.map((u) => ({
          id: u.id,
          username: u.username,
          nickname: u.nickname || u.username,
          avatar_url: u.avatar_url || "",
        })),
      });
    } catch (e) {
      return this.handleErr(e);
    }
  }

  switchPublicAccount(token: string, body: Record<string, unknown>): Answer {
    try {
      const { realUserId } = this.requireAuth(token);
      const targetId = String(body.public_user_id ?? "");
      const bound = this.one(
        "SELECT 1 FROM public_account_bindings WHERE user_id=? AND public_user_id=?",
        realUserId,
        targetId,
      );
      if (!bound) return err(403, "未授权切换到该公共账号");
      this.sql.exec("UPDATE credit_sessions SET user_id=? WHERE token=?", targetId, token);
      return ok(null);
    } catch (e) {
      return this.handleErr(e);
    }
  }

  // ==================== Config ====================

  getPublicConfig(): Answer {
    return ok({
      dispute_time_window_hours: Number(this.sysConfig("dispute_time_window_hours", "168")),
      red_envelope_enabled: this.sysConfig("red_envelope_enabled", "true") === "true",
      red_envelope_max_amount: this.sysConfig("red_envelope_max_amount", "10000"),
      red_envelope_daily_limit: Number(this.sysConfig("red_envelope_daily_limit", "20")),
      red_envelope_fee_rate: this.sysConfig("red_envelope_fee_rate", "0"),
      red_envelope_max_recipients: Number(this.sysConfig("red_envelope_max_recipients", "100")),
      settlement_delay_days_min: Number(this.sysConfig("settlement_delay_days_min", "0")),
      settlement_delay_days_max: Number(this.sysConfig("settlement_delay_days_max", "0")),
    });
  }

  listUserPayConfigs(): Answer {
    const rows = this.all<PayConfigRow>("SELECT * FROM user_pay_configs ORDER BY min_score ASC");
    return ok(rows.map((r) => this.formatPayConfig(r)));
  }

  // ==================== Dashboard & Leaderboard ====================

  getDailyStats(token: string, daysParam: number): Answer {
    try {
      const { user } = this.requireAuth(token);
      const days = Math.min(7, Math.max(1, Number(daysParam) || 7));
      const items: Array<{ date: string; income: string; expense: string }> = [];
      const todayStart = beijingDayStartMs();
      for (let i = 0; i < days; i++) {
        const start = todayStart - i * 86_400_000;
        const end = start + 86_400_000;
        const inc = this.one<{ t: number }>(
          "SELECT COALESCE(SUM(amount),0) AS t FROM credit_orders WHERE payee_user_id=? AND status='success' AND created_at>=? AND created_at<?",
          user.id,
          start,
          end,
        );
        const exp = this.one<{ t: number }>(
          "SELECT COALESCE(SUM(amount),0) AS t FROM credit_orders WHERE payer_user_id=? AND status='success' AND created_at>=? AND created_at<?",
          user.id,
          start,
          end,
        );
        items.push({
          date: beijingDate(start),
          income: money(Number(inc?.t ?? 0)),
          expense: money(Number(exp?.t ?? 0)),
        });
      }
      return ok(items);
    } catch (e) {
      return this.handleErr(e);
    }
  }

  getTopCustomers(token: string, daysParam: number, limitParam: number): Answer {
    try {
      const { user } = this.requireAuth(token);
      const days = Math.min(7, Math.max(1, Number(daysParam) || 7));
      const limit = Math.min(10, Math.max(1, Number(limitParam) || 5));
      const since = beijingDayStartMs() - (days - 1) * 86_400_000;
      const rows = this.all<{ payer_user_id: string; username: string; total: number; cnt: number }>(
        `SELECT o.payer_user_id, u.username, SUM(o.amount) AS total, COUNT(*) AS cnt
         FROM credit_orders o
         JOIN users u ON u.id = o.payer_user_id
         WHERE o.payee_user_id=? AND o.payer_user_id IS NOT NULL AND o.status='success' AND o.created_at>=?
         GROUP BY o.payer_user_id
         ORDER BY total DESC LIMIT ?`,
        user.id,
        since,
        limit,
      );
      return ok(
        rows.map((r) => ({
          user_id: Number(r.payer_user_id),
          username: r.username,
          total_amount: money(Number(r.total)),
          order_count: Number(r.cnt),
        })),
      );
    } catch (e) {
      return this.handleErr(e);
    }
  }

  getUserBalanceStats(): Answer {
    const row = this.one<{ cnt: number; total: number }>(
      "SELECT COUNT(*) AS cnt, COALESCE(SUM(available_balance), 0) AS total FROM users WHERE is_active=1",
    );
    return ok({
      total_users: Number(row?.cnt ?? 0),
      total_balance: money(Number(row?.total ?? 0)),
    });
  }

  listLeaderboard(token: string, pageParam: number, pageSizeParam: number): Answer {
    try {
      this.requireAuth(token);
      const page = Math.max(1, Number(pageParam) || 1);
      const pageSize = Math.min(100, Math.max(1, Number(pageSizeParam) || 20));
      const total = Number(
        this.one<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE is_active=1")?.n ?? 0,
      );
      const rows = this.all<UserRow>(
        "SELECT * FROM users WHERE is_active=1 ORDER BY available_balance DESC, id ASC LIMIT ? OFFSET ?",
        pageSize,
        (page - 1) * pageSize,
      );
      return ok({
        sort_by: "available_balance",
        order: "desc",
        page,
        page_size: pageSize,
        total,
        items: rows.map((u) => ({
          user_id: Number(u.id),
          username: u.username,
          avatar_url: u.avatar_url || "",
          available_balance: money(u.available_balance),
        })),
      });
    } catch (e) {
      return this.handleErr(e);
    }
  }

  getUserRank(token: string, targetId?: string): Answer {
    try {
      const { user } = this.requireAuth(token);
      const target = targetId ? this.user(targetId) : user;
      if (!target) return err(404, "用户不存在");
      const above = Number(
        this.one<{ n: number }>(
          "SELECT COUNT(*) AS n FROM users WHERE is_active=1 AND available_balance>?",
          target.available_balance,
        )?.n ?? 0,
      );
      return ok({
        user: {
          user_id: Number(target.id),
          rank: above + 1,
          available_balance: money(target.available_balance),
        },
      });
    } catch (e) {
      return this.handleErr(e);
    }
  }

  // ==================== Merchant API Keys ====================

  private formatApiKey(k: ApiKeyRow) {
    return {
      id: String(k.id),
      user_id: k.user_id,
      client_id: k.client_id,
      client_secret: k.client_secret,
      app_name: k.app_name,
      app_homepage_url: k.app_homepage_url,
      app_description: k.app_description,
      redirect_uri: k.redirect_uri,
      notify_url: k.notify_url,
      public_key: k.public_key,
      test_mode: k.test_mode === 1,
      created_at: isoTime(k.created_at),
      updated_at: isoTime(k.updated_at),
      deleted_at: k.deleted_at ? isoTime(k.deleted_at) : null,
    };
  }

  createApiKey(token: string, body: Record<string, unknown>): Answer {
    try {
      const { user } = this.requireAuth(token);
      const appName = String(body.app_name ?? "").trim();
      const homepage = String(body.app_homepage_url ?? "").trim();
      const description = String(body.app_description ?? "").trim();
      const redirectUri = String(body.redirect_uri ?? "").trim();
      const notifyUrl = String(body.notify_url ?? "").trim();
      const publicKey = String(body.public_key ?? "").trim();
      const testMode = body.test_mode ? 1 : 0;

      if (!appName || Array.from(appName).length > 20)
        return err(400, "应用名称需 1-20 个字符");
      if (homepage && !validUrl(homepage, 100))
        return err(400, "应用主页 URL 无效");
      if (redirectUri && !validUrl(redirectUri, 100))
        return err(400, "回调 URI 无效");
      if (notifyUrl && !validUrl(notifyUrl, 100))
        return err(400, "通知 URL 无效");

      const cnt = Number(
        this.one<{ n: number }>(
          "SELECT COUNT(*) AS n FROM merchant_api_keys WHERE user_id=? AND deleted_at IS NULL",
          user.id,
        )?.n ?? 0,
      );
      if (cnt >= 20) return err(400, "最多创建 20 个商户应用");

      const now = Date.now();
      const row = this.one<ApiKeyRow>(
        `INSERT INTO merchant_api_keys
          (user_id, client_id, client_secret, app_name, app_homepage_url, app_description,
           redirect_uri, notify_url, public_key, test_mode, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        user.id,
        hex(32),
        hex(32),
        appName,
        homepage || "https://hb-dev.abnt.it",
        description.slice(0, 100),
        redirectUri,
        notifyUrl,
        publicKey,
        testMode,
        now,
        now,
      )!;
      return ok(this.formatApiKey(row));
    } catch (e) {
      return this.handleErr(e);
    }
  }

  listApiKeys(token: string): Answer {
    try {
      const { user } = this.requireAuth(token);
      const rows = this.all<ApiKeyRow>(
        "SELECT * FROM merchant_api_keys WHERE user_id=? AND deleted_at IS NULL ORDER BY id DESC",
        user.id,
      );
      return ok(rows.map((r) => this.formatApiKey(r)));
    } catch (e) {
      return this.handleErr(e);
    }
  }

  private ownedApiKey(userId: string, id: string): ApiKeyRow {
    const row = this.one<ApiKeyRow>(
      "SELECT * FROM merchant_api_keys WHERE id=? AND deleted_at IS NULL",
      Number(id),
    );
    if (!row) throw new Refused("应用不存在", 404);
    if (row.user_id !== userId) throw new Refused("无权操作该应用", 403);
    return row;
  }

  getApiKey(token: string, id: string): Answer {
    try {
      const { user } = this.requireAuth(token);
      return ok(this.formatApiKey(this.ownedApiKey(user.id, id)));
    } catch (e) {
      return this.handleErr(e);
    }
  }

  updateApiKey(token: string, id: string, body: Record<string, unknown>): Answer {
    try {
      const { user } = this.requireAuth(token);
      const row = this.ownedApiKey(user.id, id);
      const appName = body.app_name !== undefined ? String(body.app_name).trim() : row.app_name;
      const homepage = body.app_homepage_url !== undefined ? String(body.app_homepage_url).trim() : row.app_homepage_url;
      const description = body.app_description !== undefined ? String(body.app_description).trim() : row.app_description;
      const redirectUri = body.redirect_uri !== undefined ? String(body.redirect_uri).trim() : row.redirect_uri;
      const notifyUrl = body.notify_url !== undefined ? String(body.notify_url).trim() : row.notify_url;
      const publicKey = body.public_key !== undefined ? String(body.public_key).trim() : row.public_key;
      const testMode = body.test_mode !== undefined ? (body.test_mode ? 1 : 0) : row.test_mode;
      if (!appName || Array.from(appName).length > 20) return err(400, "应用名称需 1-20 个字符");
      this.sql.exec(
        `UPDATE merchant_api_keys SET app_name=?, app_homepage_url=?, app_description=?,
         redirect_uri=?, notify_url=?, public_key=?, test_mode=?, updated_at=? WHERE id=?`,
        appName,
        homepage,
        description.slice(0, 100),
        redirectUri,
        notifyUrl,
        publicKey,
        testMode,
        Date.now(),
        row.id,
      );
      return ok(null);
    } catch (e) {
      return this.handleErr(e);
    }
  }

  deleteApiKey(token: string, id: string): Answer {
    try {
      const { user } = this.requireAuth(token);
      const row = this.ownedApiKey(user.id, id);
      this.sql.exec("UPDATE merchant_api_keys SET deleted_at=? WHERE id=?", Date.now(), row.id);
      return ok(null);
    } catch (e) {
      return this.handleErr(e);
    }
  }

  // ==================== Payment Links ====================

  private formatLink(link: PaymentLinkRow, app: ApiKeyRow) {
    return {
      id: String(link.id),
      merchant_api_key_id: String(link.merchant_api_key_id),
      token: link.token,
      amount: money(link.amount),
      product_name: link.product_name,
      remark: link.remark,
      total_limit: link.total_limit ?? undefined,
      user_limit: link.user_limit ?? undefined,
      created_at: isoTime(link.created_at),
      updated_at: isoTime(link.updated_at),
      app_name: app.app_name,
      redirect_uri: app.redirect_uri,
    };
  }

  listPaymentLinks(token: string, apiKeyId: string): Answer {
    try {
      const { user } = this.requireAuth(token);
      const app = this.ownedApiKey(user.id, apiKeyId);
      const rows = this.all<PaymentLinkRow>(
        "SELECT * FROM merchant_payment_links WHERE merchant_api_key_id=? AND deleted_at IS NULL ORDER BY id DESC",
        app.id,
      );
      return ok(rows.map((r) => this.formatLink(r, app)));
    } catch (e) {
      return this.handleErr(e);
    }
  }

  createPaymentLink(token: string, apiKeyId: string, body: Record<string, unknown>): Answer {
    try {
      const { user } = this.requireAuth(token);
      const app = this.ownedApiKey(user.id, apiKeyId);
      const amount = minorOf(body.amount);
      const productName = String(body.product_name ?? "").trim();
      const remark = String(body.remark ?? "").trim().slice(0, 100);
      const totalLimit = body.total_limit ? Number(body.total_limit) : null;
      const userLimit = body.user_limit ? Number(body.user_limit) : null;
      if (amount === null) return err(400, "金额必须大于0且最多2位小数");
      if (!productName || Array.from(productName).length > 64)
        return err(400, "商品名称需 1-64 个字符");
      const now = Date.now();
      const row = this.one<PaymentLinkRow>(
        `INSERT INTO merchant_payment_links
          (merchant_api_key_id, token, amount, product_name, remark, total_limit, user_limit, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        app.id,
        hex(16),
        amount,
        productName,
        remark,
        totalLimit,
        userLimit,
        now,
        now,
      )!;
      return ok(this.formatLink(row, app));
    } catch (e) {
      return this.handleErr(e);
    }
  }

  updatePaymentLink(token: string, apiKeyId: string, linkId: string, body: Record<string, unknown>): Answer {
    try {
      const { user } = this.requireAuth(token);
      const app = this.ownedApiKey(user.id, apiKeyId);
      const link = this.one<PaymentLinkRow>(
        "SELECT * FROM merchant_payment_links WHERE id=? AND merchant_api_key_id=? AND deleted_at IS NULL",
        Number(linkId),
        app.id,
      );
      if (!link) return err(404, "支付链接不存在");
      const amount = minorOf(body.amount);
      const productName = String(body.product_name ?? "").trim();
      if (amount === null || !productName) return err(400, "参数无效");
      this.sql.exec(
        `UPDATE merchant_payment_links SET amount=?, product_name=?, remark=?, total_limit=?, user_limit=?, updated_at=? WHERE id=?`,
        amount,
        productName,
        String(body.remark ?? "").trim().slice(0, 100),
        body.total_limit ? Number(body.total_limit) : null,
        body.user_limit ? Number(body.user_limit) : null,
        Date.now(),
        link.id,
      );
      return ok(null);
    } catch (e) {
      return this.handleErr(e);
    }
  }

  deletePaymentLink(token: string, apiKeyId: string, linkId: string): Answer {
    try {
      const { user } = this.requireAuth(token);
      const app = this.ownedApiKey(user.id, apiKeyId);
      this.sql.exec(
        "UPDATE merchant_payment_links SET deleted_at=? WHERE id=? AND merchant_api_key_id=?",
        Date.now(),
        Number(linkId),
        app.id,
      );
      return ok(null);
    } catch (e) {
      return this.handleErr(e);
    }
  }

  getPaymentLinkByToken(token: string, linkToken: string): Answer {
    try {
      this.requireAuth(token);
      const link = this.one<PaymentLinkRow>(
        "SELECT * FROM merchant_payment_links WHERE token=? AND deleted_at IS NULL",
        linkToken,
      );
      if (!link) return err(404, "支付链接不存在");
      const app = this.one<ApiKeyRow>(
        "SELECT * FROM merchant_api_keys WHERE id=? AND deleted_at IS NULL",
        link.merchant_api_key_id,
      );
      if (!app) return err(404, "商户应用不存在");
      return ok(this.formatLink(link, app));
    } catch (e) {
      return this.handleErr(e);
    }
  }

  payByLink(token: string, body: Record<string, unknown>): Answer {
    try {
      const { user } = this.requireAuth(token);
      const linkToken = String(body.token ?? "");
      const payKey = String(body.pay_key ?? "");
      const remark = String(body.remark ?? "").trim().slice(0, 100);
      this.checkPayKey(user, payKey);
      return this.state.storage.transactionSync(() => {
        const freshUser = this.user(user.id)!;
        const link = this.one<PaymentLinkRow>(
          "SELECT * FROM merchant_payment_links WHERE token=? AND deleted_at IS NULL",
          linkToken,
        );
        if (!link) throw new Refused("支付链接不存在", 404);
        const app = this.one<ApiKeyRow>(
          "SELECT * FROM merchant_api_keys WHERE id=? AND deleted_at IS NULL",
          link.merchant_api_key_id,
        );
        if (!app) throw new Refused("商户不存在", 404);
        if (app.user_id === freshUser.id) throw new Refused("不能支付自己的支付链接", 400);
        if (link.total_limit) {
          const used = Number(
            this.one<{ n: number }>(
              "SELECT COUNT(*) AS n FROM credit_orders WHERE payment_link_id=? AND status='success'",
              link.id,
            )?.n ?? 0,
          );
          if (used >= link.total_limit) throw new Refused("该支付链接已达总次数上限", 400);
        }
        if (link.user_limit) {
          const used = Number(
            this.one<{ n: number }>(
              "SELECT COUNT(*) AS n FROM credit_orders WHERE payment_link_id=? AND payer_user_id=? AND status='success'",
              link.id,
              freshUser.id,
            )?.n ?? 0,
          );
          if (used >= link.user_limit) throw new Refused("你已达到该支付链接的次数上限", 400);
        }
        if (freshUser.available_balance < link.amount) throw new Refused("余额不足", 400);
        const cfg = this.payConfigFor(freshUser.pay_score);
        const remain = this.remainQuotaMinor(freshUser, cfg);
        if (remain !== null && link.amount > remain) throw new Refused("已超过每日限额", 400);
        const feeMinor = Math.round(link.amount * Number(cfg.fee_rate || 0));
        this.insertOrder({
          order_name: link.product_name,
          client_id: app.client_id,
          payer_user_id: freshUser.id,
          payee_user_id: app.user_id,
          amount: link.amount,
          status: "success",
          type: "online",
          payment_type: "online",
          remark: remark || link.remark,
          payment_link_id: link.id,
        });
        this.moveBalance(freshUser.id, app.user_id, link.amount, feeMinor);
        return ok(null);
      });
    } catch (e) {
      return this.handleErr(e);
    }
  }

  // ==================== Merchant Checkout (/api/v1/merchant/payment) ====================

  getPaymentPageDetails(token: string, orderNoParam: string): Answer {
    try {
      const { user } = this.requireAuth(token);
      this.expirePendingOrders();
      const order = this.one<OrderRow>(
        "SELECT * FROM credit_orders WHERE cashier_token=? OR order_no=?",
        orderNoParam,
        orderNoParam,
      );
      if (!order) return err(404, "订单不存在");
      const app = this.one<ApiKeyRow>(
        "SELECT * FROM merchant_api_keys WHERE client_id=?",
        order.client_id,
      );
      const cfg = this.payConfigFor(user.pay_score);
      return ok({
        order: this.formatOrder(order),
        user_pay_config: this.formatPayConfig(cfg),
        merchant: {
          app_name: app?.app_name ?? "",
          redirect_uri: order.return_url || app?.redirect_uri || "",
        },
      });
    } catch (e) {
      return this.handleErr(e);
    }
  }

  payMerchantOrder(token: string, body: Record<string, unknown>): Answer {
    try {
      const { user } = this.requireAuth(token);
      const orderNoParam = String(body.order_no ?? "");
      const payKey = String(body.pay_key ?? "");
      this.checkPayKey(user, payKey);
      this.expirePendingOrders();
      return this.state.storage.transactionSync(() => {
        const freshUser = this.user(user.id)!;
        const order = this.one<OrderRow>(
          "SELECT * FROM credit_orders WHERE cashier_token=? OR order_no=?",
          orderNoParam,
          orderNoParam,
        );
        if (!order) throw new Refused("订单不存在", 404);
        if (order.status !== "pending") throw new Refused("订单已完成或已过期", 400);
        const now = Date.now();
        if (order.expires_at <= now) {
          this.sql.exec("UPDATE credit_orders SET status='expired', updated_at=? WHERE id=?", now, order.id);
          throw new Refused("订单已过期", 400);
        }
        if (order.payee_user_id === freshUser.id) throw new Refused("不能支付自己的商户订单", 400);
        if (freshUser.available_balance < order.amount) throw new Refused("余额不足", 400);
        const cfg = this.payConfigFor(freshUser.pay_score);
        const remain = this.remainQuotaMinor(freshUser, cfg);
        if (remain !== null && order.amount > remain) throw new Refused("已超过每日限额", 400);
        const feeMinor = Math.round(order.amount * Number(cfg.fee_rate || 0));
        this.sql.exec(
          `UPDATE credit_orders SET status='success', payer_user_id=?, trade_time=?, payee_transfer_status='completed',
           payee_transfer_at=?, updated_at=? WHERE id=?`,
          freshUser.id,
          now,
          now,
          now,
          order.id,
        );
        this.moveBalance(freshUser.id, order.payee_user_id, order.amount, feeMinor);

        const app = this.one<ApiKeyRow>(
          "SELECT * FROM merchant_api_keys WHERE client_id=?",
          order.client_id,
        );
        const notifyUrl = order.notify_url || app?.notify_url || "";
        let notify: NotifyPayload | undefined;
        if (notifyUrl && app && validUrl(notifyUrl, 200)) {
          const params: Record<string, string> = {
            pid: app.client_id,
            trade_no: order.order_no,
            out_trade_no: order.merchant_order_no ?? "",
            type: "epay",
            name: order.order_name,
            money: money(order.amount),
            trade_status: "TRADE_SUCCESS",
          };
          params.sign = signature(params, app.client_secret);
          params.sign_type = "MD5";
          notify = { url: notifyUrl, params };
        }
        return ok(null, undefined, notify);
      });
    } catch (e) {
      return this.handleErr(e);
    }
  }

  // ==================== Epay & Lpay Protocol ====================

  private appByClientId(clientId: string): ApiKeyRow | null {
    return this.one<ApiKeyRow>(
      "SELECT * FROM merchant_api_keys WHERE client_id=? AND deleted_at IS NULL",
      clientId,
    );
  }

  private keyedApp(clientId: string, secret: string): ApiKeyRow | null {
    const app = this.appByClientId(clientId);
    return app && app.client_secret === secret ? app : null;
  }

  private faultyApi(app: ApiKeyRow): Answer | null {
    if (app.fault === "busy") return err(429, "mock: 请求过于频繁");
    if (app.fault === "down") return err(500, "mock: down");
    if (app.fault === "custom") {
      return err(app.fault_status || 500, app.fault_message || "mock: custom error");
    }
    return null;
  }

  private faultyEpay(app: ApiKeyRow): Answer | null {
    if (app.fault === "busy") return epayErr(429, "mock: 请求过于频繁");
    if (app.fault === "down") return epayErr(500, "mock: down");
    if (app.fault === "custom") {
      return epayErr(app.fault_status || 500, app.fault_message || "mock: custom error");
    }
    return null;
  }

  distribute(clientId: string, secret: string, text: string): Answer {
    const app = this.keyedApp(clientId, secret);
    if (!app) return err(401, "认证失败");
    const fault = this.faultyApi(app);
    if (fault) return fault;
    let body: Record<string, unknown>;
    try {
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
    ) {
      return err(400, "invalid request");
    }
    const amount = minorOf(body.amount);
    if (amount === null) {
      return err(
        400,
        /\.\d{3,}$/.test(String(body.amount))
          ? "金额小数位数不能超过2位"
          : "金额必须大于0",
      );
    }
    let orderNo: string;
    try {
      orderNo = this.state.storage.transactionSync(() => {
        const recipient = this.user(recipientId);
        if (recipient?.username !== username) throw new Refused("收款人不存在");
        const merchant = this.user(app.user_id);
        if (!merchant) throw new Refused("商户信息不存在");
        if (recipient.id === merchant.id) throw new Refused("不能转账给自己");
        if (app.fault === "quota") throw new Refused("已超过每日限额");
        if (
          no !== null &&
          this.one(
            "SELECT 1 FROM credit_orders WHERE client_id=? AND merchant_order_no=?",
            app.client_id,
            no,
          )
        ) {
          throw new Refused(
            'ERROR: duplicate key value violates unique constraint "idx_orders_client_merchant_order" (SQLSTATE 23505)',
          );
        }
        const cfg = this.payConfigFor(merchant.pay_score);
        const remain = this.remainQuotaMinor(merchant, cfg);
        if (remain !== null && amount > remain) throw new Refused("已超过每日限额");
        if (merchant.available_balance < amount) throw new Refused("余额不足");
        const feeMinor = Math.round(amount * Number(cfg.distribute_rate || 0));
        const order = this.insertOrder({
          order_name: "商户分发",
          merchant_order_no: no,
          client_id: app.client_id,
          payer_user_id: merchant.id,
          payee_user_id: recipient.id,
          amount,
          status: "success",
          type: "distribute",
          payment_type: "",
          remark,
        });
        this.moveBalance(merchant.id, recipient.id, amount, feeMinor);
        return order.order_no;
      });
    } catch (e) {
      if (e instanceof Refused) return err(e.status, e.message);
      throw e;
    }
    if (app.fault === "lost") return err(500, "mock: the answer was lost");
    return ok({ trade_no: orderNo, out_trade_no: no });
  }

  submit(form: Record<string, string>, origin: string): Answer {
    if (form.type !== "epay") return err(400, "不支持的请求类型");
    const app = this.appByClientId(form.pid ?? "");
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
      urls.some((u) => u && !validUrl(u, 100))
    ) {
      return err(401, "invalid request");
    }
    const signed = [money(amount), String(amount / 100)].map((text) =>
      signature({ ...form, money: text }, app.client_secret),
    );
    if (!signed.includes((form.sign ?? "").toLowerCase())) {
      return err(401, "签名验证失败");
    }
    const fault = this.faultyApi(app);
    if (fault) return fault;
    this.expirePendingOrders();
    const existing = this.one<OrderRow>(
      "SELECT * FROM credit_orders WHERE client_id=? AND merchant_order_no=?",
      app.client_id,
      no,
    );
    if (existing) {
      if (existing.status !== "pending") return err(400, "订单状态不允许支付");
      if (existing.expires_at <= Date.now()) return err(400, "订单已过期");
      if (
        existing.order_name !== name ||
        existing.amount !== amount ||
        existing.return_url !== urls[0] ||
        existing.notify_url !== urls[1]
      ) {
        return err(409, "同一业务订单号的订单信息不一致");
      }
    }
    const order =
      existing ??
      this.insertOrder({
        order_name: name,
        merchant_order_no: no,
        client_id: app.client_id,
        payer_user_id: null,
        payee_user_id: app.user_id,
        amount,
        status: "pending",
        type: "payment",
        payment_type: "epay",
        return_url: urls[0] ?? "",
        notify_url: urls[1] ?? "",
        cashier_token: hex(24),
      });
    return {
      status: 302,
      location: `${origin}/paying?order_no=${order.cashier_token || order.order_no}`,
    };
  }

  query(params: Record<string, string>): Answer {
    const { pid, key, out_trade_no: no, trade_no: tradeNo } = params;
    if (!pid || !key || (!no && !tradeNo) || (no && no.length > 64)) {
      return epayErr(400, "invalid request");
    }
    const app = this.keyedApp(pid, key);
    if (!app) return epayErr(400, "商户信息不存在");
    const fault = this.faultyEpay(app);
    if (fault) return fault;
    const order = no
      ? this.one<OrderRow>(
          "SELECT * FROM credit_orders WHERE client_id=? AND merchant_order_no=?",
          pid,
          no,
        )
      : this.one<OrderRow>(
          "SELECT * FROM credit_orders WHERE client_id=? AND order_no=?",
          pid,
          tradeNo ?? "",
        );
    if (!order) return epayErr(404, "订单不存在或已完成");
    return epayReply(200, {
      code: 1,
      msg: "查询订单号成功！",
      trade_no: order.order_no,
      out_trade_no: order.merchant_order_no ?? "",
      type: order.type === "payment" ? "epay" : "",
      pid: order.client_id,
      addtime: timeText(order.created_at),
      endtime: timeText(order.trade_time || order.created_at),
      name: order.order_name,
      money: money(order.amount),
      status: order.status === "success" ? 1 : 0,
    });
  }

  refund(params: Record<string, string>): Answer {
    const amount = minorOf(params.money);
    if (!params.pid || !params.key || !params.trade_no || amount === null) {
      return epayErr(400, "invalid request");
    }
    const app = this.keyedApp(params.pid, params.key);
    if (!app) return epayErr(400, "商户信息不存在");
    const fault = this.faultyEpay(app);
    if (fault) return fault;
    return this.state.storage.transactionSync(() => {
      const order = this.one<OrderRow>(
        `SELECT * FROM credit_orders WHERE order_no=? AND client_id=? AND amount=?
         AND status='success' AND type='payment'`,
        params.trade_no ?? "",
        app.client_id,
        amount,
      );
      if (!order?.payer_user_id) return epayErr(200, "订单不存在或已完成");
      this.sql.exec("UPDATE credit_orders SET status='refund', updated_at=? WHERE id=?", Date.now(), order.id);
      this.refundBalance(order.payee_user_id, order.payer_user_id, order.amount);
      return epayReply(200, { code: 1, msg: "退款成功" });
    });
  }

  // ==================== Orders, Transfer & Disputes ====================

  listTransactions(token: string, body: Record<string, unknown>): Answer {
    try {
      const { user } = this.requireAuth(token);
      this.expirePendingOrders();
      const page = Math.max(1, Number(body.page) || 1);
      const pageSize = Math.min(100, Math.max(1, Number(body.page_size) || 20));
      const where: string[] = ["(o.payer_user_id=? OR o.payee_user_id=?)"];
      const args: SqlStorageValue[] = [user.id, user.id];

      const types = Array.isArray(body.types) ? (body.types as string[]) : [];
      if (types.length > 0) {
        const typeClauses: string[] = [];
        const rawTypes: string[] = [];
        for (const t of types) {
          if (t === "receive") typeClauses.push("o.payee_user_id=?");
          else rawTypes.push(t);
        }
        if (rawTypes.length > 0) {
          typeClauses.push(`o.type IN (${rawTypes.map(() => "?").join(",")})`);
        }
        where.push(`(${typeClauses.join(" OR ")})`);
        if (types.includes("receive")) args.push(user.id);
        args.push(...rawTypes);
      }

      const statuses = Array.isArray(body.statuses) ? (body.statuses as string[]) : [];
      if (statuses.length > 0) {
        where.push(`o.status IN (${statuses.map(() => "?").join(",")})`);
        args.push(...statuses);
      }
      if (body.client_id) {
        where.push("o.client_id=?");
        args.push(String(body.client_id));
      }
      if (body.id) {
        where.push("(o.id=? OR o.order_no=?)");
        args.push(Number(body.id) || -1, String(body.id));
      }
      if (body.order_name) {
        where.push("o.order_name LIKE ?");
        args.push(`${String(body.order_name)}%`);
      }
      if (body.startTime) {
        const ms = Date.parse(String(body.startTime));
        if (!Number.isNaN(ms)) {
          where.push("o.created_at>=?");
          args.push(ms);
        }
      }
      if (body.endTime) {
        const ms = Date.parse(String(body.endTime));
        if (!Number.isNaN(ms)) {
          where.push("o.created_at<=?");
          args.push(ms);
        }
      }

      const whereSql = where.join(" AND ");
      const total = Number(
        this.one<{ n: number }>(`SELECT COUNT(*) AS n FROM credit_orders o WHERE ${whereSql}`, ...args)?.n ?? 0,
      );
      const rows = this.all<OrderRow>(
        `SELECT o.* FROM credit_orders o WHERE ${whereSql} ORDER BY o.id DESC LIMIT ? OFFSET ?`,
        ...args,
        pageSize,
        (page - 1) * pageSize,
      );
      return ok({
        total,
        page,
        page_size: pageSize,
        orders: rows.map((r) => this.formatOrder(r)),
      });
    } catch (e) {
      return this.handleErr(e);
    }
  }

  transfer(token: string, body: Record<string, unknown>): Answer {
    try {
      const { user } = this.requireAuth(token);
      const recipientId = String(body.recipient_id ?? "");
      const recipientUsername = String(body.recipient_username ?? "");
      const amount = minorOf(body.amount);
      const payKey = String(body.pay_key ?? "");
      const remark = String(body.remark ?? "").trim().slice(0, 100);
      if (!recipientId || !recipientUsername || amount === null) return err(400, "参数无效");
      this.checkPayKey(user, payKey);
      if (recipientId === user.id) return err(400, "不能转账给自己");
      return this.state.storage.transactionSync(() => {
        const freshUser = this.user(user.id)!;
        const recipient = this.user(recipientId);
        if (!recipient || recipient.username !== recipientUsername) {
          throw new Refused("收款人不存在", 400);
        }
        if (freshUser.available_balance < amount) throw new Refused("余额不足", 400);
        const cfg = this.payConfigFor(freshUser.pay_score);
        const remain = this.remainQuotaMinor(freshUser, cfg);
        if (remain !== null && amount > remain) throw new Refused("已超过每日限额", 400);
        this.insertOrder({
          order_name: `转账给 @${recipient.username}`,
          payer_user_id: freshUser.id,
          payee_user_id: recipient.id,
          amount,
          status: "success",
          type: "payment",
          payment_type: "transfer",
          remark,
        });
        this.moveBalance(freshUser.id, recipient.id, amount);
        return ok(null);
      });
    } catch (e) {
      return this.handleErr(e);
    }
  }

  private formatDispute(d: {
    id: number;
    order_id: number;
    initiator_user_id: string;
    reason: string;
    status: string;
    handler_user_id: string | null;
    created_at: number;
    updated_at: number;
  }) {
    const order = this.one<OrderRow>("SELECT * FROM credit_orders WHERE id=?", d.order_id);
    const initiator = this.user(d.initiator_user_id);
    const handler = d.handler_user_id ? this.user(d.handler_user_id) : null;
    const payee = order ? this.user(order.payee_user_id) : null;
    return {
      id: String(d.id),
      order_id: String(d.order_id),
      initiator_user_id: Number(d.initiator_user_id),
      reason: d.reason,
      status: d.status,
      handler_user_id: d.handler_user_id ? Number(d.handler_user_id) : undefined,
      initiator_username: initiator?.username ?? "",
      handler_username: handler?.username ?? "",
      created_at: isoTime(d.created_at),
      updated_at: isoTime(d.updated_at),
      order_name: order?.order_name ?? "",
      payee_username: payee?.username ?? "",
      amount: order ? money(order.amount) : "0.00",
    };
  }

  createDispute(token: string, body: Record<string, unknown>): Answer {
    try {
      const { user } = this.requireAuth(token);
      const orderId = Number(body.order_id);
      const reason = String(body.reason ?? "").trim().slice(0, 100);
      if (!orderId || !reason) return err(400, "请填写争议原因");
      return this.state.storage.transactionSync(() => {
        const order = this.one<OrderRow>("SELECT * FROM credit_orders WHERE id=?", orderId);
        if (!order || order.payer_user_id !== user.id) throw new Refused("订单不存在", 404);
        if (order.status !== "success") throw new Refused("当前订单状态不能发起争议", 400);
        const now = Date.now();
        this.sql.exec("UPDATE credit_orders SET status='disputing', updated_at=? WHERE id=?", now, order.id);
        const d = this.one<{
          id: number;
          order_id: number;
          initiator_user_id: string;
          reason: string;
          status: string;
          handler_user_id: string | null;
          created_at: number;
          updated_at: number;
        }>(
          `INSERT INTO disputes (order_id, initiator_user_id, reason, status, created_at, updated_at)
           VALUES (?, ?, ?, 'disputing', ?, ?) RETURNING *`,
          order.id,
          user.id,
          reason,
          now,
          now,
        )!;
        return ok(this.formatDispute(d));
      });
    } catch (e) {
      return this.handleErr(e);
    }
  }

  listDisputes(token: string, body: Record<string, unknown>, merchantOnly: boolean): Answer {
    try {
      const { user } = this.requireAuth(token);
      const page = Math.max(1, Number(body.page) || 1);
      const pageSize = Math.min(100, Math.max(1, Number(body.page_size) || 20));
      const where: string[] = [
        merchantOnly ? "o.payee_user_id=?" : "d.initiator_user_id=?",
      ];
      const args: SqlStorageValue[] = [user.id];
      if (body.status) {
        where.push("d.status=?");
        args.push(String(body.status));
      }
      if (body.dispute_id) {
        where.push("d.id=?");
        args.push(Number(body.dispute_id) || -1);
      }
      const whereSql = where.join(" AND ");
      const total = Number(
        this.one<{ n: number }>(
          `SELECT COUNT(*) AS n FROM disputes d JOIN credit_orders o ON o.id=d.order_id WHERE ${whereSql}`,
          ...args,
        )?.n ?? 0,
      );
      const rows = this.all<{
        id: number;
        order_id: number;
        initiator_user_id: string;
        reason: string;
        status: string;
        handler_user_id: string | null;
        created_at: number;
        updated_at: number;
      }>(
        `SELECT d.* FROM disputes d JOIN credit_orders o ON o.id=d.order_id
         WHERE ${whereSql} ORDER BY d.id DESC LIMIT ? OFFSET ?`,
        ...args,
        pageSize,
        (page - 1) * pageSize,
      );
      return ok({
        total,
        page,
        page_size: pageSize,
        disputes: rows.map((r) => this.formatDispute(r)),
      });
    } catch (e) {
      return this.handleErr(e);
    }
  }

  refundReview(token: string, body: Record<string, unknown>): Answer {
    try {
      const { user } = this.requireAuth(token);
      const disputeId = Number(body.dispute_id);
      const status = String(body.status ?? "");
      const reason = String(body.reason ?? "").trim().slice(0, 100);
      if (!disputeId || (status !== "refund" && status !== "closed")) {
        return err(400, "参数无效");
      }
      return this.state.storage.transactionSync(() => {
        const d = this.one<{ id: number; order_id: number; status: string }>(
          "SELECT id, order_id, status FROM disputes WHERE id=?",
          disputeId,
        );
        if (!d || d.status !== "disputing") throw new Refused("争议不存在或已处理", 404);
        const order = this.one<OrderRow>("SELECT * FROM credit_orders WHERE id=?", d.order_id);
        if (!order || order.payee_user_id !== user.id) throw new Refused("无权审核该争议", 403);
        const now = Date.now();
        this.sql.exec(
          "UPDATE disputes SET status=?, handler_user_id=?, handler_reason=?, updated_at=? WHERE id=?",
          status,
          user.id,
          reason,
          now,
          d.id,
        );
        if (status === "refund" && order.payer_user_id) {
          this.sql.exec("UPDATE credit_orders SET status='refund', updated_at=? WHERE id=?", now, order.id);
          this.refundBalance(order.payee_user_id, order.payer_user_id, order.amount);
        } else {
          this.sql.exec("UPDATE credit_orders SET status='refused', updated_at=? WHERE id=?", now, order.id);
        }
        return ok(null);
      });
    } catch (e) {
      return this.handleErr(e);
    }
  }

  closeDispute(token: string, body: Record<string, unknown>): Answer {
    try {
      const { user } = this.requireAuth(token);
      const disputeId = Number(body.dispute_id);
      return this.state.storage.transactionSync(() => {
        const d = this.one<{ id: number; order_id: number; initiator_user_id: string; status: string }>(
          "SELECT id, order_id, initiator_user_id, status FROM disputes WHERE id=?",
          disputeId,
        );
        if (!d || d.initiator_user_id !== user.id || d.status !== "disputing") {
          throw new Refused("争议不存在或无法关闭", 404);
        }
        const now = Date.now();
        this.sql.exec(
          "UPDATE disputes SET status='closed', handler_user_id=?, updated_at=? WHERE id=?",
          user.id,
          now,
          d.id,
        );
        this.sql.exec("UPDATE credit_orders SET status='success', updated_at=? WHERE id=?", now, d.order_id);
        return ok(null);
      });
    } catch (e) {
      return this.handleErr(e);
    }
  }

  // ==================== Red Envelopes & Uploads ====================

  private formatRedEnvelope(re: RedEnvelopeRow) {
    const creator = this.user(re.creator_id);
    return {
      id: String(re.id),
      creator_id: re.creator_id,
      creator_username: creator?.username ?? "",
      creator_avatar_url: creator?.avatar_url ?? "",
      type: re.type,
      total_amount: money(re.total_amount),
      remaining_amount: money(re.remaining_amount),
      total_count: re.total_count,
      remaining_count: re.remaining_count,
      greeting: re.greeting,
      status: re.status,
      cover_upload_id: re.cover_upload_id || undefined,
      heterotypic_upload_id: re.heterotypic_upload_id || undefined,
      expires_at: isoTime(re.expires_at),
      created_at: isoTime(re.created_at),
    };
  }

  createRedEnvelope(token: string, body: Record<string, unknown>): Answer {
    try {
      const { user } = this.requireAuth(token);
      if (this.sysConfig("red_envelope_enabled", "true") !== "true") {
        return err(403, "红包功能已关闭");
      }
      const type = String(body.type ?? "random");
      if (type !== "fixed" && type !== "random") return err(400, "红包类型无效");
      const totalAmount = minorOf(body.total_amount);
      const totalCount = Math.trunc(Number(body.total_count));
      const maxRecipients = Number(this.sysConfig("red_envelope_max_recipients", "100"));
      const maxAmount = Number(this.sysConfig("red_envelope_max_amount", "10000")) * 100;
      if (totalAmount === null || totalAmount > maxAmount) return err(400, "红包金额超出限制");
      if (!totalCount || totalCount < 1 || totalCount > maxRecipients) {
        return err(400, `红包个数需在 1-${maxRecipients} 之间`);
      }
      if (totalAmount < totalCount) return err(400, "每个红包至少 0.01 LDC");
      this.checkPayKey(user, String(body.pay_key ?? ""));

      return this.state.storage.transactionSync(() => {
        const freshUser = this.user(user.id)!;
        const feeRate = Number(this.sysConfig("red_envelope_fee_rate", "0"));
        const feeMinor = Math.round(totalAmount * feeRate);
        const totalCost = totalAmount + feeMinor;
        if (freshUser.available_balance < totalCost) throw new Refused("余额不足", 400);
        const now = Date.now();
        this.sql.exec(
          "UPDATE users SET available_balance=available_balance-?, total_payment=total_payment+?, updated_at=? WHERE id=?",
          totalCost,
          totalCost,
          now,
          freshUser.id,
        );
        const re = this.one<RedEnvelopeRow>(
          `INSERT INTO red_envelopes
            (creator_id, type, total_amount, remaining_amount, total_count, remaining_count,
             greeting, status, cover_upload_id, heterotypic_upload_id, expires_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?) RETURNING *`,
          freshUser.id,
          type,
          totalAmount,
          totalAmount,
          totalCount,
          totalCount,
          String(body.greeting ?? "恭喜发财").slice(0, 100),
          String(body.cover_upload_id ?? ""),
          String(body.heterotypic_upload_id ?? ""),
          now + RED_ENVELOPE_EXPIRE_MS,
          now,
          now,
        )!;
        this.insertOrder({
          order_name: "发送红包",
          payer_user_id: freshUser.id,
          payee_user_id: freshUser.id,
          amount: totalCost,
          status: "success",
          type: "red_envelope_send",
          remark: re.greeting,
        });
        return ok({ id: String(re.id) });
      });
    } catch (e) {
      return this.handleErr(e);
    }
  }

  getRedEnvelopeDetail(token: string, id: string): Answer {
    try {
      const { user } = this.requireAuth(token);
      this.expireRedEnvelopes();
      const re = this.one<RedEnvelopeRow>("SELECT * FROM red_envelopes WHERE id=?", Number(id));
      if (!re) return err(404, "红包不存在");
      const claimRows = this.all<{
        id: number;
        red_envelope_id: number;
        user_id: string;
        amount: number;
        claimed_at: number;
      }>("SELECT * FROM red_envelope_claims WHERE red_envelope_id=? ORDER BY id ASC", re.id);
      const claims = claimRows.map((c) => {
        const u = this.user(c.user_id);
        return {
          id: String(c.id),
          red_envelope_id: String(c.red_envelope_id),
          user_id: c.user_id,
          username: u?.username ?? "",
          avatar_url: u?.avatar_url ?? "",
          amount: money(c.amount),
          claimed_at: isoTime(c.claimed_at),
        };
      });
      const userClaimed = claims.find((c) => c.user_id === user.id);
      return ok({
        red_envelope: this.formatRedEnvelope(re),
        claims,
        user_claimed: userClaimed,
      });
    } catch (e) {
      return this.handleErr(e);
    }
  }

  claimRedEnvelope(token: string, body: Record<string, unknown>): Answer {
    try {
      const { user } = this.requireAuth(token);
      this.expireRedEnvelopes();
      const id = Number(body.id);
      return this.state.storage.transactionSync(() => {
        const re = this.one<RedEnvelopeRow>("SELECT * FROM red_envelopes WHERE id=?", id);
        if (!re) throw new Refused("红包不存在", 404);
        if (re.status === "expired") throw new Refused("红包已过期", 400);
        if (re.status === "finished" || re.remaining_count <= 0) throw new Refused("红包已领完", 400);
        const already = this.one(
          "SELECT 1 FROM red_envelope_claims WHERE red_envelope_id=? AND user_id=?",
          re.id,
          user.id,
        );
        if (already) throw new Refused("你已经领过这个红包了", 400);

        let claimAmount: number;
        if (re.remaining_count === 1) {
          claimAmount = re.remaining_amount;
        } else if (re.type === "fixed") {
          claimAmount = Math.floor(re.remaining_amount / re.remaining_count);
        } else {
          const max = Math.max(1, Math.floor((re.remaining_amount / re.remaining_count) * 2) - 1);
          const minReserve = re.remaining_count - 1;
          const cap = Math.min(max, re.remaining_amount - minReserve);
          const rand = (crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) / 0xffffffff;
          claimAmount = Math.max(1, Math.floor(rand * cap) + 1);
        }
        const now = Date.now();
        const nextRemAmt = re.remaining_amount - claimAmount;
        const nextRemCnt = re.remaining_count - 1;
        const nextStatus = nextRemCnt <= 0 ? "finished" : "active";
        this.sql.exec(
          "UPDATE red_envelopes SET remaining_amount=?, remaining_count=?, status=?, updated_at=? WHERE id=?",
          nextRemAmt,
          nextRemCnt,
          nextStatus,
          now,
          re.id,
        );
        this.sql.exec(
          "INSERT INTO red_envelope_claims (red_envelope_id, user_id, amount, claimed_at) VALUES (?, ?, ?, ?)",
          re.id,
          user.id,
          claimAmount,
          now,
        );
        this.sql.exec(
          "UPDATE users SET available_balance=MIN(available_balance+?,?), total_receive=total_receive+?, updated_at=? WHERE id=?",
          claimAmount,
          MAX_BALANCE,
          claimAmount,
          now,
          user.id,
        );
        this.insertOrder({
          order_name: "领取红包",
          payer_user_id: re.creator_id,
          payee_user_id: user.id,
          amount: claimAmount,
          status: "success",
          type: "red_envelope_receive",
          remark: re.greeting,
        });
        const updated = this.one<RedEnvelopeRow>("SELECT * FROM red_envelopes WHERE id=?", re.id)!;
        return ok({
          amount: money(claimAmount),
          red_envelope: this.formatRedEnvelope(updated),
        });
      });
    } catch (e) {
      return this.handleErr(e);
    }
  }

  listRedEnvelopes(token: string, body: Record<string, unknown>): Answer {
    try {
      const { user } = this.requireAuth(token);
      this.expireRedEnvelopes();
      const page = Math.max(1, Number(body.page) || 1);
      const pageSize = Math.min(100, Math.max(1, Number(body.page_size) || 20));
      const mode = String(body.type ?? "sent");
      let total = 0;
      let rows: RedEnvelopeRow[] = [];
      if (mode === "received") {
        total = Number(
          this.one<{ n: number }>(
            "SELECT COUNT(*) AS n FROM red_envelope_claims WHERE user_id=?",
            user.id,
          )?.n ?? 0,
        );
        rows = this.all<RedEnvelopeRow>(
          `SELECT r.* FROM red_envelope_claims c
           JOIN red_envelopes r ON r.id=c.red_envelope_id
           WHERE c.user_id=? ORDER BY c.id DESC LIMIT ? OFFSET ?`,
          user.id,
          pageSize,
          (page - 1) * pageSize,
        );
      } else {
        total = Number(
          this.one<{ n: number }>(
            "SELECT COUNT(*) AS n FROM red_envelopes WHERE creator_id=?",
            user.id,
          )?.n ?? 0,
        );
        rows = this.all<RedEnvelopeRow>(
          "SELECT * FROM red_envelopes WHERE creator_id=? ORDER BY id DESC LIMIT ? OFFSET ?",
          user.id,
          pageSize,
          (page - 1) * pageSize,
        );
      }
      return ok({
        total,
        page,
        page_size: pageSize,
        red_envelopes: rows.map((r) => this.formatRedEnvelope(r)),
      });
    } catch (e) {
      return this.handleErr(e);
    }
  }

  listRedEnvelopeCovers(token: string, kind: string): Answer {
    try {
      const { user } = this.requireAuth(token);
      const rows = this.all<{ id: string }>(
        "SELECT id FROM uploads WHERE user_id=? AND kind=? ORDER BY created_at DESC LIMIT 20",
        user.id,
        kind || "cover",
      );
      return ok(rows.map((r) => ({ id: r.id })));
    } catch (e) {
      return this.handleErr(e);
    }
  }

  uploadFile(token: string, kind: string, contentType: string, dataBase64: string): Answer {
    try {
      const { user } = this.requireAuth(token);
      if (dataBase64.length > 700_000) return err(400, "图片太大（测试站上限约 500KB）");
      const id = hex(12);
      this.sql.exec(
        "INSERT INTO uploads (id, user_id, kind, content_type, data_base64, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        id,
        user.id,
        kind || "cover",
        contentType || "image/png",
        dataBase64,
        Date.now(),
      );
      return ok({ id });
    } catch (e) {
      return this.handleErr(e);
    }
  }

  getFile(id: string): Answer {
    const row = this.one<{ content_type: string; data_base64: string }>(
      "SELECT content_type, data_base64 FROM uploads WHERE id=?",
      id,
    );
    if (!row) return err(404, "文件不存在");
    const bin = atob(row.data_base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { status: 200, raw: { contentType: row.content_type, bytes } };
  }

  // ==================== Admin ====================

  adminListSystemConfigs(token: string): Answer {
    try {
      this.requireAdmin(token);
      const rows = this.all<{
        key: string;
        value: string;
        description: string;
        created_at: number;
        updated_at: number;
      }>("SELECT * FROM system_configs WHERE key NOT LIKE '__%' ORDER BY key ASC");
      return ok(
        rows.map((r) => ({
          key: r.key,
          value: r.value,
          description: r.description,
          created_at: isoTime(r.created_at),
          updated_at: isoTime(r.updated_at),
        })),
      );
    } catch (e) {
      return this.handleErr(e);
    }
  }

  adminGetSystemConfig(token: string, key: string): Answer {
    try {
      this.requireAdmin(token);
      const r = this.one<{
        key: string;
        value: string;
        description: string;
        created_at: number;
        updated_at: number;
      }>("SELECT * FROM system_configs WHERE key=?", key);
      if (!r) return err(404, "配置不存在");
      return ok({
        key: r.key,
        value: r.value,
        description: r.description,
        created_at: isoTime(r.created_at),
        updated_at: isoTime(r.updated_at),
      });
    } catch (e) {
      return this.handleErr(e);
    }
  }

  adminCreateSystemConfig(token: string, body: Record<string, unknown>): Answer {
    try {
      this.requireAdmin(token);
      const key = String(body.key ?? "").trim();
      const value = String(body.value ?? "");
      const desc = String(body.description ?? "");
      if (!key || key.length > 64) return err(400, "配置键无效");
      const now = Date.now();
      this.sql.exec(
        "INSERT INTO system_configs (key, value, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        key,
        value,
        desc,
        now,
        now,
      );
      return ok(null);
    } catch (e) {
      return this.handleErr(e);
    }
  }

  adminUpdateSystemConfig(token: string, key: string, body: Record<string, unknown>): Answer {
    try {
      this.requireAdmin(token);
      const now = Date.now();
      this.sql.exec(
        "UPDATE system_configs SET value=?, description=COALESCE(?, description), updated_at=? WHERE key=?",
        String(body.value ?? ""),
        body.description !== undefined ? String(body.description) : null,
        now,
        key,
      );
      return ok(null);
    } catch (e) {
      return this.handleErr(e);
    }
  }

  adminDeleteSystemConfig(token: string, key: string): Answer {
    try {
      this.requireAdmin(token);
      this.sql.exec("DELETE FROM system_configs WHERE key=?", key);
      return ok(null);
    } catch (e) {
      return this.handleErr(e);
    }
  }

  adminCreateUserPayConfig(token: string, body: Record<string, unknown>): Answer {
    try {
      this.requireAdmin(token);
      const now = Date.now();
      const row = this.one<PayConfigRow>(
        `INSERT INTO user_pay_configs (level, min_score, max_score, daily_limit, fee_rate, score_rate, distribute_rate, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        Number(body.level ?? 0),
        Number(body.min_score ?? 0),
        body.max_score === null || body.max_score === undefined ? null : Number(body.max_score),
        body.daily_limit === null || body.daily_limit === undefined ? null : Number(body.daily_limit),
        String(body.fee_rate ?? "0"),
        String(body.score_rate ?? "0"),
        String(body.distribute_rate ?? "0"),
        now,
        now,
      )!;
      return ok(this.formatPayConfig(row));
    } catch (e) {
      return this.handleErr(e);
    }
  }

  adminGetUserPayConfig(token: string, id: string): Answer {
    try {
      this.requireAdmin(token);
      const row = this.one<PayConfigRow>("SELECT * FROM user_pay_configs WHERE id=?", Number(id));
      if (!row) return err(404, "配置不存在");
      return ok(this.formatPayConfig(row));
    } catch (e) {
      return this.handleErr(e);
    }
  }

  adminUpdateUserPayConfig(token: string, id: string, body: Record<string, unknown>): Answer {
    try {
      this.requireAdmin(token);
      this.sql.exec(
        `UPDATE user_pay_configs SET min_score=?, max_score=?, daily_limit=?, fee_rate=?, score_rate=?, distribute_rate=?, updated_at=? WHERE id=?`,
        Number(body.min_score ?? 0),
        body.max_score === null || body.max_score === undefined ? null : Number(body.max_score),
        body.daily_limit === null || body.daily_limit === undefined ? null : Number(body.daily_limit),
        String(body.fee_rate ?? "0"),
        String(body.score_rate ?? "0"),
        String(body.distribute_rate ?? "0"),
        Date.now(),
        Number(id),
      );
      return ok(null);
    } catch (e) {
      return this.handleErr(e);
    }
  }

  adminDeleteUserPayConfig(token: string, id: string): Answer {
    try {
      this.requireAdmin(token);
      this.sql.exec("DELETE FROM user_pay_configs WHERE id=?", Number(id));
      return ok(null);
    } catch (e) {
      return this.handleErr(e);
    }
  }

  adminListUsers(token: string, query: Record<string, string>): Answer {
    try {
      this.requireAdmin(token);
      const page = Math.max(1, Number(query.page) || 1);
      const pageSize = Math.min(100, Math.max(1, Number(query.page_size) || 20));
      const where: string[] = ["1=1"];
      const args: SqlStorageValue[] = [];
      if (query.user_id) {
        where.push("id=?");
        args.push(query.user_id);
      }
      if (query.username) {
        where.push("username LIKE ?");
        args.push(`${query.username}%`);
      }
      const whereSql = where.join(" AND ");
      const total = Number(
        this.one<{ n: number }>(`SELECT COUNT(*) AS n FROM users WHERE ${whereSql}`, ...args)?.n ?? 0,
      );
      const rows = this.all<UserRow>(
        `SELECT * FROM users WHERE ${whereSql} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
        ...args,
        pageSize,
        (page - 1) * pageSize,
      );
      return ok({
        total,
        users: rows.map((u) => {
          const bindings = this.all<{ public_user_id: string }>(
            "SELECT public_user_id FROM public_account_bindings WHERE user_id=?",
            u.id,
          ).map((b) => b.public_user_id);
          return {
            id: u.id,
            username: u.username,
            nickname: u.nickname || u.username,
            avatar_url: u.avatar_url || "",
            trust_level: u.trust_level,
            pay_score: u.pay_score,
            total_receive: money(u.total_receive),
            total_payment: money(u.total_payment),
            total_community: money(u.total_community),
            community_balance: money(u.community_balance),
            available_balance: money(u.available_balance),
            is_active: u.is_active === 1,
            is_admin: u.is_admin === 1,
            public_account_ids: bindings,
            last_login_at: isoTime(u.last_login_at),
            created_at: isoTime(u.created_at),
            updated_at: isoTime(u.updated_at),
          };
        }),
      });
    } catch (e) {
      return this.handleErr(e);
    }
  }

  adminUpdateUserStatus(token: string, id: string, body: Record<string, unknown>): Answer {
    try {
      this.requireAdmin(token);
      const target = this.user(id);
      if (!target) return err(404, "用户不存在");
      if (target.is_admin === 1 && !body.is_active) return err(403, "不能禁用管理员");
      this.sql.exec(
        "UPDATE users SET is_active=?, updated_at=? WHERE id=?",
        body.is_active ? 1 : 0,
        Date.now(),
        id,
      );
      return ok(null);
    } catch (e) {
      return this.handleErr(e);
    }
  }

  adminListPublicAccounts(token: string): Answer {
    try {
      this.requireAdmin(token);
      const rows = this.all<UserRow>("SELECT * FROM users WHERE CAST(id AS INTEGER)<0");
      return ok({
        total: rows.length,
        users: rows.map((u) => ({
          id: u.id,
          username: u.username,
          nickname: u.nickname || u.username,
          avatar_url: u.avatar_url || "",
          is_active: u.is_active === 1,
        })),
      });
    } catch (e) {
      return this.handleErr(e);
    }
  }

  adminBindPublicAccounts(token: string, userId: string, body: Record<string, unknown>): Answer {
    try {
      this.requireAdmin(token);
      const ids = Array.isArray(body.public_user_ids)
        ? body.public_user_ids.map((x) => String(x))
        : [];
      this.sql.exec("DELETE FROM public_account_bindings WHERE user_id=?", userId);
      const now = Date.now();
      for (const pid of ids) {
        this.sql.exec(
          "INSERT INTO public_account_bindings (user_id, public_user_id, created_at) VALUES (?, ?, ?)",
          userId,
          pid,
          now,
        );
      }
      return ok(null);
    } catch (e) {
      return this.handleErr(e);
    }
  }

  adminSwitchAccount(token: string, targetId: string): Answer {
    try {
      this.requireAdmin(token);
      const target = this.user(targetId);
      if (!target || !target.is_active) return err(404, "目标账号不存在或不可用");
      this.sql.exec("UPDATE credit_sessions SET user_id=? WHERE token=?", target.id, token);
      return ok(null);
    } catch (e) {
      return this.handleErr(e);
    }
  }

  adminListOrders(token: string, body: Record<string, unknown>): Answer {
    try {
      this.requireAdmin(token);
      this.expirePendingOrders();
      const page = Math.max(1, Number(body.page) || 1);
      const pageSize = Math.min(100, Math.max(1, Number(body.page_size) || 20));
      const where: string[] = ["1=1"];
      const args: SqlStorageValue[] = [];
      if (Array.isArray(body.types) && body.types.length > 0) {
        where.push(`o.type IN (${body.types.map(() => "?").join(",")})`);
        args.push(...body.types.map(String));
      }
      if (Array.isArray(body.statuses) && body.statuses.length > 0) {
        where.push(`o.status IN (${body.statuses.map(() => "?").join(",")})`);
        args.push(...body.statuses.map(String));
      }
      if (body.client_id) {
        where.push("o.client_id=?");
        args.push(String(body.client_id));
      }
      if (body.merchant_order_no) {
        where.push("o.merchant_order_no=?");
        args.push(String(body.merchant_order_no));
      }
      if (body.id) {
        where.push("(o.id=? OR o.order_no=?)");
        args.push(Number(body.id) || -1, String(body.id));
      }
      if (body.order_name) {
        where.push("o.order_name LIKE ?");
        args.push(`${String(body.order_name)}%`);
      }
      const whereSql = where.join(" AND ");
      const total = Number(
        this.one<{ n: number }>(`SELECT COUNT(*) AS n FROM credit_orders o WHERE ${whereSql}`, ...args)?.n ?? 0,
      );
      const rows = this.all<OrderRow>(
        `SELECT o.* FROM credit_orders o WHERE ${whereSql} ORDER BY o.id DESC LIMIT ? OFFSET ?`,
        ...args,
        pageSize,
        (page - 1) * pageSize,
      );
      return ok({
        total,
        page,
        page_size: pageSize,
        orders: rows.map((r) => this.formatOrder(r)),
      });
    } catch (e) {
      return this.handleErr(e);
    }
  }

  adminRefundOrder(token: string, id: string, body: Record<string, unknown>): Answer {
    try {
      this.requireAdmin(token);
      return this.state.storage.transactionSync(() => {
        const order = this.one<OrderRow>("SELECT * FROM credit_orders WHERE id=?", Number(id));
        if (!order || order.status !== "success" || !order.payer_user_id) {
          throw new Refused("订单不存在或不可退款", 400);
        }
        const remark = body.remark ? `${order.remark ? order.remark + " | " : ""}管理员退款: ${String(body.remark)}` : order.remark;
        this.sql.exec(
          "UPDATE credit_orders SET status='refund', remark=?, updated_at=? WHERE id=?",
          remark.slice(0, 200),
          Date.now(),
          order.id,
        );
        this.refundBalance(order.payee_user_id, order.payer_user_id, order.amount);
        return ok(null);
      });
    } catch (e) {
      return this.handleErr(e);
    }
  }

  adminListTaskTypes(token: string): Answer {
    try {
      this.requireAdmin(token);
      return ok([
        {
          type: "expire_orders",
          asynq_task: "serverless:expire_orders",
          name: "清理过期订单与红包",
          description: "立即结算已过期的待支付订单，并退回已过期红包余额",
          supports_time: false,
          max_retry: 1,
          queue: "serverless",
        },
      ]);
    } catch (e) {
      return this.handleErr(e);
    }
  }

  adminDispatchTask(token: string): Answer {
    try {
      this.requireAdmin(token);
      this.expirePendingOrders();
      this.expireRedEnvelopes();
      return ok(null);
    } catch (e) {
      return this.handleErr(e);
    }
  }

  // ==================== Dev Tools (Admin / Allowlist Only) ====================

  private requireDevTools(token: string) {
    const ctx = this.requireAuth(token);
    if (!this.canUseDevTools(ctx.user)) {
      throw new Refused("无权使用测试调试工具", 403);
    }
    return ctx;
  }

  devGetState(token: string): Answer {
    try {
      const { user } = this.requireDevTools(token);
      const apps = this.all<ApiKeyRow>(
        "SELECT * FROM merchant_api_keys WHERE user_id=? AND deleted_at IS NULL ORDER BY id DESC",
        user.id,
      );
      return ok({
        me: {
          id: user.id,
          username: user.username,
          available_balance: money(user.available_balance),
          community_balance: money(user.community_balance),
          pay_score: user.pay_score,
          daily_limit_override: user.daily_limit_override,
          is_admin: user.is_admin === 1,
        },
        apps: apps.map((a) => ({
          id: String(a.id),
          client_id: a.client_id,
          app_name: a.app_name,
          fault: (a.fault || "") as Fault,
          fault_status: a.fault_status,
          fault_message: a.fault_message || "",
        })),
        allowlist: user.is_admin === 1 ? this.allowlist() : [],
      });
    } catch (e) {
      return this.handleErr(e);
    }
  }

  devUpdateMe(token: string, body: Record<string, unknown>): Answer {
    try {
      const { user } = this.requireDevTools(token);
      const avail = minorOfNonNegative(body.available_balance);
      const comm = minorOfNonNegative(body.community_balance);
      if (avail === null || comm === null) {
        return err(400, "余额需为 0 到 10 万亿之间的数字（最多 2 位小数）");
      }
      const payScore = Math.max(0, Math.trunc(Number(body.pay_score ?? user.pay_score)));
      let dailyLimitOverride: number | null = null;
      if (body.daily_limit_override !== null && body.daily_limit_override !== undefined && body.daily_limit_override !== "") {
        const n = Math.trunc(Number(body.daily_limit_override));
        if (Number.isNaN(n)) return err(400, "每日限额格式错误");
        dailyLimitOverride = n;
      }
      this.sql.exec(
        `UPDATE users SET available_balance=?, community_balance=?, pay_score=?, daily_limit_override=?, updated_at=? WHERE id=?`,
        avail,
        comm,
        payScore,
        dailyLimitOverride,
        Date.now(),
        user.id,
      );
      return ok(null);
    } catch (e) {
      return this.handleErr(e);
    }
  }

  devUpdateAppFault(token: string, clientId: string, body: Record<string, unknown>): Answer {
    try {
      const { user } = this.requireDevTools(token);
      const app = this.appByClientId(clientId);
      if (!app || (app.user_id !== user.id && user.is_admin !== 1)) {
        return err(404, "商户应用不存在");
      }
      const fault = String(body.fault ?? "");
      if (!["", "quota", "busy", "down", "lost", "custom"].includes(fault)) {
        return err(400, "不支持的模拟模式");
      }
      const faultStatus =
        fault === "custom" ? Math.min(599, Math.max(400, Number(body.fault_status) || 500)) : null;
      const faultMessage = fault === "custom" ? String(body.fault_message ?? "").slice(0, 200) : "";
      this.sql.exec(
        "UPDATE merchant_api_keys SET fault=?, fault_status=?, fault_message=?, updated_at=? WHERE id=?",
        fault,
        faultStatus,
        faultMessage,
        Date.now(),
        app.id,
      );
      return ok(null);
    } catch (e) {
      return this.handleErr(e);
    }
  }

  devUpdateAllowlist(token: string, body: Record<string, unknown>): Answer {
    try {
      this.requireAdmin(token);
      const ids = Array.isArray(body.user_ids)
        ? body.user_ids.map((x) => String(x).trim()).filter((x) => /^[1-9]\d{0,19}$/.test(x))
        : [];
      const uniq = [...new Set(ids)];
      const now = Date.now();
      this.sql.exec(
        `INSERT INTO system_configs (key, value, description, created_at, updated_at)
         VALUES ('dev_tools_allowlist', ?, '允许打开测试调试工具的 LINUX DO 用户 ID', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
        uniq.join(","),
        now,
        now,
      );
      return ok({ allowlist: uniq });
    } catch (e) {
      return this.handleErr(e);
    }
  }

  private handleErr(e: unknown): Answer {
    if (e instanceof Refused) return err(e.status, e.message);
    return err(500, e instanceof Error ? e.message : "服务器内部错误");
  }
}
