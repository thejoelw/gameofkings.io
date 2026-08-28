/**
 * Opening the database on a machine that has never run the server.
 *
 * The README says the server creates `data/gok.db` on first run. It creates the *file* —
 * SQLite does that much on its own — but not the directory holding it, and the error when
 * the directory is missing is `unable to open database file`, which reads like a
 * permissions problem and sends you looking in the wrong place. A first run should just
 * work, so the claim is tested rather than trusted.
 */

import { assertEquals, assertStringIncludes } from '@std/assert';

import { openDatabase } from './db.ts';
import { MIGRATIONS } from './migrations.ts';
import { Store } from './store.ts';

/** A directory that exists, containing nothing. Removed however the test ends. */
function inTempDir(body: (dir: string) => void): void {
  const dir = Deno.makeTempDirSync({ prefix: 'gok-db-' });
  try {
    body(dir);
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
}

Deno.test('opening a database makes the directory it lives in', () => {
  inTempDir((dir) => {
    const path = `${dir}/data/gok.db`;
    const db = openDatabase({ path });
    try {
      assertEquals(Deno.statSync(path).isFile, true, 'the file should exist');
      const { user_version } = db.prepare('pragma user_version').get() as {
        user_version: number;
      };
      assertEquals(user_version, MIGRATIONS.length, 'and be migrated');
    } finally {
      db.close();
    }
  });
});

Deno.test('nested directories are made too, the way a fresh deploy needs', () => {
  // `ops/gameofkings.service` points `GOK_DB` at `/srv/gameofkings/data/gok.db`, so the
  // first boot on a new machine is exactly this case with more than one level missing.
  inTempDir((dir) => {
    const path = `${dir}/srv/gameofkings/data/gok.db`;
    const db = openDatabase({ path });
    db.close();
    assertEquals(Deno.statSync(path).isFile, true);
  });
});

Deno.test('an existing directory is left alone, and reopening keeps the data', () => {
  inTempDir((dir) => {
    const path = `${dir}/gok.db`;

    // Written through the store rather than by hand, so the test cannot drift from the
    // schema it is meant to be checking survives.
    const first = new Store(openDatabase({ path }));
    first.createUser('u1', 'Ada', 'key-1', 1);
    first.close();

    const second = new Store(openDatabase({ path }));
    try {
      assertEquals(second.userById('u1')?.username, 'Ada', 'reopening started afresh');
    } finally {
      second.close();
    }
  });
});

Deno.test(':memory: is not a path, and no directory is made for it', () => {
  // The tests and the smoke harness all open in memory. Treating `:memory:` as a
  // filename would leave a stray directory beside whatever ran.
  const before = Deno.readDirSync('.').next();
  const db = openDatabase({ path: ':memory:' });
  db.close();
  assertEquals(Deno.statSync('.').isDirectory, true);
  assertEquals(before.done, Deno.readDirSync('.').next().done);
});

Deno.test('a database that will not open says which one', () => {
  // A directory where the file should be: the one failure `ensureDirectory` cannot fix,
  // and the error still has to name the path so it is findable.
  inTempDir((dir) => {
    const path = `${dir}/gok.db`;
    Deno.mkdirSync(path);
    try {
      openDatabase({ path });
      throw new Error('expected opening a directory as a database to fail');
    } catch (err) {
      assertStringIncludes((err as Error).message, path);
    }
  });
});
