import fs from 'node:fs';
import path from 'node:path';

const directory = path.join(process.cwd(), 'logs');
const logFile = path.join(directory, 'app.log');

function write(level: 'INFO' | 'ERROR', message: string): void {
  const line = `${new Date().toISOString()} ${level} ${message}`;
  if (level === 'ERROR') console.error(line);
  else console.log(line);
  fs.mkdirSync(directory, { recursive: true });
  fs.appendFileSync(logFile, `${line}\n`);
}

export function logInfo(message: string): void {
  write('INFO', message);
}

export function logError(error: unknown): void {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  write('ERROR', message);
}
