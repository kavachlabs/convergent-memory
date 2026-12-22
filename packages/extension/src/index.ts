/** @cm/extension — Chrome MV3 extension. Entry points are background.ts, content.ts, panel/panel.ts, options.ts. */
export { Controller } from "./controller";
export { RoomConnection, PresenceCoalescer } from "./connection";
export { parseDigest, describeFix } from "./digest";
