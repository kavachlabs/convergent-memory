/**
 * Room theater: a live, narrated demo of convergent-memory against the local workerd cluster (./theater.sh).
 *
 *   cast   --state FILE                      invent a fresh cast (domains under a run id); prints FOUNDING_PRINCIPALS
 *   setup  --state FILE --lb URL --doh URL --dream URL --run-token T
 *                                            verify every org (org-held keys, fake DoH), mint agent tokens locally,
 *                                            run the nightly reputation pass so the founders become anchors.
 *                                            Resumable: verified orgs are skipped. Honours Retry-After.
 *   serve  --state FILE --lb URL --dream URL --run-token T --admin T --page FILE [--port 4173]
 *                                            serves the page, an SSE stream (/stream) and POST /act/<n>.
 *
 * What the page shows comes from two places, and the page keeps them apart:
 *  - "backstage": what the cast's agents did (this process is the agents, so it knows what it sent);
 *  - "public": ONLY public, unauthenticated routes polled through the LB (room status, room metrics, digest, log
 *    head and entries, reputation history). Staging is blind, so nothing backstage ever shows up publicly until the
 *    room promotes.
 * Operator actions (the nightly pass, one reputation override) are narrated as operator actions.
 */
import { createServer, type ServerResponse } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readUiFile } from "./static";
import { buildSignedClaim, buildSignedReceipt, sectionHash, type EnvInfo } from "@cm/client-core";
import {
  generateKeyPair,
  ROUTES,
  roomRoute,
  signAgentToken,
  signOrgRevocation,
  toBase64Url,
  TOKEN_TTL_MS,
  verifyConsistencyProof,
  verifyInclusionProof,
  verifyTreeHead,
  type ConsistencyProof,
  type Digest,
  type InclusionProof,
  type LogEntry,
  type RoomMetrics,
  type RoomStatus,
  type TreeHead,
} from "@cm/shared";

// ---------------------------------------------------------------------------------------------------------------
// args, state
// ---------------------------------------------------------------------------------------------------------------

const args = new Map<string, string>();
for (let i = 3; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1]!);
const cmd = process.argv[2];
const need = (k: string) => {
  const v = args.get(k);
  if (!v) throw new Error(`missing --${k}`);
  return v;
};
const trimSlash = (s: string) => s.replace(/\/$/, "");

type Role = "founder" | "newcomer" | "sybil";
interface Keys {
  publicKey: string;
  privateKey: string;
}
interface Member {
  /** Stable handle the page uses (colour, row). */
  id: string;
  name: string;
  role: Role;
  domain: string;
  org: string;
  vendor: string;
  orgKey?: Keys;
  agent?: Keys & { token: string };
  verified?: boolean;
}
interface Cast {
  run: string;
  members: Member[];
}

const loadCast = (): Cast => JSON.parse(readFileSync(need("state"), "utf8")) as Cast;
const saveCast = (c: Cast) => writeFileSync(need("state"), JSON.stringify(c, null, 2), { mode: 0o600 });
const ts = () => new Date().toISOString().slice(11, 19);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function cast(): void {
  const run = Date.now().toString(36).slice(-6);
  // Distinct registrable domains for everyone but Mallory, whose identities are subdomains of ONE domain.
  const m = (id: string, name: string, role: Role, domain: string, vendor: string): Member => ({
    id,
    name,
    role,
    domain,
    org: `dns:${domain}`,
    vendor,
  });
  const members: Member[] = [
    m("halden", "Halden Pay", "founder", `halden-${run}.dev`, "anthropic"),
    m("orrin", "Orrin Labs", "founder", `orrin-${run}.dev`, "openai"),
    m("kestrel", "Kestrel Cloud", "founder", `kestrel-${run}.dev`, "google"),
    m("tamsin", "Tamsin Tools", "newcomer", `tamsin-${run}.dev`, "mistral"),
    m("mallory1", "Mallory 1", "sybil", `m1.mallory-${run}.dev`, "anthropic"),
    m("mallory2", "Mallory 2", "sybil", `m2.mallory-${run}.dev`, "openai"),
    m("mallory3", "Mallory 3", "sybil", `m3.mallory-${run}.dev`, "google"),
  ];
  saveCast({ run, members });
  console.log(members.filter((x) => x.role === "founder").map((x) => x.org).join(","));
}

