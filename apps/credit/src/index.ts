// Serverless LINUX DO Credit (ported from linux-do/credit to Workers + DO SQLite + Workers Assets).
import { WorkerEntrypoint } from "cloudflare:workers";
import { type Answer, Bank, type NotifyPayload } from "./bank";

export { Bank };

type Env = {
  BANK: DurableObjectNamespace<Bank>;
  ASSETS?: Fetcher;
  SITE_ORIGIN: string;
};

const SESSION_COOKIE = "linux_do_credit_session_id";
const MAX_BODY = 1024 * 1024; // 1MB (for cover image upload)

const bankOf = (env: Env) => env.BANK.get(env.BANK.idFromName("bank"));

/** Only for hb-dev-api over its service binding. */
export class Site extends WorkerEntrypoint<Env> {
  override fetch(request: Request) {
    return handle(request, this.env, this.ctx);
  }
  async signIn(
    id: string,
    username: string,
    extra?: {
      isAdmin?: boolean;
      trustLevel?: number;
      nickname?: string;
      avatarUrl?: string;
    },
  ): Promise<string> {
    return bankOf(this.env).signIn(id, username, extra);
  }
  async grant(
    id: string,
    username: string,
    amountMinor: number,
  ): Promise<{ available: string }> {
    return bankOf(this.env).grant(id, username, amountMinor);
  }
  async balance(id: string): Promise<{ available: string } | null> {
    return bankOf(this.env).balance(id);
  }
}

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) =>
    handle(request, env, ctx),
};

