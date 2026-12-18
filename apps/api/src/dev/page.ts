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
body{font:16px/1.6 system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem}
section{border:1px solid #8886;border-radius:12px;padding:1rem;margin:1rem 0}
h1{font-size:1.5rem}h2{font-size:1.1rem;margin:0 0 .25rem}p{margin:.25rem 0 .75rem}
button,a.button{font:inherit;padding:.5rem 1rem;border-radius:8px;border:1px solid #8888;cursor:pointer;display:inline-block;text-decoration:none;color:inherit;background:#8882}
button:disabled{opacity:.5;cursor:default}
input[type=text],input[type=number]{font:inherit;padding:.3rem .5rem;border-radius:6px;border:1px solid #8888;background:transparent;color:inherit;width:7rem}
.row{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center;margin:.4rem 0}
.cfg-grid{display:grid;grid-template-columns:5rem 4rem 1fr 1fr;gap:.5rem;align-items:center;margin:.5rem 0}
code{word-break:break-all;background:#8882;padding:.1rem .3rem;border-radius:4px}
dl{display:grid;grid-template-columns:auto 1fr;gap:.35rem .75rem;margin:.5rem 0}dt{opacity:.75}dd{margin:0}
ol{padding-left:1.25rem}summary{cursor:pointer}
[hidden]{display:none!important}
</style>
</head>
<body>
<h1>测试站水龙头</h1>
<p>这里的🐟额、积分和 Credit 都只用来测试，不能提现，数据可能随时清空。</p>
<p id="message" role="status">正在读取…</p>
<p id="signin" hidden><a class="button" href="/api/auth/login?returnTo=/api/dev/faucet">用 LINUX DO 登录</a></p>
<main hidden>
<section>
  <h2>🐟额</h2>
  <p>可用 <b id="fish"></b>，<span id="fishInfo"></span></p>
  <button id="takeFish"></button>
</section>
<section>
  <h2>🐟额 PLUS</h2>
  <p id="plus"></p>
  <button id="togglePlus"></button>
</section>
<section id="pointsBox">
  <h2>三方积分</h2>
  <p><span id="pointsInfo"></span>，第一次领会开户</p>
  <button id="takePoints"></button>
  <div id="account" hidden><p>可用 <b id="pointsAvailable"></b></p><p>密钥 <code id="key"></code></p></div>
  <details><summary>用测试积分发红包</summary><ol>
  <li>在上面领一次积分，复制密钥</li>
  <li>发红包时，奖励的来源选三方积分里的「测试积分」，填上密钥</li>
  <li>领的人也要在这里领过一次积分（开了户）才收得到</li></ol></details>
  <details><summary>自己添加一种积分，怎么填</summary>
  <p>先开通上面的 PLUS，再打开 <a href="/points/new">添加积分</a>：</p>
  <dl><dt>名称</dt><dd>自己起，不能和已有的重名，最多 8 个字</dd>
  <dt>单位</dt><dd><code>积分</code></dd>
  <dt>最小单位</dt><dd><code>1</code></dd>
  <dt>网站名称</dt><dd><code>测试积分</code></dd>
  <dt>接口地址</dt><dd><code>https://points.hb-dev.abnt.it/hb</code></dd>
  <dt>每秒最多调用</dt><dd>不用改</dd>
  <dt>说明文字</dt><dd>可以都不写</dd></dl>
  <p>保存后做接口测试：</p>
  <dl><dt>测试密钥</dt><dd>上面那把密钥</dd>
  <dt>测试收款人</dt><dd>你的 LINUX DO ID <code id="myId"></code>（转给自己也能通过）</dd></dl>
  <p>通过后提交审核，站长通过了才能用来发红包。接自己的网站时，换成你的接口地址和密钥，接口要求见 <a href="/help/points">接口说明</a>。</p></details>
</section>
<section id="creditBox" hidden>
  <h2>测试 Credit (LDC)</h2>
  <p>可用 <b id="creditBalance">未开户</b>，<span id="creditInfo"></span></p>
  <div class="row">
    <button id="takeCredit"></button>
    <a class="button" id="credit">打开测试 Credit 站</a>
  </div>
  <details><summary>发一个 LDC 红包，怎么填</summary><ol>
  <li>打开测试 Credit 站登录（首次会让你设 6 位安全密码），在「集市」新建一个应用</li>
  <li>把 Client ID 和密钥填到 <a href="/merchant">商户设置</a>。只填测试站的，别填真的</li>
  <li>照常发红包。领的人要先在这里领一次 Credit 或去测试 Credit 站登录一次</li>
  <li>授权测试账号可在测试 Credit 站的「测试调试」里改余额/上限/模拟接口回复</li></ol></details>
</section>
<section id="adminBox" hidden>
  <h2>水龙头配置（仅管理员）</h2>
  <div class="cfg-grid">
    <b>项目</b><b>开关</b><b>每次数量</b><b>每日次数</b>
    <span>🐟额</span>
    <input type="checkbox" id="cfgFishOn">
    <input type="text" id="cfgFishAmt" placeholder="50.00">
    <input type="number" id="cfgFishDay" min="0" max="1000">
    <span>三方积分</span>
    <input type="checkbox" id="cfgPointsOn">
    <input type="text" id="cfgPointsAmt" placeholder="1000">
    <input type="number" id="cfgPointsDay" min="0" max="1000">
    <span>Credit</span>
    <input type="checkbox" id="cfgCreditOn">
    <input type="text" id="cfgCreditAmt" placeholder="100.00">
    <input type="number" id="cfgCreditDay" min="0" max="1000">
  </div>
  <button id="saveConfig">保存水龙头配置</button>
</section>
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
  $("fishInfo").textContent = state.fish.enabled
    ? "今天还能领 " + state.fish.left + " 次"
    : "已关闭";
  $("takeFish").textContent = state.fish.enabled ? "领 " + state.fish.each + " 🐟" : "已关闭";
  $("takeFish").disabled = !state.fish.enabled || state.fish.left < 1;

  $("plus").textContent = state.plus ? "已开通" : "没有开通";
  $("togglePlus").textContent = state.plus ? "退出 PLUS" : "开通 PLUS";

  $("pointsBox").hidden = !state.points.open;
  $("pointsInfo").textContent = state.points.enabled
    ? "今天还能领 " + state.points.left + " 次"
    : "已关闭";
  $("takePoints").textContent = state.points.enabled ? "领 " + state.points.each + " 积分" : "已关闭";
  $("takePoints").disabled = !state.points.enabled || state.points.left < 1;

  const cf = state.creditFaucet;
  $("creditBox").hidden = !state.credit;
  if (state.credit) $("credit").href = state.credit;
  if (cf) {
    $("creditBalance").textContent = cf.available !== null ? cf.available + " LDC" : "未开户（领一次自动开户）";
    $("creditInfo").textContent = cf.enabled ? "今天还能领 " + cf.left + " 次" : "已关闭";
    $("takeCredit").textContent = cf.enabled ? "领 " + cf.each + " LDC" : "已关闭";
    $("takeCredit").disabled = !cf.enabled || cf.left < 1;
  }

  $("myId").textContent = state.linuxDoId;
  $("account").hidden = !state.account;
  if (state.account) {
    $("pointsAvailable").textContent = Number(state.account.available) / 100;
    $("key").textContent = state.account.key;
  }

  $("adminBox").hidden = !state.isAdmin;
  if (state.isAdmin) {
    $("cfgFishOn").checked = state.fish.enabled;
    $("cfgFishAmt").value = state.fish.each;
    $("cfgFishDay").value = state.fish.perDay;
    $("cfgPointsOn").checked = state.points.enabled;
    $("cfgPointsAmt").value = state.points.each;
    $("cfgPointsDay").value = state.points.perDay;
    if (cf) {
      $("cfgCreditOn").checked = cf.enabled;
      $("cfgCreditAmt").value = cf.each;
      $("cfgCreditDay").value = cf.perDay;
    }
  }
}
async function call(path, method, payload) {
  const buttons = document.querySelectorAll("button");
  for (const b of buttons) b.disabled = true;
  let next = {};
  let message = "好了";
  try {
    const headers = { "X-CSRF-Token": state?.csrfToken ?? "" };
    if (payload !== undefined) headers["Content-Type"] = "application/json";
    const r = await fetch("/api/dev/" + path, {
      method,
      headers,
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
    });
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
$("takeCredit").onclick = () => call("credit-claim", "POST");
$("saveConfig").onclick = () => call("config", "PUT", {
  fish: { enabled: $("cfgFishOn").checked, amount: $("cfgFishAmt").value, perDay: Number($("cfgFishDay").value) },
  points: { enabled: $("cfgPointsOn").checked, amount: $("cfgPointsAmt").value, perDay: Number($("cfgPointsDay").value) },
  credit: { enabled: $("cfgCreditOn").checked, amount: $("cfgCreditAmt").value, perDay: Number($("cfgCreditDay").value) },
});
call("state", "GET");
</script>
</body>
</html>`;
}
