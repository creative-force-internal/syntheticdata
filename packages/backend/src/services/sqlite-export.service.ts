/**
 * Build a SQLite .db file from per-table JSONL result files.
 * Uses better-sqlite3 (already a project dependency).
 * Rows are inserted in bulk transactions for speed; memory stays bounded
 * because rows are read from JSONL line-by-line via readline.
 */

import Database from 'better-sqlite3';
import fs from 'fs';
import readline from 'readline';
import { nanoid } from 'nanoid';
import type { ColumnDataType, ColumnSchema, DatasetSchema } from '../types/index.js';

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
 * Build a SQLite database file at `outPath` from per-table JSONL result files.
 * Safe to call multiple times.
 *
 * By default the existing file is deleted and rebuilt from scratch. With
 * `keepOtherTables`, the file is updated in place instead: only the schema
 * tables that have generated data are dropped and refilled, in one
 * transaction; every other table (D1 migration tables, d1_migrations) is kept.
 */
export async function buildSqliteDb(
  tables: DatasetSchema[],
  resultPaths: Record<string, string>, // tableId → JSONL path
  outPath: string,
  opts: { keepOtherTables?: boolean } = {},
): Promise<void> {
  const inPlace = !!opts.keepOtherTables;
  if (!inPlace) {
    // Remove existing file so we start clean (including WAL sidecars — a stale
    // -wal from the old file must not be replayed into the new one)
    for (const p of [outPath, `${outPath}-wal`, `${outPath}-shm`]) {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
  }

  const db = new Database(outPath);
  db.pragma('journal_mode = WAL');
  if (inPlace) {
    // DROP TABLE runs an implicit DELETE that would fire ON DELETE CASCADE
    // into D1-created child tables. Must be set outside the transaction.
    db.pragma('foreign_keys = OFF');
    // One transaction across the awaits below: this connection is private to
    // this call, so a failure rolls back to the previous data intact.
    db.exec('BEGIN IMMEDIATE');
  }
  // Two schema tables can sanitize to the same name; drop it only once so
  // the second appends, matching CREATE TABLE IF NOT EXISTS in a fresh file.
  const replaced = new Set<string>();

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
          const firstRow = JSON.parse(line) as Record<string, unknown>;
          columns = Object.keys(firstRow);
          colTypes = columns.map(c => inferSqliteType(firstRow[c]));
          rl.close();
        });
        rl.on('close', resolve);
        rl.on('error', reject);
      });

      if (columns.length === 0) continue;

      // ── Create table ─────────────────────────────────────────────────────
      if (inPlace && !replaced.has(tableName.toLowerCase())) {
        db.exec(`DROP TABLE IF EXISTS "${tableName}"`);
        replaced.add(tableName.toLowerCase());
      }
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
        rl.on('line', (line) => {
          if (!line.trim()) return;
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
        });
        rl.on('close', () => {
          if (batch.length > 0) insertMany(batch);
          resolve();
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
    if (inPlace) db.exec('COMMIT');
  } catch (e) {
    if (db.inTransaction) {
      try { db.exec('ROLLBACK'); } catch { /* keep the original error */ }
    }
    throw e;
  } finally {
    db.close();
  }
}
