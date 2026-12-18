import { hex } from "./epay";

export const OPENING_BALANCE = 100_000; // 1000.00 LDC

export const DEFAULT_SYSTEM_CONFIGS: Array<[string, string, string]> = [
  ["dispute_time_window_hours", "168", "争议时间窗口（小时）"],
  ["red_envelope_enabled", "true", "红包功能是否启用"],
  ["red_envelope_max_amount", "10000", "单个红包的最大积分上限"],
  ["red_envelope_daily_limit", "20", "每日发红包的个数限制"],
  ["red_envelope_fee_rate", "0", "红包手续费率（0-1之间的小数）"],
  ["red_envelope_max_recipients", "100", "每个红包的最大可领取人数上限"],
  ["settlement_delay_days_min", "0", "到账最短时间（天）"],
  ["settlement_delay_days_max", "0", "到账最长时间（天）"],
  ["dev_tools_allowlist", "", "允许打开测试调试工具的 LINUX DO 用户 ID（逗号分隔）"],
];

export const DEFAULT_USER_PAY_CONFIGS: Array<{
  level: number;
  min_score: number;
  max_score: number | null;
  daily_limit: number | null;
  fee_rate: string;
  score_rate: string;
  distribute_rate: string;
}> = [
  {
    level: 0,
    min_score: 0,
    max_score: 999,
    daily_limit: 50000,
    fee_rate: "0",
    score_rate: "0",
    distribute_rate: "0",
  },
  {
    level: 1,
    min_score: 1000,
    max_score: 4999,
    daily_limit: 200000,
    fee_rate: "0",
    score_rate: "0",
    distribute_rate: "0",
  },
  {
    level: 2,
    min_score: 5000,
    max_score: 19999,
    daily_limit: 1000000,
    fee_rate: "0",
    score_rate: "0",
    distribute_rate: "0",
  },
  {
    level: 3,
    min_score: 20000,
    max_score: null,
    daily_limit: null,
    fee_rate: "0",
    score_rate: "0",
    distribute_rate: "0",
  },
];

