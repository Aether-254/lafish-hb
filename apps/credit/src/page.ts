import { type App, FAULTS, type Order, type Person } from "./bank";
import { money } from "./epay";

const escapes: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const esc = (text: string) => text.replace(/[&<>"']/g, (c) => escapes[c] ?? c);

const STYLE = `:root{color-scheme:light dark}
body{font:16px/1.6 system-ui,sans-serif;max-width:44rem;margin:2rem auto;padding:0 1rem}
section{border:1px solid #8886;border-radius:12px;padding:1rem;margin:1rem 0}
h1{font-size:1.5rem}h2{font-size:1.1rem;margin:0 0 .25rem}p{margin:.25rem 0 .75rem}
button,a.button,input,select{font:inherit;padding:.5rem .75rem;border-radius:8px;border:1px solid #8888;color:inherit;background:#8882}
button,a.button{cursor:pointer;display:inline-block;text-decoration:none}
input,select{max-width:100%;box-sizing:border-box}option{color:initial}
code{word-break:break-all;background:#8882;padding:.1rem .3rem;border-radius:4px}
form{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center;margin:.5rem 0}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:.9rem}
td,th{text-align:left;padding:.35rem .5rem;border-top:1px solid #8884;white-space:nowrap}
.big{font-size:2rem;font-weight:700;overflow-wrap:anywhere}.note{opacity:.75;font-size:.9rem}`;

function page(title: string, body: string, status = 200, head = "") {
  return new Response(
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · 测试站</title><style>${STYLE}</style>${head}</head><body><h1>${esc(title)}</h1>${body}<p class="note">这是 hb-dev 测试站的模拟 LDC，不是 LINUX DO Credit。余额都是假的，数据可能随时清空，不要在这里填真的支付密码或密钥。</p></body></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "same-origin",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      },
    },
  );
}

export const messagePage = (title: string, text: string, status: number) =>
  page(title, `<p>${esc(text)}</p><p><a href="/">回首页</a></p>`, status);

export const signInPage = (next: string) =>
  page(
    "模拟 LDC",
    `<p>用测试站的账号登录，第一次登录会开户，送 1000 LDC。</p><p><a class="button" href="/login?next=${esc(encodeURIComponent(next))}">登录</a></p>`,
  );

const STATUS = { pending: "待付款", success: "成功", refund: "已退款" };

export function homePage({
  person,
  apps,
  orders,
}: {
  person: Person;
  apps: App[];
  orders: Order[];
}) {
  return page(
    "模拟 LDC",
    `<section><h2>@${esc(person.username)}</h2><p>余额 <span class="big">${money(person.balance)}</span> LDC</p>
<form method="post" action="/act/balance"><label>把余额改成 <input name="amount" inputmode="decimal" required value="1000000"></label><button>改</button></form>
<p class="note">想要多少填多少，最多 10 万亿。</p></section>
<section><h2>集市应用</h2><p>发 LDC 红包要一个应用：新建一个，把它的 Client ID 和密钥填到测试站的商户设置里。红包的钱从你这里的余额出，不能发给自己；领的人也要先在这里登录一次开户。</p>
<form method="post" action="/act/app"><input name="name" required maxlength="20" placeholder="应用名称" aria-label="应用名称"><button>新建应用</button></form>
${apps.map(appPart).join("")}</section>
<section><h2>最近的订单</h2>${
      orders.length
        ? `<div class="scroll"><table><tr><th>时间</th><th>金额</th><th>名称</th><th>状态</th><th>商户单号</th></tr>${orders.map((order) => orderRow(order, person.id)).join("")}</table></div>`
        : "<p>还没有。</p>"
    }</section>
<form method="post" action="/act/sign-out"><button>退出登录</button></form>`,
  );
}

function appPart(app: App) {
  const options = Object.entries(FAULTS)
    .map(
      ([value, label]) =>
        `<option value="${value}"${value === app.fault ? " selected" : ""}>${label}</option>`,
    )
    .join("");
  return `<hr><p><b>${esc(app.name)}</b></p><p>Client ID <code>${app.client_id}</code></p><p>密钥 <code>${app.client_secret}</code></p>
<form method="post" action="/act/fault"><input type="hidden" name="client_id" value="${app.client_id}"><label>接口的回复 <select name="fault">${options}</select></label><button>保存</button></form>`;
}

function orderRow(order: Order, personId: string) {
  const time = new Date(order.created_at + 8 * 3_600_000)
    .toISOString()
    .slice(5, 16)
    .replace("T", " ");
  const sign = order.payee_id === personId ? "+" : "−";
  return `<tr><td>${time}</td><td>${sign}${money(order.amount)}</td><td>${esc(order.name)}${order.remark ? ` · ${esc(order.remark)}` : ""}</td><td>${STATUS[order.status]}</td><td><code>${esc(order.out_trade_no ?? "")}</code></td></tr>`;
}

export function cashierPage({
  person,
  order,
  app,
  expired,
}: {
  person: Person;
  order: Order;
  app: string;
  expired: boolean;
}) {
  const back = order.return_url
    ? `<p><a class="button" href="${esc(order.return_url)}">返回商家</a></p>`
    : "";
  const facts = `<p>${esc(app)}：${esc(order.name)}</p><p><span class="big">${money(order.amount)}</span> LDC</p>`;
  if (order.status === "success")
    return page(
      "付款成功",
      `${facts}${back}`,
      200,
      order.return_url
        ? `<meta http-equiv="refresh" content="3;url=${esc(order.return_url)}">`
        : "",
    );
  if (order.status !== "pending" || expired)
    return page("订单不能付款了", `${facts}<p>已经过期或退款。</p>${back}`);
  return page(
    "付款",
    `<section>${facts}<p>@${esc(person.username)} 的余额 ${money(person.balance)} LDC</p><form method="post" action="/act/pay"><input type="hidden" name="order_no" value="${esc(order.cashier ?? "")}"><button>付款</button></form></section>${back}`,
  );
}
