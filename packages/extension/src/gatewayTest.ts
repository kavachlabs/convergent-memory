import { ROUTES } from "@cm/shared";
import { normalizeGateway } from "./roomState";

export interface TestResult {
  ok: boolean;
  message: string;
}
type FetchLike = (url: string, init: { method: "GET"; credentials: "omit"; cache: "no-store" }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/**
 * Options "Test connection": one GET to the user-entered gateway's public health route. No token is sent and
 * nothing else is contacted.
 */
export async function testGateway(raw: string, fetchFn: FetchLike): Promise<TestResult> {
  const base = normalizeGateway(raw);
  if (!base) return { ok: false, message: "Gateway URL must be https (or http on localhost or 127.0.0.1)." };
  let res;
  try {
    res = await fetchFn(base + ROUTES.healthz, { method: "GET", credentials: "omit", cache: "no-store" });
  } catch {
    return { ok: false, message: "Could not reach the gateway (network error, wrong URL, or blocked by CORS or permissions)." };
  }
  if (!res.ok) return { ok: false, message: `Gateway answered HTTP ${res.status}.` };
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    /* fallthrough */
  }
  if ((body as { ok?: unknown } | null)?.ok !== true) return { ok: false, message: "Reached a server, but it is not a Blindfold gateway." };
  return { ok: true, message: "Gateway reachable. (The token is checked when a docs page connects.)" };
}
