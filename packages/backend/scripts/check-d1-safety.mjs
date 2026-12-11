#!/usr/bin/env node
/**
 * Manual regression check for the D1-compat data-safety fixes.
 * Runs against a live backend (use a throwaway DB_PATH — it creates projects).
 *
 *   DB_PATH=/tmp/sdg-check/synthetic.db npm run dev -w @synthetic/backend
 *   node packages/backend/scripts/check-d1-safety.mjs [baseUrl]
 *
 * Checks:
 *   1. Multi-statement /execute: a failing script rolls back completely;
 *      scripts with own BEGIN/COMMIT, triggers, FK-off rebuilds, VACUUM and
 *      PRAGMA journal_mode still run.
 *   2. Project save (PUT /api/v1/projects/:id): keeps D1-created tables
 *      (incl. d1_migrations, sqlite_sequence), creates schema tables / adds
 *      schema columns, drops only tables/columns the user removed, answers
 *      409 to a stale client, only adds when no expectedUpdatedAt is sent,
 *      and answers an error (storing nothing) when the DB sync fails.
 *   3. save-data: replaces schema tables in place, keeps D1-created tables and
 *      keeps the definition (PK, NOT NULL, AUTOINCREMENT, FK) of a D1 table
 *      that a schema table shares its name with.
 *   4. resync-schema: no re-added drops, no internal tables, no duplicate for
 *      a sanitized name ("order items" vs order_items).
 *   5. A D1 write during a large save-data returns promptly (no 5 s busy-wait
 *      stall); a second save-data or a PUT during it gets 503 + Retry-After.
 *   6. Exceeding the D1 rate limit returns 429 with a Retry-After header.
 */

