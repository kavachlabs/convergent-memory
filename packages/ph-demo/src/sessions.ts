/**
 * Bounded LRU + TTL per-visitor session isolation for `@cm/ph-demo`.
 *
 * Each visitor session owns an independent `{ engine, graph, scenarioClaims, scenarioLog }`
 * so concurrent Product Hunt / Weekend CTF visitors never trample each other's
 * CTF attacks, Trust Graph state, docs variant, or playground convergences.
 */

import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { DigestEntry, InclusionProof, PromotionRecord, TreeHead } from "@cm/shared";
import { createDemoEngine, type DemoEngine, type DemoEngineLimits } from "./engine";
import { createTrustGraphSandbox, type TrustGraphSandbox } from "./graph";

export const MAX_SESSIONS = 256;
export const SESSION_TTL_MS = 30 * 60 * 1000;
export const SESSION_COOKIE_NAME = "bf_sid";
export const SESSION_HEADER_NAME = "x-demo-session";
export const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export interface ScenarioLogLeaf {
  scenarioId: string;
  event: PromotionRecord;
  hash: string;
  appendedAt: number;
}

export interface ScenarioMerkleLog {
  keys: { publicKey: string; privateKey: string } | null;
  leaves: ScenarioLogLeaf[];
  treeHead: TreeHead | null;
}

export interface ScenarioPromotion {
  scenarioId: string;
  claim: DigestEntry;
  proof: InclusionProof;
  treeHead: TreeHead;
  renderedContext: string;
  promotedAt: number;
}

export interface DemoSession {
  readonly id: string;
  readonly engine: DemoEngine;
  readonly graph: TrustGraphSandbox;
  readonly scenarioClaims: Map<string, ScenarioPromotion>;
  readonly scenarioLog: ScenarioMerkleLog;
  readonly createdAt: number;
  lastAccessAt: number;
}

export interface SessionStoreOptions {
  maxSessions?: number;
  ttlMs?: number;
  now?: () => number;
  engineLimits?: DemoEngineLimits;
}

export interface ExtractedSessionId {
  sessionId: string;
  source: "header" | "cookie" | "generated";
}

export function generateSessionId(): string {
  return randomBytes(18).toString("base64url");
}

export function parseCookieHeader(cookieHeader: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const rawVal = part.slice(eq + 1).trim();
    if (!name) continue;
    let value = rawVal;
    try {
      value = decodeURIComponent(rawVal);
    } catch {
      // Keep raw value if malformed percent-encoding.
    }
    if (!out.has(name)) {
      out.set(name, value);
    }
  }
  return out;
}

export function extractSessionId(req: IncomingMessage): ExtractedSessionId {
  const rawHeader = req.headers[SESSION_HEADER_NAME];
  const headerVal = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (typeof headerVal === "string") {
    const trimmed = headerVal.trim();
    if (SESSION_ID_RE.test(trimmed)) {
      return { sessionId: trimmed, source: "header" };
    }
  }

  const rawCookie = req.headers.cookie;
  const cookieStr = Array.isArray(rawCookie) ? rawCookie.join("; ") : rawCookie;
  const cookies = parseCookieHeader(cookieStr);
  const fromCookie = cookies.get(SESSION_COOKIE_NAME)?.trim();
  if (fromCookie && SESSION_ID_RE.test(fromCookie)) {
    return { sessionId: fromCookie, source: "cookie" };
  }

  return { sessionId: generateSessionId(), source: "generated" };
}

export function formatSessionCookie(sessionId: string): string {
  return `${SESSION_COOKIE_NAME}=${sessionId}; Path=/; HttpOnly; SameSite=Lax`;
}

export class SessionStore {
  readonly maxSessions: number;
  readonly ttlMs: number;
  private readonly nowFn: () => number;
  private readonly engineLimits: DemoEngineLimits;
  private readonly sessions = new Map<string, DemoSession>();
  private readonly pending = new Map<string, Promise<DemoSession>>();

  constructor(opts: SessionStoreOptions = {}) {
    this.maxSessions = Math.max(1, opts.maxSessions ?? MAX_SESSIONS);
    this.ttlMs = Math.max(1, opts.ttlMs ?? SESSION_TTL_MS);
    this.nowFn = opts.now ?? Date.now;
    this.engineLimits = opts.engineLimits ?? {};
  }

  get size(): number {
    return this.sessions.size;
  }

  pruneExpired(nowMs = this.nowFn()): number {
    let removed = 0;
    for (const [id, session] of this.sessions) {
      if (nowMs - session.lastAccessAt >= this.ttlMs) {
        this.sessions.delete(id);
        removed++;
      } else {
        // Map entries are kept in LRU (oldest-first) order, so once we hit a live entry the rest are newer.
        break;
      }
    }
    return removed;
  }

  getIfExists(sessionId: string, nowMs = this.nowFn()): DemoSession | null {
    this.pruneExpired(nowMs);
    const existing = this.sessions.get(sessionId);
    if (!existing) return null;
    this.touch(existing, nowMs);
    return existing;
  }

  async getOrCreate(
    sessionId: string,
    nowMs = this.nowFn(),
  ): Promise<{ session: DemoSession; created: boolean }> {
    if (!SESSION_ID_RE.test(sessionId)) {
      throw new Error("invalid_session_id");
    }
    this.pruneExpired(nowMs);

    const existing = this.sessions.get(sessionId);
    if (existing) {
      this.touch(existing, nowMs);
      return { session: existing, created: false };
    }

    const inflight = this.pending.get(sessionId);
    if (inflight) {
      const session = await inflight;
      this.touch(session, this.nowFn());
      return { session, created: false };
    }

    const creation = this.createSession(sessionId, nowMs);
    this.pending.set(sessionId, creation);
    try {
      const session = await creation;
      const doneMs = this.nowFn();
      this.pruneExpired(doneMs);
      while (this.sessions.size >= this.maxSessions) {
        const oldestKey = this.sessions.keys().next().value;
        if (oldestKey === undefined) break;
        this.sessions.delete(oldestKey);
      }
      session.lastAccessAt = doneMs;
      this.sessions.set(sessionId, session);
      return { session, created: true };
    } finally {
      this.pending.delete(sessionId);
    }
  }

  async createStandalone(id: string): Promise<DemoSession> {
    return this.createSession(id, this.nowFn());
  }

  totalExposed(): number {
    let exposed = 0;
    for (const session of this.sessions.values()) {
      exposed += session.engine.publicState().exposed;
    }
    return exposed;
  }

  clearScenarioState(session: DemoSession): void {
    session.scenarioClaims.clear();
    session.scenarioLog.leaves = [];
    session.scenarioLog.treeHead = null;
  }

  async resetSession(session: DemoSession): Promise<void> {
    this.clearScenarioState(session);
    await session.graph.apply("reset");
  }

  clear(): void {
    this.sessions.clear();
  }

  private touch(session: DemoSession, nowMs: number): void {
    this.sessions.delete(session.id);
    session.lastAccessAt = nowMs;
    this.sessions.set(session.id, session);
  }

  private async createSession(id: string, nowMs: number): Promise<DemoSession> {
    const engine = await createDemoEngine(this.engineLimits);
    await engine.init();
    const graph = createTrustGraphSandbox(engine);
    return {
      id,
      engine,
      graph,
      scenarioClaims: new Map(),
      scenarioLog: { keys: null, leaves: [], treeHead: null },
      createdAt: nowMs,
      lastAccessAt: nowMs,
    };
  }
}
