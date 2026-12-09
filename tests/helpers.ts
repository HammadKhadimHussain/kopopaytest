import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { register } from 'tsx/cjs/api';
import type { Express } from 'express';
import type { Knex } from 'knex';
import { createApp } from '../app';
import { clearDatabase, createKnex, registerDatabase } from '../config/database';

register();

export type TestApp = {
  app: Express;
  db: Knex;
  directory: string;
  close: () => Promise<void>;
};

export async function setup(): Promise<TestApp> {
  const directory = mkdtempSync(path.join(tmpdir(), 'kopopay-'));
  const db = createKnex(path.join(directory, 'wallet.sqlite'));
  try {
    await db.migrate.latest();
    registerDatabase(db);
  } catch (error) {
    clearDatabase();
    await db.destroy();
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }

  return {
    app: createApp(),
    db,
    directory,
    async close() {
      clearDatabase();
      await db.destroy();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