const BASE = process.argv[2] ?? 'http://127.0.0.1:3001';
let failed = 0;
const check = (ok, msg) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`);
  if (!ok) failed++;
};

async function api(method, path, body, headers = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, headers: res.headers, json };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const now = new Date().toISOString();
const col = (id, name, dataType, indexType = 'none') => ({
  id, name, dataType, indexType, notNull: false, generatorConfig: {},
});
const table = (id, name, columns) => ({
  id, name, columns, rules: [], sourceType: 'manual', createdAt: now, updatedAt: now,
});

/** Create a project with an API key; helpers track its updatedAt. */
async function newProject(name) {
  const created = await api('POST', '/api/v1/projects', { name, tables: [] });
  if (created.status !== 201 && created.status !== 200) {
    console.error('Could not create project:', created.status, created.json);
    process.exit(1);
  }
  const p = { ...created.json.data };
  const keyRes = await api('POST', `/api/v1/projects/${p.id}/api-keys`, { name: 'check' });
  const auth = { authorization: `Bearer ${keyRes.json.data.key}` };
  // Raw D1 call (no retry) — the rate-limit and stall checks use this.
  p.d1Raw = (path, body) => api('POST', `/db/${p.id}${path}`, body, auth);
  // D1 call that waits out a 429, so long check runs stay under the limit.
  p.d1 = async (path, body) => {
    for (;;) {
      const r = await p.d1Raw(path, body);
      if (r.status !== 429) return r;
      const wait = Number(r.headers.get('retry-after') ?? 60);
      console.log(`  (rate limited, waiting ${wait}s)`);
      await sleep(wait * 1000 + 200);
    }
  };
  p.tableNames = async () => {
    const r = await p.d1('/query', { sql: `SELECT name FROM sqlite_master WHERE type='table' ORDER BY name` });
    return r.json.results.map(x => x.name);
  };
  p.count = async t => (await p.d1('/query', { sql: `SELECT COUNT(*) AS n FROM ${t}` })).json.results?.[0]?.n;
  p.cols = async t => (await p.d1('/query', { sql: `PRAGMA table_info("${t}")` })).json.results.map(c => c.name);
  p.tableSql = async t =>
    (await p.d1('/query', { sql: `SELECT sql FROM sqlite_master WHERE name = ?`, params: [t] })).json.results?.[0]?.sql ?? '';
  /** PUT the schema; sends the tracked updatedAt unless opts says otherwise. */
  p.put = async (tables, opts = {}) => {
    const body = { name, tables };
    if (opts.expectedUpdatedAt !== null) body.expectedUpdatedAt = opts.expectedUpdatedAt ?? p.updatedAt;
    const r = await api('PUT', `/api/v1/projects/${p.id}`, body);
    if (r.status === 200) p.updatedAt = r.json.data.updatedAt;
    return r;
  };
  p.generate = async (tableConfigs) => {
    const gen = await api('POST', '/api/v1/generate/project', { projectId: p.id, tableConfigs, seed: 1 });
    const jobId = gen.json.data?.jobId;
    let status;
    for (let i = 0; i < 1200; i++) {
      status = (await api('GET', `/api/v1/generate/project/${jobId}/status`)).json.data?.status;
      if (status === 'done' || status === 'error') break;
      await sleep(100);
    }
    return { jobId, status };
  };
  p.saveData = jobId => api('POST', `/api/v1/projects/${p.id}/save-data`, { jobId });
  return p;
}

// ═════════════════════════════════════════════════════════════════════════════
const p = await newProject('d1-safety-check');

// ── 1. Atomic multi-statement /execute ────────────────────────────────────────
const bad = await p.d1('/execute', { sql: `CREATE TABLE half_applied (x INTEGER); INSERT INTO no_such_table VALUES (1);` });
check(bad.status === 400, `failing script returns 400 (got ${bad.status})`);
check(!(await p.tableNames()).includes('half_applied'), 'failing script rolled back (half_applied absent)');

const good = await p.d1('/execute', {
  sql: `
    CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TEXT);
    CREATE TABLE Users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT);
    INSERT INTO Users (email) VALUES ('a@example.com');
    INSERT INTO d1_migrations (name, applied_at) VALUES ('0001_init.sql', datetime('now'));`,
});
check(good.status === 200, `migration script applies (got ${good.status} ${JSON.stringify(good.json)})`);

const own = await p.d1('/execute', { sql: `BEGIN; CREATE TABLE own_txn (x INTEGER); COMMIT;` });
check(own.status === 200, `script with own BEGIN/COMMIT runs (got ${own.status})`);

const trg = await p.d1('/execute', {
  sql: `CREATE TABLE audit (msg TEXT);
        CREATE TRIGGER users_ai AFTER INSERT ON Users BEGIN INSERT INTO audit VALUES ('x'); END;`,
});
check(trg.status === 200, `script with trigger runs (got ${trg.status})`);

await p.d1('/execute', {
  sql: `CREATE TABLE parent (id INTEGER PRIMARY KEY);
        CREATE TABLE child (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES parent(id) ON DELETE CASCADE);
        INSERT INTO parent VALUES (1); INSERT INTO child VALUES (1, 1);`,
});
const rebuild = await p.d1('/execute', {
  sql: `PRAGMA foreign_keys=OFF;
        CREATE TABLE __new_parent (id INTEGER PRIMARY KEY, label TEXT);
        INSERT INTO __new_parent (id) SELECT id FROM parent;
        DROP TABLE parent;
        ALTER TABLE __new_parent RENAME TO parent;
        PRAGMA foreign_keys=ON;`,
});
check(rebuild.status === 200, `FK-off table rebuild applies (got ${rebuild.status})`);
check((await p.count('child')) === 1, 'table rebuild kept child rows (no cascade)');

// Same rebuild with the function-call pragma form.
await p.d1('/execute', {
  sql: `CREATE TABLE parent2 (id INTEGER PRIMARY KEY);
        CREATE TABLE child2 (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES parent2(id) ON DELETE CASCADE);
        INSERT INTO parent2 VALUES (1); INSERT INTO child2 VALUES (1, 1);`,
});
const rebuild2 = await p.d1('/execute', {
  sql: `PRAGMA foreign_keys(OFF);
        CREATE TABLE __new_parent2 (id INTEGER PRIMARY KEY, label TEXT);
        INSERT INTO __new_parent2 (id) SELECT id FROM parent2;
        DROP TABLE parent2;
        ALTER TABLE __new_parent2 RENAME TO parent2;
        PRAGMA foreign_keys(ON);`,
});
check(rebuild2.status === 200, `PRAGMA foreign_keys(OFF) rebuild applies (got ${rebuild2.status})`);
check((await p.count('child2')) === 1, 'foreign_keys(OFF) rebuild kept child rows (no cascade)');

const vac = await p.d1('/execute', { sql: `CREATE TABLE vac_t (x INTEGER); VACUUM;` });
check(vac.status === 200, `script with VACUUM runs (got ${vac.status} ${JSON.stringify(vac.json)})`);
const jm = await p.d1('/execute', { sql: `PRAGMA journal_mode=WAL; CREATE TABLE jm_t (x INTEGER);` });
check(jm.status === 200, `script with PRAGMA journal_mode= runs (got ${jm.status})`);
const jm2 = await p.d1('/execute', { sql: `PRAGMA journal_mode(WAL); CREATE TABLE jm2_t (x INTEGER);` });
check(jm2.status === 200, `script with PRAGMA journal_mode(…) runs (got ${jm2.status})`);

// D1 tables sharing names with schema tables, with constraints to keep.
await p.d1('/execute', {
  sql: `CREATE TABLE products (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL DEFAULT '', note TEXT);
        CREATE TABLE product_reviews (id INTEGER PRIMARY KEY, product_id INTEGER REFERENCES products(id) ON DELETE CASCADE);
        INSERT INTO products (name) VALUES ('d1 row');
        INSERT INTO product_reviews VALUES (1, 1);`,
});

// ── 2. Project save ───────────────────────────────────────────────────────────
const before = await p.tableNames();
const put1 = await p.put([
  // Case-only match of an existing D1 table + a new column → ADD COLUMN.
  table('t1', 'users', [col('c1', 'ID', 'integer'), col('c2', 'nickname', 'string')]),
  // New schema table → CREATE TABLE.
  table('t2', 'orders', [col('c3', 'id', 'integer')]),
]);
check(put1.status === 200, `project save returns 200 (got ${put1.status} ${JSON.stringify(put1.json)})`);
const after1 = await p.tableNames();
for (const t of before) check(after1.includes(t), `table ${t} survived project save`);
check(after1.includes('orders'), 'schema table orders created');
check(!after1.includes('users'), 'no duplicate lower-case users table created');
const userCols = await p.cols('Users');
check(userCols.includes('nickname'), 'schema column nickname added to Users');
check(userCols.includes('email'), 'D1-created column email kept');
check((await p.count('Users')) === 1, 'Users rows kept');

// Stale client (loaded before put1) → 409, nothing changes.
const stale = await p.put([table('t1', 'users', [col('c1', 'ID', 'integer')])], { expectedUpdatedAt: now });
check(stale.status === 409, `stale client gets 409 (got ${stale.status})`);
check((await p.tableNames()).includes('orders'), 'stale save dropped nothing');

// No expectedUpdatedAt (old client/script) → additive only.
const noVersion = await p.put([table('t1', 'users', [col('c1', 'ID', 'integer'), col('c2', 'nickname', 'string')])],
  { expectedUpdatedAt: null });
check(noVersion.status === 200, `save without expectedUpdatedAt returns 200 (got ${noVersion.status})`);
check((await p.tableNames()).includes('orders'), 'save without expectedUpdatedAt drops nothing');
// Restore orders in the stored schema for the next step.
await p.put([
  table('t1', 'users', [col('c1', 'ID', 'integer'), col('c2', 'nickname', 'string')]),
  table('t2', 'orders', [col('c3', 'id', 'integer')]),
]);

// User removes table "orders" and column "nickname" in the editor.
const put2 = await p.put([table('t1', 'users', [col('c1', 'ID', 'integer')])]);
check(put2.status === 200, `second save returns 200 (got ${put2.status})`);
const after2 = await p.tableNames();
check(!after2.includes('orders'), 'table removed from schema (orders) dropped');
for (const t of before) check(after2.includes(t), `table ${t} survived second save`);
const cols2 = await p.cols('Users');
check(!cols2.includes('nickname'), 'column removed from schema (nickname) dropped');
check(cols2.includes('email'), 'D1-created column email kept after second save');

// DB sync fails (duplicate column) → error, schema not stored.
const storedBefore = (await api('GET', `/api/v1/projects/${p.id}`)).json.data;
const broken = await p.put([
  table('t1', 'users', [col('c1', 'ID', 'integer')]),
  table('t9', 'broken', [col('c90', 'a', 'string'), col('c91', 'A', 'string')]),
]);
check(broken.status >= 400 && broken.json?.ok === false, `failed DB sync returns an error (got ${broken.status} ${JSON.stringify(broken.json)})`);
const storedAfter = (await api('GET', `/api/v1/projects/${p.id}`)).json.data;
check(storedAfter.updatedAt === storedBefore.updatedAt && storedAfter.tables.length === storedBefore.tables.length,
  'failed DB sync stored nothing');

// ── 3. save-data keeps D1 tables and D1 table definitions ────────────────────
const put3 = await p.put([
  table('t1', 'users', [col('c1', 'ID', 'integer', 'primary_key')]),
  table('t3', 'order items', [col('c4', 'id', 'integer'), col('c5', 'qty', 'integer')]),
  table('t4', 'products', [col('c6', 'name', 'string')]),
]);
check(put3.status === 200, `third save returns 200 (got ${put3.status})`);
const productsSqlBefore = await p.tableSql('products');
const reviewsSqlBefore = await p.tableSql('product_reviews');
// The generator needs a config for every schema table.
const job = await p.generate([
  { tableId: 't1', rowCount: 5 }, { tableId: 't3', rowCount: 5 }, { tableId: 't4', rowCount: 5 },
]);
check(job.status === 'done', `generate job done (got ${job.status})`);
const beforeSave = await p.tableNames();
const save = await p.saveData(job.jobId);
check(save.status === 200, `save-data returns 200 (got ${save.status} ${JSON.stringify(save.json)})`);
const afterSave = await p.tableNames();
for (const t of beforeSave) check(afterSave.includes(t), `table ${t} survived save-data`);
check((await p.count('order_items')) === 5, 'new schema table order_items created with generated rows');
check((await p.count('Users')) === 5, 'Users rows replaced by generated rows');
check((await p.count('products')) === 5, 'products rows replaced by generated rows');
check((await p.tableSql('products')) === productsSqlBefore, 'products definition kept (PK AUTOINCREMENT, NOT NULL, note)');
check((await p.tableSql('product_reviews')) === reviewsSqlBefore, 'product_reviews FK definition kept');
check((await p.count('product_reviews')) === 1, 'D1 child rows kept (no cascade from clearing products)');
check((await p.count('d1_migrations')) === 1, 'd1_migrations rows kept after save-data');
check((await p.count('child')) === 1, 'other D1 rows kept after save-data');
check((await p.tableSql('Users')).includes('AUTOINCREMENT'), 'Users definition kept (AUTOINCREMENT)');

// save-data refuses a D1 table that shares no column with the generated data
// (schema saved before the DB existed, so PUT never added the columns).
const nc = await newProject('d1-safety-check-nocols');
await nc.put([table('w1', 'widgets', [col('w1c1', 'other', 'string')])]);
await nc.d1('/execute', { sql: `CREATE TABLE widgets (wid INTEGER PRIMARY KEY, label TEXT); INSERT INTO widgets (label) VALUES ('keep');` });
const ncJob = await nc.generate([{ tableId: 'w1', rowCount: 3 }]);
const ncSave = await nc.saveData(ncJob.jobId);
check(ncSave.status >= 400 && ncSave.json?.ok === false && /widgets/.test(ncSave.json?.error ?? ''),
  `save-data with no shared columns fails naming the table (got ${ncSave.status} ${JSON.stringify(ncSave.json)})`);
check((await nc.count('widgets')) === 1, 'table with no shared columns kept its rows');

// save-data blocked by a D1 constraint names the table and the SQLite error.
const cc = await newProject('d1-safety-check-constraint');
await cc.d1('/execute', { sql: `CREATE TABLE gadgets (name TEXT CHECK (length(name) > 1000)); CREATE TABLE gadgets_keep (x INTEGER);` });
await cc.put([table('g1', 'gadgets', [col('g1c1', 'name', 'string')])]);
const ccJob = await cc.generate([{ tableId: 'g1', rowCount: 3 }]);
const ccSave = await cc.saveData(ccJob.jobId);
check(ccSave.status >= 400 && /gadgets/.test(ccSave.json?.error ?? '') && /CHECK/i.test(ccSave.json?.error ?? ''),
  `constraint failure names table and SQLite error (got ${ccSave.status} ${JSON.stringify(ccSave.json)})`);

// ── 4. resync-schema ─────────────────────────────────────────────────────────
const resync = await api('POST', `/api/v1/projects/${p.id}/resync-schema`, {});
check(resync.status === 200, `resync-schema returns 200 (got ${resync.status})`);
const synced = resync.json.data.project.tables.map(t => t.name);
const sanitized = synced.map(n => n.replace(/[^a-zA-Z0-9_]/g, '_').toLowerCase());
check(sanitized.filter(n => n === 'order_items').length === 1, `resync does not duplicate "order items" (${synced})`);
check(sanitized.filter(n => n === 'users').length === 1, 'resync does not duplicate users/Users');
check(!sanitized.includes('orders'), 'resync does not re-add dropped table orders');
check(!sanitized.some(n => n.startsWith('sqlite_') || n === 'd1_migrations'), 'resync hides internal tables');

// ── 5. No stall: D1 writes during a large save-data ──────────────────────────
const s = await newProject('d1-safety-check-stall');
await s.d1('/execute', { sql: 'CREATE TABLE d1_writes (x INTEGER)' });
await s.put([table('b1', 'big', [col('b1c1', 'n', 'integer'), col('b1c2', 'label', 'string')])]);
const bigJob = await s.generate([{ tableId: 'b1', rowCount: 200000 }]);
check(bigJob.status === 'done', `large generate job done (got ${bigJob.status})`);

let saveDone = false;
const t0 = Date.now();
const savePromise = s.saveData(bigJob.jobId).then(r => { saveDone = true; return r; });
await sleep(50);
const second = await s.saveData(bigJob.jobId);
check(second.status === 503 && !!second.headers.get('retry-after'),
  `second save-data during a save gets 503 + Retry-After (got ${second.status})`);
const putDuring = await s.put([table('b1', 'big', [col('b1c1', 'n', 'integer'), col('b1c2', 'label', 'string')])]);
check(putDuring.status === 503, `PUT during a save gets 503 (got ${putDuring.status})`);
const writes = [];
for (let i = 0; !saveDone && i < 50; i++) {
  const w0 = Date.now();
  const r = await s.d1Raw('/execute', { sql: 'INSERT INTO d1_writes VALUES (?)', params: [i] });
  writes.push({ status: r.status, ms: Date.now() - w0, err: r.json?.error });
  await sleep(100);
}
const bigSave = await savePromise;
const saveMs = Date.now() - t0;
check(bigSave.status === 200, `large save-data returns 200 in ${saveMs} ms (got ${bigSave.status} ${JSON.stringify(bigSave.json)})`);
check(writes.length > 0, `D1 writes overlapped the save (${writes.length})`);
check(writes.every(w => w.status === 200), `every D1 write during the save succeeded (${JSON.stringify(writes.filter(w => w.status !== 200))})`);
const maxMs = Math.max(0, ...writes.map(w => w.ms));
check(maxMs < 3000, `slowest D1 write during the save took ${maxMs} ms (< 3000; old behaviour: 5000 ms then "database is locked")`);
check((await s.count('big')) === 200000, 'large save wrote every row');

// ── 6. Rate limit → 429 + Retry-After ────────────────────────────────────────
const r = await newProject('d1-safety-check-rate');
await r.d1Raw('/execute', { sql: 'CREATE TABLE t (x INTEGER)' }); // provision the DB
let limited;
for (let i = 0; i < 200 && !limited; i++) {
  const res = await r.d1Raw('/query', { sql: 'SELECT 1' });
  if (res.status !== 200) limited = res;
}
check(limited?.status === 429, `rate-limited request returns 429 (got ${limited?.status})`);
check(!!limited?.headers.get('retry-after'), `Retry-After header present (${limited?.headers.get('retry-after')})`);
check(typeof limited?.json?.error === 'string', `error JSON shape kept (${JSON.stringify(limited?.json)})`);

console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
