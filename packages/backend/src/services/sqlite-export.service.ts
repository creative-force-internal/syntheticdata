/**
 * Build a SQLite .db file from per-table JSONL result files.
 * Uses better-sqlite3 (already a project dependency).
 * Rows are inserted in bulk transactions for speed; memory stays bounded
 * because rows are read from JSONL line-by-line via readline.
 */

import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { nanoid } from 'nanoid';
import type { ColumnDataType, ColumnSchema, DatasetSchema } from '../types/index.js';
import { STAGE_FILE_PREFIX } from './tempfile.service.js';

// ─── SQLite type inference ────────────────────────────────────────────────────

function inferSqliteType(value: unknown): string {
  if (value === null || value === undefined) return 'TEXT';
  if (typeof value === 'number') return Number.isInteger(value) ? 'INTEGER' : 'REAL';
  if (typeof value === 'boolean') return 'INTEGER';
  return 'TEXT';
}

function dataTypeToSqlite(dt: ColumnDataType): string {
  if (dt === 'integer') return 'INTEGER';
  if (dt === 'float') return 'REAL';
  if (dt === 'boolean') return 'INTEGER';
  return 'TEXT';
}

// ─── Schema diff + ALTER ──────────────────────────────────────────────────────

/**
 * Tables owned by SQLite itself, Cloudflare/D1 tooling, or migration runners.
 * They must never be created, altered, or surfaced as project tables.
 */
function isInternalTable(name: string): boolean {
  const n = name.toLowerCase();
  return n.startsWith('sqlite_') || n.startsWith('_cf_') || n === 'd1_migrations';
}

/** Table name as written to SQLite (same sanitizing as CREATE TABLE below). */
function sqliteTableName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_]/g, '_');
}

const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/**
 * Sync a project schema edit into the existing SQLite DB, preserving rows.
 * Runs in one transaction: a failure leaves the DB unchanged.
 *
 * Operations performed:
 *   - Table removed by the user (in prevTables, not in tables) → DROP TABLE
 *   - Column removed by the user (same table, old vs new)       → DROP COLUMN
 *   - New table in schema   → CREATE TABLE
 *   - New column in table   → ALTER TABLE … ADD COLUMN
 *
 * Drops are driven ONLY by the old-vs-new schema diff, never by DB-vs-schema
 * differences: the data DB is shared with the D1-compatible API, where users'
 * own migrations create tables and columns the schema knows nothing about.
 * Internal tables are never touched. Names are compared case-insensitively,
 * as SQLite does.
 */
