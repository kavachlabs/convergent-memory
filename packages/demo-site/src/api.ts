/**
 * Mock Acme API (Worker module, plain fetch handler). Enforces the v5 breaking change:
 *   POST /v2/charge now requires header `X-Idempotency-Key` (400 missing_header otherwise)
 *   and the body param `amount_cents` was renamed `amount` (400 unknown_parameter otherwise).
 * Fictional company; no real service is contacted.
 */

export const DOCS_URL = "https://demo.rooms.local/changelog#v5";
const KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;

export interface AcmeErrorBody {
  error: {
    type: "invalid_request_error" | "authentication_error";
    code: "missing_header" | "invalid_header" | "unknown_parameter" | "missing_parameter" | "invalid_parameter" | "unauthorized";
    message: string;
    param?: string;
    header?: string;
    doc_url?: string;
  };
}

const store = new Map<string, { fingerprint: string; body: unknown }>();
export function resetIdempotencyStore(): void {
  store.clear();
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "x-acme-api-version": "2026-05", ...headers },
  });
}
function err(status: number, e: AcmeErrorBody["error"]): Response {
  return json(status, { error: e } satisfies AcmeErrorBody);
}

async function charge(req: Request): Promise<Response> {
  const auth = req.headers.get("authorization") ?? "";
  if (!/^Bearer sk_(test|live)_[A-Za-z0-9]{4,}$/.test(auth)) {
    return err(401, { type: "authentication_error", code: "unauthorized", message: "Provide a secret key: Authorization: Bearer sk_test_..." });
  }
  const key = req.headers.get("x-idempotency-key");
  if (key === null || key === "") {
    return err(400, {
      type: "invalid_request_error",
      code: "missing_header",
      header: "X-Idempotency-Key",
      message: "Missing required header X-Idempotency-Key. Required on POST /v2/charge since v5.0.0.",
      doc_url: DOCS_URL,
    });
  }
  if (!KEY_RE.test(key)) {
    return err(400, {
      type: "invalid_request_error",
      code: "invalid_header",
      header: "X-Idempotency-Key",
      message: "X-Idempotency-Key must be 8 to 64 characters of A-Z, a-z, 0-9, _ or -.",
    });
  }
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await req.json();
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
    body = parsed as Record<string, unknown>;
  } catch {
    return err(400, { type: "invalid_request_error", code: "invalid_parameter", message: "Request body must be a JSON object." });
  }
  if ("amount_cents" in body) {
    return err(400, {
      type: "invalid_request_error",
      code: "unknown_parameter",
      param: "amount_cents",
      message: "Unknown parameter: amount_cents. It was renamed to amount in v5.0.0.",
      doc_url: DOCS_URL,
    });
  }
  const { amount, currency } = body;
  if (amount === undefined) {
    return err(400, { type: "invalid_request_error", code: "missing_parameter", param: "amount", message: "Missing required parameter: amount (integer, minor units)." });
  }
  if (typeof amount !== "number" || !Number.isInteger(amount) || amount < 50) {
    return err(400, { type: "invalid_request_error", code: "invalid_parameter", param: "amount", message: "amount must be an integer of at least 50 (minor units)." });
  }
  if (typeof currency !== "string" || !/^[a-z]{3}$/.test(currency)) {
    return err(400, { type: "invalid_request_error", code: "invalid_parameter", param: "currency", message: "currency must be a lowercase three-letter code, e.g. usd." });
  }
  const fingerprint = JSON.stringify({ amount, currency });
  const prior = store.get(key);
  if (prior) {
    if (prior.fingerprint !== fingerprint) {
      return err(400, { type: "invalid_request_error", code: "invalid_header", header: "X-Idempotency-Key", message: "Key already used with different parameters." });
    }
    return json(200, prior.body, { "idempotent-replayed": "true" });
  }
  const result = { id: `ch_${key.replace(/[^A-Za-z0-9]/g, "").slice(0, 12).padEnd(12, "0")}`, object: "charge", amount, currency, status: "succeeded" };
  store.set(key, { fingerprint, body: result });
  return json(200, result);
}

export async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === "/v2/charge") {
    if (req.method !== "POST") return json(405, { error: { type: "invalid_request_error", code: "invalid_parameter", message: "Use POST." } }, { allow: "POST" });
    return charge(req);
  }
  return json(404, { error: { type: "invalid_request_error", code: "invalid_parameter", message: "Not found." } });
}

export default { fetch: handle };
