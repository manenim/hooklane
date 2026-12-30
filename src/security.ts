import {
  createHash,
  randomBytes,
  createCipheriv,
  createDecipheriv,
  createHmac,
  timingSafeEqual,
} from "node:crypto";
import { lookup } from "node:dns/promises";
import * as ip from "ipaddr.js";
import { BadRequestException } from "@nestjs/common";
export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const key = (prefix: string) =>
  prefix + "_" + randomBytes(32).toString("base64url");
export function equal(a: string, b: string) {
  return timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
}
function root() {
  const secret = process.env.ENCRYPTION_KEY;
  if (!secret || secret.length < 32)
    throw Error("ENCRYPTION_KEY must contain at least 32 characters");
  return Buffer.from(hash(secret), "hex");
}
export function seal(s: string, id: string) {
  const nonce = randomBytes(12),
    c = createCipheriv("aes-256-gcm", root(), nonce);
  c.setAAD(Buffer.from(id));
  return Buffer.concat([
    nonce,
    c.update(s),
    c.final(),
    c.getAuthTag(),
  ]).toString("base64");
}
export function unseal(s: string, id: string) {
  const raw = Buffer.from(s, "base64"),
    c = createDecipheriv("aes-256-gcm", root(), raw.subarray(0, 12));
  c.setAAD(Buffer.from(id));
  c.setAuthTag(raw.subarray(-16));
  return Buffer.concat([c.update(raw.subarray(12, -16)), c.final()]).toString();
}
export function sign(secret: string, id: string, time: string, body: string) {
  return (
    "v1=" +
    createHmac("sha256", secret)
      .update([id, time, body].join("."))
      .digest("hex")
  );
}
export function verify(
  secret: string,
  id: string,
  time: string,
  body: string,
  signature: string,
) {
  return (
    /^\d+$/.test(time) &&
    Math.abs(Date.now() / 1000 - Number(time)) <= 300 &&
    signature.split(" ").some((v) => equal(v, sign(secret, id, time, body)))
  );
}
// Self-hosted operators opt in to exact destination hosts. Public demos never call external addresses.
export function target(input: string) {
  let u: URL;
  try {
    u = new URL(input);
  } catch {
    throw new BadRequestException("Enter an HTTPS endpoint.");
  }
  const allowed = (process.env.DESTINATION_HOSTS || "")
    .split(",")
    .map((h) => h.trim().toLowerCase());
  if (
    u.protocol !== "https:" ||
    u.port ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    !allowed.includes(u.hostname) ||
    u.href.length > 500
  )
    throw new BadRequestException(
      "Use HTTPS on an approved host without credentials, query or fragment.",
    );
  return u;
}
export async function address(host: string) {
  const records = await lookup(host, { all: true, family: 4 });
  if (
    !records.length ||
    records.some((r) => ip.process(r.address).range() !== "unicast")
  )
    throw Error("Blocked destination");
  return records[0].address;
}
