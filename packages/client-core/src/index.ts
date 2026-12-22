/**
 * @cm/client-core — on-device logic shared by the browser extension and the local MCP server:
 * error-sig normalisation, section_hash, URL keying + allowlist, redaction + secret scanner,
 * local digest filtering, fixed claim template, claim building/signing, gateway + room socket clients.
 * Browser (MV3 service worker / content script) and Node 22 safe: WebCrypto only, no Node builtins.
 */

export * from "./patterns";
export * from "./errorSig";
export * from "./sectionHash";
export * from "./html";
export * from "./allowlist";
export * from "./urlKey";
export * from "./redact";
export * from "./secretScan";
export * from "./digest";
export * from "./template";
export * from "./buildClaim";
export * from "./gatewayClient";
export * from "./roomSocket";
