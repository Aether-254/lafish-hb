// hb-dev's mock Credit (apps/credit) behind the site's own protocol code.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Bank, MAX_BALANCE } from "../../credit/src/bank";
import credit from "../../credit/src/index";
import type { ApiBindings } from "../src/env";
import type { PaymentTaskRow } from "../src/payments/adapter";
import {
  creditOrigin,
  creditProtocol,
  hasCredit,
} from "../src/payments/credit";
import {
  createRealPaymentAdapter,
  queryTopupOrder,
  submitTopupOrder,
  verifyRealCredentials,
} from "../src/payments/real-protocol";
import { reachesCredit } from "../src/runtime/controls";

const ORIGIN = "https://credit.hb-dev.abnt.it";

/** A Bank in some Durable Object's SQLite, and the Worker in front of it. */
async function withBank(run: (bank: Bank, bindings: ApiBindings) => unknown) {
  const stub = env.ACTIVITY_DO.get(
    env.ACTIVITY_DO.idFromName(crypto.randomUUID()),
  );
  await runInDurableObject(stub, async (_object, state) => {
    const bank = new Bank(state, {});
    const creditEnv = {
      BANK: { idFromName: () => "bank", get: () => bank },
      SITE_ORIGIN: "https://hb-dev.abnt.it",
    };
    await run(bank, {
      ...env,
      APP_ENV: "staging",
      LDC_NETWORK_MODE: "live",
      MOCK_CREDIT_ORIGIN: ORIGIN,
      CREDIT: {
        fetch: (input: RequestInfo, init?: RequestInit) =>
          credit.fetch(new Request(input, init), creditEnv as never),
      } as never,
    });
  });
}

function signedIn(bank: Bank, id: string, username: string) {
  const token = bank.redeem(bank.signIn(id, username));
  if (!token) throw new Error("not signed in");
  return token;
}

function merchant(bank: Bank) {
  const token = signedIn(bank, "1", "merchant");
  expect(bank.act(token, "app", { name: "红包" })).toBeNull();
  const app = bank.home(token)?.apps[0];
  if (!app) throw new Error("no app");
  return { token, app };
}

function taskOf(clientId: string, fields: Partial<PaymentTaskRow> = {}) {
  return {
    mode: "real",
    clientId,
    businessNo: `hb_${crypto.randomUUID()}`,
    recipientId: "2",
    recipientUsername: "claimer",
    amountMinor: 1234,
    ...fields,
  } as PaymentTaskRow;
}

afterEach(() => vi.restoreAllMocks());

