#!/usr/bin/env node
/**
 * Manual regression check for the D1-compat data-safety fixes.
 * Runs against a live backend (use a throwaway DB_PATH — it creates a project).
 *
 *   DB_PATH=/tmp/sdg-check/synthetic.db npm run dev -w @synthetic/backend
 *   node packages/backend/scripts/check-d1-safety.mjs [baseUrl]
 *
 * Checks:
 *   1. A failing multi-statement /execute script rolls back completely.
 *   2. A project save (PUT /api/v1/projects/:id) keeps D1-created tables,
 *      including d1_migrations and an AUTOINCREMENT table (sqlite_sequence),
 *      and still creates schema tables / adds schema columns.
 *   3. Exceeding the D1 rate limit returns 429 with a Retry-After header.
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

// ── 3. Rate limit → 429 + Retry-After ────────────────────────────────────────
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
