// hb-dev's mock LINUX DO Credit: the merchants' API the site uses (分发,
// 查单, 易支付下单, 退款), a cashier and a page to make apps on. The LDC here
// is made up; nothing in it calls credit.linux.do. Different from the real
// one: no fees, no daily limit, no 支付密码, money arrives at once, and
// notify_url is never called.
import { WorkerEntrypoint } from "cloudflare:workers";
import { type Answer, Bank } from "./bank";
import { cashierPage, homePage, messagePage, signInPage } from "./page";

export { Bank };

type Env = {
  BANK: DurableObjectNamespace<Bank>;
  SITE_ORIGIN: string;
};

const SESSION = "__Host-credit";
const STATE = "__Host-credit-state";
const MAX_BODY = 16 * 1024;

const bankOf = (env: Env) => env.BANK.get(env.BANK.idFromName("bank"));

/** Only for the site's API, over its service binding. */
export class Site extends WorkerEntrypoint<Env> {
  override fetch(request: Request) {
    return handle(request, this.env);
  }
  /** A code that signs this person in here, once. */
  async signIn(id: string, username: string): Promise<string> {
    return bankOf(this.env).signIn(id, username);
  }
}

export default {
  fetch: (request: Request, env: Env) => handle(request, env),
};

async function handle(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;
  const route = `${request.method} ${pathname}`;
  const bank = bankOf(env);
  const query: Record<string, string> = Object.fromEntries(url.searchParams);
  switch (route) {
    case "POST /lpay/distribute": {
      const known = basic(request.headers.get("Authorization"));
      if (typeof known === "string")
        return Response.json({ error_msg: known, data: null }, { status: 401 });
      return api(
        await bank.distribute(known.id, known.secret, await textOf(request)),
      );
    }
    case "GET /epay/api.php":
      return api(await bank.query(query));
    case "POST /epay/api.php":
      return api(await bank.refund(await formOf(request)));
    case "GET /epay/pay/submit.php":
      return api(await bank.submit(query, url.origin));
    case "POST /epay/pay/submit.php":
      return api(await bank.submit(await formOf(request), url.origin));
  }

  const token = cookie(request, SESSION);
  if (request.method === "POST" && pathname.startsWith("/act/")) {
    if (request.headers.get("Origin") !== url.origin)
      return messagePage("没有成功", "请从这个网站的页面上操作。", 403);
    const form = await formOf(request);
    const action = pathname.slice("/act/".length);
    if (action === "sign-out") {
      await bank.signOut(token);
      return see("/", [`${SESSION}=; Path=/; Secure; HttpOnly; Max-Age=0`]);
    }
    const problem = await bank.act(token, action, form);
    if (problem) return messagePage("没有成功", problem, 400);
    return see(action === "pay" ? payingPath(form.order_no ?? "") : "/");
  }
  switch (route) {
    case "GET /":
    case "GET /merchant": {
      const home = await bank.home(token);
      return home ? homePage(home) : signInPage("/");
    }
    case "GET /paying": {
      const no = query.order_no ?? "";
      const { order, person, app, expired } = await bank.cashier(token, no);
      if (!order)
        return messagePage(
          "没有这笔订单",
          "订单不存在，回原来的页面重新发起。",
          404,
        );
      return person
        ? cashierPage({ order, person, app, expired })
        : signInPage(payingPath(no));
    }
    // To the test site and back: it knows who is signed in there.
    case "GET /login": {
      const state = crypto.randomUUID();
      const next = query.next?.startsWith("/paying?order_no=")
        ? query.next
        : "/";
      const to = new URL("/api/dev/credit", env.SITE_ORIGIN);
      to.searchParams.set("state", state);
      return see(to.href, [
        `${STATE}=${state}.${encodeURIComponent(next)}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600`,
      ]);
    }
    case "GET /callback": {
      const [state, next] = cookie(request, STATE).split(".", 2);
      const session =
        state && state === query.state
          ? await bank.redeem(query.code ?? "")
          : null;
      if (!session)
        return messagePage("登录没有完成", "登录已经过期，请重新登录。", 400);
      return see(decodeURIComponent(next ?? "%2F"), [
        `${STATE}=; Path=/; Secure; HttpOnly; Max-Age=0`,
        `${SESSION}=${session}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=604800`,
      ]);
    }
  }
  return messagePage("没有这个页面", "地址不对。", 404);
}

const payingPath = (no: string) => `/paying?order_no=${encodeURIComponent(no)}`;

function api({ status, body, location }: Answer) {
  const headers = new Headers({ "Cache-Control": "no-store" });
  if (location) headers.set("Location", location);
  if (body !== undefined)
    headers.set("Content-Type", "application/json; charset=utf-8");
  if (status === 429) headers.set("Retry-After", "60");
  return new Response(body ?? null, { status, headers });
}

function see(to: string, cookies: string[] = []) {
  const headers = new Headers({ Location: to, "Cache-Control": "no-store" });
  for (const value of cookies) headers.append("Set-Cookie", value);
  return new Response(null, { status: 303, headers });
}

function cookie(request: Request, name: string) {
  for (const part of (request.headers.get("Cookie") ?? "").split("; "))
    if (part.startsWith(`${name}=`)) return part.slice(name.length + 1);
  return "";
}

/** The body, or nothing when it is too long to be one of ours. */
async function textOf(request: Request) {
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_BODY) return "";
  const text = await request.text();
  return text.length > MAX_BODY ? "" : text;
}

async function formOf(request: Request): Promise<Record<string, string>> {
  const text = await textOf(request);
  if (!request.headers.get("Content-Type")?.startsWith("application/json"))
    return Object.fromEntries(new URLSearchParams(text));
  try {
    return Object.fromEntries(
      Object.entries(JSON.parse(text) as object).map(([key, value]) => [
        key,
        String(value),
      ]),
    );
  } catch {
    return {};
  }
}

/** The client's id and secret, or Credit's words for what is wrong. */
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