export function updateSqliteSchema(
  prevTables: DatasetSchema[],
  tables: DatasetSchema[],
  dbPath: string,
): void {
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  // DROP TABLE runs an implicit DELETE; with foreign keys on, that fires
  // ON DELETE CASCADE into D1-created child tables. No-op inside a
  // transaction, so set it on this short-lived connection first.
  db.pragma('foreign_keys = OFF');

  try {
    // IMMEDIATE takes the write lock before reading sqlite_master, so a D1
    // write cannot create a table between the read and our CREATE.
    db.transaction(() => {
      const existingTableNames = new Set(
        (
          db
            .prepare(`SELECT name FROM sqlite_master WHERE type='table'`)
            .all() as { name: string }[]
        ).map(r => r.name.toLowerCase()),
      );
      const columnsOf = (tableName: string): Set<string> => new Set(
        (
          db
            .prepare(`PRAGMA table_info(${quoteIdent(tableName)})`)
            .all() as { name: string }[]
        ).map(c => c.name.toLowerCase()),
      );

      const newByName = new Map(
        tables.map(t => [sqliteTableName(t.name).toLowerCase(), t]),
      );

      // ── Drops: only what the user removed from the schema ────────────────
      for (const prev of prevTables) {
        if (prev.columns.length === 0) continue; // never created by this sync
        const prevName = sqliteTableName(prev.name);
        const key = prevName.toLowerCase();
        if (isInternalTable(prevName) || !existingTableNames.has(key)) continue;

        const next = newByName.get(key);
        if (!next) {
          db.exec(`DROP TABLE IF EXISTS ${quoteIdent(prevName)}`);
          existingTableNames.delete(key);
          continue;
        }

        const keep = new Set(next.columns.map(c => c.name.toLowerCase()));
        const inDb = columnsOf(prevName);
        for (const col of prev.columns) {
          const colKey = col.name.toLowerCase();
          if (keep.has(colKey) || !inDb.has(colKey)) continue;
          try {
            db.exec(`ALTER TABLE ${quoteIdent(prevName)} DROP COLUMN ${quoteIdent(col.name)}`);
          } catch {
            // Column is part of a PK/UNIQUE/index/FK — leave it
          }
        }
      }

      // ── Creates / adds ───────────────────────────────────────────────────
      for (const table of tables) {
        if (table.columns.length === 0) continue;
        const tableName = sqliteTableName(table.name);
        if (isInternalTable(tableName)) continue;

        if (!existingTableNames.has(tableName.toLowerCase())) {
          // Brand-new table — create empty
          const colDefs = table.columns
            .map(c => `${quoteIdent(c.name)} ${dataTypeToSqlite(c.dataType)}`)
            .join(', ');
          db.exec(`CREATE TABLE ${quoteIdent(tableName)} (${colDefs})`);
          existingTableNames.add(tableName.toLowerCase());
        } else {
          // Table exists — add columns it lacks
          const existingColNames = columnsOf(tableName);
          for (const col of table.columns) {
            if (!existingColNames.has(col.name.toLowerCase())) {
              db.exec(
                `ALTER TABLE ${quoteIdent(tableName)} ADD COLUMN ${quoteIdent(col.name)} ${dataTypeToSqlite(col.dataType)}`,
              );
              existingColNames.add(col.name.toLowerCase());
            }
          }
        }
      }
    }).immediate();
  } finally {
    db.close();
  }
}

// ─── Reverse reconcile: data db → schema definition ────────────────────────────

/** SQLite declared column type → app ColumnDataType. */
function sqliteToDataType(declType: string): ColumnDataType {
  const t = (declType || '').toUpperCase();
  if (t.includes('INT')) return 'integer';
  if (t.includes('REAL') || t.includes('FLOA') || t.includes('DOUB') || t.includes('NUMERIC') || t.includes('DEC'))
    return 'float';
  return 'string';
}

export interface ReconcileResult {
  tables: DatasetSchema[];
  addedTables: string[];
  addedColumns: Record<string, string[]>;
}

/**
 * Additively reconcile project table DEFINITIONS against the actual saved
 * SQLite data db. Adds tables and columns that exist in the db but are missing
 * from the schema (e.g. after a user builds tables via the query/import flow).
 *
 * NEVER drops anything from the schema — design may legitimately be ahead of
 * the saved data. Existing table/column generator config is preserved untouched;
 * only brand-new tables/columns are appended with default config.
 */
