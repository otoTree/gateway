import { loadConfig } from "./config/env.js";
import { buildServer } from "./server.js";

const config = loadConfig();
const { app, bootstrap } = await buildServer(config);

await app.listen({ port: config.port, host: config.host });

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, "Shutting down tokenhub");
  try {
    await app.close();
    process.exitCode = 0;
  } catch (error) {
    app.log.error({ err: error }, "Failed to shut down cleanly");
    process.exitCode = 1;
  }
}

process.once("SIGTERM", () => void shutdown("SIGTERM"));
process.once("SIGINT", () => void shutdown("SIGINT"));

app.log.info(
  {
    adminUrl: `${config.publicBaseUrl}/admin/`,
    bootstrapAdminEmail: bootstrap.admin.email,
    bootstrapAdminCreated: bootstrap.created
  },
  "tokenhub is ready"
);