async function handle(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method.toUpperCase();
  const bank = bankOf(env);
  const query: Record<string, string> = Object.fromEntries(url.searchParams);

  // ==================== Epay & Lpay Protocol ====================
  if (
    method === "POST" &&
    (pathname === "/lpay/distribute" || pathname === "/pay/distribute")
  ) {
    const known = basic(request.headers.get("Authorization"));
    if (typeof known === "string") {
      return Response.json({ error_msg: known, data: null }, { status: 401 });
    }
    return respond(
      await bank.distribute(known.id, known.secret, await textOf(request)),
      ctx,
    );
  }
  if (pathname === "/epay/api.php" || pathname === "/api.php") {
    if (method === "GET") return respond(await bank.query(query), ctx);
    if (method === "POST") {
      return respond(await bank.refund(await formOf(request)), ctx);
    }
  }
  if (pathname === "/epay/pay/submit.php" || pathname === "/pay/submit.php") {
    if (method === "GET") {
      return respond(await bank.submit(query, url.origin), ctx);
    }
    if (method === "POST") {
      return respond(await bank.submit(await formOf(request), url.origin), ctx);
    }
  }

  // ==================== Uploaded Files ====================
  if (method === "GET" && pathname.startsWith("/f/")) {
    const id = decodeURIComponent(pathname.slice(3));
    return respond(await bank.getFile(id), ctx);
  }

  // ==================== OAuth Callback Redirect ====================
  if (method === "GET" && pathname === "/callback") {
    const to = new URL("/login", url.origin);
    if (query.state) to.searchParams.set("state", query.state);
    if (query.code) to.searchParams.set("code", query.code);
    return Response.redirect(to.href, 302);
  }

  // ==================== REST API (/api/v1/*) ====================
  if (pathname.startsWith("/api/v1/")) {
    const sub = pathname.slice("/api/v1".length);
    const token = cookie(request, SESSION_COOKIE);

    // Health
    if (method === "GET" && (sub === "/health" || sub === "/ready")) {
      return Response.json({ error_msg: "", data: { status: "ok" } });
    }

    // OAuth
    if (method === "GET" && sub === "/oauth/login") {
      return respond(await bank.createOAuthLoginUrl(env.SITE_ORIGIN), ctx);
    }
    if (method === "GET" && sub === "/oauth/logout") {
      return respond(await bank.logout(token, SESSION_COOKIE), ctx);
    }
    if (method === "POST" && sub === "/oauth/callback") {
      const body = await jsonOf(request);
      return respond(
        await bank.oauthCallback(
          String(body.state ?? ""),
          String(body.code ?? ""),
          SESSION_COOKIE,
        ),
        ctx,
      );
    }
    if (method === "GET" && sub === "/oauth/user-info") {
      return respond(await bank.userInfo(token), ctx);
    }

    // User
    if (method === "PUT" && sub === "/user/pay-key") {
      return respond(await bank.updatePayKey(token, await jsonOf(request)), ctx);
    }
    if (method === "GET" && sub === "/user/public-accounts") {
      return respond(await bank.getPublicAccounts(token), ctx);
    }
    if (method === "POST" && sub === "/user/public-accounts/switch") {
      return respond(
        await bank.switchPublicAccount(token, await jsonOf(request)),
        ctx,
      );
    }

    // Config
    if (method === "GET" && sub === "/config/public") {
      return respond(await bank.getPublicConfig(), ctx);
    }
    if (method === "GET" && sub === "/config/user-pay") {
      return respond(await bank.listUserPayConfigs(), ctx);
    }

    // Dashboard
    if (method === "GET" && sub === "/dashboard/stats/daily") {
      return respond(
        await bank.getDailyStats(token, Number(query.days) || 7),
        ctx,
      );
    }
    if (method === "GET" && sub === "/dashboard/stats/top-customers") {
      return respond(
        await bank.getTopCustomers(
          token,
          Number(query.days) || 7,
          Number(query.limit) || 5,
        ),
        ctx,
      );
    }
    if (method === "GET" && sub === "/dashboard/stats/user-balance") {
      return respond(await bank.getUserBalanceStats(), ctx);
    }

    // Leaderboard
    if (method === "GET" && (sub === "/leaderboard" || sub === "/leaderboard/")) {
      return respond(
        await bank.listLeaderboard(
          token,
          Number(query.page) || 1,
          Number(query.page_size) || 20,
        ),
        ctx,
      );
    }
    if (method === "GET" && sub === "/leaderboard/me") {
      return respond(await bank.getUserRank(token), ctx);
    }
    const lbUser = sub.match(/^\/leaderboard\/users\/([^/]+)$/);
    if (method === "GET" && lbUser) {
      return respond(await bank.getUserRank(token, lbUser[1]), ctx);
    }

    // Order & Disputes
    if (method === "POST" && sub === "/order/transactions") {
      return respond(
        await bank.listTransactions(token, await jsonOf(request)),
        ctx,
      );
    }
    if (method === "POST" && sub === "/order/dispute") {
      return respond(await bank.createDispute(token, await jsonOf(request)), ctx);
    }
    if (method === "POST" && sub === "/order/disputes") {
      return respond(
        await bank.listDisputes(token, await jsonOf(request), false),
        ctx,
      );
    }
    if (method === "POST" && sub === "/order/disputes/merchant") {
      return respond(
        await bank.listDisputes(token, await jsonOf(request), true),
        ctx,
      );
    }
    if (method === "POST" && sub === "/order/refund-review") {
      return respond(await bank.refundReview(token, await jsonOf(request)), ctx);
    }
    if (method === "POST" && sub === "/order/dispute/close") {
      return respond(await bank.closeDispute(token, await jsonOf(request)), ctx);
    }

    // Transfer
    if (method === "POST" && sub === "/payment/transfer") {
      return respond(await bank.transfer(token, await jsonOf(request)), ctx);
    }

    // Red Envelope
    if (method === "GET" && sub === "/redenvelope/covers") {
      return respond(
        await bank.listRedEnvelopeCovers(token, query.type ?? "cover"),
        ctx,
      );
    }
    if (method === "POST" && sub === "/redenvelope/create") {
      return respond(
        await bank.createRedEnvelope(token, await jsonOf(request)),
        ctx,
      );
    }
    if (method === "POST" && sub === "/redenvelope/claim") {
      return respond(
        await bank.claimRedEnvelope(token, await jsonOf(request)),
        ctx,
      );
    }
    if (method === "POST" && sub === "/redenvelope/list") {
      return respond(
        await bank.listRedEnvelopes(token, await jsonOf(request)),
        ctx,
      );
    }
    const reMatch = sub.match(/^\/redenvelope\/([^/]+)$/);
    if (method === "GET" && reMatch?.[1]) {
      return respond(await bank.getRedEnvelopeDetail(token, reMatch[1]), ctx);
    }

    // Upload
    if (method === "POST" && sub === "/upload/redenvelope/cover") {
      try {
        const fd = await request.formData();
        const file = fd.get("file");
        const kind = String(fd.get("type") ?? "cover");
        if (!(file instanceof File)) {
          return Response.json({ error_msg: "缺少文件", data: null }, { status: 400 });
        }
        const buf = new Uint8Array(await file.arrayBuffer());
        if (buf.byteLength > 500_000) {
          return Response.json(
            { error_msg: "图片不能超过 500KB", data: null },
            { status: 400 },
          );
        }
        let binary = "";
        for (let i = 0; i < buf.length; i++) binary += String.fromCharCode(buf[i] ?? 0);
        return respond(
          await bank.uploadFile(token, kind, file.type || "image/png", btoa(binary)),
          ctx,
        );
      } catch {
        return Response.json({ error_msg: "上传失败", data: null }, { status: 400 });
      }
    }

    // Merchant API Keys
    if (method === "POST" && sub === "/merchant/api-keys") {
      return respond(await bank.createApiKey(token, await jsonOf(request)), ctx);
    }
    if (method === "GET" && sub === "/merchant/api-keys") {
      return respond(await bank.listApiKeys(token), ctx);
    }
    const keyLinkItem = sub.match(
      /^\/merchant\/api-keys\/([^/]+)\/payment-links\/([^/]+)$/,
    );
    if (keyLinkItem?.[1] && keyLinkItem[2]) {
      if (method === "PUT") {
        return respond(
          await bank.updatePaymentLink(
            token,
            keyLinkItem[1],
            keyLinkItem[2],
            await jsonOf(request),
          ),
          ctx,
        );
      }
      if (method === "DELETE") {
        return respond(
          await bank.deletePaymentLink(token, keyLinkItem[1], keyLinkItem[2]),
          ctx,
        );
      }
    }
    const keyLinks = sub.match(/^\/merchant\/api-keys\/([^/]+)\/payment-links$/);
    if (keyLinks?.[1]) {
      if (method === "GET") {
        return respond(await bank.listPaymentLinks(token, keyLinks[1]), ctx);
      }
      if (method === "POST") {
        return respond(
          await bank.createPaymentLink(token, keyLinks[1], await jsonOf(request)),
          ctx,
        );
      }
    }
    const keyItem = sub.match(/^\/merchant\/api-keys\/([^/]+)$/);
    if (keyItem?.[1]) {
      if (method === "GET") return respond(await bank.getApiKey(token, keyItem[1]), ctx);
      if (method === "PUT") {
        return respond(
          await bank.updateApiKey(token, keyItem[1], await jsonOf(request)),
          ctx,
        );
      }
      if (method === "DELETE") {
        return respond(await bank.deleteApiKey(token, keyItem[1]), ctx);
      }
    }

    // Payment Links public/pay
    if (method === "POST" && sub === "/merchant/payment-links/pay") {
      return respond(await bank.payByLink(token, await jsonOf(request)), ctx);
    }
    const linkByToken = sub.match(/^\/merchant\/payment-links\/([^/]+)$/);
    if (method === "GET" && linkByToken?.[1]) {
      return respond(
        await bank.getPaymentLinkByToken(token, linkByToken[1]),
        ctx,
      );
    }

    // Merchant Checkout
    if (method === "GET" && sub === "/merchant/payment/order") {
      return respond(
        await bank.getPaymentPageDetails(token, query.order_no ?? ""),
        ctx,
      );
    }
    if (method === "POST" && sub === "/merchant/payment") {
      return respond(
        await bank.payMerchantOrder(token, await jsonOf(request)),
        ctx,
      );
    }

    // Admin
    if (sub.startsWith("/admin/")) {
      if (method === "GET" && sub === "/admin/tasks/types") {
        return respond(await bank.adminListTaskTypes(token), ctx);
      }
      if (method === "POST" && sub === "/admin/tasks/dispatch") {
        return respond(await bank.adminDispatchTask(token), ctx);
      }
      if (method === "GET" && sub === "/admin/users") {
        return respond(await bank.adminListUsers(token, query), ctx);
      }
      const uStatus = sub.match(/^\/admin\/users\/([^/]+)\/status$/);
      if (method === "PUT" && uStatus?.[1]) {
        return respond(
          await bank.adminUpdateUserStatus(token, uStatus[1], await jsonOf(request)),
          ctx,
        );
      }
      if (method === "GET" && sub === "/admin/public-accounts") {
        return respond(await bank.adminListPublicAccounts(token), ctx);
      }
      const uBind = sub.match(/^\/admin\/users\/([^/]+)\/bind-public$/);
      if (method === "POST" && uBind?.[1]) {
        return respond(
          await bank.adminBindPublicAccounts(token, uBind[1], await jsonOf(request)),
          ctx,
        );
      }
      const uSwitch = sub.match(/^\/admin\/users\/([^/]+)\/switch$/);
      if (method === "POST" && uSwitch?.[1]) {
        return respond(await bank.adminSwitchAccount(token, uSwitch[1]), ctx);
      }
      if (method === "POST" && sub === "/admin/orders") {
        return respond(
          await bank.adminListOrders(token, await jsonOf(request)),
          ctx,
        );
      }
      const oRefund = sub.match(/^\/admin\/orders\/([^/]+)\/refund$/);
      if (method === "POST" && oRefund?.[1]) {
        return respond(
          await bank.adminRefundOrder(token, oRefund[1], await jsonOf(request)),
          ctx,
        );
      }
      if (method === "GET" && sub === "/admin/system-configs") {
        return respond(await bank.adminListSystemConfigs(token), ctx);
      }
      if (method === "POST" && sub === "/admin/system-configs") {
        return respond(
          await bank.adminCreateSystemConfig(token, await jsonOf(request)),
          ctx,
        );
      }
      const scKey = sub.match(/^\/admin\/system-configs\/([^/]+)$/);
      if (scKey?.[1]) {
        const key = decodeURIComponent(scKey[1]);
        if (method === "GET") return respond(await bank.adminGetSystemConfig(token, key), ctx);
        if (method === "PUT") {
          return respond(
            await bank.adminUpdateSystemConfig(token, key, await jsonOf(request)),
            ctx,
          );
        }
        if (method === "DELETE") return respond(await bank.adminDeleteSystemConfig(token, key), ctx);
      }
      if (method === "GET" && sub === "/admin/user-pay-configs") {
        return respond(await bank.listUserPayConfigs(), ctx);
      }
      if (method === "POST" && sub === "/admin/user-pay-configs") {
        return respond(
          await bank.adminCreateUserPayConfig(token, await jsonOf(request)),
          ctx,
        );
      }
      const upcId = sub.match(/^\/admin\/user-pay-configs\/([^/]+)$/);
      if (upcId?.[1]) {
        if (method === "GET") return respond(await bank.adminGetUserPayConfig(token, upcId[1]), ctx);
        if (method === "PUT") {
          return respond(
            await bank.adminUpdateUserPayConfig(token, upcId[1], await jsonOf(request)),
            ctx,
          );
        }
        if (method === "DELETE") {
          return respond(await bank.adminDeleteUserPayConfig(token, upcId[1]), ctx);
        }
      }
    }

    // Dev Tools (Admin / Allowlist Only)
    if (method === "GET" && sub === "/dev/state") {
      return respond(await bank.devGetState(token), ctx);
    }
    if (method === "PUT" && sub === "/dev/me") {
      return respond(await bank.devUpdateMe(token, await jsonOf(request)), ctx);
    }
    const devApp = sub.match(/^\/dev\/apps\/([^/]+)\/fault$/);
    if (method === "PUT" && devApp?.[1]) {
      return respond(
        await bank.devUpdateAppFault(
          token,
          decodeURIComponent(devApp[1]),
          await jsonOf(request),
        ),
        ctx,
      );
    }
    if (method === "PUT" && sub === "/dev/allowlist") {
      return respond(
        await bank.devUpdateAllowlist(token, await jsonOf(request)),
        ctx,
      );
    }

    return Response.json({ error_msg: "Not Found", data: null }, { status: 404 });
  }

  // ==================== Static Frontend Assets ====================
  if (!env.ASSETS) {
    return new Response("Frontend assets not attached", { status: 503 });
  }

  const isStaticAsset =
    pathname.startsWith("/_next/") ||
    /\.(?:js|css|svg|png|jpg|jpeg|gif|ico|webp|woff2?|ttf|json|txt|xml|map)$/i.test(
      pathname,
    );

  if (!isStaticAsset) {
    const publicRoutes = ["/", "/login", "/callback", "/privacy", "/terms"];
    const publicPrefixes = ["/docs/", "/redenvelope/"];
    const isPublic =
      publicRoutes.includes(pathname) ||
      publicPrefixes.some((p) => pathname.startsWith(p));

    if (!isPublic) {
      const token = cookie(request, SESSION_COOKIE);
      if (!token) {
        const loginUrl = new URL("/login", url.origin);
        loginUrl.searchParams.set("callbackUrl", pathname + url.search);
        return Response.redirect(loginUrl.href, 302);
      }
    }

    // Dynamic redenvelope route -> static fallback /redenvelope/_
    if (/^\/redenvelope\/[^/]+\/?$/.test(pathname)) {
      const rewritten = new URL("/redenvelope/_", url.origin);
      return env.ASSETS.fetch(new Request(rewritten.href, request));
    }
  }

  const assetRes = await env.ASSETS.fetch(request);
  if (assetRes.status !== 404 || isStaticAsset) return assetRes;

  return env.ASSETS.fetch(new Request(new URL("/404", url.origin).href, request));
}