export function initSchema(sql: SqlStorage) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      nickname TEXT NOT NULL DEFAULT '',
      avatar_url TEXT NOT NULL DEFAULT '',
      trust_level INTEGER NOT NULL DEFAULT 2,
      pay_key_hash TEXT NOT NULL DEFAULT '',
      pay_score INTEGER NOT NULL DEFAULT 0,
      total_receive INTEGER NOT NULL DEFAULT 0,
      total_payment INTEGER NOT NULL DEFAULT 0,
      total_community INTEGER NOT NULL DEFAULT 0,
      community_balance INTEGER NOT NULL DEFAULT 0,
      available_balance INTEGER NOT NULL DEFAULT 100000,
      pending_balance INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      is_admin INTEGER NOT NULL DEFAULT 0,
      daily_limit_override INTEGER,
      last_login_at INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_users_username ON users (username);
    CREATE INDEX IF NOT EXISTS idx_users_balance ON users (available_balance DESC);

    CREATE TABLE IF NOT EXISTS credit_sessions (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      real_user_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_credit_sessions_exp ON credit_sessions (expires_at);

    CREATE TABLE IF NOT EXISTS oauth_states (
      state TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_pay_configs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      level INTEGER NOT NULL UNIQUE,
      min_score INTEGER NOT NULL,
      max_score INTEGER,
      daily_limit INTEGER,
      fee_rate TEXT NOT NULL DEFAULT '0',
      score_rate TEXT NOT NULL DEFAULT '0',
      distribute_rate TEXT NOT NULL DEFAULT '0',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS system_configs (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS merchant_api_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      client_id TEXT NOT NULL UNIQUE,
      client_secret TEXT NOT NULL,
      app_name TEXT NOT NULL,
      app_homepage_url TEXT NOT NULL DEFAULT 'https://hb-dev.abnt.it',
      app_description TEXT NOT NULL DEFAULT '',
      redirect_uri TEXT NOT NULL DEFAULT '',
      notify_url TEXT NOT NULL DEFAULT '',
      public_key TEXT NOT NULL DEFAULT '',
      test_mode INTEGER NOT NULL DEFAULT 0,
      fault TEXT NOT NULL DEFAULT '',
      fault_status INTEGER,
      fault_message TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_api_keys_user ON merchant_api_keys (user_id);

    CREATE TABLE IF NOT EXISTS merchant_payment_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      merchant_api_key_id INTEGER NOT NULL,
      token TEXT NOT NULL UNIQUE,
      amount INTEGER NOT NULL,
      product_name TEXT NOT NULL,
      remark TEXT NOT NULL DEFAULT '',
      total_limit INTEGER,
      user_limit INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_payment_links_key ON merchant_payment_links (merchant_api_key_id);

    CREATE TABLE IF NOT EXISTS credit_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_no TEXT NOT NULL UNIQUE,
      order_name TEXT NOT NULL,
      merchant_order_no TEXT,
      client_id TEXT NOT NULL DEFAULT '',
      payer_user_id TEXT,
      payee_user_id TEXT NOT NULL,
      amount INTEGER NOT NULL,
      status TEXT NOT NULL,
      type TEXT NOT NULL,
      payment_type TEXT NOT NULL DEFAULT 'epay',
      remark TEXT NOT NULL DEFAULT '',
      return_url TEXT NOT NULL DEFAULT '',
      notify_url TEXT NOT NULL DEFAULT '',
      cashier_token TEXT UNIQUE,
      payment_link_id INTEGER,
      payee_transfer_status TEXT NOT NULL DEFAULT 'completed',
      payee_transfer_at INTEGER NOT NULL DEFAULT 0,
      trade_time INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_orders_client_merchant
      ON credit_orders (client_id, merchant_order_no)
      WHERE client_id != '' AND merchant_order_no IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_credit_orders_payer ON credit_orders (payer_user_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_credit_orders_payee ON credit_orders (payee_user_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_credit_orders_created ON credit_orders (created_at DESC);

    CREATE TABLE IF NOT EXISTS disputes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      initiator_user_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      status TEXT NOT NULL,
      handler_user_id TEXT,
      handler_reason TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_disputes_order ON disputes (order_id);

    CREATE TABLE IF NOT EXISTS red_envelopes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      creator_id TEXT NOT NULL,
      type TEXT NOT NULL,
      total_amount INTEGER NOT NULL,
      remaining_amount INTEGER NOT NULL,
      total_count INTEGER NOT NULL,
      remaining_count INTEGER NOT NULL,
      greeting TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      cover_upload_id TEXT NOT NULL DEFAULT '',
      heterotypic_upload_id TEXT NOT NULL DEFAULT '',
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_re_creator ON red_envelopes (creator_id, id DESC);

    CREATE TABLE IF NOT EXISTS red_envelope_claims (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      red_envelope_id INTEGER NOT NULL,
      user_id TEXT NOT NULL,
      amount INTEGER NOT NULL,
      claimed_at INTEGER NOT NULL,
      UNIQUE (red_envelope_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_rec_user ON red_envelope_claims (user_id, id DESC);

    CREATE TABLE IF NOT EXISTS public_account_bindings (
      user_id TEXT NOT NULL,
      public_user_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, public_user_id)
    );

    CREATE TABLE IF NOT EXISTS uploads (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      content_type TEXT NOT NULL,
      data_base64 TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);

  const now = Date.now();
  for (const [key, value, description] of DEFAULT_SYSTEM_CONFIGS) {
    sql.exec(
      `INSERT INTO system_configs (key, value, description, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT(key) DO NOTHING`,
      key,
      value,
      description,
      now,
      now,
    );
  }

  for (const cfg of DEFAULT_USER_PAY_CONFIGS) {
    sql.exec(
      `INSERT INTO user_pay_configs (level, min_score, max_score, daily_limit, fee_rate, score_rate, distribute_rate, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(level) DO NOTHING`,
      cfg.level,
      cfg.min_score,
      cfg.max_score,
      cfg.daily_limit,
      cfg.fee_rate,
      cfg.score_rate,
      cfg.distribute_rate,
      now,
      now,
    );
  }

  migrateLegacyTables(sql, now);
}

/** Seamlessly copies any existing mock-LDC data (people/apps/orders) once. */
function migrateLegacyTables(sql: SqlStorage, now: number) {
  const hasTable = (name: string) =>
    sql
      .exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
      .toArray().length > 0;

  const migrated = sql
    .exec("SELECT value FROM system_configs WHERE key='__migrated_v1'")
    .toArray()[0];
  if (migrated) return;

  if (hasTable("people")) {
    const people = sql.exec("SELECT id, username, balance FROM people").toArray() as Array<{
      id: string;
      username: string;
      balance: number;
    }>;
    for (const p of people) {
      sql.exec(
        `INSERT INTO users (id, username, nickname, available_balance, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
        p.id,
        p.username,
        p.username,
        Number(p.balance ?? OPENING_BALANCE),
        now,
        now,
      );
    }
  }

  if (hasTable("apps")) {
    const apps = sql
      .exec("SELECT client_id, client_secret, owner_id, name, fault FROM apps")
      .toArray() as Array<{
      client_id: string;
      client_secret: string;
      owner_id: string;
      name: string;
      fault: string;
    }>;
    for (const a of apps) {
      sql.exec(
        `INSERT INTO merchant_api_keys
          (user_id, client_id, client_secret, app_name, app_homepage_url, notify_url, fault, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'https://hb-dev.abnt.it', '', ?, ?, ?)
         ON CONFLICT(client_id) DO NOTHING`,
        a.owner_id,
        a.client_id,
        a.client_secret,
        a.name,
        a.fault ?? "",
        now,
        now,
      );
    }
  }

  if (hasTable("orders")) {
    const orders = sql
      .exec(
        `SELECT id, client_id, out_trade_no, payer_id, payee_id, amount, status, type,
                name, remark, return_url, notify_url, cashier, created_at, expires_at, trade_at
         FROM orders`,
      )
      .toArray() as Array<{
      id: number;
      client_id: string;
      out_trade_no: string | null;
      payer_id: string | null;
      payee_id: string;
      amount: number;
      status: string;
      type: string;
      name: string;
      remark: string;
      return_url: string;
      notify_url: string;
      cashier: string | null;
      created_at: number;
      expires_at: number;
      trade_at: number;
    }>;
    for (const o of orders) {
      const orderNo = String(1_000_000_000_000 + Number(o.id));
      sql.exec(
        `INSERT INTO credit_orders
          (order_no, order_name, merchant_order_no, client_id, payer_user_id, payee_user_id,
           amount, status, type, payment_type, remark, return_url, notify_url, cashier_token,
           payee_transfer_status, payee_transfer_at, trade_time, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?)
         ON CONFLICT(order_no) DO NOTHING`,
        orderNo,
        o.name || "订单",
        o.out_trade_no,
        o.client_id || "",
        o.payer_id,
        o.payee_id,
        Number(o.amount),
        o.status,
        o.type,
        o.type === "payment" ? "epay" : "",
        o.remark || "",
        o.return_url || "",
        o.notify_url || "",
        o.cashier || (o.status === "pending" ? hex(24) : null),
        Number(o.trade_at || now),
        Number(o.trade_at || now),
        Number(o.expires_at || now),
        Number(o.created_at || now),
        Number(o.trade_at || now),
      );
    }
  }

  sql.exec(
    `INSERT INTO system_configs (key, value, description, created_at, updated_at)
     VALUES ('__migrated_v1', '1', 'internal migration marker', ?, ?)
     ON CONFLICT(key) DO NOTHING`,
    now,
    now,
  );
}
