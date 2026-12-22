/**
 * Sandbox adapter (spec sections 6 and 8): the tier-2 "sandbox re-check".
 *
 * Probes run in an isolated environment OUTSIDE workerd (a container or VM), because workerd is not a hardened
 * sandbox. This adapter only speaks typed JSON to it over HTTP: POST SANDBOX_URL with SandboxProbeRequest,
 * bearer SANDBOX_TOKEN. Unset SANDBOX_URL means "no sandbox": every probe returns not-passed, so tier-2
 * clusters never promote (fail closed).
 *
 * Who calls it: only the Room DO's alarm, for a tier-2 cluster that already satisfies every promotion rule
 * except sandbox_passed. The request carries the cluster's CANONICAL fix (closed, typed fields) and nothing
 * about who staged it. No client-reachable route calls this or reads its result.
 *
 * The runner's verdict is not trusted on its own: it must echo probe_id, report passed=true AND show
 * before_status >= 400 and after_status < 400 (the failure reproduced, then the fix worked). The verdict parser is the
 * single shared one (@cm/shared parseSandboxVerdict / verdictPasses), also used by the dream worker.
 */

import { parseSandboxVerdict, verdictPasses, type RoomSandboxProbeRequest } from "@cm/shared";
import type { Env } from "../env";

export type SandboxProbeRequest = RoomSandboxProbeRequest;

export interface SandboxOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export { parseSandboxVerdict, verdictPasses, type SandboxVerdict } from "@cm/shared";

/**
 * Ask the external runner to re-check a fix. Returns true only on a validated pass. Never throws: an unset
 * SANDBOX_URL, a network error, a timeout or a malformed answer all return false.
 */
export async function runSandboxProbe(
  env: Pick<Env, "SANDBOX_URL" | "SANDBOX_TOKEN">,
  req: SandboxProbeRequest,
  opts: SandboxOptions = {},
): Promise<boolean> {
  if (!env.SANDBOX_URL) return false;
  try {
    const res = await (opts.fetch ?? fetch)(env.SANDBOX_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(env.SANDBOX_TOKEN ? { authorization: `Bearer ${env.SANDBOX_TOKEN}` } : {}),
      },
      body: JSON.stringify(req),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return false;
    }
    const text = await res.text();
    if (text.length > 16 * 1024) return false;
    return verdictPasses(parseSandboxVerdict(JSON.parse(text), req.probe_id));
  } catch {
    return false;
  }
}
