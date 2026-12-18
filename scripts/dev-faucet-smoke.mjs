// The faucet against a running local site (HB_FULL_APP_LOCAL_EXPERIENCE=1
// node scripts/full-app-server.mjs), through the site's own sign-in.
// It uses up today's faucet for the recipient account of that local site.
import assert from "node:assert/strict";

const ORIGIN = "http://127.0.0.1:4195";
const ISSUER = "http://127.0.0.1:4189";

const deadline = Date.now() + 180_000;
for (;;) {
  const ready = await fetch("http://127.0.0.1:4196/ready").then(
    (r) => r.ok,
    () => false,
  );
  if (ready) break;
  if (Date.now() > deadline) throw new Error("the local site is not running");
  await new Promise((resolve) => setTimeout(resolve, 500));
}

async function signIn(role) {
  const jar = new Map();
  const send = async (path, init = {}) => {
    const r = await fetch(new URL(path, ORIGIN), {
      ...init,
      redirect: "manual",
      headers: {
        ...init.headers,
        Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
      },
    });
    for (const cookie of r.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const at = pair.indexOf("=");
      jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return r;
  };
  let r = await send(`/__local/full-app/login?role=${role}&returnTo=%2F`);
  for (let i = 0; i < 6 && r.headers.get("location"); i++)
    r = await send(new URL(r.headers.get("location"), ORIGIN).href);
  const { csrfToken } = await (await send("/api/session")).json();
  assert.ok(csrfToken, `signed in as ${role}`);
  return async (method, path, headers = {}) => {
    const answer = await send(`/api/dev/${path}`, {
      method,
      headers: { Origin: ORIGIN, "X-CSRF-Token": csrfToken, ...headers },
    });
    // Miniflare answers another site's Origin itself, in plain text.
    const text = await answer.text();
    const json = answer.headers.get("content-type")?.includes("json");
    return { status: answer.status, body: json ? JSON.parse(text) : text };
  };
}

async function issuer(path, key, body = {}) {
  const r = await fetch(`${ISSUER}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
}

// Signed out: the page opens, the state says nobody, nothing can be taken.
const page = await fetch(`${ORIGIN}/api/dev/faucet`);
assert.equal(page.status, 200);
assert.match(page.headers.get("content-security-policy") ?? "", /nonce-/);
assert.deepEqual(await (await fetch(`${ORIGIN}/api/dev/state`)).json(), {
  user: null,
});
const anonymous = await fetch(`${ORIGIN}/api/dev/fish`, {
  method: "POST",
  headers: { Origin: ORIGIN },
});
assert.equal(anonymous.status, 401);

const me = await signIn("recipient");
assert.equal((await me("POST", "fish", { "X-CSRF-Token": "no" })).status, 403);
assert.equal(
  (await me("POST", "fish", { Origin: "https://elsewhere.example" })).status,
  403,
);

// 🐟额: five at once, three a day.
const before = (await me("GET", "state")).body;
assert.equal(before.fish.left, 3, "a fresh local site (or a new day)");
const fish = await Promise.all([1, 2, 3, 4, 5].map(() => me("POST", "fish")));
assert.deepEqual(fish.map((r) => r.status).sort(), [200, 200, 200, 429, 429]);
const after = (await me("GET", "state")).body;
assert.equal(after.fish.left, 0);
assert.equal(Number(after.fish.available) - Number(before.fish.available), 150);

// PLUS: in, in again, out, out again, and back in.
for (const [method, plus] of [
  ["PUT", true],
  ["PUT", true],
  ["DELETE", false],
  ["DELETE", false],
  ["PUT", true],
]) {
  const r = await me(method, "plus");
  assert.equal(r.status, 200);
  assert.equal(r.body.plus, plus);
}

// 三方积分: one account and one key, 1000 each time.
const first = await me("POST", "points");
const second = await me("POST", "points");
assert.equal(first.status, 200);
assert.equal(second.body.account.key, first.body.account.key);
assert.equal(
  Number(second.body.account.available) - Number(first.body.account.available),
  100_000,
);
const { key } = first.body.account;
const balance = await issuer("/hb/balance", key);
assert.equal(balance.body.result, "ok");
assert.equal(balance.body.available, second.body.account.available);
assert.equal(
  (await issuer("/hb/balance", "dev_no")).body.result,
  "key_invalid",
);

// A transfer between two accounts, and the same order number again.
const other = await (await signIn("author"))("POST", "points");
assert.equal(other.status, 200);
const to = (await issuer("/hb/balance", other.body.account.key)).body.account;
const order = {
  out_trade_no: `smoke-${Date.now()}`,
  to: { id: to.id },
  amount: "500",
};
const sent = await issuer("/hb/transfer", key, order);
assert.equal(sent.body.result, "ok");
assert.deepEqual((await issuer("/hb/transfer", key, order)).body, sent.body);
assert.equal(
  BigInt((await issuer("/hb/balance", key)).body.available),
  BigInt(second.body.account.available) - 500n,
);

// Opening accounts is not reachable from outside.
for (const path of ["/grant", "/demo/open", "/dev/open"])
  assert.equal((await issuer(path, key)).status, 404);

console.log("faucet: all good");
