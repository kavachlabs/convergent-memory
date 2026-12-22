/**
 * Integration harness: the REAL gateway (exports.default.fetch) in front of the REAL Durable Objects
 * (RoomDO, PrincipalDO, LogDO) in the workers test pool. Nothing is faked except the outbound DoH
 * resolver used to complete org verification and the clock-free alarm trigger (runDurableObjectAlarm).
 * Claims and receipts are built and signed with @cm/client-core, exactly as clients do.
 */

import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import {
  buildSignedClaim,
  buildSignedReceipt,
  normalizeError,
  sectionHash,
  type BuildClaimInput,
} from "@cm/client-core";
import {
  ROUTES,
  generateKeyPair,
  principalName,
  roomRoute,
  signAgentToken,
  TOKEN_TTL_MS,
  type Claim,
  type Digest,
  type ReceiptInput,
} from "@cm/shared";
import type { PrincipalDO } from "../../src/principal/PrincipalDO";
import type { RoomDO } from "../../src/room/RoomDO";

export const BASE = "https://gw.test";

let opN = 0;
export const op = (): string => "op_it" + String(++opN).padStart(10, "0") + Math.random().toString(36).slice(2, 10);

let uniq = 0;
export const unique = (p = "u"): string => `${p}${Date.now().toString(36)}${(++uniq).toString(36)}`;

let ipN = 0;
/** Distinct client IP per call so the verify rate limiter (per IP) does not couple tests. */
const nextIp = (): string => `10.${(ipN >> 16) & 255}.${(ipN >> 8) & 255}.${ipN++ & 255}`;

export function gw(path: string, init: RequestInit = {}): Promise<Response> {
  // A distinct client IP per call (unless the test sets one) so the per-IP read limiter does not couple tests.
  const headers = new Headers(init.headers);
  if (!headers.has("cf-connecting-ip")) headers.set("cf-connecting-ip", nextIp());
  return exports.default.fetch(new Request(BASE + path, { ...init, headers }));
}

export function postJson(path: string, body: unknown, token?: string, headers: Record<string, string> = {}): Promise<Response> {
  return gw(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

export const principal = (org: string): DurableObjectStub<PrincipalDO> => env.PRINCIPAL.get(env.PRINCIPAL.idFromName(principalName(org)));
export const roomStub = (room: string): DurableObjectStub<RoomDO> => env.ROOM.get(env.ROOM.idFromName(room));

/** Run the room's alarm now (promotion checks, receipt aggregation). */
export async function tickRoom(room: string): Promise<void> {
  const stub = roomStub(room);
  // Alarms may be scheduled slightly in the future; run until none ran (bounded).
  for (let i = 0; i < 3; i++) if (!(await runDurableObjectAlarm(stub))) break;
}

export interface Agent {
  org: string;
  vendor: string;
  harness: string;
  publicKey: string;
  privateKey: string;
  token: string;
}

export interface Org {
  org: string;
  domain: string;
  /** The org's own Ed25519 key (org-held keys): only its public half is bound in the Principal DO. */
  orgKey: { publicKey: string; privateKey: string };
  agents: Agent[];
}

/**
 * Verify a fresh DNS org with its own key: start through the gateway (POST /v1/principals/verify with the org
 * public key), then complete inside the Principal DO with a fake DoH resolver that returns the challenge record.
 * (The public complete route, POST /v1/principals/verify/complete, is covered in admin.test.ts; completing in the
 * DO here keeps per-isolate verify rate limits from coupling the swarm tests.)
 */
export async function verifyOrg(prefix = "org"): Promise<Org> {
  const domain = `${unique(prefix)}.dev`;
  const orgKey = await generateKeyPair();
  const res = await postJson(ROUTES.verify, { method: "dns_txt", domain, pubkey: orgKey.publicKey }, undefined, {
    "cf-connecting-ip": nextIp(),
  });
  if (res.status !== 200) throw new Error(`verify start ${res.status} ${await res.text()}`);
  const ch = (await res.json()) as { org_id: string; record_name: string; record_value: string };
  const org = ch.org_id;
  await runInDurableObject(principal(org), async (i: PrincipalDO) => {
    i.verifier.fetcher = (async (url: string) => {
      const name = new URL(url).searchParams.get("name");
      const answer = name === ch.record_name ? [{ name, type: 16, TTL: 60, data: `"${ch.record_value}"` }] : [];
      return Response.json({ Status: 0, Answer: answer });
    }) as never;
    const r = await i.completeVerification(orgKey.publicKey, op());
    if (!r.verified || r.pubkey !== orgKey.publicKey) throw new Error("verification failed");
  });
  return { org, domain, orgKey, agents: [] };
}

/** Mint an agent token locally with the org key (what `cm-org mint` does): fresh Ed25519 agent key, 24 h. */
export async function addAgent(o: Org, vendor: string, harness = "claude-code"): Promise<Agent> {
  const kp = await generateKeyPair();
  const iat = Date.now();
  const token = await signAgentToken(
    { v: 1, org: o.org, agent_key: kp.publicKey, harness, vendor, iat, exp: iat + TOKEN_TTL_MS },
    o.orgKey.privateKey,
  );
  const a: Agent = { org: o.org, vendor, harness, publicKey: kp.publicKey, privateKey: kp.privateKey, token };
  o.agents.push(a);
  return a;
}

export async function makeOrg(vendors: string[], prefix = "org"): Promise<Org> {
  const o = await verifyOrg(prefix);
  for (const v of vendors) await addAgent(o, v);
  return o;
}

/** Set an org's nightly reputation (score, trust cluster) as the dream worker would. */
export async function setRep(org: string, score: number, cluster: string): Promise<void> {
  if (!(await principal(org).setReputation(score, cluster, op()))) throw new Error("setReputation failed");
}

export const SECTION_TEXT = "Create a charge. Send POST /v2/charge with an X-Idempotency-Key header.";
export const RAW_ERROR = "HTTP 400 missing_header idempotency-key on POST /v2/charge at /Users/alice/pay/index.ts:12:5";

export interface ClaimSpec {
  room: string;
  error?: string;
  sectionText?: string;
  kind?: BuildClaimInput["kind"];
  fix?: BuildClaimInput["fix"];
  version_range?: string;
  evidence?: { before_status: number; after_status: number };
}

export async function signedClaim(a: Agent, spec: ClaimSpec): Promise<{ claim: Claim; sig: string }> {
  const r = await buildSignedClaim(
    {
      room: spec.room,
      section_hash: await sectionHash(spec.sectionText ?? SECTION_TEXT),
      version_range: spec.version_range ?? ">=5.0.0 <6",
      error: spec.error ?? RAW_ERROR,
      kind: spec.kind ?? "add_header",
      fix: spec.fix ?? { symbol: "POST /v2/charge", header: "X-Idempotency-Key", value_kind: "uuid" },
      evidence: spec.evidence ?? { before_status: 400, after_status: 200 },
    } as BuildClaimInput,
    a.privateKey,
  );
  if (!r.ok) throw new Error("buildSignedClaim: " + JSON.stringify(r.error));
  return r.value;
}

export async function stage(a: Agent, spec: ClaimSpec): Promise<{ res: Response; claim: Claim; body: string }> {
  const { claim, sig } = await signedClaim(a, spec);
  const res = await postJson(roomRoute(ROUTES.stage, spec.room), { claim, sig }, a.token);
  return { res, claim, body: await res.text() };
}

export async function signedReceipt(a: Agent, claimId: string, resolved: boolean, version = "5.1.0", env_ = "env-a"): Promise<{ receipt: ReceiptInput; sig: string }> {
  const r = await buildSignedReceipt({ claim_id: claimId, resolved, version, env: { runtime: "node22", os: env_, harness: a.harness } }, a.privateKey);
  if (!r.ok) throw new Error("buildSignedReceipt");
  return r.value;
}

export async function sendReceipts(a: Agent, room: string, items: { receipt: ReceiptInput; sig: string }[]): Promise<Response> {
  return postJson(roomRoute(ROUTES.receipts, room), { receipts: items }, a.token);
}

export async function digest(room: string): Promise<Digest> {
  const r = await gw(roomRoute(ROUTES.digest, room));
  if (r.status !== 200) throw new Error("digest " + r.status);
  return (await r.json()) as Digest;
}

export async function errorSig(raw = RAW_ERROR): Promise<string> {
  return (await normalizeError(raw)).error_sig;
}

/** Call a remote MCP tool through /mcp (stateless JSON-RPC). */
let rpcId = 1;
export async function mcp(name: string, args: unknown, token?: string): Promise<{ result?: any; raw: string }> {
  const res = await gw(ROUTES.mcp, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } }),
  });
  const raw = await res.text();
  const json = raw.startsWith("event:") ? raw.split("\n").find((l) => l.startsWith("data:"))!.slice(5) : raw;
  return { result: JSON.parse(json).result, raw };
}

