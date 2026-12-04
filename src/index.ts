import { loadConfig } from './config.ts';
import { initDatabase } from './db/database.ts';
import { TicketRepository } from './db/ticket-repo.ts';
import { RunRepository } from './db/run-repo.ts';
import { EventRepository } from './db/event-repo.ts';
import { SettingsRepository } from './db/settings-repo.ts';
import { EventBus } from './sse/event-bus.ts';
import { DockerClient } from './runner/docker-client.ts';
import { Orchestrator } from './core/orchestrator.ts';
import { createServer, type ServerHooks } from './server/app.ts';

export async function bootstrap(configOverrides = {}, hooks: ServerHooks = {}) {
  const config = loadConfig(configOverrides);
  const db = initDatabase(config.dbPath);

  const ticketRepo = new TicketRepository(db);
  const runRepo = new RunRepository(db);
  const eventRepo = new EventRepository(db);
  const settingsRepo = new SettingsRepository(db, config.dataDir);
  const eventBus = new EventBus(eventRepo);
  const dockerClient = new DockerClient();

  const orchestrator = new Orchestrator(
    ticketRepo,
    runRepo,
    settingsRepo,
    eventBus,
    dockerClient,
    config
  );

  await orchestrator.start();
  // «Hay versión nueva»: ask npm now and once a day (BOND_APP_UPDATE_CHECK=0 turns it off).
  if (config.updateCheck) orchestrator.updates.start();

  const server = createServer(orchestrator, hooks);

  return new Promise<{ server: typeof server; orchestrator: Orchestrator; port: number }>((resolve) => {
    server.listen(config.port, config.host, () => {
      const address = server.address();
      const actualPort = typeof address === 'object' && address ? address.port : config.port;
      console.log(`[bond-orchestrator] Orchestrator listening on http://${config.host}:${actualPort}`);
      resolve({ server, orchestrator, port: actualPort });
    });
  });
}

// Direct invocation
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/.*\//, ''))) {
  bootstrap().catch((err) => {
    console.error('[bond-orchestrator] Fatal error during startup:', err);
    process.exit(1);
  });
}
