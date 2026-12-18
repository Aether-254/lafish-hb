// Evaluated before the runtime's prelude.mjs, which keeps this fetch as the
// real one: a judgment's requests go to the site's gateway (the API's
// JudgeOutbound), never straight out.
import { env } from "cloudflare:workers";

/** Whose judgment is running: `{ activityId, network }`, or null. */
let props = null;

export function outFor(next) {
  props = next;
}

async function siteFetch(address, init = {}) {
  if (props === null) throw new TypeError("no network here");
  return env.GATEWAY.judgeFetch(props, String(address), {
    method: init.method ?? "GET",
    headers: [...new Headers(init.headers)],
    ...(init.body ? { body: init.body } : {}),
  });
}

// Read-only on this global, so defined anew; the prelude then puts its own
// over it.
Object.defineProperty(globalThis, "fetch", {
  value: siteFetch,
  writable: true,
  configurable: true,
});
