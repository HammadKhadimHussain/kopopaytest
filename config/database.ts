import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import knex, { type Knex } from 'knex';
import knexConfig from '../knexfile';
import { config } from './env';

type SqliteTransactionPrototype = {
  begin: (connection: unknown) => Promise<unknown>;
  query: (connection: unknown, sql: string) => Promise<unknown>;
};

const nodeRequire = createRequire(path.join(process.cwd(), 'package.json'));
const SqliteTransaction = nodeRequire(
  'knex/lib/dialects/sqlite3/execution/sqlite-transaction',
) as { prototype: SqliteTransactionPrototype };

SqliteTransaction.prototype.begin = function beginImmediate(
  this: SqliteTransactionPrototype,
  connection: unknown,
) {
  return this.query(connection, 'BEGIN IMMEDIATE;');
};

let active: Knex | undefined;

export function createKnex(filename: string): Knex {
  const resolved = path.resolve(filename);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  return knex({
    ...knexConfig,
    connection: { filename: resolved },
  });
}

export function registerDatabase(connection: Knex): void {
  active = connection;
}

export function connectDatabase(): Knex {
  const connection = createKnex(config.databaseFile);
  registerDatabase(connection);
  return connection;
}

export function clearDatabase(): void {
  active = undefined;
}

export async function closeDatabase(): Promise<void> {
  const connection = active;
  active = undefined;
  if (connection) await connection.destroy();
}

function current(): Knex {
  if (!active) {
    throw new Error('Database is not connected.');
  }
  return active;
}

export const db = new Proxy(function database() {
  return undefined;
}, {
  apply(_target, _thisArg, args: [string]) {
    const connection = current();
    return connection(args[0]);
  },
  get(_target, property) {
    const connection = current();
    const value = Reflect.get(connection, property, connection) as unknown;
    if (typeof value === 'function') {
      return (value as (...fnArgs: unknown[]) => unknown).bind(connection);
    }
    return value;
  },
}) as unknown as Knex;