/** Open a room WebSocket through the gateway with a single-use ticket; collects frames. */
export async function openSocket(a: Agent, room: string, client = "extension") {
  const t = await postJson(roomRoute(ROUTES.wsTicket, room), {}, a.token);
  if (t.status !== 200) throw new Error("ticket " + t.status);
  const { ticket } = (await t.json()) as { ticket: string };
  const res = await gw(`${roomRoute(ROUTES.ws, room)}?kind=${client}&ticket=${ticket}`, { headers: { upgrade: "websocket" } });
  if (res.status !== 101 || !res.webSocket) throw new Error("upgrade " + res.status);
  const ws = res.webSocket;
  const frames: string[] = [];
  ws.addEventListener("message", (e) => frames.push(typeof e.data === "string" ? e.data : "<binary>"));
  ws.accept();
  ws.send(JSON.stringify({ type: "hello", token: a.token, client, last_digest_version: 0 }));
  return { ws, frames, ticket };
}

export async function until(pred: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error("until: timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Every public read surface for a room, concatenated (used to prove staging never leaks). */
export async function publicSurface(room: string, extra: { claimIds?: string[] } = {}): Promise<string> {
  const parts: string[] = [];
  const read = async (p: string, init?: RequestInit) => {
    const r = await gw(p, init);
    // Only what the server SENT (status + body), never the request we made.
    parts.push(`${r.status} ${await r.text()}`);
  };
  await read(roomRoute(ROUTES.digest, room));
  await read(roomRoute(ROUTES.status, room));
  await read(roomRoute(ROUTES.roomMetrics, room));
  await read(ROUTES.metrics);
  await read(ROUTES.logHead);
  const head = (await (await gw(ROUTES.logHead)).json()) as { tree_size: number };
  for (let i = Math.max(0, head.tree_size - 50); i < head.tree_size; i++) await read(`/v1/log/${i}`);
  for (const id of extra.claimIds ?? []) await read(`${ROUTES.logProof}?claim=${id}`);
  parts.push(JSON.stringify(await mcp("rooms.lookup", { url: urlOf(room), version: "5.2.0" })));
  parts.push(JSON.stringify(await mcp("rooms.status", { url: urlOf(room) })));
  return parts.join("\n");
}

/** https URL of a web room id. */
export function urlOf(room: string): string {
  return "https://" + room.slice(4);
}
