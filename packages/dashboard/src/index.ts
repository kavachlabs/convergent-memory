/** @cm/dashboard: operator dashboard (static site, plain TS + DOM). Entry for the browser is src/main.ts. */
export type { DashboardSnapshot, GatewayMetrics, RoomView } from "./api";
export { fetchDashboard, parseGatewayMetrics, parseRoomMetrics } from "./api";
export { computeExposed } from "./derive";