export function reconcileTablesFromDb(tables: DatasetSchema[], dbPath: string): ReconcileResult {
  const db = new Database(dbPath, { readonly: true });
  try {
    const ts = new Date().toISOString();
    const dbTableNames = (
      db
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`)
        .all() as { name: string }[]
    ).map(r => r.name).filter(n => !isInternalTable(n));

    // Key on the name as written to SQLite ("order items" → order_items) and
    // compare case-insensitively, as SQLite does, so neither a sanitized nor a
    // case-only difference is reported as a new table/column.
    const byName = new Map(tables.map(t => [sqliteTableName(t.name).toLowerCase(), t]));
    const result: DatasetSchema[] = [...tables];
    const addedTables: string[] = [];
    const addedColumns: Record<string, string[]> = {};

    const buildCol = (c: { name: string; type: string; notnull: number; pk: number }): ColumnSchema => {
      const isPk = c.pk > 0;
      return {
        id: nanoid(),
        name: c.name,
        dataType: sqliteToDataType(c.type),
        indexType: isPk ? 'primary_key' : 'none',
        ...(isPk ? { poolName: c.name } : {}),
        notNull: c.notnull === 1 || isPk,
        generatorConfig: {},
      };
    };

    for (const tableName of dbTableNames) {
      const cols = db.prepare(`PRAGMA table_info(${quoteIdent(tableName)})`).all() as {
        name: string;
        type: string;
        notnull: number;
        pk: number;
      }[];

      const existing = byName.get(tableName.toLowerCase());
      if (!existing) {
        result.push({
          id: nanoid(),
          name: tableName,
          columns: cols.map(buildCol),
          rules: [],
          sourceType: 'sql',
          createdAt: ts,
          updatedAt: ts,
        });
        addedTables.push(tableName);
      } else {
        const have = new Set(existing.columns.map(c => c.name.toLowerCase()));
        const fresh = cols.filter(c => !have.has(c.name.toLowerCase()));
        if (fresh.length) {
          existing.columns.push(...fresh.map(buildCol));
          existing.updatedAt = ts;
          addedColumns[tableName] = fresh.map(c => c.name);
        }
      }
    }

    return { tables: result, addedTables, addedColumns };
  } finally {
    db.close();
  }
}

// ─── Main builder ─────────────────────────────────────────────────────────────

/**
 * Build a fresh SQLite database file at `outPath` from per-table JSONL result
 * files. Safe to call multiple times — will overwrite the existing file.
 * Never use this on a project's live data DB: it deletes the file, including
 * tables created through the D1 API. Use saveProjectData for that.
 */
export async function buildSqliteDb(
  tables: DatasetSchema[],
  resultPaths: Record<string, string>, // tableId → JSONL path
  outPath: string,
): Promise<void> {
  // Remove existing file so we start clean (including WAL sidecars — a stale
  // -wal from the old file must not be replayed into the new one)
  for (const p of [outPath, `${outPath}-wal`, `${outPath}-shm`]) {
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }

  const db = new Database(outPath);
  db.pragma('journal_mode = WAL');

  try {
    for (const table of tables) {
      const filePath = resultPaths[table.id];
      if (!filePath || !fs.existsSync(filePath)) continue;
      const tableName = table.name.replace(/[^a-zA-Z0-9_]/g, '_');
      if (isInternalTable(tableName)) continue;

      // ── Peek at the first row to learn column names + types ──────────────
      let columns: string[] = [];
      let colTypes: string[] = [];

      await new Promise<void>((resolve, reject) => {
        const rl = readline.createInterface({ input: fs.createReadStream(filePath), crlfDelay: Infinity });
        rl.on('line', (line) => {
          if (!line.trim()) return;
          // A throw inside a stream listener is uncaught and kills the process.
          try {
            const firstRow = JSON.parse(line) as Record<string, unknown>;
            columns = Object.keys(firstRow);
            colTypes = columns.map(c => inferSqliteType(firstRow[c]));
          } catch (e) {
            reject(e);
          }
          rl.close();
        });
        rl.on('close', resolve);
        rl.on('error', reject);
      });

      if (columns.length === 0) continue;

      // ── Create table ─────────────────────────────────────────────────────
      const colDefs = columns.map((c, i) => `"${c.replace(/"/g, '""')}" ${colTypes[i]}`).join(', ');
      db.exec(`CREATE TABLE IF NOT EXISTS "${tableName}" (${colDefs})`);

      // ── Bulk insert via transaction ───────────────────────────────────────
      const placeholders = columns.map(() => '?').join(', ');
      const colNames = columns.map(c => `"${c.replace(/"/g, '""')}"`).join(', ');
      const insert = db.prepare(`INSERT INTO "${tableName}" (${colNames}) VALUES (${placeholders})`);

      const insertMany = db.transaction((rows: unknown[][]) => {
        for (const row of rows) insert.run(row);
      });

      const BATCH = 1000;
      let batch: unknown[][] = [];

      await new Promise<void>((resolve, reject) => {
        const rl = readline.createInterface({ input: fs.createReadStream(filePath), crlfDelay: Infinity });
        let failed = false;
        rl.on('line', (line) => {
          if (failed || !line.trim()) return;
          // A throw inside a stream listener is uncaught and kills the process.
          try {
            const row = JSON.parse(line) as Record<string, unknown>;
            batch.push(columns.map(c => {
              const v = row[c];
              if (v === null || v === undefined) return null;
              if (typeof v === 'boolean') return v ? 1 : 0;
              return v;
            }));
            if (batch.length >= BATCH) {
              insertMany(batch);
              batch = [];
            }
          } catch (e) {
            failed = true;
            rl.close();
            reject(e);
          }
        });
        rl.on('close', () => {
          if (failed) return;
          try {
            if (batch.length > 0) insertMany(batch);
            resolve();
          } catch (e) {
            reject(e);
          }
        });
        rl.on('error', reject);
      });

      // ── Index PK/FK/unique columns ────────────────────────────────────────
      // Created after the bulk insert (faster than maintaining during load).
      // Non-unique on purpose: synthetic data may contain duplicates and the
      // goal is query speed, not constraint enforcement.
      for (const col of table.columns) {
        if (col.indexType === 'none' || !columns.includes(col.name)) continue;
        const safeCol = col.name.replace(/"/g, '""');
        const idxName = `idx_${tableName}_${col.name}`.replace(/[^a-zA-Z0-9_]/g, '_');
        try {
          db.exec(`CREATE INDEX IF NOT EXISTS "${idxName}" ON "${tableName}" ("${safeCol}")`);
        } catch {
          // Index failure must not fail the build
        }
      }
    }

    // Planner statistics for the freshly built indexes
    try { db.exec('ANALYZE'); } catch { /* best effort */ }
  } finally {
    db.close();
  }
}

