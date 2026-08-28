/**
 * Opening the database, and getting the schema up to date.
 *
 * `node:sqlite` ships with Deno, so this needs no dependency and no `--allow-ffi`; the
 * process runs with read and write access to one directory and nothing else.
 */

import { DatabaseSync } from 'node:sqlite';
import { dirname } from 'node:path';

import { MIGRATIONS } from './migrations.ts';

export type Database = DatabaseSync;

export interface OpenOptions {
  /** A filesystem path, or `:memory:` for tests. */
  readonly path: string;
  readonly verbose?: boolean;
}

export function openDatabase({ path, verbose = false }: OpenOptions): Database {
  ensureDirectory(path);
  const db = new DatabaseSync(path);

  // WAL lets a reader (Litestream, `sqlite3`, a backup) run while the server writes.
  // `normal` synchronous is the standard pairing: durable across a process crash, and
  // at risk only if the machine itself loses power mid-write.
  if (path !== ':memory:') {
    db.exec('pragma journal_mode = wal');
    db.exec('pragma synchronous = normal');
  }
  db.exec('pragma foreign_keys = on');
  db.exec('pragma busy_timeout = 5000');

  migrate(db, verbose);
  return db;
}

/**
 * Make sure the directory holding the database exists.
 *
 * SQLite creates the database file but not the directory it lives in, and the error when
 * that directory is missing is `unable to open database file` — which reads like a
 * permissions problem and is not one. A first run should not need a `mkdir` first, and
 * neither should a deploy to a fresh machine.
 *
 * Here rather than in `main.ts` so that everything opening a database gets it: the
 * server, the smoke test, and whatever comes next.
 */
function ensureDirectory(path: string): void {
  if (path === ':memory:' || path === '') return;

  const dir = dirname(path);
  // A bare filename has no directory to make, and `.` already exists by definition.
  if (dir === '' || dir === '.') return;

  Deno.mkdirSync(dir, { recursive: true });
}

/** Apply every migration the database has not seen. Returns the resulting version. */
export function migrate(db: Database, verbose = false): number {
  const row = db.prepare('pragma user_version').get() as { user_version: number };
  let version = row.user_version;

  if (version > MIGRATIONS.length) {
    throw new Error(
      `Database is at schema version ${version}, but this build only knows ${MIGRATIONS.length}. ` +
        `Refusing to run: a newer server has already migrated this file.`,
    );
  }

  for (let i = version; i < MIGRATIONS.length; i++) {
    if (verbose) console.log(`migrating to schema version ${i + 1}`);
    db.exec('begin');
    try {
      db.exec(MIGRATIONS[i]);
      // `pragma` will not take a bound parameter, and `i` is a loop index, not input.
      db.exec(`pragma user_version = ${i + 1}`);
      db.exec('commit');
    } catch (err) {
      db.exec('rollback');
      throw new Error(`Migration ${i + 1} failed: ${(err as Error).message}`, {
        cause: err,
      });
    }
    version = i + 1;
  }

  return version;
}
