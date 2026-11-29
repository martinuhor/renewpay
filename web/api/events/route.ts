import { getAddress, isAddress, isHex, type Hex } from "viem";
import { merchantSignedFeed } from "../../src/lib/feedAuth";
import { takeScanSlot } from "../../src/lib/feedLimit";
import { recentMerchantActivity } from "../../src/lib/recentFeed";
import { signWebhookBody, webhookBodiesFor } from "../../src/lib/signedEvents";
import { webhookSignaturesMatch } from "../../src/lib/webhook";
import { webhookSecret } from "../../src/server/secret";

const MAX_BODY = 16_384;
const CACHE_MS = 60_000;
const MAX_CACHE = 16;
const MAX_SCANS = 2;

type Signed = { body: string; signature: string; valid: boolean };
const cache = new Map<string, { at: number; events: Signed[] }>();
const inflight = new Map<string, Promise<Signed[]>>();
const emptyUntil = new Map<string, number>();
let scans = 0;
let scanStamps: number[] = [];

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

function configuredSecret(): string | Response {
  try {
    return webhookSecret();
  } catch {
    return json({ error: "The signed feed is not configured." }, 503);
  }
}

function requestOrigin(request: Request): string {
  try {
    return new URL(request.url).origin;
  } catch {
    return "";
  }
}

function planIdsFrom(url: URL): Hex[] {
  const ids: Hex[] = [];
  for (const value of url.searchParams.getAll("plan")) {
    if (!isHex(value) || value.length !== 66) continue;
    const id = value.toLowerCase() as Hex;
    if (!ids.includes(id)) ids.push(id);
    if (ids.length >= 4) break;
  }
  return ids;
}

async function authorized(request: Request, merchant: `0x${string}`): Promise<Response | null> {
  const header = request.headers.get("x-renewpay-feed") ?? "";
  if (!(await merchantSignedFeed(merchant, header, requestOrigin(request)))) {
    return json({ error: "The merchant wallet has to sign this feed request." }, 401);
  }
  return null;
}

async function signedEvents(merchant: `0x${string}`, secret: string, planIds: readonly Hex[]): Promise<Signed[]> {
  const key = `${merchant}:${planIds.join(",")}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.events;
  const quiet = emptyUntil.get(key) ?? 0;
  if (quiet > Date.now()) return [];
  const pending = inflight.get(key);
  if (pending) return pending;
  if (scans >= MAX_SCANS) throw new Error("busy");
  const slot = takeScanSlot(scanStamps, Date.now());
  if (!slot.ok) throw new Error("busy");
  scanStamps = slot.stamps;
  scans += 1;
  const job = (async () => {
    const { subscriptions, renewals } = await recentMerchantActivity(merchant, planIds);
    const events = await Promise.all(
      webhookBodiesFor({ merchant, subscriptions, renewals, reasons: {} }).map((event) => signWebhookBody(secret, event)),
    );
    if (events.length === 0) emptyUntil.set(key, Date.now() + CACHE_MS);
    cache.set(key, { at: Date.now(), events });
    while (cache.size > MAX_CACHE) {
      const oldest = cache.keys().next().value;
      if (!oldest) break;
      cache.delete(oldest);
    }
    return events;
  })().finally(() => {
    scans -= 1;
    inflight.delete(key);
  });
  inflight.set(key, job);
  return job;
}

export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const merchantRaw = url.searchParams.get("merchant") ?? "";
  if (!isAddress(merchantRaw)) return json({ error: "Pass the merchant address." }, 400);
  const merchant = getAddress(merchantRaw);
  const secret = configuredSecret();
  if (secret instanceof Response) return secret;
  const denied = await authorized(request, merchant);
  if (denied) return denied;
  try {
    return json({ events: await signedEvents(merchant, secret, planIdsFrom(url)) });
  } catch (cause) {
    if (cause instanceof Error && cause.message === "busy") {
      return json({ error: "The feed is busy. Try again in a minute." }, 429);
    }
    return json({ error: "The signed feed failed." }, 500);
  }
}

async function readLimited(request: Request): Promise<string> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const step = await reader.read();
    if (step.done) break;
    size += step.value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel();
      throw new Error("too large");
    }
    chunks.push(step.value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

export async function POST(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const merchantRaw = url.searchParams.get("merchant") ?? "";
  if (!isAddress(merchantRaw)) return json({ valid: false }, 401);
  const merchant = getAddress(merchantRaw);
  const secret = configuredSecret();
  if (secret instanceof Response) return secret;
  const denied = await authorized(request, merchant);
  if (denied) return denied;
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY) {
    return new Response("The body is too large.", { status: 413 });
  }
  let raw = "";
  try {
    raw = await readLimited(request);
  } catch {
    return new Response("The body is too large.", { status: 413 });
  }
  let parsed: { body?: unknown; signature?: unknown };
  try {
    parsed = JSON.parse(raw) as { body?: unknown; signature?: unknown };
  } catch {
    return json({ valid: false }, 400);
  }
  if (typeof parsed.body !== "string" || typeof parsed.signature !== "string") return json({ valid: false }, 400);
  const valid = await webhookSignaturesMatch(secret, parsed.body, parsed.signature);
  return json({ valid });
}