describe("the mock Credit", () => {
  it("is the only Credit a test site reaches, and never production's", async () => {
    const real = vi.spyOn(globalThis, "fetch");
    await withBank(async (_bank, bindings) => {
      expect(reachesCredit(bindings)).toBe(true);
      expect(creditOrigin(bindings)).toBe(ORIGIN);
      expect(
        await verifyRealCredentials(
          { clientId: "a", clientSecret: "b" },
          creditProtocol(bindings),
        ),
      ).toMatchObject({ status: "rejected", reason: "credentials" });
      const halves = { ...bindings, CREDIT: undefined };
      expect(hasCredit(halves)).toBe(false);
      expect(() => creditProtocol(halves)).toThrow();
      const production = { ...bindings, APP_ENV: "production" };
      expect(creditOrigin(production)).toBe("https://credit.linux.do");
      expect(() => creditProtocol(production)).toThrow();
    });
    expect(real).not.toHaveBeenCalled();
  });

  it("pays, refuses and is queried as the site expects of Credit", async () => {
    await withBank(async (bank, bindings) => {
      const { token, app } = merchant(bank);
      const options = creditProtocol(bindings);
      const adapter = createRealPaymentAdapter(options);
      const context = {
        clientId: app.client_id,
        clientSecret: app.client_secret,
      } as Parameters<typeof adapter.send>[1];
      const send = (task: PaymentTaskRow) => adapter.send(task, context);

      expect(
        await verifyRealCredentials(
          { clientId: app.client_id, clientSecret: app.client_secret },
          options,
        ),
      ).toMatchObject({ status: "passed" });
      const task = taskOf(app.client_id);
      expect(await send(task)).toMatchObject({ reason: "recipient" });
      expect(await adapter.query(task, context)).toMatchObject({
        kind: "not_found",
      });

      const claimer = signedIn(bank, "2", "claimer");
      expect(await send(task)).toMatchObject({ kind: "sent" });
      expect(await send(task)).toMatchObject({ kind: "duplicate" });
      expect(await adapter.query(task, context)).toMatchObject({
        kind: "confirmed",
      });
      expect(bank.home(claimer)?.person.balance).toBe(101_234);
      expect(bank.home(token)?.person.balance).toBe(98_766);

      expect(
        await send(taskOf(app.client_id, { amountMinor: 98_767 })),
      ).toMatchObject({ kind: "waiting", reason: "funds" });
      expect(
        await send(
          taskOf(app.client_id, {
            recipientId: "1",
            recipientUsername: "merchant",
          }),
        ),
      ).toMatchObject({ reason: "self_payment" });
      expect(
        await adapter.send(task, { ...context, clientSecret: "wrong" }),
      ).toMatchObject({ kind: "waiting", reason: "credentials" });

      const faulty = (fault: string) =>
        bank.act(token, "fault", { client_id: app.client_id, fault });
      faulty("quota");
      expect(await send(taskOf(app.client_id))).toMatchObject({
        kind: "waiting",
        reason: "quota",
      });
      faulty("busy");
      expect(await send(taskOf(app.client_id))).toMatchObject({
        kind: "throttled",
      });
      faulty("lost");
      const lost = taskOf(app.client_id);
      expect(await send(lost)).toMatchObject({ kind: "unknown" });
      expect(await adapter.query(lost, context)).toMatchObject({
        kind: "confirmed",
      });
    });
  });

  it("takes a 转入 at its cashier, once, and can refund it", async () => {
    await withBank(async (bank, bindings) => {
      const { token, app } = merchant(bank);
      const payer = signedIn(bank, "2", "payer");
      const options = creditProtocol(bindings);
      const order = {
        clientId: app.client_id,
        clientSecret: app.client_secret,
        businessNo: "topup-1",
        name: "转入 🐟额",
        amountMinor: 5000,
        returnUrl: "https://hb-dev.abnt.it/balance",
      };
      const submitted = await submitTopupOrder(order, options);
      if (submitted.kind !== "cashier") throw new Error(submitted.reason);
      const no = new URL(submitted.url).searchParams.get("order_no") ?? "";
      expect(await submitTopupOrder(order, options)).toEqual(submitted);
      expect(
        await submitTopupOrder({ ...order, amountMinor: 1 }, options),
      ).toMatchObject({ reason: "conflict" });
      expect(
        await submitTopupOrder({ ...order, clientSecret: "x" }, options),
      ).toMatchObject({ reason: "credentials" });
      expect(await queryTopupOrder(order, options)).toMatchObject({
        kind: "unpaid",
      });

      expect(bank.act(payer, "pay", { order_no: no })).toBeNull();
      expect(bank.act(payer, "pay", { order_no: no })).not.toBeNull();
      const paid = await queryTopupOrder(order, options);
      if (paid.kind !== "paid") throw new Error(paid.kind);
      expect(bank.home(payer)?.person.balance).toBe(95_000);
      expect(bank.home(token)?.person.balance).toBe(105_000);

      const refund = {
        pid: app.client_id,
        key: app.client_secret,
        trade_no: paid.evidence.externalOrderId,
        money: "50.00",
      };
      expect(bank.refund(refund).body).toContain("退款成功");
      expect(bank.refund(refund).body).not.toContain("退款成功");
      expect(bank.home(payer)?.person.balance).toBe(100_000);
      expect(await queryTopupOrder(order, options)).toMatchObject({
        kind: "unpaid",
      });
    });
  });

  it("signs in with a code once, and keeps its forms to its own pages", async () => {
    await withBank(async (bank, bindings) => {
      const code = bank.signIn("3", "someone");
      const token = bank.redeem(code);
      expect(token).toBeTruthy();
      expect(bank.redeem(code)).toBeNull();
      expect(
        bank.act(token ?? "", "balance", { amount: "10000000000000" }),
      ).toBe(null);
      expect(bank.home(token ?? "")?.person.balance).toBe(MAX_BALANCE);
      expect(
        bank.act(token ?? "", "balance", { amount: "100000000000000" }),
      ).not.toBeNull();

      const post = (origin: string) =>
        bindings.CREDIT?.fetch(`${ORIGIN}/act/balance`, {
          method: "POST",
          headers: {
            Origin: origin,
            Cookie: `__Host-credit=${token}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: "amount=1",
          redirect: "manual",
        });
      expect((await post("https://kddb.hb-dev.abnt.it"))?.status).toBe(403);
      expect((await post(ORIGIN))?.status).toBe(303);
      expect(bank.home(token ?? "")?.person.balance).toBe(100);
      const forged = await bindings.CREDIT?.fetch(
        `${ORIGIN}/callback?code=${bank.signIn("3", "someone")}&state=x`,
      );
      expect(forged?.status).toBe(400);
    });
  });
});
