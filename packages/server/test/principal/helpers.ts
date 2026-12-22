import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type AgentTokenPayload, generateKeyPair, principalName, signAgentToken, TOKEN_TTL_MS } from "@cm/shared";
import type { PrincipalDO } from "../../src/principal/PrincipalDO";
import type { Fetcher } from "../../src/principal/verification";

let n = 0;
/** Unique op id per call. */
export function op(): string {
  return "op_test" + String(++n).padStart(12, "0") + Math.random().toString(36).slice(2, 8);
}

let orgN = 0;
/** Fresh org id so tests never share DO state. */
export function freshOrg(kind: "dns" | "gh" = "dns"): string {
  const s = `t${Date.now().toString(36)}${++orgN}`;
  return kind === "dns" ? `dns:${s}.example.com` : `gh:${s}`;
}

export function stubFor(org: string): DurableObjectStub<PrincipalDO> {
  return env.PRINCIPAL.get(env.PRINCIPAL.idFromName(principalName(org)));
}

export function inDO<R>(org: string, fn: (i: PrincipalDO) => R | Promise<R>): Promise<R> {
  return runInDurableObject(stubFor(org), (instance: PrincipalDO) => fn(instance));
}

/** Fake DoH resolver answering every TXT query with `values` at `name`. */
export function fakeDoh(name: string, values: string[]): Fetcher & { calls: string[] } {
  const calls: string[] = [];
  const f = (async (input: string) => {
    calls.push(input);
    const u = new URL(input);
    const answer = u.searchParams.get("name") === name ? values.map((v) => ({ name, type: 16, TTL: 60, data: `"${v}"` })) : [];
    return new Response(JSON.stringify({ Status: 0, Answer: answer }), { headers: { "content-type": "application/dns-json" } });
  }) as Fetcher & { calls: string[] };
  f.calls = calls;
  return f;
}

export interface OrgKey {
  publicKey: string;
  privateKey: string;
}

/**
 * Org-held keys: generate the org's own keypair (as `cm-org keygen` does), start verification with its public
 * key, publish the challenge through a fake DoH / GitHub API, complete. Returns the org keypair.
 */
export async function verifyOrg(org: string, key?: OrgKey): Promise<OrgKey> {
  const kp = key ?? (await generateKeyPair());
  await inDO(org, async (i) => {
    const ch = await i.startVerification(org.startsWith("dns:") ? "dns_txt" : "github_org", kp.publicKey, op());
    if (org.startsWith("dns:")) i.verifier.fetcher = fakeDoh(ch.record_name!, [ch.record_value]);
    else
      i.verifier.fetcher = async () =>
        Response.json({ login: org.slice(3), type: "Organization", description: "hi " + ch.record_value, blog: "" });
    const r = await i.completeVerification(kp.publicKey, op());
    if (!r.verified || r.pubkey !== kp.publicKey) throw new Error("verification failed in helper");
  });
  return kp;
}

/** Mint an agent token locally with the org key (what `cm-org mint` does). */
export function mintToken(
  org: string,
  orgKey: OrgKey,
  agentKey: string,
  opts: { harness?: string; vendor?: string; iat?: number; ttl?: number } = {},
): Promise<string> {
  const iat = opts.iat ?? Date.now();
  const payload: AgentTokenPayload = {
    v: 1,
    org,
    agent_key: agentKey,
    harness: opts.harness ?? "claude-code",
    vendor: opts.vendor ?? "anthropic",
    iat,
    exp: iat + (opts.ttl ?? TOKEN_TTL_MS),
  };
  return signAgentToken(payload, orgKey.privateKey);
}
