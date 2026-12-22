#!/usr/bin/env -S npx tsx
/**
 * cm-org: org-held key tooling. The org key file never leaves this machine; the gateway only ever receives the
 * public key (verify-start) and org-signed requests (revoke). Tokens are minted offline.
 */
import { ORG_REVOKE_ALL } from "@cm/shared";
import { loadConfig } from "./config";
import {
  buildRevocation,
  keygen,
  loadVerifyKey,
  nextKeyPath,
  promoteNextKey,
  loadOrgKey,
  mintAgentToken,
  orgIdOf,
  orgKeyPath,
  type OrgTarget,
  rotationPrevNotice,
  saveOrgKey,
  submitRevocation,
  verifyComplete,
  verifyStart,
} from "./org";

const USAGE = `cm-org keygen [--key FILE] [--force]
    create the org Ed25519 key (0600); prints the public key
cm-org verify-start (--dns DOMAIN | --github ORG) [--gateway URL] [--key FILE]
    register the org public key; checks the challenge commits to this key (nonce), then prints the record to publish
cm-org verify-complete (--dns DOMAIN | --github ORG) [--gateway URL] [--key FILE]
    ask the gateway to check the published record and bind the key (also used for key rotation)
cm-org mint --agent-key KEY --harness H --vendor V [--org ORG] [--ttl-hours N<=24] [--key FILE]
    print a 24 h agent token signed with the org key (offline); give it to the agent: rooms-mcp set-token <token>
    (--harness extension for the browser extension; any other harness counts as an agent)
cm-org revoke (--agent-key KEY | --all) [--org ORG] [--gateway URL] [--key FILE] [--dry-run]
    sign a revocation with the org key and send it (--all: every token issued before now)`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}
const has = (args: string[], name: string) => args.includes(name);

function target(args: string[]): OrgTarget {
  const dns = flag(args, "--dns");
  const gh = flag(args, "--github");
  if ((dns ? 1 : 0) + (gh ? 1 : 0) !== 1) throw new Error("give exactly one of --dns DOMAIN or --github ORG");
  return dns ? { method: "dns_txt", domain: dns.toLowerCase() } : { method: "github_org", org: gh!.toLowerCase() };
}

async function gatewayUrl(args: string[]): Promise<string> {
  return flag(args, "--gateway") ?? (await loadConfig()).gateway_url;
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "--help" || cmd === "-h" || cmd === "help" || rest.includes("--help") || rest.includes("-h")) {
    console.log(USAGE);
    return;
  }
  const keyPath = flag(rest, "--key") ?? orgKeyPath();
  switch (cmd) {
    case "keygen": {
      const k = await keygen(keyPath, { force: has(rest, "--force") });
      console.log(`org public key: ${k.publicKey}`);
      if (k.pending) {
        console.log(`key file:       ${nextKeyPath(keyPath)} (pending rotation; ${keyPath} is still your active key)`);
        console.log("next: cm-org verify-start, publish the record, then cm-org verify-complete; the new key is swapped in only then");
        return;
      }
      console.log(`key file:       ${keyPath} (0600; keep it secret, back it up)`);
      return;
    }
    case "verify-start": {
      const { key, path: keyFile } = await loadVerifyKey(keyPath);
      const t = target(rest);
      const ch = await verifyStart(fetch, await gatewayUrl(rest), t, key.publicKey);
      await saveOrgKey(keyFile, { ...key, org: ch.org_id });
      if (ch.method === "dns_txt") console.log(`publish a DNS TXT record:\n  name:  ${ch.record_name}\n  value: ${ch.record_value}`);
      else console.log(`put this in the GitHub org's public description or blog:\n  ${ch.record_value}`);
      console.log(`expires: ${new Date(ch.expires_at).toISOString()}\nthen run: cm-org verify-complete ${t.method === "dns_txt" ? "--dns " + t.domain : "--github " + t.org}`);
      return;
    }
    case "verify-complete": {
      const { key, path: keyFile, pending } = await loadVerifyKey(keyPath);
      const t = target(rest);
      const r = await verifyComplete(fetch, await gatewayUrl(rest), t, key.publicKey);
      if (r.verified && r.pubkey === key.publicKey) {
        let promoted = false;
        if (pending) promoted = await promoteNextKey(keyPath, r.pubkey, orgIdOf(t));
        else await saveOrgKey(keyFile, { ...key, org: orgIdOf(t) });
        console.log(`verified: ${orgIdOf(t)} is bound to ${key.publicKey}`);
        if (promoted) console.log(rotationPrevNotice(keyPath));
        return;
      }
      console.error(
        r.verified
          ? `not yet: ${orgIdOf(t)} is still bound to another key (${r.pubkey}); is the record published?`
          : `not verified yet: is the record published? (DNS can take a few minutes)`,
      );
      process.exitCode = 2;
      return;
    }
    case "mint": {
      const key = await loadOrgKey(keyPath);
      const org = flag(rest, "--org") ?? key.org;
      if (!org) throw new Error("unknown org: pass --org or run verify-start first");
      const hours = flag(rest, "--ttl-hours");
      const { token, payload } = await mintAgentToken(key, {
        org,
        agentKey: flag(rest, "--agent-key") ?? "",
        harness: flag(rest, "--harness") ?? "",
        vendor: flag(rest, "--vendor") ?? "",
        ...(hours !== undefined ? { ttlMs: Math.round(Number(hours) * 3_600_000) } : {}),
      });
      console.error(`token for ${payload.agent_key} (${payload.harness}/${payload.vendor}), expires ${new Date(payload.exp).toISOString()}`);
      console.log(token);
      return;
    }
    case "revoke": {
      const key = await loadOrgKey(keyPath);
      const org = flag(rest, "--org") ?? key.org;
      if (!org) throw new Error("unknown org: pass --org or run verify-start first");
      const agent = flag(rest, "--agent-key");
      const all = has(rest, "--all");
      if ((agent ? 1 : 0) + (all ? 1 : 0) !== 1) throw new Error("give exactly one of --agent-key KEY or --all");
      const body = await buildRevocation(key, { org, target: all ? ORG_REVOKE_ALL : agent! });
      if (has(rest, "--dry-run")) {
        console.log(JSON.stringify(body));
        return;
      }
      const r = await submitRevocation(fetch, await gatewayUrl(rest), body);
      console.log(r.revoked ? "revoked" : "not revoked");
      return;
    }
    default:
      console.error(USAGE);
      process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
