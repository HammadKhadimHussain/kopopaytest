import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config();

function portFromEnv(value: string | undefined): number {
  if (!value) return 3000;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return 3000;
  return port;
}

export const config = {
  port: portFromEnv(process.env.PORT),
  databaseFile: process.env.DATABASE_FILE ?? path.join(process.cwd(), 'data', 'wallet.sqlite'),
  webhookSecret: process.env.PROVIDER_WEBHOOK_SECRET ?? 'whsec_test_4f8c2a91e6b7',
};
