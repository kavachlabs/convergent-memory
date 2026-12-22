/**
 * Failover drill client (deploy/local-cluster/failover.sh --full). Real routes, real signing via
 * @cm/client-core. Bundled with esbuild by failover.sh and run with node >= 22.
 *
 *   setup  --lb URL --doh URL --state FILE [--admin TOKEN]
 *          org-held keys: for each of 3 orgs, generates the org's Ed25519 key, starts dns_txt verification with its
 *          public key (POST /v1/principals/verify), publishes the challenge's record_value on the fake DoH,
 *          completes it (POST /v1/principals/verify/complete), then mints one agent token LOCALLY with the org key
 *          (signAgentToken; vendors anthropic / openai / google). With --admin, also sets reputations through the
 *          operator override (one established anchor, three trust clusters); without it the drill relies on the
 *          founders bootstrap (FOUNDING_PRINCIPALS + the nightly dream pass).
 *   write  --state FILE --log FILE [--via URL]
 *          forever: round i stages 3 signed claims (one per org) for section i in the drill room. Appends one
 *          JSON line per attempt {i, org, claim, sig, status}. A 2xx status is an ACKNOWLEDGED write.
 *   ws     --state FILE --log FILE
 *          a client-core room socket (single-use tickets) logging every status change; reconnects itself.
 *   check  --state FILE --log FILE
 *          resubmits only the writes that were NOT acknowledged (as a real client retries), then waits for
 *          every round to promote. Since each round promotes only with all 3 orgs' claims, a round that
 *          never promotes means an acknowledged write was lost. Exit 1 on any loss.
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { buildSignedClaim, createRoomSocket, sectionHash, type WebSocketLike } from "@cm/client-core";
import {
  generateKeyPair,
  promotionMatchesDigestEntry,
  roomProofsPath,
  roomRoute,
  ROUTES,
  signAgentToken,
  TOKEN_TTL_MS,
  verifyInclusionProof,
  verifyTreeHead,
  type Claim,
  type Digest,
  type DigestEntry,
  type PromotionRecord,
  type RoomProofsResponse,
} from "@cm/shared";

const VERIFY_COMPLETE = "/v1/principals/verify/complete";

const args = new Map<string, string>();
for (let i = 3; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1]!);
const cmd = process.argv[2];
const need = (k: string) => {
  const v = args.get(k);
  if (!v) throw new Error(`missing --${k}`);
  return v;
};

interface Agent {
  org: string;
  vendor: string;
  publicKey: string;
  privateKey: string;
  token: string;
}
interface State {
  lb: string;
  room: string;
  agents: Agent[];
}
interface Attempt {
  i: number;
  org: string;
  claim: Claim;
  sig: string;
  status: number;
}

const ts = () => new Date().toISOString().slice(11, 23);

async function post(url: string, body: unknown, bearer?: string, timeoutMs = 5000): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

async function retry<T>(what: string, f: () => Promise<T>, tries = 20): Promise<T> {
  for (let n = 1; ; n++) {
    try {
      return await f();
    } catch (e) {
      if (n >= tries) throw new Error(`${what}: ${String(e)}`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

async function setup(): Promise<void> {
  const lb = need("lb").replace(/\/$/, "");
  const admin = args.get("admin");
  const doh = need("doh").replace(/\/$/, "");
  const run = Date.now().toString(36);
  const vendors = ["anthropic", "openai", "google"];
  const reps = [
    { score: 0.9, cluster: "c:drill-a" },
    { score: 0.2, cluster: "c:drill-b" },
    { score: 0.2, cluster: "c:drill-c" },
  ];
  const agents: Agent[] = [];
  const call = (what: string, path: string, body: unknown, bearer?: string) =>
    retry(what, async () => {
      const r = await post(`${lb}${path}`, body, bearer);
      if (r.status === 429) {
        const wait = Number(r.headers.get("retry-after") ?? "5");
        console.log(`${ts()} ${what} rate-limited, waiting ${wait}s (Retry-After)`);
        await new Promise((res) => setTimeout(res, wait * 1000));
      }
      if (r.status !== 200) throw new Error(`HTTP ${r.status} ${await r.text()}`);
      return (await r.json()) as Record<string, unknown>;
    }, 6);
  for (const [n, vendor] of vendors.entries()) {
    const domain = `cm-drill-${run}-${n}.dev`; // distinct eTLD+1 registrable domains (review 3 R1 independenceKey; example.com is reserved)
    const orgKey = await generateKeyPair(); // held by the org; the server only ever sees the public half
    const ch = (await call("verify start", ROUTES.verify, { method: "dns_txt", domain, pubkey: orgKey.publicKey })) as {
      org_id: string;
      record_name: string;
      record_value: string;
    };
    const put = await fetch(`${doh}/records?name=${encodeURIComponent(ch.record_name)}`, { method: "PUT", body: ch.record_value });
    if (!put.ok) throw new Error(`fake DoH PUT ${put.status}`);
    const done = await call("verify complete", VERIFY_COMPLETE, { method: "dns_txt", domain, pubkey: orgKey.publicKey });
    if (done.verified !== true || done.pubkey !== orgKey.publicKey)
      throw new Error(`verification of ${ch.org_id} failed: ${JSON.stringify(done)}`);
    const kp = await generateKeyPair();
    const iat = Date.now();
    const token = await signAgentToken(
      { v: 1, org: ch.org_id, agent_key: kp.publicKey, harness: "drill", vendor, iat, exp: iat + TOKEN_TTL_MS },
      orgKey.privateKey,
    );
    if (admin) await call("admin reputation", "/v1/admin/principals/reputation", { org: ch.org_id, ...reps[n]! }, admin);
    agents.push({ org: ch.org_id, vendor, publicKey: kp.publicKey, privateKey: kp.privateKey, token });
    console.log(`${ts()} verified ${ch.org_id} (${vendor}${admin ? `, rep ${reps[n]!.score} ${reps[n]!.cluster}` : ""}), agent token minted locally`);
  }
  const state: State = { lb, room: `web:demo.rooms.local/drill-${run}` /* gateway serves allowlisted origins only (M4) */, agents };
  writeFileSync(need("state"), JSON.stringify(state));
  console.log(`${ts()} room ${state.room}`);
}

