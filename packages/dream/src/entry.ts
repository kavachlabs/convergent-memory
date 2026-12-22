/**
 * Bundle entry (dist/dream.js). Exports ONLY the default handler: workerd treats every named export of a
 * wrangler config's main module as an entrypoint and refuses non-handler values (e.g. DIGEST_CRON).
 */
export { default } from "./worker";