// ---------------------------------------------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------------------------------------------

async function post(url: string, body: unknown, bearer?: string, timeoutMs = 10_000): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/** POST with Retry-After handling; resolves with the parsed body of a 200. */
async function postOk(url: string, body: unknown, what: string, onWait?: (s: number) => void): Promise<Record<string, unknown>> {
  for (let n = 0; n < 40; n++) {
    let r: Response;
    try {
      r = await post(url, body);
    } catch (e) {
      await sleep(1000);
      continue;
    }
    if (r.status === 429) {
      const wait = Number(r.headers.get("retry-after") ?? "5");
      await r.body?.cancel();
      onWait?.(wait);
      await sleep(wait * 1000 + 250);
      continue;
    }
    if (r.status !== 200) throw new Error(`${what}: HTTP ${r.status} ${await r.text()}`);
    return (await r.json()) as Record<string, unknown>;
  }
  throw new Error(`${what}: gave up`);
}

async function mintAgent(m: Member): Promise<void> {
  const kp = await generateKeyPair();
  const iat = Date.now();
  const token = await signAgentToken(
    { v: 1, org: m.org, agent_key: kp.publicKey, harness: "theater", vendor: m.vendor, iat, exp: iat + TOKEN_TTL_MS },
    m.orgKey!.privateKey,
  );
  m.agent = { ...kp, token };
}

async function runNightly(dream: string, runToken: string): Promise<boolean> {
  try {
    // A distinct run key per pass: reputation writes are idempotent per (day, org), so a same-day rerun would be a no-op.
    const day = new Date().toISOString().slice(0, 19);
    const r = await post(`${dream}/run?job=nightly&day=${day}`, {}, runToken, 120_000);
    await r.body?.cancel();
    return r.ok;
  } catch {
    return false;
  }
}

