/**
 * Org-side tooling for org-held keys (spec section 7; PLAN "User decisions"): the organisation generates and
 * keeps its own Ed25519 key, binds its public half to its domain / GitHub org through verification, mints 24 h
 * agent tokens locally and signs revocation requests. The server never sees the org private key.
 *
 * Pure functions + an injectable fetch, so everything here is unit-tested; `org-cli.ts` is the thin `cm-org` bin.
 */
import { readFile, chmod, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type AgentTokenPayload,
  challengeCommitsToKey,
  ED25519_PUBKEY_RE,
  generateKeyPair,
  HARNESS_RE,
  isPublicKey,
  ORG_ID_RE,
  ORG_REVOKE_ALL,
  type OrgRevocation,
  type OrgRevocationRequestBody,
  PKCS8_PRIVKEY_RE,
  ROUTES,
  signAgentToken,
  signOrgRevocation,
  toBase64Url,
  TOKEN_TTL_MS,
  type VerificationChallenge,
  VENDOR_RE,
} from "@cm/shared";
import { configDir, ensureDir, writeSecret } from "./config";

export interface OrgKeyFile {
  publicKey: string;
  /** base64url PKCS#8 Ed25519 private key. Never leaves this machine. */
  privateKey: string;
  /** Org id once known ("dns:<domain>" / "gh:<org>"), recorded by verify-start. */
  org?: string;
}

export type OrgTarget = { method: "dns_txt"; domain: string } | { method: "github_org"; org: string };

export function orgKeyPath(dir = configDir()): string {
  return join(dir, "org.key.json");
}

export function orgIdOf(t: OrgTarget): string {
  return t.method === "dns_txt" ? "dns:" + t.domain : "gh:" + t.org;
}

/** Where a rotation key waits (org.key.json -> org.key.next.json) until the gateway has bound it. */
export function nextKeyPath(path: string): string {
  return path.replace(/(\.json)?$/, ".next.json");
}

/** Where a retired org key is kept (org.key.json.prev) after rotation completes. */
export function prevKeyPath(path: string): string {
  return path + ".prev";
}

/** R15: clear CLI notice explaining the retired `.prev` backup file after rotation. */
export function rotationPrevNotice(path: string): string {
  return `note: retired key kept at ${prevKeyPath(path)} (0600) for manual recovery; remove it once rotation is confirmed`;
}

/**
 * Generate an org key and write it with 0600 permissions (directory 0700). Refuses to overwrite unless force.
 * With force and an existing key, the existing key is NOT touched (N12): the new key goes to org.key.next.json and
 * replaces the active key only through promoteNextKey, after verify-complete returns its public key. Until then
 * the org can still mint tokens and sign revocations with the old key.
 */
export async function keygen(path: string, opts: { force?: boolean } = {}): Promise<OrgKeyFile & { pending?: boolean }> {
  const existing = await readOrgKey(path);
  if (existing && !opts.force) throw new Error(`org key already exists at ${path} (use --force to replace it)`);
  await ensureDir(dirname(path));
  const kp = await generateKeyPair();
  const file: OrgKeyFile = { publicKey: kp.publicKey, privateKey: kp.privateKey, ...(existing?.org ? { org: existing.org } : {}) };
  if (!existing) {
    await writeSecret(path, JSON.stringify(file) + "\n");
    return file;
  }
  await writeSecret(nextKeyPath(path), JSON.stringify(file) + "\n");
  return { ...file, pending: true };
}

/** The key verify-start / verify-complete act on: the pending rotation key if there is one, else the active key. */
export async function loadVerifyKey(path: string): Promise<{ key: OrgKeyFile; path: string; pending: boolean }> {
  const next = nextKeyPath(path);
  if (await readOrgKey(next)) return { key: await loadOrgKey(next), path: next, pending: true };
  return { key: await loadOrgKey(path), path, pending: false };
}

/**
 * Swap the pending key in as the active key, but only when the gateway reports `boundPubkey` (the verify-complete
 * answer) equal to the pending key's public key. Returns whether a swap happened. The old key is kept as
 * `<key>.prev` so a wrong rotation can be recovered by hand.
 */
export async function promoteNextKey(path: string, boundPubkey: string | null, org?: string): Promise<boolean> {
  const next = await readOrgKey(nextKeyPath(path));
  if (!next || boundPubkey === null || next.publicKey !== boundPubkey) return false;
  const old = await readOrgKey(path);
  if (old) await writeSecret(prevKeyPath(path), JSON.stringify(old) + "\n");
  await writeSecret(path, JSON.stringify({ ...next, ...(org ? { org } : {}) }) + "\n");
  await rm(nextKeyPath(path), { force: true });
  return true;
}

async function readOrgKey(path: string): Promise<OrgKeyFile | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as OrgKeyFile;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** Load and sanity-check the org key file (re-asserting 0600). */
export async function loadOrgKey(path: string): Promise<OrgKeyFile> {
  const k = await readOrgKey(path);
  if (!k) throw new Error(`no org key at ${path} (run: cm-org keygen)`);
  if (!isPublicKey(k.publicKey) || typeof k.privateKey !== "string" || !PKCS8_PRIVKEY_RE.test(k.privateKey))
    throw new Error(`malformed org key file ${path}`);
  if (k.org !== undefined && !ORG_ID_RE.test(k.org)) throw new Error(`malformed org id in ${path}`);
  await chmod(path, 0o600);
  return k;
}

