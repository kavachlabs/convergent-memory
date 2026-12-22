/**
 * Fix round 1 (cross-lane): PrincipalRPC.agentStatus (L7 room side), challenge nonces, socket-room fan-out on revoke.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  generateKeyPair,
  INTERNAL_HEADERS,
  ORG_REVOKE_ALL,
  type OrgRevocation,
  orgKeyChallengeValue,
  signOrgRevocation,
  toBase64Url,
} from "@cm/shared";
import { describe, expect, it } from "vitest";
import { MAX_SOCKET_ROOMS } from "../../src/principal/PrincipalDO";
import { fakeDoh, freshOrg, inDO, mintToken, op, stubFor, verifyOrg } from "./helpers";

const nonce = () => toBase64Url(crypto.getRandomValues(new Uint8Array(16)));

describe("agentStatus", () => {
  it("is invalid for an unverified org and a malformed key; valid for an unrevoked agent of a verified org", async () => {
    const org = freshOrg();
    const agent = (await generateKeyPair()).publicKey;
    expect(await stubFor(org).agentStatus(agent, Date.now())).toEqual({ valid: false });
    await verifyOrg(org);
    expect(await stubFor(org).agentStatus(agent, Date.now())).toEqual({ valid: true });
    expect(await stubFor(org).agentStatus("nope", Date.now())).toEqual({ valid: false });
    expect(await stubFor(org).agentStatus(agent, Number.NaN)).toEqual({ valid: false });
  });

  it("is invalid once the agent key is revoked", async () => {
    const org = freshOrg();
    await verifyOrg(org);
    const agent = (await generateKeyPair()).publicKey;
    expect(await stubFor(org).revokeAgent(agent, op())).toBe(true);
    expect(await stubFor(org).agentStatus(agent, Date.now())).toEqual({ valid: false });
  });

  it("is invalid for tokens issued before the org-level cut-off", async () => {
    const org = freshOrg();
    await verifyOrg(org);
    const agent = (await generateKeyPair()).publicKey;
    const cut = Date.now();
    expect(await stubFor(org).revokeAllTokens(cut, op())).toBe(true);
    expect(await stubFor(org).agentStatus(agent, cut - 1)).toEqual({ valid: false });
    expect(await stubFor(org).agentStatus(agent, cut)).toEqual({ valid: true });
  });

  it("is invalid for tokens issued before a key rotation (signed under a key that is no longer bound)", async () => {
    const org = freshOrg();
    await verifyOrg(org);
    const agent = (await generateKeyPair()).publicKey;
    const before = Date.now() - 1;
    expect(await stubFor(org).agentStatus(agent, before)).toEqual({ valid: true });
    expect((await stubFor(org).info()).rotated_at).toBeNull();
    await verifyOrg(org); // a new key
    const rotatedAt = (await stubFor(org).info()).rotated_at;
    expect(rotatedAt).not.toBeNull();
    expect(await stubFor(org).agentStatus(agent, before)).toEqual({ valid: false });
    expect(await stubFor(org).agentStatus(agent, rotatedAt!)).toEqual({ valid: true });
  });

  it("N4: verifyAgent agrees with agentStatus: a new-key token issued before the rotation is refused", async () => {
    const org = freshOrg();
    await verifyOrg(org);
    const newKey = await generateKeyPair();
    const agent = (await generateKeyPair()).publicKey;
    const early = await mintToken(org, newKey, agent, { iat: Date.now() - 1000 });
    await verifyOrg(org, newKey);
    const rotatedAt = (await stubFor(org).info()).rotated_at!;
    expect(await stubFor(org).verifyAgent(early)).toBeNull();
    expect(await stubFor(org).agentStatus(agent, Date.now() - 1000)).toEqual({ valid: false });
    const late = await mintToken(org, newKey, agent, { iat: Math.max(Date.now(), rotatedAt) });
    expect(await stubFor(org).verifyAgent(late)).not.toBeNull();
  });

  it("re-verifying the same key does not count as a rotation", async () => {
    const org = freshOrg();
    const key = await verifyOrg(org);
    const iat = Date.now() - 1;
    await verifyOrg(org, key);
    expect((await stubFor(org).info()).rotated_at).toBeNull();
    expect(await stubFor(org).agentStatus((await generateKeyPair()).publicKey, iat)).toEqual({ valid: true });
  });
});

describe("verification challenge nonce", () => {
  it("startVerification returns the nonce, so the client can check record_value commits to its own key", async () => {
    const org = freshOrg();
    const kp = await generateKeyPair();
    const ch = await stubFor(org).startVerification("dns_txt", kp.publicKey, op());
    expect(ch.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(ch.record_value).toBe(await orgKeyChallengeValue(org, kp.publicKey, ch.nonce!));
    const other = await generateKeyPair();
    expect(ch.record_value).not.toBe(await orgKeyChallengeValue(org, other.publicKey, ch.nonce!));
    // A repeated start for the same key returns the same challenge, nonce included.
    expect(await stubFor(org).startVerification("dns_txt", kp.publicKey, op())).toEqual(ch);
    // ...and completing with it binds the key.
    await inDO(org, async (i) => {
      i.verifier.fetcher = fakeDoh(ch.record_name!, [ch.record_value]);
      expect(await i.completeVerification(kp.publicKey, op())).toEqual({ verified: true, pubkey: kp.publicKey });
    });
  });
});

describe("revocation closes the agent's open sockets in every room it is in", () => {
  const upgrade = (room: string, org: string, key: string) =>
    env.ROOM.get(env.ROOM.idFromName(room)).fetch("https://room.internal/ws", {
      headers: {
        Upgrade: "websocket",
        [INTERNAL_HEADERS.verifiedOrg]: org,
        [INTERNAL_HEADERS.verifiedHarness]: "claude-code",
        [INTERNAL_HEADERS.verifiedVendor]: "anthropic",
        [INTERNAL_HEADERS.verifiedAgentKey]: key,
        [INTERNAL_HEADERS.verifiedIat]: String(Date.now() - 1000),
        [INTERNAL_HEADERS.verifiedExp]: String(Date.now() + 3600_000),
      },
    });
  const open = async (room: string, org: string, key: string) => {
    const res = await upgrade(room, org, key);
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    let closed = false;
    ws.addEventListener("close", () => {
      closed = true;
    });
    ws.accept();
    return { ws, closed: () => closed };
  };
  const until = async (p: () => boolean) => {
    const end = Date.now() + 2000;
    while (!p()) {
      if (Date.now() > end) throw new Error("timeout");
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  it("revokeAgent / applyOrgRevocation / rotation re-check the rooms the org's sockets are in", async () => {
    const org = freshOrg();
    const orgKey = await verifyOrg(org);
    const r1 = `web:demo.rooms.local/${org.slice(4, 14)}-1`;
    const r2 = `web:demo.rooms.local/${org.slice(4, 14)}-2`;
    const k1 = (await generateKeyPair()).publicKey;
    const k2 = (await generateKeyPair()).publicKey;
    const a = await open(r1, org, k1);
    const b = await open(r2, org, k1);
    const c = await open(r2, org, k2);
    const rooms = await runInDurableObject(stubFor(org), (_i, st) =>
      st.storage.sql.exec<{ room: string }>("SELECT room FROM socket_rooms ORDER BY room").toArray().map((r) => r.room),
    );
    expect(rooms).toEqual([r1, r2]);

    expect(await stubFor(org).revokeAgent(k1, op())).toBe(true);
    await until(() => a.closed() && b.closed());
    expect(c.closed()).toBe(false);

    // Org-signed revoke-all closes the rest.
    const all: OrgRevocation = { v: 1, op: "revoke", org, target: ORG_REVOKE_ALL, ts: Date.now(), nonce: nonce() };
    expect(await stubFor(org).applyOrgRevocation(all, await signOrgRevocation(all, orgKey.privateKey))).toBe("revoked");
    await until(() => c.closed());

    // A rotation closes sockets of tokens issued before it.
    const d = await open(r1, org, (await generateKeyPair()).publicKey);
    await verifyOrg(org); // the socket's token iat (now - 1 s) predates the new key
    await until(() => d.closed());
  });

  it("remembers a bounded number of rooms", async () => {
    const org = freshOrg();
    await verifyOrg(org);
    await inDO(org, async (i) => {
      for (let n = 0; n < MAX_SOCKET_ROOMS + 5; n++) await i.noteSocketRoom(`web:demo.rooms.local/r${n}`);
    });
    const n = await runInDurableObject(stubFor(org), (_i, st) =>
      st.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM socket_rooms").one().n,
    );
    expect(n).toBe(MAX_SOCKET_ROOMS);
  });
});