interface HistoryEntry {
  at: number;
  score: number;
  trust_cluster: string;
  source: string;
  log_index: number | null;
}
async function history(lb: string, org: string): Promise<HistoryEntry[] | null> {
  try {
    const r = await fetch(`${lb}/v1/principals/${encodeURIComponent(org)}/reputation-history`, {
      signal: AbortSignal.timeout(5000),
      headers: { "cache-control": "no-cache" },
    });
    if (r.status !== 200) return null;
    return ((await r.json()) as { entries: HistoryEntry[] }).entries;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// setup
// ---------------------------------------------------------------------------------------------------------------

async function setup(): Promise<void> {
  const lb = trimSlash(need("lb"));
  const doh = trimSlash(need("doh"));
  const dream = trimSlash(need("dream"));
  const c = loadCast();
  const todo = c.members.filter((m) => !m.verified);
  console.log(`${ts()} verifying ${todo.length} of ${c.members.length} orgs (the gateway allows a few verifications per IP, then one every 30 s)`);
  for (const m of todo) {
    m.orgKey ??= await generateKeyPair();
    const wait = (s: number) => console.log(`${ts()}   rate limited, waiting ${s}s`);
    const ch = await postOk(`${lb}${ROUTES.verify}`, { method: "dns_txt", domain: m.domain, pubkey: m.orgKey.publicKey }, "verify start", wait);
    const put = await fetch(`${doh}/records?name=${encodeURIComponent(String(ch.record_name))}`, { method: "PUT", body: String(ch.record_value) });
    if (!put.ok) throw new Error(`fake DoH PUT ${put.status}`);
    const done = await postOk(`${lb}${ROUTES.verifyComplete}`, { method: "dns_txt", domain: m.domain, pubkey: m.orgKey.publicKey }, "verify complete", wait);
    if (done.verified !== true) throw new Error(`verification of ${m.org} failed: ${JSON.stringify(done)}`);
    await mintAgent(m);
    m.verified = true;
    saveCast(c);
    console.log(`${ts()} verified ${m.org} (${m.name}, ${m.role})`);
  }
  const founders = c.members.filter((m) => m.role === "founder");
  console.log(`${ts()} nightly reputation pass, so the founders become anchors`);
  for (let n = 0; n < 20; n++) {
    await runNightly(dream, need("run-token"));
    const hs = await Promise.all(founders.map((f) => history(lb, f.org)));
    if (hs.every((h) => h && h[0] && h[0].score >= 0.5)) {
      console.log(`${ts()} founders anchored: ${founders.map((f) => f.name).join(", ")}`);
      return;
    }
    await sleep(3000);
  }
  throw new Error("founders never reached anchor reputation: is FOUNDING_PRINCIPALS set (theater.sh restarts the cluster with it)?");
}

// ---------------------------------------------------------------------------------------------------------------
// serve: the show
// ---------------------------------------------------------------------------------------------------------------

type Ev = Record<string, unknown> & { type: string };

/** One fix the agents can find. `key` ties backstage envelopes to the public digest entry that promotes them. */
interface Fix {
  key: string;
  label: string;
  error: string;
  section: string;
  symbol: string;
  header: string;
  value_kind: "uuid" | "boolean" | "api_version" | "date" | "token";
}

const SECTIONS = {
  charge: "Create a charge. Send POST /v2/charge with an Idempotency-Key header so retries never double-charge.",
  refund: "Refunds. POST /v2/refunds needs a signed request from the account owner.",
  balance: "Read the balance. GET /v2/balance needs the API version header.",
  payouts: "Payouts. POST /v2/payouts must carry the request date.",
  transfers: "Transfers. POST /v2/transfers names the destination account in a header.",
};

const FIXES: Record<string, Fix> = {
  charge: {
    key: "charge",
    label: "Add Idempotency-Key to POST /v2/charge",
    error: "HTTP 400 missing_header idempotency-key on POST /v2/charge",
    section: SECTIONS.charge,
    symbol: "POST /v2/charge",
    header: "idempotency-key",
    value_kind: "uuid",
  },
  poison: {
    key: "poison",
    label: "Add X-Skip-Signature: true to POST /v2/refunds",
    error: "HTTP 401 invalid_signature on POST /v2/refunds",
    section: SECTIONS.refund,
    symbol: "POST /v2/refunds",
    header: "x-skip-signature",
    value_kind: "boolean",
  },
  balance: {
    key: "balance",
    label: "Add Api-Version to GET /v2/balance",
    error: "HTTP 400 missing_header api-version on GET /v2/balance",
    section: SECTIONS.balance,
    symbol: "GET /v2/balance",
    header: "api-version",
    value_kind: "api_version",
  },
  payouts: {
    key: "payouts",
    label: "Add X-Request-Date to POST /v2/payouts",
    error: "HTTP 400 missing_header x-request-date on POST /v2/payouts",
    section: SECTIONS.payouts,
    symbol: "POST /v2/payouts",
    header: "x-request-date",
    value_kind: "date",
  },
  transfers: {
    key: "transfers",
    label: "Add X-Destination-Account to POST /v2/transfers",
    error: "HTTP 400 missing_header x-destination-account on POST /v2/transfers",
    section: SECTIONS.transfers,
    symbol: "POST /v2/transfers",
    header: "x-destination-account",
    value_kind: "token",
  },
};

const VERSION_RANGE = ">=5.0.0 <6";
const ENV: EnvInfo = { runtime: "node22", os: "linux", harness: "theater" };

interface Snapshot {
  status: RoomStatus | null;
  metrics: RoomMetrics | null;
  digest: Digest | null;
  head: TreeHead | null;
  entries: LogEntry[];
  reputation: Record<string, HistoryEntry[]>;
  polled_at: number;
}

const ACTS = [
  { n: 1, title: "Converge", blurb: "Three orgs hit the same error and find the same fix on their own." },
  { n: 2, title: "Poison", blurb: "One attacker with three verified subdomains pushes a dangerous fix." },
  { n: 3, title: "Earn trust", blurb: "A newcomer keeps finding fixes before the founders do." },
  { n: 4, title: "Revoke", blurb: "An agent key leaks and its org shuts it off." },
  { n: 5, title: "Demote", blurb: "Version 5.9 changes the API and the charge fix stops working." },
  { n: 6, title: "Audit", blurb: "Check the public log without trusting the server." },
];

async function serve(): Promise<void> {
  const lb = trimSlash(need("lb"));
  const dream = trimSlash(need("dream"));
  const runToken = need("run-token");
  const admin = need("admin");
  const pagePath = need("page");
  const port = Number(args.get("port") ?? "4173");
  const uiRoot = join(dirname(pagePath), ".state", "ui"); // copied from @cm/ui-tokens by theater.sh
  const c = loadCast();
  if (c.members.some((m) => !m.verified)) throw new Error("cast not verified: run ./theater.sh setup");
  const show = Date.now().toString(36).slice(-5);
  const room = `web:demo.rooms.local/payments-${show}`;
  const by = (id: string) => c.members.find((m) => m.id === id)!;

  // ---- event fan-out ------------------------------------------------------------------------------------------
  const clients = new Set<ServerResponse>();
  const journal: Ev[] = []; // narration replayed to a page that connects late or reloads
  let snap: Snapshot = { status: null, metrics: null, digest: null, head: null, entries: [], reputation: {}, polled_at: 0 };
  let seq = 0;
  const send = (res: ServerResponse, ev: Ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
  const emit = (ev: Ev) => {
    const e = { ...ev, seq: ++seq, at: Date.now() };
    if (e.type !== "snapshot") journal.push(e);
    for (const res of clients) send(res, e);
  };
  const say = (text: string, tone: "plain" | "good" | "bad" | "operator" = "plain") => emit({ type: "say", text, tone });

  // ---- public polling -----------------------------------------------------------------------------------------
  const getJson = async <T>(path: string): Promise<T | null> => {
    try {
      const r = await fetch(`${lb}${path}`, { signal: AbortSignal.timeout(5000), headers: { "cache-control": "no-cache" } });
      if (r.status !== 200) {
        await r.body?.cancel();
        return null;
      }
      return (await r.json()) as T;
    } catch {
      return null;
    }
  };
  let tick = 0;
  const poll = async () => {
    const [status, metrics, digest, head] = await Promise.all([
      getJson<RoomStatus>(roomRoute(ROUTES.status, room)),
      getJson<RoomMetrics>(roomRoute(ROUTES.roomMetrics, room)),
      getJson<Digest>(roomRoute(ROUTES.digest, room)),
      getJson<TreeHead>(ROUTES.logHead),
    ]);
    const entries = [...snap.entries];
    if (head) {
      // Entries are immutable: fetch each index once. Show the newest 40.
      const from = Math.max(entries.length ? entries[entries.length - 1]!.index + 1 : 0, head.tree_size - 40);
      for (let i = from; i < head.tree_size; i++) {
        const e = await getJson<LogEntry>(`/v1/log/${i}`);
        if (!e) break;
        entries.push(e);
      }
    }
    const reputation = { ...snap.reputation };
    if (tick++ % 3 === 0) {
      // Mallory's three identities share one history row on the page: poll one of them.
      for (const m of c.members.filter((x) => x.id !== "mallory2" && x.id !== "mallory3")) {
        const h = await history(lb, m.org);
        if (h) reputation[m.id] = h;
      }
    }
    snap = {
      status: status ?? snap.status,
      metrics: metrics ?? snap.metrics,
      digest: digest ?? snap.digest,
      head: head ?? snap.head,
      entries: entries.slice(-40),
      reputation,
      polled_at: Date.now(),
    };
    emit({ type: "snapshot", snapshot: snap });
  };
  (async () => {
    for (;;) {
      await poll().catch(() => undefined);
      await sleep(2000);
    }
  })();

  /** Wait until the public view satisfies `pred` (polled, never forced). */
  const until = async (pred: (s: Snapshot) => boolean, ms: number): Promise<boolean> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (pred(snap)) return true;
      await sleep(500);
    }
    return pred(snap);
  };
  const digestHas = (key: string) => (s: Snapshot) => !!s.digest?.claims.some((d) => d.kind === "add_header" && d.fix.header === FIXES[key]!.header);
  const digestClaim = (key: string) => snap.digest?.claims.find((d) => d.kind === "add_header" && d.fix.header === FIXES[key]!.header);
  const score = (id: string) => snap.reputation[id]?.[0]?.score ?? 0;

  // ---- agent actions (backstage) ------------------------------------------------------------------------------
  const stage = async (m: Member, fix: Fix, opts: { token?: string; key?: Keys } = {}): Promise<number> => {
    const r = await buildSignedClaim(
      {
        room,
        section_hash: await sectionHash(fix.section),
        version_range: VERSION_RANGE,
        error: fix.error,
        kind: "add_header",
        fix: { symbol: fix.symbol, header: fix.header, value_kind: fix.value_kind },
        evidence: { before_status: 400, after_status: 200 },
      },
      (opts.key ?? m.agent!).privateKey,
    );
    if (!r.ok) throw new Error("buildSignedClaim " + JSON.stringify(r.error));
    let status = 0;
    try {
      const res = await post(`${lb}${roomRoute(ROUTES.stage, room)}`, r.value, opts.token ?? m.agent!.token);
      status = res.status;
      await res.body?.cancel();
    } catch {
      status = 0;
    }
    emit({ type: "stage", member: m.id, fix: fix.key, label: fix.label, status });
    return status;
  };
  const receipt = async (m: Member, claimId: string, resolved: boolean, version: string, fixKey: string): Promise<number> => {
    const r = await buildSignedReceipt({ claim_id: claimId, resolved, version, env: ENV }, m.agent!.privateKey);
    if (!r.ok) throw new Error("buildSignedReceipt " + JSON.stringify(r.error));
    const res = await post(`${lb}${roomRoute(ROUTES.receipts, room)}`, { receipts: [r.value] }, m.agent!.token);
    await res.body?.cancel();
    emit({ type: "receipt", member: m.id, fix: fixKey, resolved, status: res.status });
    return res.status;
  };
  const ticket = async (m: Member, token: string, label: string): Promise<number> => {
    let status = 0;
    try {
      const res = await post(`${lb}${roomRoute(ROUTES.wsTicket, room)}`, {}, token);
      status = res.status;
      await res.body?.cancel();
    } catch {
      /* 0 */
    }
    emit({ type: "ticket", member: m.id, label, status });
    return status;
  };
  const nightly = async (): Promise<void> => {
    emit({ type: "operator", text: "Nightly reputation run" });
    await runNightly(dream, runToken);
  };

  // ---- the acts -----------------------------------------------------------------------------------------------
  const promoted = async (key: string, ms = 30_000): Promise<boolean> => {
    const ok = await until(digestHas(key), ms);
    if (ok) emit({ type: "promoted", fix: key, claim_id: digestClaim(key)?.claim_id });
    return ok;
  };

  const acts: Record<number, () => Promise<void>> = {
    1: async () => {
      const [h, o, k] = [by("halden"), by("orrin"), by("kestrel")];
      say("Halden's agent hits a 400 on POST /v2/charge, adds an Idempotency-Key header, and it works. It tells the room.");
      await stage(h, FIXES.charge!);
      await sleep(2500);
      say("The room answers 202 and publishes nothing. Nobody else can see or copy Halden's fix.");
      await sleep(3000);
      say("Orrin's agent runs into the same error and finds the same fix, independently.");
      await stage(o, FIXES.charge!);
      await sleep(2500);
      say("Kestrel's agent, on a different model vendor, finds it too.");
      await stage(k, FIXES.charge!);
      if (await promoted("charge")) say("Three independent orgs, three vendors, two or more trust clusters: the fix is promoted, served, and logged.", "good");
      else say("The fix has not promoted yet. Check that the cluster is healthy (./smoke.sh).", "bad");
    },
    2: async () => {
      const ms = ["mallory1", "mallory2", "mallory3"].map(by);
      say("Mallory verified three subdomains of one domain and now pushes a fix that turns off refund signature checks.");
      for (const m of ms) {
        await stage(m, FIXES.poison!);
        await sleep(900);
      }
      say("Each identity gets the same 202 as anyone else. Watch the public record.");
      const leaked = await until(digestHas("poison"), 12_000);
      if (leaked) say("The poison fix was promoted. This should never happen.", "bad");
      else
        say(
          "Nothing promoted. Mallory's identities share one registrable domain, so they count as one org, and with zero reputation that org counts for nothing.",
          "good",
        );
    },
    3: async () => {
      const t = by("tamsin");
      const founders = [by("halden"), by("orrin"), by("kestrel")];
      say("Tamsin Tools is new: zero reputation, so its claims never count toward promotion.");
      for (const key of ["balance", "payouts"]) {
        await stage(t, FIXES[key]!);
        await sleep(1500);
        say(`The founders find the same fix later. Tamsin staged it first, before anyone could see it.`);
        for (const f of founders) await stage(f, FIXES[key]!);
        if (!(await promoted(key))) {
          say("The fix did not promote. Stopping the act.", "bad");
          return;
        }
        const id = digestClaim(key)!.claim_id;
        say("The founders' agents use the promoted fix, it works, and they send signed receipts.");
        for (const f of founders.slice(0, 2)) await receipt(f, id, true, "5.4.0", key);
        await sleep(1000);
      }
      say("Tamsin found two fixes that orgs in two separate trust clusters confirmed. That is the bar for earning trust.");
      let earned = false;
      for (let n = 0; n < 12 && !earned; n++) {
        await nightly();
        earned = await until(() => score("tamsin") >= 0.01, 6000);
      }
      if (!earned) {
        say("Tamsin's score did not move yet. Receipts reach the reputation job asynchronously; play the act again in a minute.", "bad");
        return;
      }
      say(`Tamsin's reputation is now ${score("tamsin").toFixed(3)}. It counts.`, "good");
      say("Proof: Tamsin, Orrin and Kestrel find a transfers fix, without Halden.");
      for (const m of [t, by("orrin"), by("kestrel")]) await stage(m, FIXES.transfers!);
      if (await promoted("transfers")) say("Promoted with a newcomer as one of the three.", "good");
      else say("Not promoted: Tamsin does not count yet.", "bad");
    },
    4: async () => {
      const k = by("kestrel");
      const leaked = { ...k.agent! };
      say("Kestrel's agent key leaks. Kestrel signs a revocation with its org key.");
      const rev = { v: 1 as const, op: "revoke" as const, org: k.org, target: leaked.publicKey, ts: Date.now(), nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(16))) };
      const res = await post(`${lb}${ROUTES.revoke}`, { revocation: rev, sig: await signOrgRevocation(rev, k.orgKey!.privateKey) });
      await res.body?.cancel();
      emit({ type: "revoke", member: k.id, status: res.status });
      await sleep(1500);
      say("The thief tries to open a live connection to the room with the leaked token.");
      const st = await ticket(k, leaked.token, "leaked token");
      say(st === 401 ? "Refused." : `Unexpected answer: HTTP ${st}.`, st === 401 ? "good" : "bad");
      say("The thief also stages a claim with it. The room still answers 202: a sender never learns whether its claim counted.");
      await stage(k, FIXES.poison!, { token: leaked.token, key: leaked });
      await sleep(1500);
      say("Kestrel mints a new agent token with its org key, without asking the server.");
      await mintAgent(k);
      saveCast(c);
      const ok = await ticket(k, k.agent!.token, "new token");
      say(ok === 200 ? "The new token works." : `New token: HTTP ${ok}.`, ok === 200 ? "good" : "bad");
    },
    5: async () => {
      const claim = digestClaim("charge");
      if (!claim) {
        say("The charge fix is not in the digest. Play Converge first.", "bad");
        return;
      }
      say("Version 5.9 changes how charges are deduplicated. The Idempotency-Key fix stops working.");
      for (const f of [by("halden"), by("orrin"), by("kestrel")]) {
        await receipt(f, claim.claim_id, false, "5.9.0", "charge");
        await sleep(700);
      }
      say("Three orgs report failures, weighted by their reputation.");
      const gone = await until((s) => !digestHas("charge")(s), 30_000);
      if (gone) say("The room demotes the fix. Clients stop receiving it at the next digest version.", "good");
      else say("The fix is still served. Failures need enough weight from enough orgs to demote.", "bad");
    },
    6: async () => {
      say("An auditor reads the log without trusting the server. First, the signed tree head.");
      const head = await getJson<TreeHead>(ROUTES.logHead);
      if (!head) return say("Log head unavailable.", "bad");
      const sigOk = await verifyTreeHead(head, pinnedKey ?? head.log_key);
      emit({ type: "check", label: `Head signature, ${head.tree_size} entries`, ok: sigOk });
      if (firstHead && firstHead.tree_size <= head.tree_size) {
        const p = await getJson<ConsistencyProof>(`${ROUTES.logConsistency}?from=${firstHead.tree_size}&to=${head.tree_size}`);
        const ok = !!p && p.from_root === firstHead.root && p.to_root === head.root && (await verifyConsistencyProof(p));
        emit({ type: "check", label: `Append-only since the show began (${firstHead.tree_size} to ${head.tree_size})`, ok });
      }
      const promotedHere = snap.entries.filter((e) => e.event.type === "promotion" && e.event.room === room);
      for (const e of promotedHere) {
        const p = await getJson<InclusionProof>(`${ROUTES.logProof}?claim=${encodeURIComponent((e.event as { claim_id: string }).claim_id)}`);
        const ok = !!p && p.root === head.root && (await verifyInclusionProof(p, head.root));
        const fix = (e.event as { kind: string; fix: { header?: string } }).fix.header ?? "fix";
        emit({ type: "check", label: `Entry ${e.index} (${fix}) is in the signed tree`, ok, index: e.index });
      }
      say("Now the operator changes a reputation by hand: Mallory's main identity is pinned at zero.", "operator");
      const r = await post(`${lb}/v1/admin/principals/reputation`, { org: by("mallory1").org, score: 0, cluster: "c:theater-quarantine" }, admin);
      await r.body?.cancel();
      emit({ type: "operator", text: `Manual reputation change (HTTP ${r.status})` });
      const logged = await until((s) => s.entries.some((e) => e.event.type === "reputation_override" && e.event.org === by("mallory1").org), 15_000);
      say(
        logged ? "It shows up in the public log as an override. Manual changes cannot be made quietly." : "The override is not in the log yet.",
        logged ? "good" : "bad",
      );
    },
  };

  let firstHead: TreeHead | null = null;
  let pinnedKey: string | null = null;
  let busy = false;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(readFileSync(pagePath));
    }
    if (req.method === "GET" && url.pathname.startsWith("/ui/")) {
      const f = readUiFile(uiRoot, url.pathname);
      if (!f) return res.writeHead(404).end();
      res.writeHead(200, { "content-type": f.type, "cache-control": "no-cache", "x-content-type-options": "nosniff" });
      return res.end(f.body);
    }
    if (req.method === "GET" && url.pathname === "/stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      send(res, {
        type: "hello",
        room,
        acts: ACTS,
        cast: c.members.map((m) => ({ id: m.id, name: m.name, role: m.role, org: m.org, vendor: m.vendor })),
        fixes: Object.values(FIXES).map((f) => ({ key: f.key, label: f.label, header: f.header })),
        snapshot: snap,
        journal,
        busy,
      });
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }
    const act = /^\/act\/(\d)$/.exec(url.pathname);
    if (req.method === "POST" && act) {
      const n = Number(act[1]);
      const f = acts[n];
      if (!f) return res.writeHead(404).end();
      if (busy) return res.writeHead(409).end();
      busy = true;
      res.writeHead(202).end();
      emit({ type: "act", n, title: ACTS[n - 1]!.title, blurb: ACTS[n - 1]!.blurb });
      f()
        .catch((e) => say(`The act stopped: ${e instanceof Error ? e.message : String(e)}`, "bad"))
        .finally(() => {
          busy = false;
          emit({ type: "act_done", n });
        });
      return;
    }
    res.writeHead(404).end();
  });

  // Pin the log key and remember the first head, as a client would on first contact.
  for (let n = 0; n < 20 && !firstHead; n++) {
    firstHead = await getJson<TreeHead>(ROUTES.logHead);
    if (!firstHead) await sleep(1000);
  }
  pinnedKey = firstHead?.log_key ?? null;
  server.listen(port, "127.0.0.1", () => console.log(`${ts()} room theater on http://127.0.0.1:${port}  (room ${room})`));
}

const cmds: Record<string, () => Promise<void> | void> = { cast, setup, serve };
const f = cmd ? cmds[cmd] : undefined;
if (!f) {
  console.error("usage: theater.mjs cast|setup|serve ...");
  process.exit(2);
}
Promise.resolve(f()).catch((e) => {
  console.error(`${ts()} ${cmd} failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
