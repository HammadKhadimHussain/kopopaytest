import 'dotenv/config';
import { createApp } from './app';
import { closeDatabase, connectDatabase } from './config/database';
import { config } from './config/env';
import { logError, logInfo } from './config/log';

async function start(): Promise<void> {
  const database = connectDatabase();
  const ready = await database.schema.hasTable('accounts');
  if (!ready) {
    logError('Database is not migrated. Run npm run migrate.');
    await closeDatabase();
    process.exit(1);
  }

  const app = createApp();
  app.listen(config.port, () => {
    logInfo(`Wallet service listening on http://localhost:${config.port}`);
  });
}

start().catch((error: unknown) => {
  logError(error);
  process.exit(1);
});
