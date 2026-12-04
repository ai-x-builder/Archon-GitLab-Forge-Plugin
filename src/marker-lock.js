import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ForgeFailure } from './client.js';

// Archon launches one executable per request. A SQLite write transaction is
// released by the OS even when that executable is killed. Use a bounded set
// of empty files; neither the marker nor the credential is written to disk.
export async function withMarkerLock(client, repo, collection, marker, run) {
  const host = new URL('https://' + repo.host).host;
  const key = JSON.stringify([host, collection.toLowerCase(), marker]);
  const shard = createHash('sha256').update(key).digest('hex').slice(0, 2);
  let database;
  try {
    try {
      const home = homedir();
      if (!isAbsolute(home)) throw new Error('Missing user home directory');
      const directory = join(home, '.cache', 'archon-forge-gitlab', 'marker-locks');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      database = new Database(join(directory, shard + '.sqlite'), { create: true });
      database.exec('PRAGMA busy_timeout = 0');
      while (true) {
        client.deadline.throwIfAborted();
        try {
          database.exec('BEGIN IMMEDIATE');
          break;
        } catch (error) {
          if (error.code !== 'SQLITE_BUSY') throw error;
          await delay(50, undefined, { signal: client.deadline });
        }
      }
    } catch {
      throw new ForgeFailure('unavailable', 'Could not acquire the local GitLab marker lock');
    }
    return await run();
  } finally {
    database?.close();
  }
}