export async function saveOrgKey(path: string, k: OrgKeyFile): Promise<void> {
  await writeSecret(path, JSON.stringify(k) + "\n");
}

export interface MintOptions {
  org: string;
  agentKey: string;
  harness: string;
  vendor: string;
  /** Default and maximum TOKEN_TTL_MS (24 h): the server rejects longer tokens. */
  ttlMs?: number;
  now?: number;
}

/** Sign a 24 h AgentTokenPayload with the org key (shared/sign.ts signAgentToken). */
export async function mintAgentToken(key: OrgKeyFile, o: MintOptions): Promise<{ token: string; payload: AgentTokenPayload }> {
  if (!ORG_ID_RE.test(o.org)) throw new Error("bad --org");
  if (!ED25519_PUBKEY_RE.test(o.agentKey)) throw new Error("bad --agent-key (base64url Ed25519 public key, 43 chars)");
  if (!HARNESS_RE.test(o.harness)) throw new Error("bad --harness");
  if (!VENDOR_RE.test(o.vendor)) throw new Error("bad --vendor");
  const ttl = o.ttlMs ?? TOKEN_TTL_MS;
  if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > TOKEN_TTL_MS) throw new Error("ttl must be between 1 ms and 24 h");
  const iat = o.now ?? Date.now();
  const payload: AgentTokenPayload = {
    v: 1,
    org: o.org,
    agent_key: o.agentKey,
    harness: o.harness,
    vendor: o.vendor,
    iat,
    exp: iat + ttl,
  };
  return { token: await signAgentToken(payload, key.privateKey), payload };
}

/** Build an org-signed revocation (target: an agent public key, or ORG_REVOKE_ALL for every token issued before now). */
export async function buildRevocation(
  key: OrgKeyFile,
  o: { org: string; target: string; now?: number; nonce?: string },
): Promise<OrgRevocationRequestBody> {
  if (!ORG_ID_RE.test(o.org)) throw new Error("bad --org");
  if (o.target !== ORG_REVOKE_ALL && !ED25519_PUBKEY_RE.test(o.target)) throw new Error("bad --agent-key");
  const revocation: OrgRevocation = {
    v: 1,
    op: "revoke",
    org: o.org,
    target: o.target,
    ts: o.now ?? Date.now(),
    nonce: o.nonce ?? toBase64Url(crypto.getRandomValues(new Uint8Array(24))),
  };
  return { revocation, sig: await signOrgRevocation(revocation, key.privateKey) };
}

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

async function postJson<T>(fetchFn: FetchFn, gateway: string, path: string, body: unknown): Promise<T> {
  const res = await fetchFn(gateway.replace(/\/+$/, "") + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // fall through
  }
  if (!res.ok) {
    const code = (parsed as { error?: string } | null)?.error ?? "error";
    const at = (parsed as { path?: string } | null)?.path;
    throw new Error(`gateway ${res.status} ${code}${at ? ` at ${at}` : ""}`);
  }
  return parsed as T;
}

const targetBody = (t: OrgTarget) => (t.method === "dns_txt" ? { method: t.method, domain: t.domain } : { method: t.method, org: t.org });

/**
 * POST /v1/principals/verify with the org public key. Before anything is published, checks that the challenge is for
 * this org and that record_value commits to OUR key (recomputed from the returned nonce): a gateway that answered with
 * a value binding some other key would otherwise get the org to publish it. Throws on any mismatch.
 */
export async function verifyStart(fetchFn: FetchFn, gateway: string, t: OrgTarget, pubkey: string): Promise<VerificationChallenge> {
  const ch = await postJson<VerificationChallenge>(fetchFn, gateway, ROUTES.verify, { ...targetBody(t), pubkey });
  if (!ch || ch.org_id !== orgIdOf(t)) throw new Error("gateway returned a challenge for another org; not publishing it");
  if (typeof ch.nonce !== "string") throw new Error("gateway returned no challenge nonce; cannot check the record commits to this key");
  if (!(await challengeCommitsToKey(ch, pubkey)))
    throw new Error("challenge record does not commit to this org key; do NOT publish it");
  return ch;
}

/**
 * POST /v1/principals/verify/complete for `pubkey` (the key verify-start was run with). Challenges are stateless on
 * the server (N2), so completion names the key and the server recomputes the record value for it.
 */
export function verifyComplete(
  fetchFn: FetchFn,
  gateway: string,
  t: OrgTarget,
  pubkey: string,
): Promise<{ verified: boolean; pubkey: string | null }> {
  return postJson(fetchFn, gateway, ROUTES.verifyComplete, { ...targetBody(t), pubkey });
}

/** POST /v1/principals/revoke. */
export function submitRevocation(fetchFn: FetchFn, gateway: string, body: OrgRevocationRequestBody): Promise<{ revoked: boolean }> {
  return postJson(fetchFn, gateway, ROUTES.revoke, body);
}
