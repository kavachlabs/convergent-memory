/**
 * Write operations shared by the HTTP routes and the MCP tools. Each returns {status, body}; bodies are
 * identical for every valid signed input so staging cannot be used to probe room state.
 *
 * Authenticity is checked by T3's helpers in src/crypto (verifyClaimSubmission / verifyReceiptBatch): the
 * token's Principal DO verifies signature, expiry and revocation, then the payload signature is checked
 * against the token's agent_key. The gateway has no signature code of its own.
 */

import {
  deriveOpId,
  parseReceiptsRequest,
  parseRoomId,
  parseStageRequest,
  principalName,
  type ApiErrorBody,
  type ReceiptsResponse,
  type StageResponse,
} from "@cm/shared";
import { isRoomAllowed } from "@cm/client-core";
import { verifyClaimSubmission, verifyReceiptBatch } from "../crypto";
import type { Env } from "../env";
import { rpc } from "./http";
import { logEvent, metrics } from "./metrics";
import { authLimiters } from "./ratelimit";

export interface OpResult {
  status: number;
  body: StageResponse | ReceiptsResponse | ApiErrorBody;
}

const fail = (status: number, error: ApiErrorBody["error"], path?: string): OpResult => ({
  status,
  body: path === undefined ? { error } : { error, path },
});

export const roomStub = (env: Env, roomId: string) => env.ROOM.get(env.ROOM.idFromName(roomId));

/** `pathRoom`: room id from the URL path (HTTP); the claim's own room must equal it. Null for MCP. */
export async function stageClaim(
  env: Env,
  token: string | null,
  pathRoom: string | null,
  body: unknown,
  ip?: string,
): Promise<OpResult> {
  if (!token) {
    metrics.inc("auth_failures");
    return fail(401, "unauthorized");
  }
  const parsed = parseStageRequest(body, pathRoom === null ? {} : { room: pathRoom });
  if (!parsed.ok) {
    metrics.inc("bad_requests");
    return fail(parsed.error.code === "too_large" ? 413 : 400, parsed.error.code, parsed.error.path || undefined);
  }
  const { claim, sig } = parsed.value;
  const roomId = claim.room;
  if (!isRoomAllowed(roomId)) return fail(404, "not_found"); // M4: no room outside the allowlist is ever addressed
  if (ip !== undefined && authLimiters.ip.take(ip) > 0) {
    metrics.inc("quota_exceeded");
    return fail(429, "quota_exceeded");
  }
  let signed;
  try {
    signed = await rpc(() => verifyClaimSubmission(env, token, claim, sig));
  } catch {
    metrics.inc("internal_errors");
    return fail(503, "unavailable");
  }
  if (!signed) {
    metrics.inc("auth_failures");
    logEvent({ event: "stage", outcome: "unauthorized", roomId });
    return fail(401, "unauthorized");
  }
  if (ip !== undefined) authLimiters.ip.refund(ip);
  const op = await deriveOpId("stage", roomId, claim.claim_id, signed.agent_key);
  const log = { event: "stage", roomId, opId: op, principal: signed.agent.org };
  try {
    const principal = env.PRINCIPAL.get(env.PRINCIPAL.idFromName(principalName(signed.agent.org)));
    if (!(await rpc(() => principal.chargeQuota("stage", 1, op)))) {
      metrics.inc("quota_exceeded");
      logEvent({ ...log, outcome: "quota_exceeded" });
      return fail(429, "quota_exceeded");
    }
    const room = roomStub(env, roomId);
    await rpc(() => room.stage(signed, op));
  } catch {
    metrics.inc("internal_errors");
    logEvent({ ...log, outcome: "unavailable" });
    return fail(503, "unavailable");
  }
  metrics.inc("stage_accepted");
  logEvent({ ...log, outcome: "accepted" });
  return { status: 202, body: { status: "accepted" } };
}

export async function submitReceipts(
  env: Env,
  token: string | null,
  roomId: string,
  body: unknown,
  ip?: string,
): Promise<OpResult> {
  if (!token) {
    metrics.inc("auth_failures");
    return fail(401, "unauthorized");
  }
  if (!parseRoomId(roomId).ok) return fail(400, "bad_format", "room");
  if (!isRoomAllowed(roomId)) return fail(404, "not_found");
  const parsed = parseReceiptsRequest(body);
  if (!parsed.ok) {
    metrics.inc("bad_requests");
    return fail(parsed.error.code === "too_large" ? 413 : 400, parsed.error.code, parsed.error.path || undefined);
  }
  if (ip !== undefined && authLimiters.ip.take(ip) > 0) {
    metrics.inc("quota_exceeded");
    return fail(429, "quota_exceeded");
  }
  let verified;
  try {
    verified = await rpc(() => verifyReceiptBatch(env, token, parsed.value.receipts));
  } catch {
    metrics.inc("internal_errors");
    return fail(503, "unavailable");
  }
  // A bad token, or ANY bad signature in the batch, rejects the whole batch.
  if (!verified || verified.rejected > 0) {
    metrics.inc("auth_failures");
    logEvent({ event: "receipts", outcome: "unauthorized", roomId });
    return fail(401, "unauthorized");
  }
  if (ip !== undefined) authLimiters.ip.refund(ip);
  const batch = verified.receipts;
  const org = batch[0]!.agent.org;
  const op = await deriveOpId("receipts", roomId, batch[0]!.agent_key, ...batch.map((r) => r.sig));
  const log = { event: "receipts", roomId, opId: op, principal: org };
  try {
    const principal = env.PRINCIPAL.get(env.PRINCIPAL.idFromName(principalName(org)));
    if (!(await rpc(() => principal.chargeQuota("receipt", batch.length, op)))) {
      metrics.inc("quota_exceeded");
      logEvent({ ...log, outcome: "quota_exceeded" });
      return fail(429, "quota_exceeded");
    }
    const room = roomStub(env, roomId);
    // The room persists the batch before returning, so the 200 below is durable.
    // N7: the verified token goes with the batch (its iat for later revocation checks; forwarded to the dream worker).
    await rpc(() => room.receipts(batch, op, token));
  } catch {
    metrics.inc("internal_errors");
    logEvent({ ...log, outcome: "unavailable" });
    return fail(503, "unavailable");
  }
  metrics.inc("receipt_batches");
  metrics.inc("receipts_accepted", batch.length);
  logEvent({ ...log, outcome: "ok", n: batch.length });
  return { status: 200, body: { status: "ok" } };
}