// ─── Save generated data into a project's live data DB ────────────────────────

/**
 * Copy every user table of the staging DB into `destPath` in ONE short,
 * synchronous transaction, keeping every other table of `destPath` (tables
 * created through the D1 API, d1_migrations).
 *
 *   - Table already in destPath → DELETE its rows and insert the staged rows
 *     into the columns both sides share. Its definition (PK, UNIQUE, NOT NULL,
 *     FKs, AUTOINCREMENT, D1-created indexes and triggers) is kept, so D1
 *     child tables keep working.
 *   - Table absent → create it as staged, with its indexes, and copy the rows.
 *
 * Synchronous on purpose: the write lock is never held across an await, so a
 * D1 request on the cached connection never meets a held lock and never
 * busy-waits on the event loop. A constraint violation rolls everything back.
 * Triggers that D1 migrations put on a shared table fire for these DELETEs and
 * INSERTs, as they would for the same writes made through the D1 API.
 */
function copyStagedTables(stagePath: string, destPath: string): void {
  const db = new Database(destPath);
  db.pragma('journal_mode = WAL');
  // Clearing a parent table would fire ON DELETE CASCADE into D1-created
  // child tables. No-op inside a transaction, so set it first.
  db.pragma('foreign_keys = OFF');
  const replaced: string[] = [];
  try {
    db.prepare('ATTACH DATABASE ? AS stage').run(stagePath);
    try {
      db.transaction(() => {
        const staged = db
          .prepare(`SELECT name, sql FROM stage.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`)
          .all() as { name: string; sql: string }[];
        const mainTables = new Map(
          (db.prepare(`SELECT name FROM main.sqlite_master WHERE type='table'`).all() as { name: string }[])
            .map(r => [r.name.toLowerCase(), r.name]),
        );
        const mainIndexes = new Set(
          (db.prepare(`SELECT name FROM main.sqlite_master WHERE type='index'`).all() as { name: string }[])
            .map(r => r.name.toLowerCase()),
        );
        // A D1 table keeps its own constraints (types, NOT NULL, UNIQUE,
        // STRICT); say which table rejected the generated rows and why.
        const insertOrExplain = (table: string, insertSql: string): void => {
          try {
            db.exec(insertSql);
          } catch (e) {
            throw new Error(
              `Table "${table}" rejected the generated rows: ${(e as Error).message}. Nothing was saved.`,
            );
          }
        };
        const colsOf = (schema: 'main' | 'stage', table: string): string[] =>
          (db.prepare(`PRAGMA ${schema}.table_info(${quoteIdent(table)})`).all() as { name: string }[])
            .map(c => c.name);

        for (const { name, sql } of staged) {
          if (isInternalTable(name)) continue;
          const existing = mainTables.get(name.toLowerCase());
          if (existing) {
            const mainCols = new Map(colsOf('main', existing).map(c => [c.toLowerCase(), c]));
            const shared = colsOf('stage', name).filter(c => mainCols.has(c.toLowerCase()));
            // Clearing the table and inserting nothing would silently wipe it.
            if (shared.length === 0) {
              throw new Error(
                `Table "${existing}" in the saved data shares no column with the generated data; `
                + 'nothing was saved. Align the table\'s columns with the project schema first.',
              );
            }
            db.exec(`DELETE FROM main.${quoteIdent(existing)}`);
            const dst = shared.map(c => quoteIdent(mainCols.get(c.toLowerCase())!)).join(', ');
            const src = shared.map(quoteIdent).join(', ');
            insertOrExplain(existing,
              `INSERT INTO main.${quoteIdent(existing)} (${dst}) SELECT ${src} FROM stage.${quoteIdent(name)}`);
            replaced.push(existing);
          } else {
            // Unqualified CREATE TABLE in the staged SQL creates in main.
            db.exec(sql);
            insertOrExplain(name, `INSERT INTO main.${quoteIdent(name)} SELECT * FROM stage.${quoteIdent(name)}`);
            replaced.push(name);
          }
          // Add the staged indexes the destination does not have yet.
          const idx = db
            .prepare(`SELECT name, sql FROM stage.sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL`)
            .all(name) as { name: string; sql: string }[];
          for (const i of idx) {
            if (mainIndexes.has(i.name.toLowerCase())) continue;
            try {
              db.exec(i.sql);
              mainIndexes.add(i.name.toLowerCase());
            } catch {
              // Index failure must not fail the save (e.g. column not shared)
            }
          }
        }
      }).immediate();
    } finally {
      db.exec('DETACH DATABASE stage');
    }
    // Planner statistics only for the replaced tables, after the commit.
    for (const t of replaced) {
      try { db.exec(`ANALYZE main.${quoteIdent(t)}`); } catch { /* best effort */ }
    }
  } finally {
    db.close();
  }
}

/**
 * Save a generation job's rows into a project's live data DB without touching
 * tables the project schema does not own. Rows are staged into a private temp
 * DB first (slow, async, no lock on `destPath`), then copied over in one short
 * synchronous transaction by copyStagedTables.
 */
export async function saveProjectData(
  tables: DatasetSchema[],
  resultPaths: Record<string, string>,
  destPath: string,
  stageDir: string,
): Promise<void> {
  const stagePath = path.join(stageDir, `${STAGE_FILE_PREFIX}${nanoid()}.db`);
  try {
    await buildSqliteDb(tables, resultPaths, stagePath);
    copyStagedTables(stagePath, destPath);
  } finally {
    for (const p of [stagePath, `${stagePath}-wal`, `${stagePath}-shm`]) {
      try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch { /* best effort */ }
    }
  }
}