function respond(answer: Answer, ctx?: ExecutionContext): Response {
  if (answer.notify && ctx) {
    ctx.waitUntil(deliverNotify(answer.notify));
  }
  if (answer.raw) {
    return new Response(answer.raw.bytes as unknown as BodyInit, {
      status: answer.status,
      headers: {
        "Content-Type": answer.raw.contentType,
        "Cache-Control": "public, max-age=31536000, immutable",
      },
    });
  }
  const headers = new Headers({ "Cache-Control": "no-store" });
  if (answer.location) headers.set("Location", answer.location);
  if (answer.body !== undefined) {
    headers.set("Content-Type", "application/json; charset=utf-8");
  }
  if (answer.status === 429) headers.set("Retry-After", "60");
  for (const c of answer.cookies ?? []) headers.append("Set-Cookie", c);
  return new Response(answer.body ?? null, { status: answer.status, headers });
}

async function deliverNotify(notify: NotifyPayload) {
  try {
    const target = new URL(notify.url);
    for (const [k, v] of Object.entries(notify.params)) {
      target.searchParams.set(k, v);
    }
    await fetch(target.href, {
      method: "GET",
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    // Best-effort async notification
  }
}

function cookie(request: Request, name: string): string {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${name}=`)) return trimmed.slice(name.length + 1);
  }
  return "";
}

async function textOf(request: Request): Promise<string> {
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_BODY) return "";
  const text = await request.text();
  return text.length > MAX_BODY ? "" : text;
}

async function jsonOf(request: Request): Promise<Record<string, unknown>> {
  const text = await textOf(request);
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function formOf(request: Request): Promise<Record<string, string>> {
  const text = await textOf(request);
  if (!request.headers.get("Content-Type")?.startsWith("application/json")) {
    return Object.fromEntries(new URLSearchParams(text));
  }
  try {
    return Object.fromEntries(
      Object.entries(JSON.parse(text) as object).map(([k, v]) => [k, String(v)]),
    );
  } catch {
    return {};
  }
}

function basic(header: string | null) {
  if (!header) return "缺少认证信息";
  const [scheme, encoded] = header.split(" ", 2);
  if (scheme !== "Basic" || encoded === undefined) return "认证格式错误";
  let text: string;
  try {
    text = atob(encoded);
  } catch {
    return "认证信息解码失败";
  }
  const colon = text.indexOf(":");
  if (colon < 0) return "认证信息格式错误";
  return { id: text.slice(0, colon), secret: text.slice(colon + 1) };
}
