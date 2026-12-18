/** The faucet's page: one HTML document, no framework, nothing from elsewhere. */
export function faucetPage(nonce: string) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>测试站水龙头</title>
<style nonce="${nonce}">
:root{color-scheme:light dark}
body{font:16px/1.6 system-ui,sans-serif;max-width:38rem;margin:2rem auto;padding:0 1rem}
section{border:1px solid #8886;border-radius:12px;padding:1rem;margin:1rem 0}
h1{font-size:1.5rem}h2{font-size:1.1rem;margin:0 0 .25rem}p{margin:.25rem 0 .75rem}
button,a.button{font:inherit;padding:.5rem 1rem;border-radius:8px;border:1px solid #8888;cursor:pointer;display:inline-block;text-decoration:none;color:inherit;background:#8882}
button:disabled{opacity:.5;cursor:default}
code{word-break:break-all;background:#8882;padding:.1rem .3rem;border-radius:4px}
[hidden]{display:none!important}
</style>
</head>
<body>
<h1>测试站水龙头</h1>
<p>这里的🐟额和积分都只用来测试，不能提现，数据可能随时清空。</p>
<p id="message" role="status">正在读取…</p>
<p id="signin" hidden><a class="button" href="/api/auth/login?returnTo=/api/dev/faucet">用 LINUX DO 登录</a></p>
<main hidden>
<section><h2>🐟额</h2><p>可用 <b id="fish"></b>，今天还能领 <span id="fishLeft"></span> 次</p><button id="takeFish"></button></section>
<section><h2>🐟额 PLUS</h2><p id="plus"></p><button id="togglePlus"></button></section>
<section id="pointsBox"><h2>三方积分</h2><p>今天还能领 <span id="pointsLeft"></span> 次，第一次领会开户</p><button id="takePoints"></button>
<div id="account" hidden><p>可用 <b id="pointsAvailable"></b></p><p>密钥 <code id="key"></code></p></div></section>
<p><a href="/">回红包站</a> · <a href="https://github.com/Aether-254/lafish-hb/tree/hb-dev">源码</a></p>
</main>
<script nonce="${nonce}">
const $ = (id) => document.getElementById(id);
let state;
function show(next) {
  state = { ...state, ...next };
  const signedIn = Boolean(state.user);
  $("signin").hidden = signedIn;
  document.querySelector("main").hidden = !signedIn;
  if (!signedIn) return;
  $("fish").textContent = state.fish.available + " 🐟";
  $("fishLeft").textContent = state.fish.left;
  $("takeFish").textContent = "领 " + state.fish.each + " 🐟";
  $("takeFish").disabled = state.fish.left < 1;
  $("plus").textContent = state.plus ? "已开通" : "没有开通";
  $("togglePlus").textContent = state.plus ? "退出 PLUS" : "开通 PLUS";
  $("pointsBox").hidden = !state.points.open;
  $("pointsLeft").textContent = state.points.left;
  $("takePoints").textContent = "领 " + state.points.each + " 积分";
  $("takePoints").disabled = state.points.left < 1;
  $("account").hidden = !state.account;
  if (state.account) {
    $("pointsAvailable").textContent = Number(state.account.available) / 100;
    $("key").textContent = state.account.key;
  }
}
async function call(path, method) {
  const buttons = document.querySelectorAll("button");
  for (const b of buttons) b.disabled = true;
  let next = {};
  let message = "好了";
  try {
    const r = await fetch("/api/dev/" + path, { method, headers: { "X-CSRF-Token": state?.csrfToken ?? "" } });
    const body = await r.json();
    if (!r.ok) throw new Error(body.error?.message ?? "没有成功");
    next = body;
    if (method === "GET") message = body.user ? "@" + body.user.username : "先登录";
  } catch (error) {
    message = error.message;
  }
  for (const b of buttons) b.disabled = false;
  if (state || "user" in next) show(next);
  $("message").textContent = message;
}
$("takeFish").onclick = () => call("fish", "POST");
$("togglePlus").onclick = () => call("plus", state.plus ? "DELETE" : "PUT");
$("takePoints").onclick = () => call("points", "POST");
call("state", "GET");
</script>
</body>
</html>`;
}
