import {
  checkFixForRoom,
  CLAIM_ID_RE,
  err,
  HEX64_RE,
  isValidRange,
  MAX_RANGE_LENGTH,
  ok,
  parseFix,
  parseRoomId,
  RISK_TIER,
  type DreamSandboxProbeRequest,
  type FixKind,
  type Result,
  type RoomSandboxProbeRequest,
  type SandboxProbeRequest,
} from "@cm/shared";

const PROBE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const CLUSTER_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const BASE_FIELDS = new Set(["probe_id", "room", "error_sig", "kind", "fix", "version_range"]);
const ROOM_FIELDS = new Set([...BASE_FIELDS, "cluster_id", "risk_tier"]);
const DREAM_FIELDS = new Set([...BASE_FIELDS, "claim_id", "derived_from"]);

export type ValidatedProbeRequest =
  | { mode: "room"; request: RoomSandboxProbeRequest }
  | { mode: "dream"; request: DreamSandboxProbeRequest };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Validate an untrusted incoming SandboxProbeRequest (either Room tier-2 or Dream generalisation).
 * Rejects unknown fields, tier-3 kinds, invalid rooms, and lookalike dependency smuggling.
 */
export function validateProbeRequest(input: unknown): Result<ValidatedProbeRequest> {
  if (!isPlainObject(input)) return err("not_object", "", "expected a JSON object");

  if (typeof input.probe_id !== "string" || !PROBE_ID_RE.test(input.probe_id)) {
    return err("bad_format", "probe_id", "invalid probe_id");
  }
  const roomParsed = parseRoomId(input.room);
  if (!roomParsed.ok) return err(roomParsed.error.code, "room", roomParsed.error.message);

  if (typeof input.error_sig !== "string" || !HEX64_RE.test(input.error_sig)) {
    return err("bad_format", "error_sig", "error_sig must be 64 lower-case hex chars");
  }
  if (
    typeof input.version_range !== "string" ||
    input.version_range.length === 0 ||
    input.version_range.length > MAX_RANGE_LENGTH ||
    !isValidRange(input.version_range)
  ) {
    return err("bad_format", "version_range", "invalid semver version_range");
  }

  const parsedFix = parseFix(input.kind, input.fix, "fix");
  if (!parsedFix.ok) return parsedFix;

  const roomBound = checkFixForRoom(parsedFix.value.kind, parsedFix.value.fix, input.room);
  if (!roomBound.ok) return roomBound;

  const hasRoomFields = "cluster_id" in input || "risk_tier" in input;
  const hasDreamFields = "claim_id" in input || "derived_from" in input;
  if (hasRoomFields && hasDreamFields) {
    return err("bad_format", "", "request cannot mix room and dream probe fields");
  }

  if (hasRoomFields) {
    for (const k of Object.keys(input)) {
      if (!ROOM_FIELDS.has(k)) return err("unknown_field", k, "unknown field");
    }
    if (typeof input.cluster_id !== "string" || !CLUSTER_ID_RE.test(input.cluster_id)) {
      return err("bad_format", "cluster_id", "invalid cluster_id");
    }
    if (input.risk_tier !== 2) {
      return err("tier_mismatch", "risk_tier", "room sandbox probes require risk_tier: 2");
    }
    if (RISK_TIER[parsedFix.value.kind as FixKind] !== 2) {
      return err("tier_mismatch", "kind", "room sandbox probes only run on tier-2 fix kinds");
    }
    const request: SandboxProbeRequest = {
      probe_id: input.probe_id,
      room: input.room as string,
      cluster_id: input.cluster_id,
      error_sig: input.error_sig,
      kind: parsedFix.value.kind,
      fix: parsedFix.value.fix,
      version_range: input.version_range,
      risk_tier: 2,
    };
    return ok({ mode: "room", request });
  }

  if (hasDreamFields) {
    for (const k of Object.keys(input)) {
      if (!DREAM_FIELDS.has(k)) return err("unknown_field", k, "unknown field");
    }
    if (typeof input.claim_id !== "string" || !CLAIM_ID_RE.test(input.claim_id)) {
      return err("bad_format", "claim_id", "invalid claim_id");
    }
    if (
      !Array.isArray(input.derived_from) ||
      input.derived_from.length === 0 ||
      input.derived_from.length > 100 ||
      !input.derived_from.every((id) => typeof id === "string" && CLAIM_ID_RE.test(id))
    ) {
      return err("bad_format", "derived_from", "derived_from must be a non-empty array of claim ids");
    }
    const request: SandboxProbeRequest = {
      probe_id: input.probe_id,
      room: input.room as string,
      claim_id: input.claim_id,
      error_sig: input.error_sig,
      kind: parsedFix.value.kind,
      fix: parsedFix.value.fix,
      version_range: input.version_range,
      derived_from: input.derived_from,
    };
    return ok({ mode: "dream", request });
  }

  return err("missing_field", "", "expected room (cluster_id, risk_tier) or dream (claim_id, derived_from) probe fields");
}
