import { parseCliArgs, startDemoServer } from "./server";

const { host, port } = parseCliArgs(process.argv.slice(2));
const started = await startDemoServer({ host, port });
console.log(
  `Blindfold (blindfold.sh) Poison the Room CTF listening on http://${started.host}:${started.port} (${started.url})`,
);

const shutdown = async () => {
  await started.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
