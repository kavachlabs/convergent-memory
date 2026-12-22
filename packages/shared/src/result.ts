/**
 * Result type used by every validator / parser in @cm/shared.
 * Error messages are static strings (never echo user input), so they are safe to log or return.
 */

export type ValidationErrorCode =
  | "not_object"
  | "unknown_field"
  | "missing_field"
  | "bad_type"
  | "bad_format"
  | "out_of_range"
  | "too_large"
  | "unknown_kind"
  | "tier3_rejected"
  | "tier_mismatch"
  | "room_mismatch"
  | "source_ref_not_allowed"
  | "bad_json";

export interface ValidationError {
  code: ValidationErrorCode;
  /** Dotted path to the offending field, e.g. "claim.fix.header". "" for the root. */
  path: string;
  message: string;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: ValidationError };

export function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}

export function err<T = never>(code: ValidationErrorCode, path: string, message: string): Result<T> {
  return { ok: false, error: { code, path, message } };
}

/** Throws a ValidationFailure if the result is not ok; returns the value otherwise. */
export function unwrap<T>(r: Result<T>): T {
  if (r.ok) return r.value;
  throw new ValidationFailure(r.error);
}

export class ValidationFailure extends Error {
  readonly error: ValidationError;
  constructor(error: ValidationError) {
    super(`${error.code} at ${error.path || "<root>"}: ${error.message}`);
    this.name = "ValidationFailure";
    this.error = error;
  }
}