const loadState = (): State => JSON.parse(readFileSync(need("state"), "utf8")) as State;
const SECTION = "Drill section. Send POST /v2/charge with an X-Idempotency-Key header.";
/**
 * Each round is its own cluster: clusters are keyed by (error_sig, kind, canonical fix), so the round number
 * goes into the fix's header name (letters only, e.g. round 28 -> "x-drill-bc").
 */
const roundHeader = (i: number) => "x-drill-" + [...i.toString(26)].map((d) => String.fromCharCode(97 + parseInt(d, 26))).join("");

async function signed(a: Agent, room: string, i: number): Promise<{ claim: Claim; sig: string }> {
  const r = await buildSignedClaim(
    {
      room,
      section_hash: await sectionHash(SECTION),
      version_range: ">=5.0.0 <6",
      error: "HTTP 400 missing_header idempotency-key on POST /v2/charge",
      kind: "add_header",
      fix: { symbol: "POST /v2/charge", header: roundHeader(i), value_kind: "uuid" },
      evidence: { before_status: 400, after_status: 200 },
    },
    a.privateKey,
  );
  if (!r.ok) throw new Error("buildSignedClaim " + JSON.stringify(r.error));
  return r.value;
}

async function stageOnce(base: string, s: State, a: Agent, claim: Claim, sig: string): Promise<number> {
  try {
    const r = await post(`${base}${roomRoute(ROUTES.stage, s.room)}`, { claim, sig }, a.token);
    await r.body?.cancel();
    return r.status;
  } catch {
    return 0; // timeout / connection reset: NOT acknowledged
  }
}

async function write(): Promise<void> {
  const s = loadState();
  const base = (args.get("via") ?? s.lb).replace(/\/$/, "");
  const log = need("log");
  for (let i = 1; ; i++) {
    let failed = false;
    for (const a of s.agents) {
      const { claim, sig } = await signed(a, s.room, i);
      const status = await stageOnce(base, s, a, claim, sig);
      const at: Attempt = { i, org: a.org, claim, sig, status };
      appendFileSync(log, JSON.stringify(at) + "\n");
      console.log(`${ts()} write round ${i} ${a.vendor}: ${status === 0 ? "no response" : `HTTP ${status}`}`);
      if (!(status >= 200 && status < 300)) failed = true;
    }
    // Back off while the room is unavailable (each org has a daily staging quota).
    await new Promise((r) => setTimeout(r, failed ? 1000 : 150));
  }
}

async function ws(): Promise<void> {
  const s = loadState();
  const a = s.agents[0]!;
  const log = need("log");
  const note = (m: string) => {
    const line = `${ts()} ws ${m}`;
    console.log(line);
    appendFileSync(log, JSON.stringify({ t: Date.now(), m }) + "\n");
  };
  const sock = createRoomSocket({
    baseUrl: s.lb,
    roomId: s.room,
    client: "mcp",
    getToken: () => a.token,
    getTicket: async () => {
      try {
        const r = await post(`${s.lb}${roomRoute(ROUTES.wsTicket, s.room)}`, {}, a.token);
        if (r.status !== 200) return null;
        return ((await r.json()) as { ticket: string }).ticket;
      } catch {
        return null;
      }
    },
    wsFactory: (url) => new WebSocket(url) as unknown as WebSocketLike,
    pingIntervalMs: 2000,
    onStatus: (st) => note(`status ${st}`),
    onDigestChanged: (v) => note(`digest_changed v${v}`),
    onServerError: (c) => note(`server error ${c}`),
  });
  sock.connect();
  await new Promise(() => undefined);
}

