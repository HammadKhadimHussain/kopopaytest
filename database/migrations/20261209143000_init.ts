import type { Knex } from 'knex';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('users', (table) => {
    table.increments('id').primary();
    table.text('name').notNullable();
    table.text('created_at').notNullable();
  });

  await knex.schema.createTable('accounts', (table) => {
    table.increments('id').primary();
    table.integer('user_id').nullable().references('id').inTable('users');
    table.text('currency').notNullable().checkIn(['NGN', 'USD']);
    table.text('kind').notNullable().checkIn(['wallet', 'provider_cash']);
    table.integer('version').notNullable().defaultTo(0);
    table.text('created_at').notNullable();
    table.check(
      "(kind = 'wallet' and user_id is not null) or (kind = 'provider_cash' and user_id is null)",
    );
  });

  await knex.raw(`
    create unique index accounts_one_wallet_per_user
    on accounts (user_id)
    where kind = 'wallet'
  `);
  await knex.raw(`
    create unique index accounts_one_provider_cash_per_currency
    on accounts (currency)
    where kind = 'provider_cash'
  `);

  await knex.schema.createTable('ledger_entries', (table) => {
    table.increments('id').primary();
    table.integer('debit_account_id').notNullable().references('id').inTable('accounts');
    table.integer('credit_account_id').notNullable().references('id').inTable('accounts');
    table.integer('amount_minor').notNullable().checkPositive();
    table.text('currency').notNullable().checkIn(['NGN', 'USD']);
    table.text('kind').notNullable().checkIn(['opening', 'transfer', 'topup', 'refund']);
    table.text('reference').notNullable();
    table.text('created_at').notNullable();
    table.unique(['kind', 'reference']);
    table.check('debit_account_id <> credit_account_id');
    table.index(['debit_account_id']);
    table.index(['credit_account_id']);
  });

  await knex.schema.createTable('idempotency_keys', (table) => {
    table.text('idempotency_key').primary();
    table.text('request_hash').notNullable();
    table.text('status').notNullable().checkIn(['processing', 'completed']);
    table.integer('response_status').nullable();
    table.text('response_body').nullable();
    table.text('created_at').notNullable();
    table.text('updated_at').notNullable();
  });

  await knex.schema.createTable('topups', (table) => {
    table.increments('id').primary();
    table.integer('user_id').notNullable().references('id').inTable('users');
    table.integer('account_id').notNullable().references('id').inTable('accounts');
    table.integer('amount_minor').notNullable().checkPositive();
    table.text('currency').notNullable().checkIn(['NGN', 'USD']);
    table.text('provider_reference').notNullable().unique();
    table.integer('succeeded_minor').notNullable().defaultTo(0);
    table.integer('refunded_minor').notNullable().defaultTo(0);
    table.integer('applied_minor').notNullable().defaultTo(0);
    table.text('succeeded_at').nullable();
    table.text('created_at').notNullable();
    table.check('succeeded_minor = 0 or succeeded_minor = amount_minor');
    table.check('refunded_minor >= 0 and refunded_minor <= amount_minor');
    table.check('applied_minor >= 0 and applied_minor <= amount_minor');
    table.index(['succeeded_at']);
  });

  await knex.schema.createTable('webhook_events', (table) => {
    table.text('id').primary();
    table.text('provider_reference').notNullable();
    table.text('type').notNullable().checkIn(['succeeded', 'refunded', 'partially_refunded']);
    table.integer('amount_minor').notNullable().checkPositive();
    table.text('created_at').notNullable();
    table.index(['provider_reference']);
  });

  const createdAt = new Date().toISOString();
  await knex('accounts').insert([
    { user_id: null, currency: 'NGN', kind: 'provider_cash', version: 0, created_at: createdAt },
    { user_id: null, currency: 'USD', kind: 'provider_cash', version: 0, created_at: createdAt },
  ]);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('webhook_events');
  await knex.schema.dropTableIfExists('topups');
  await knex.schema.dropTableIfExists('idempotency_keys');
  await knex.schema.dropTableIfExists('ledger_entries');
  await knex.schema.dropTableIfExists('accounts');
  await knex.schema.dropTableIfExists('users');
}
