// One judge.js with the sandbox's runtime (kit/runtime, the protocol as it
// is now), in a Worker of its own. The runtime keeps a judgment's time,
// randomness and network in the isolate, so one Durable Object runs them one
// after another.
import { DurableObject } from "cloudflare:workers";
import judge from "./main.mjs";
import { outFor } from "./outbound.mjs";

/** Longer than the API waits (sandbox.ts): nobody is waiting any more. */
const STUCK_MS = 3_000;
const STUCK_NETWORK_MS = 20_000;

export class Judge extends DurableObject {
  last = Promise.resolve();

  fetch(request) {
    const run = this.last.then(() => this.run(request));
    this.last = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  async run(request) {
    const body = await request.text();
    const activityId = request.headers.get("x-hb-activity");
    outFor(
      activityId
        ? { activityId, network: JSON.parse(body).network?.list ?? [] }
        : null,
    );
    // Stuck, it would hold up every later one: start over.
    const stuck = setTimeout(
      () => this.ctx.abort("a judgment did not end"),
      activityId ? STUCK_NETWORK_MS : STUCK_MS,
    );
    try {
      return await judge.fetch(
        new Request("http://judge/", { method: "POST", body }),
      );
    } finally {
      clearTimeout(stuck);
      outFor(null);
    }
  }
}

export default {
  fetch(request, env) {
    return env.JUDGE.get(env.JUDGE.idFromName("judge")).fetch(request);
  },
};
