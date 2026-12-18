// Which Credit this deployment pays through: the real one in production, or
// hb-dev's mock (apps/credit), which is only ever reached over its service
// binding.
import type { ApiBindings } from "../env";
import { CREDIT_ORIGIN, type RealProtocolOptions } from "./real-protocol";

type CreditEnv = Pick<
  ApiBindings,
  "APP_ENV" | "LDC_NETWORK_MODE" | "CREDIT" | "MOCK_CREDIT_ORIGIN"
>;

/** The mock, when this deployment is set up for it; never in production. */
export function mockCredit(env: CreditEnv) {
  return env.APP_ENV === "staging" && env.CREDIT && env.MOCK_CREDIT_ORIGIN
    ? { service: env.CREDIT, origin: env.MOCK_CREDIT_ORIGIN }
    : null;
}

/** Whether 真实 payments may run here at all: production, or the mock. */
export function hasCredit(env: CreditEnv) {
  return env.APP_ENV === "production" || mockCredit(env) !== null;
}

export function creditOrigin(env: CreditEnv) {
  return mockCredit(env)?.origin ?? CREDIT_ORIGIN;
}

export function creditProtocol(env: CreditEnv): RealProtocolOptions {
  const mock = mockCredit(env);
  if (mock)
    return {
      baseUrl: mock.origin,
      fetch: (input, init) => mock.service.fetch(input, init),
    };
  // A test site set up for the mock by halves must not reach the real one.
  if (env.CREDIT || env.MOCK_CREDIT_ORIGIN)
    throw new Error("The mock Credit is not set up");
  return { fetch: (input, init) => fetch(input, init) };
}
