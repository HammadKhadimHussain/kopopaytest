import type { Knex } from 'knex';
import { registerDatabase } from '../../config/database';
import { createUser } from '../../models/Wallet';

export async function seed(knex: Knex): Promise<void> {
  registerDatabase(knex);
  await knex.transaction(async (trx) => {
    await trx('ledger_entries').del();
    await trx('webhook_events').del();
    await trx('topups').del();
    await trx('idempotency_keys').del();
    await trx('accounts').where({ kind: 'wallet' }).del();
    await trx('users').del();
    await trx.raw("delete from sqlite_sequence where name = 'users'");
  });

  await createUser({ name: 'Ada Lovelace', currency: 'NGN', openingMinor: 500_000 });
  await createUser({ name: 'Grace Hopper', currency: 'NGN', openingMinor: 0 });
  await createUser({ name: 'Katherine Johnson', currency: 'USD', openingMinor: 10_000 });
}
