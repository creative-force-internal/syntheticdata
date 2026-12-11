#!/usr/bin/env node
/**
 * Manual regression check for the D1-compat data-safety fixes.
 * Runs against a live backend (use a throwaway DB_PATH — it creates a project).
 *
 *   DB_PATH=/tmp/sdg-check/synthetic.db npm run dev -w @synthetic/backend
 *   node packages/backend/scripts/check-d1-safety.mjs [baseUrl]
 *
 * Checks:
 *   1. A failing multi-statement /execute script rolls back completely;
 *      scripts with VACUUM / PRAGMA journal_mode still run (outside a txn).
 *   2. A project save (PUT /api/v1/projects/:id) keeps D1-created tables,
 *      including d1_migrations and an AUTOINCREMENT table (sqlite_sequence),
 *      still creates schema tables / adds schema columns, and drops only the
 *      tables/columns the user removed from the schema.
 *   3. save-data rebuilds schema tables in place and keeps D1-created tables.
 *   4. resync-schema neither re-adds removed tables, nor surfaces internal
 *      tables, nor duplicates a sanitized name ("order items" vs order_items).
 *   5. Exceeding the D1 rate limit returns 429 with a Retry-After header.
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

const now = new Date().toISOString();
const col = (id, name, dataType) => ({
  id, name, dataType, indexType: 'none', notNull: false, generatorConfig: {},
});
const table = (id, name, columns) => ({
  id, name, columns, rules: [], sourceType: 'manual', createdAt: now, updatedAt: now,
});

// ── Setup: project + API key ──────────────────────────────────────────────────
const created = await api('POST', '/api/v1/projects', { name: 'd1-safety-check', tables: [] });
if (created.status !== 201 && created.status !== 200) {
  console.error('Could not create project:', created.status, created.json);
  process.exit(1);
}
const project = created.json.data;
const keyRes = await api('POST', `/api/v1/projects/${project.id}/api-keys`, { name: 'check' });
const auth = { authorization: `Bearer ${keyRes.json.data.key}` };
const d1 = (path, body) => api('POST', `/db/${project.id}${path}`, body, auth);
const tableNames = async () => {
  const r = await d1('/query', { sql: `SELECT name FROM sqlite_master WHERE type='table' ORDER BY name` });
  return r.json.results.map(x => x.name);
};

// ── 1. Atomic multi-statement /execute ────────────────────────────────────────
const migration = `
  CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TEXT);
  CREATE TABLE Users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT);
  INSERT INTO Users (email) VALUES ('a@example.com');
  INSERT INTO d1_migrations (name, applied_at) VALUES ('0001_init.sql', datetime('now'));
`;
const bad = await d1('/execute', { sql: `CREATE TABLE half_applied (x INTEGER); INSERT INTO no_such_table VALUES (1);` });
check(bad.status === 400, `failing script returns 400 (got ${bad.status})`);
check(!(await tableNames()).includes('half_applied'), 'failing script rolled back (half_applied absent)');

const good = await d1('/execute', { sql: migration });
check(good.status === 200, `migration script applies (got ${good.status} ${JSON.stringify(good.json)})`);

// Script with its own BEGIN/COMMIT still runs.
const own = await d1('/execute', { sql: `BEGIN; CREATE TABLE own_txn (x INTEGER); COMMIT;` });
check(own.status === 200, `script with own BEGIN/COMMIT runs (got ${own.status})`);

// Trigger body BEGIN…END is not mistaken for transaction control.
const trg = await d1('/execute', {
  sql: `CREATE TABLE audit (msg TEXT);
        CREATE TRIGGER users_ai AFTER INSERT ON Users BEGIN INSERT INTO audit VALUES ('x'); END;`,
});
check(trg.status === 200, `script with trigger runs (got ${trg.status})`);

// FK-off table rebuild does not cascade-delete children.
await d1('/execute', {
  sql: `CREATE TABLE parent (id INTEGER PRIMARY KEY);
        CREATE TABLE child (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES parent(id) ON DELETE CASCADE);
        INSERT INTO parent VALUES (1); INSERT INTO child VALUES (1, 1);`,
});
const rebuild = await d1('/execute', {
  sql: `PRAGMA foreign_keys=OFF;
        CREATE TABLE __new_parent (id INTEGER PRIMARY KEY, label TEXT);
        INSERT INTO __new_parent (id) SELECT id FROM parent;
        DROP TABLE parent;
        ALTER TABLE __new_parent RENAME TO parent;
        PRAGMA foreign_keys=ON;`,
});
check(rebuild.status === 200, `FK-off table rebuild applies (got ${rebuild.status})`);
const kids = await d1('/query', { sql: 'SELECT COUNT(*) AS n FROM child' });
check(kids.json.results?.[0]?.n === 1, 'table rebuild kept child rows (no cascade)');

// Scripts that cannot run inside a transaction still run.
const vac = await d1('/execute', { sql: `CREATE TABLE vac_t (x INTEGER); VACUUM;` });
check(vac.status === 200, `script with VACUUM runs (got ${vac.status} ${JSON.stringify(vac.json)})`);
const jm = await d1('/execute', { sql: `PRAGMA journal_mode=WAL; CREATE TABLE jm_t (x INTEGER);` });
check(jm.status === 200, `script with PRAGMA journal_mode runs (got ${jm.status} ${JSON.stringify(jm.json)})`);

// ── 2. Project save keeps D1-created tables ──────────────────────────────────
const before = await tableNames();
const put = await api('PUT', `/api/v1/projects/${project.id}`, {
  name: 'd1-safety-check (renamed)',
  tables: [
    // Case-only match of an existing D1 table + a new column → ADD COLUMN.
    table('t1', 'users', [col('c1', 'ID', 'integer'), col('c2', 'nickname', 'string')]),
    // New schema table → CREATE TABLE.
    table('t2', 'orders', [col('c3', 'id', 'integer')]),
  ],
});
check(put.status === 200, `project save returns 200 (got ${put.status})`);
const after = await tableNames();
for (const t of before) check(after.includes(t), `table ${t} survived project save`);
check(after.includes('orders'), 'schema table orders created');
check(!after.includes('users'), 'no duplicate lower-case users table created');
const userCols = await d1('/query', { sql: `PRAGMA table_info("Users")` });
const colNames = userCols.json.results.map(c => c.name);
check(colNames.includes('nickname'), 'schema column nickname added to Users');
check(colNames.includes('email'), 'D1-created column email kept');
const rows = await d1('/query', { sql: 'SELECT COUNT(*) AS n FROM Users' });
check(rows.json.results?.[0]?.n === 1, 'Users rows kept');

// User removes table "orders" and column "nickname" in the editor.
const put2 = await api('PUT', `/api/v1/projects/${project.id}`, {
  name: 'd1-safety-check (renamed)',
  tables: [table('t1', 'users', [col('c1', 'ID', 'integer')])],
});
check(put2.status === 200, `second save returns 200 (got ${put2.status})`);
const after2 = await tableNames();
check(!after2.includes('orders'), 'table removed from schema (orders) dropped');
for (const t of before) check(after2.includes(t), `table ${t} survived second save`);
const cols2 = (await d1('/query', { sql: `PRAGMA table_info("Users")` })).json.results.map(c => c.name);
check(!cols2.includes('nickname'), 'column removed from schema (nickname) dropped');
check(cols2.includes('email'), 'D1-created column email kept after second save');

// ── 3. save-data keeps D1-created tables ─────────────────────────────────────
const put3 = await api('PUT', `/api/v1/projects/${project.id}`, {
  name: 'd1-safety-check (renamed)',
  tables: [
    table('t1', 'users', [col('c1', 'ID', 'integer')]),
    table('t3', 'order items', [col('c4', 'id', 'integer'), col('c5', 'qty', 'integer')]),
  ],
});
check(put3.status === 200, `third save returns 200 (got ${put3.status})`);
const gen = await api('POST', '/api/v1/generate/project', {
  projectId: project.id,
  // The generator needs a config for every schema table.
  tableConfigs: [{ tableId: 't1', rowCount: 5 }, { tableId: 't3', rowCount: 5 }],
  seed: 1,
});
check(gen.status === 200, `generate starts (got ${gen.status} ${JSON.stringify(gen.json)})`);
const jobId = gen.json.data?.jobId;
let jobStatus;
for (let i = 0; i < 100; i++) {
  jobStatus = (await api('GET', `/api/v1/generate/project/${jobId}/status`)).json.data?.status;
  if (jobStatus === 'done' || jobStatus === 'error') break;
  await new Promise(r => setTimeout(r, 100));
}
check(jobStatus === 'done', `generate job done (got ${jobStatus})`);
const beforeSave = await tableNames();
const save = await api('POST', `/api/v1/projects/${project.id}/save-data`, { jobId });
check(save.status === 200, `save-data returns 200 (got ${save.status} ${JSON.stringify(save.json)})`);
const afterSave = await tableNames();
// Schema tables are dropped and recreated, so compare case-insensitively
// (users replaces D1's Users).
const afterSaveLc = afterSave.map(t => t.toLowerCase());
for (const t of beforeSave) check(afterSaveLc.includes(t.toLowerCase()), `table ${t} survived save-data`);
const oi = await d1('/query', { sql: 'SELECT COUNT(*) AS n FROM order_items' });
check(oi.json.results?.[0]?.n === 5, `order_items refilled with generated rows (got ${oi.json.results?.[0]?.n})`);
const mig = await d1('/query', { sql: 'SELECT COUNT(*) AS n FROM d1_migrations' });
check(mig.json.results?.[0]?.n === 1, 'd1_migrations rows kept after save-data');
const kids2 = await d1('/query', { sql: 'SELECT COUNT(*) AS n FROM child' });
check(kids2.json.results?.[0]?.n === 1, 'D1 child rows kept after save-data');

// ── 4. resync-schema ─────────────────────────────────────────────────────────
const resync = await api('POST', `/api/v1/projects/${project.id}/resync-schema`, {});
check(resync.status === 200, `resync-schema returns 200 (got ${resync.status})`);
const synced = resync.json.data.project.tables.map(t => t.name);
const sanitized = synced.map(n => n.replace(/[^a-zA-Z0-9_]/g, '_').toLowerCase());
check(sanitized.filter(n => n === 'order_items').length === 1, `resync does not duplicate "order items" (${synced})`);
check(sanitized.filter(n => n === 'users').length === 1, 'resync does not duplicate users/Users');
check(!sanitized.includes('orders'), 'resync does not re-add dropped table orders');
check(!sanitized.some(n => n.startsWith('sqlite_') || n === 'd1_migrations'), 'resync hides internal tables');

// ── 5. Rate limit → 429 + Retry-After ────────────────────────────────────────
let limited;
for (let i = 0; i < 200 && !limited; i++) {
  const r = await d1('/query', { sql: 'SELECT 1' });
  if (r.status !== 200) limited = r;
}
check(limited?.status === 429, `rate-limited request returns 429 (got ${limited?.status})`);
check(!!limited?.headers.get('retry-after'), `Retry-After header present (${limited?.headers.get('retry-after')})`);
check(typeof limited?.json?.error === 'string', `error JSON shape kept (${JSON.stringify(limited?.json)})`);

console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
