import { createHash } from "node:crypto";

/** "12.3" (or 12.3) as 1230; null unless above 0 with at most two decimals. */
export function minorOf(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const match = /^(\d{1,14})(?:\.(\d{1,2}))?$/.exec(String(value).trim());
  if (!match) return null;
  const minor =
    Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return minor > 0 && Number.isSafeInteger(minor) ? minor : null;
}

export const money = (minor: number) =>
  `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, "0")}`;

/** 易支付's MD5: the fields that are not empty, by name, then the secret. */
export function signature(params: Record<string, string>, secret: string) {
  const text = Object.keys(params)
    .filter((key) => key !== "sign" && key !== "sign_type" && params[key])
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join("&");
  return createHash("md5").update(`${text}${secret}`).digest("hex");
}
