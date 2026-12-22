/**
 * The local MCP server's seam to @cm/client-core and @cm/shared. Direct bindings only: there is no
 * local normaliser, keying, filtering or rendering, so a lookup here computes exactly the error_sig and
 * room id the extension, the remote MCP and the dream worker compute. `Core` exists so tests can mock it.
 */
import {
  containsSecret,
  DEFAULT_ALLOWLIST,
  filterDigest,
  normalizeError,
  redactText,
  renderClaims,
  roomForTarget,
  roomForUrl,
} from "@cm/client-core";
import { generateKeyPair, signClaim, signReceipt, UNTRUSTED_LABEL } from "@cm/shared";
import type { Claim, Digest, DigestEntry, ReceiptInput, RoomTarget } from "@cm/shared";

export interface Core {
  /** client-core normalizeError over the RAW error (on device): same error_sig as every other client. */
  normaliseError(raw: string): Promise<{ error_norm: string; error_sig: string }>;
  /** Canonical room id or null when the URL is not keyable / not allowlisted. */
  roomIdFromUrl(url: string): Promise<string | null>;
  /** Canonical room id for url | package | cli, or null when not allowlisted. */
  roomForTarget(t: RoomTarget): Promise<string | null>;
  redact(text: string): Promise<string>;
  /** true when the text still looks like it contains a credential. */
  hasSecret(text: string): Promise<boolean>;
  filterDigest(digest: Digest, q: { error_sig: string; section_hash?: string; version?: string }): Promise<DigestEntry[]>;
  renderClaims(entries: DigestEntry[], room: string): Promise<string>;
  generateKeyPair(): Promise<{ publicKey: string; privateKey: string }>;
  signClaim(claim: Claim, privateKey: string): Promise<string>;
  signReceipt(receipt: ReceiptInput, privateKey: string): Promise<string>;
}

export function createCore(): Core {
  return {
    async normaliseError(raw) {
      const r = await normalizeError(raw);
      return { error_norm: r.error_norm, error_sig: r.error_sig };
    },
    async roomIdFromUrl(url) {
      return roomForUrl(url, DEFAULT_ALLOWLIST);
    },
    async roomForTarget(t) {
      return roomForTarget(t, DEFAULT_ALLOWLIST);
    },
    async redact(text) {
      return redactText(text);
    },
    async hasSecret(text) {
      return containsSecret(text);
    },
    async filterDigest(digest, q) {
      return filterDigest(digest, q);
    },
    async renderClaims(entries) {
      const body = renderClaims(entries);
      return body.includes(UNTRUSTED_LABEL) ? body : `[${UNTRUSTED_LABEL}]\n${body}`;
    },
    generateKeyPair: () => generateKeyPair(),
    signClaim: (claim, privateKey) => signClaim(claim, privateKey),
    signReceipt: (receipt, privateKey) => signReceipt(receipt, privateKey),
  };
}
