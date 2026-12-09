import fs from 'node:fs';
import path from 'node:path';
import type { Knex } from 'knex';
import type { Database } from 'better-sqlite3';
import { config } from './config/env';

const databaseFile = path.resolve(config.databaseFile);
fs.mkdirSync(path.dirname(databaseFile), { recursive: true });

const knexConfig: Knex.Config = {
  client: 'better-sqlite3',
  connection: {
    filename: databaseFile,
  },
  useNullAsDefault: true,
  pool: {
    min: 1,
    max: 1,
    afterCreate(connection: Database, done: (error: Error | null, conn: Database) => void) {
      connection.pragma('journal_mode = WAL');
      connection.pragma('foreign_keys = ON');
      connection.pragma('busy_timeout = 5000');
      done(null, connection);
    },
  },
  migrations: {
    directory: path.join(process.cwd(), 'database', 'migrations'),
    extension: 'ts',
    tableName: 'knex_migrations',
  },
  seeds: {
    directory: path.join(process.cwd(), 'database', 'seeds'),
    extension: 'ts',
  },
};

export default knexConfig;
