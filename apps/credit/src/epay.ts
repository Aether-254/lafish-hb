import { createHash } from "node:crypto";

/** 10 万亿 LDC in minor units (fen/cents): stays exact as JS safe integer. */
export const MAX_BALANCE = 1_000_000_000_000_000;

/** "12.3" (or 12.3) as 1230; null unless > 0 with at most two decimals. */
export function minorOf(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const match = /^(\d{1,14})(?:\.(\d{1,2}))?$/.exec(String(value).trim());
  if (!match) return null;
  const minor =
    Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return minor > 0 && Number.isSafeInteger(minor) ? minor : null;
}

/** Like minorOf, but allows 0. */
export function minorOfNonNegative(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const match = /^(\d{1,14})(?:\.(\d{1,2}))?$/.exec(String(value).trim());
  if (!match) return null;
  const minor =
    Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return minor >= 0 && Number.isSafeInteger(minor) && minor <= MAX_BALANCE
    ? minor
    : null;
}

export function money(minor: number): string {
  const sign = minor < 0 ? "-" : "";
  const abs = Math.abs(Math.trunc(minor));
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

export function hex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function hashPayKey(userId: string, payKey: string): string {
  return sha256(`ldc-pay-key:${userId}:${payKey}`);
}

/** 易支付's MD5: the fields that are not empty, by name, then the secret. */
export function signature(params: Record<string, string>, secret: string): string {
  const text = Object.keys(params)
    .filter((key) => key !== "sign" && key !== "sign_type" && params[key])
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join("&");
  return createHash("md5").update(`${text}${secret}`).digest("hex");
}

/** "2026-12-18 20:00:00", in Beijing time. */
export function timeText(at: number): string {
  return new Date(at + 8 * 3_600_000)
    .toISOString()
    .slice(0, 19)
    .replace("T", " ");
}

export function isoTime(at: number | null | undefined): string {
  return new Date(at || Date.now()).toISOString();
}

/** YYYY-MM-DD in Beijing time. */
export function beijingDate(at: number = Date.now()): string {
  return new Date(at + 8 * 3_600_000).toISOString().slice(0, 10);
}

/** Start of today (00:00:00 Beijing time) in epoch ms. */
export function beijingDayStartMs(at: number = Date.now()): number {
  const day = beijingDate(at);
  return Date.parse(`${day}T00:00:00+08:00`);
}

export function validUrl(value: string, maxLen = 100): boolean {
  if (!value || value.length > maxLen) return false;
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}