async function check(): Promise<void> {
  const s = loadState();
  const attempts = readFileSync(need("log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Attempt);
  const acked = attempts.filter((x) => x.status >= 200 && x.status < 300);
  const unacked = attempts.filter((x) => !(x.status >= 200 && x.status < 300));
  const rounds = [...new Set(attempts.map((x) => x.i))].sort((x, y) => x - y);
  console.log(`${ts()} attempts ${attempts.length}: acknowledged ${acked.length}, not acknowledged ${unacked.length}, rounds ${rounds.length}`);
  // Retry ONLY the unacknowledged writes (same signed claim; staging is idempotent per claim).
  for (const x of unacked) {
    const a = s.agents.find((g) => g.org === x.org)!;
    let st = 0;
    for (let n = 0; n < 30 && !(st >= 200 && st < 300); n++) {
      st = await stageOnce(s.lb, s, a, x.claim, x.sig);
      if (!(st >= 200 && st < 300)) await new Promise((r) => setTimeout(r, 1000));
    }
    console.log(`${ts()} retried unacknowledged round ${x.i} ${a.vendor}: HTTP ${st}`);
    if (!(st >= 200 && st < 300)) throw new Error("retry never accepted");
  }
  // Rounds with all three writes attempted: each must promote.
  const complete = rounds.filter((i) => attempts.filter((x) => x.i === i).length === 3);
  const want = new Map<string, number>();
  for (const i of complete) want.set(roundHeader(i), i);
  let missing: number[] = complete;
  let matchedEntries: DigestEntry[] = [];
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${s.lb}${roomRoute(ROUTES.digest, s.room)}`, { signal: AbortSignal.timeout(5000), headers: { "cache-control": "no-cache" } });
      if (r.status === 200) {
        const d = (await r.json()) as Digest;
        const foundEntries: DigestEntry[] = [];
        const have = new Set<number>();
        for (const c of d.claims) {
          const round = c.kind === "add_header" ? want.get(c.fix.header.toLowerCase()) : undefined;
          if (round !== undefined) {
            have.add(round);
            foundEntries.push(c);
          }
        }
        missing = complete.filter((i) => !have.has(i));
        if (missing.length === 0) {
          matchedEntries = foundEntries;
          break;
        }
      }
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (missing.length) {
    for (const i of missing) {
      const acks = attempts.filter((x) => x.i === i && x.status >= 200 && x.status < 300).map((x) => x.org);
      console.log(`LOST  round ${i} never promoted; acknowledged writes in it: ${acks.join(", ") || "none"}`);
    }
    console.log(`FAIL  ${missing.length} of ${complete.length} rounds lost an acknowledged write`);
    process.exit(1);
  }
  console.log(`ok    all ${complete.length} rounds promoted: all ${acked.length} acknowledged writes survived (plus ${unacked.length} retried)`);

  // Verify Ed25519 signed TreeHead + RFC 6962 Merkle inclusion proofs for every promoted round after failover.
  const proofsRes = await retry("room proofs", async () => {
    const r = await fetch(`${s.lb}${roomProofsPath(s.room)}`, {
      signal: AbortSignal.timeout(5000),
      headers: { "cache-control": "no-cache" },
    });
    if (r.status !== 200) throw new Error(`HTTP ${r.status} ${await r.text()}`);
    return (await r.json()) as RoomProofsResponse;
  }, 10);
  const headValid = await verifyTreeHead(proofsRes.head, proofsRes.head.log_key);
  if (!headValid) {
    console.log(`FAIL  signed TreeHead failed Ed25519 verification (tree_size=${proofsRes.head.tree_size})`);
    process.exit(1);
  }
  for (const entry of matchedEntries) {
    const proof = proofsRes.proofs[entry.claim_id];
    if (!proof) {
      console.log(`FAIL  missing RFC 6962 inclusion proof for promoted claim ${entry.claim_id}`);
      process.exit(1);
    }
    if (!(await verifyInclusionProof(proof, proofsRes.head.root))) {
      console.log(`FAIL  RFC 6962 Merkle inclusion proof failed for ${entry.claim_id} (leaf_index=${proof.leaf_index})`);
      process.exit(1);
    }
    if (!promotionMatchesDigestEntry(proof.event as PromotionRecord, s.room, entry)) {
      console.log(`FAIL  PromotionRecord payload mismatch for ${entry.claim_id}`);
      process.exit(1);
    }
  }
  console.log(
    `ok    RFC 6962 Merkle inclusion proofs + Ed25519 TreeHead verified for all ${matchedEntries.length} promoted claims (tree_size=${proofsRes.head.tree_size}, root=${proofsRes.head.root.slice(0, 16)}...)`,
  );
}

const cmds: Record<string, () => Promise<void>> = { setup, write, ws, check };
const f = cmd ? cmds[cmd] : undefined;
if (!f) {
  console.error("usage: drill-client.mjs setup|write|ws|check ...");
  process.exit(2);
}
f().catch((e) => {
  console.error(`${ts()} ${cmd} failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
