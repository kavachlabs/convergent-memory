/**
 * @cm/demo-site: two-page docs site for the fictional "Acme SDK" with a deliberate v5 breaking change,
 * plus a mock Acme API (src/api.ts) that enforces it. Origin: demo.rooms.local.
 */
export { handle as handleAcmeApi, resetIdempotencyStore } from "./api";
export { ORIGIN, renderQuickstart, renderChangelog } from "./pages";
