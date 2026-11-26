/**
 * SQLite 打开/迁移/事务助手（W0/W1 + W2-A）。
 *
 * 约束：PRAGMA 必须在事务外执行；DDL 在 BEGIN IMMEDIATE 内一次完成，
 * 迁移版本写入 schema_migration。WAL 是运行前提（D1）。
 */

import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { types } from "node:util";
import { fileURLToPath } from "node:url";
import type { Clock } from "../clock.ts";
import { AppError } from "../errors.ts";
import { SCHEMA_VERSION } from "../schema.ts";
import { decodeUtf8Strict } from "../text.ts";
import { resolveLongPath } from "../paths.ts";
import { loadMigrationCatalog } from './migration-catalog.mjs';
import type { MigrationFile } from './migration-catalog.mjs';
import { loadCatalogV7 } from './catalog-v7.mjs';
import { loadCatalogV8 } from './catalog-v8.mjs';
import type { ComposedCatalog, Migration } from './catalog-v7.mjs';
import { repositoryOperation } from './repository.ts';
import { assertSynchronousResult } from './synchronous-result.ts';

export const SCHEMA_SQL_URL = new URL("./schema.sql", import.meta.url);

const PRAGMA_LINE_RE = /^\s*PRAGMA\s+/i;

/** 显式 catalog 选择：'baseline' 保持旧 1..6 契约，'m0.2' 追加 W2-F0 的 007。 */
export type CatalogSelection = 'baseline' | 'm0.2' | 'm0.2.1';
export interface Catalog {
  readonly selection: CatalogSelection;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly schemaVersion: string;
  readonly migrations: Migration[];
}
export const CATALOG_ENV = 'PI_SA_SCHEMA';

/**
 * 默认 catalog 由环境变量显式选择；未设置时保持冻结基线，避免旧门禁在不知情时升级。
 * 未知取值直接失败，不回退到 baseline。
 */
export function defaultCatalogSelection(): CatalogSelection {
  const value = process.env[CATALOG_ENV];
  if (value === undefined || value === '' || value === 'baseline') return 'baseline';
  if (value === 'm0.2') return 'm0.2';
  if (value === 'm0.2.1') return 'm0.2.1';
  throw new AppError('E_ENV_UNSUPPORTED', `unsupported ${CATALOG_ENV}: ${value}`, { details: { env: CATALOG_ENV, value } });
}

export function loadCatalog(selection: CatalogSelection = defaultCatalogSelection()): Catalog {
  if (selection === 'baseline') {
    const baseline = loadMigrationCatalog();
    return {
      selection,
      fromVersion: baseline.fromVersion,
      toVersion: baseline.toVersion,
      schemaVersion: SCHEMA_VERSION,
      migrations: baseline.migrations,
    };
  }
  if (selection !== 'm0.2' && selection !== 'm0.2.1') throw new AppError('E_ENV_UNSUPPORTED', `unsupported catalog: ${selection}`);
  const composed: ComposedCatalog = selection === 'm0.2.1' ? loadCatalogV8() : loadCatalogV7();
  return {
    selection,
    fromVersion: composed.fromVersion,
    toVersion: composed.toVersion,
    schemaVersion: composed.schemaVersion,
    migrations: composed.migrations,
  };
}

export interface OpenDatabaseOptions {
  readonly clock?: Clock;
  /** 只读打开（证明测试不会顺手写库）。 */
  readonly readOnly?: boolean;
}

export function configureDatabase(db: DatabaseSync, readOnly = false): { journalMode: string } {
  return repositoryOperation(() => {
    if (!readOnly) {
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA synchronous = FULL;");
      db.exec("PRAGMA wal_autocheckpoint = 1000;");
    }
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA recursive_triggers = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");
    if (!readOnly) assertWritePragmas(db);
    const row = db.prepare("PRAGMA journal_mode;").get() as { journal_mode?: string } | undefined;
    return { journalMode: (row?.journal_mode ?? "unknown").toLowerCase() };
  });
}

export function openDatabase(path: string, options: OpenDatabaseOptions = {}): DatabaseSync {
  // SQLite 的内存/临时数据库名不是文件路径，不能加 Windows 前缀。
  const db = new DatabaseSync(path === ":memory:" || path === "" ? path : resolveLongPath(path), { readOnly: options.readOnly ?? false });
  try {
    configureDatabase(db, options.readOnly ?? false);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** 同步事务。异步准备必须在外部完成；回调不得启动异步数据库工作。 */
export function atomic<T>(db: DatabaseSync, fn: () => T extends PromiseLike<unknown> ? never : T): T {
  // 在执行 async 函数之前拒绝，避免 await 后的代码在回滚后继续写库。
  if (types.isAsyncFunction(fn)) throw new TypeError("atomic callback must be synchronous");
  db.exec("BEGIN IMMEDIATE;");
  try {
    const result = fn();
    assertSynchronousResult(result, "atomic callback must not return a Promise or thenable");
    db.exec("COMMIT;");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      /* 事务可能已被 SQLite 自动回滚 */
    }
    throw error;
  }
}

export interface ApplySchemaResult {
  readonly applied: boolean;
  readonly version: number;
  /** 本次 catalog 的 schema 标识（baseline 为 schema.ts 常量；m0.2 为增量声明）。 */
  readonly schemaVersion: string;
  readonly catalog: CatalogSelection;
  readonly journalMode: string;
  /** 本次插入 schema_migration 的记录数，不是 DDL 语句数量。 */
  readonly migrationRecordsInserted: number;
}

export function readSchemaSql(): string {
  const bytes = readFileSync(resolveLongPath(fileURLToPath(SCHEMA_SQL_URL)));
  return decodeUtf8Strict(bytes, "schema.sql");
}

/**
 * 诊断文件可包含多条语句；注释行先剔除，再按分号切分。
 * 冻结的 003–006 诊断都只有一条语句，切分后退化为同一条，不影响旧语义。
 */
export function splitStatements(sql: string): string[] {
  const body = sql
    .split("\n")
    .filter((line) => !/^\s*--/.test(line))
    .join("\n");
  return body
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function splitPragmas(sql: string): { pragmas: string[]; ddl: string } {
  const pragmas: string[] = [];
  const ddl: string[] = [];
  for (const line of sql.split("\n")) {
    if (PRAGMA_LINE_RE.test(line)) pragmas.push(line.trim());
    else ddl.push(line);
  }
  return { pragmas, ddl: ddl.join("\n") };
}

/** 冻结基线的版本号；保留导出以兼容旧调用方。完整选择见 loadCatalog()。 */
export const SCHEMA_MIGRATION_VERSION = loadMigrationCatalog().toVersion;
const EVENT_SEQUENCE_MIGRATION_URL = new URL("./002-event-thread-seq.sql", import.meta.url);

/**
 * 保留 001/002 路径，然后按 catalog 执行 003–00N；所有缺失版本同处一次 BEGIN IMMEDIATE。
 * 诊断、prepare、DDL、外键检查、版本登记失败时整体回滚，不修补或删除旧业务数据。
 * 默认 catalog 由 PI_SA_SCHEMA 显式选择；未设置时保持 baseline（1..6）。
 */
export function applySchema(db: DatabaseSync, options: { clock: Clock; catalog?: CatalogSelection }): ApplySchemaResult {
  return repositoryOperation(() => {
    if (db.isTransaction) throw new AppError('E_ENV_UNSUPPORTED', 'migration requires an exclusive connection outside a transaction');
    const { ddl } = splitPragmas(readSchemaSql());
    const catalog = loadCatalog(options.catalog);
    const journalMode = configureDatabase(db);

    const appliedAt = new Date(options.clock.now()).toISOString();
    let inserted = 0;
    try {
      db.exec('PRAGMA foreign_keys = OFF');
      if (db.prepare('PRAGMA foreign_keys').get()?.foreign_keys !== 0) throw new AppError('E_ENV_UNSUPPORTED', 'cannot disable migration foreign keys');
      atomic(db, () => {
        const existing = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migration'").get();
        const versions = existing ? db.prepare('SELECT version FROM schema_migration ORDER BY version').all().map(row => Number(row.version)) : [];
        let version = versions.at(-1) ?? 0;
        if (versions.some((v, i) => v !== i + 1)) throw new AppError('E_ENV_UNSUPPORTED', 'non-contiguous migration history');
        if ((existing && version < 1) || version > catalog.toVersion) {
          throw new AppError("E_ENV_UNSUPPORTED", "unsupported schema migration history", { details: { version, toVersion: catalog.toVersion } });
        }
        const record = (next: number): void => {
          db.prepare("INSERT INTO schema_migration (version, applied_at) VALUES (?, ?)").run(next, appliedAt);
          inserted += 1;
        };
        if (version === 0) {
          db.exec(ddl);
          record(1);
          version = 1;
        }
        if (version < 2) {
          const duplicate = db.prepare("SELECT thread_id, sequence, COUNT(*) AS count FROM event GROUP BY thread_id, sequence HAVING COUNT(*) > 1 LIMIT 1").get();
          if (duplicate) {
            throw new AppError("E_ENV_UNSUPPORTED", "event sequence duplicates prevent migration", {
              details: { reason: "duplicate_event_sequence", ...duplicate },
            });
          }
          db.exec(decodeUtf8Strict(readFileSync(resolveLongPath(fileURLToPath(EVENT_SEQUENCE_MIGRATION_URL))), "002-event-thread-seq.sql"));
          record(2);
          version = 2;
        }
        const diagnostics = (files: MigrationFile[]): void => {
          for (const file of files) {
            for (const statement of splitStatements(file.sql)) {
              const rows = db.prepare(statement).all();
              if (rows.length) throw new AppError('E_ENV_UNSUPPORTED', 'migration diagnostics rejected existing data', {
                details: { file: file.file, statement: statement.slice(0, 120), rows },
              });
            }
          }
        };
        const checkForeignKeys = (): void => {
          const rows = db.prepare('PRAGMA foreign_key_check').all();
          if (rows.length) throw new AppError('E_ENV_UNSUPPORTED', 'migration foreign key check failed', { details: { rows } });
        };
        for (const migration of catalog.migrations.filter(m => m.version > version)) {
          for (const file of migration.prepare) db.exec(file.sql);
          diagnostics(migration.prechecks);
          for (const file of migration.apply) db.exec(file.sql);
          diagnostics(migration.postchecks);
          checkForeignKeys();
          record(migration.version);
        }
        checkForeignKeys();
        assertSchemaObjects(db, catalog);
    });
    } finally {
      // A connection that cannot restore FK protection is closed, never returned to a writer.
      try {
        if (db.isTransaction) db.exec('ROLLBACK');
        db.exec('PRAGMA foreign_keys = ON');
        assertWritePragmas(db);
      } catch (cause) {
        db.close();
        throw new AppError('E_ENV_UNSUPPORTED', 'migration connection could not restore writer protection', { cause });
      }
    }
    return { applied: inserted > 0, version: catalog.toVersion, schemaVersion: catalog.schemaVersion, catalog: catalog.selection, journalMode: journalMode.journalMode, migrationRecordsInserted: inserted };
  });
}

/** Full production configuration, also checked after migration restores FK enforcement. */
export function assertWritePragmas(db: DatabaseSync): void {
  requireWal(db);
  for (const [pragma, expected] of Object.entries({ foreign_keys: 1, recursive_triggers: 1, synchronous: 2, busy_timeout: 5000 })) {
    const actual = db.prepare(`PRAGMA ${pragma}`).get()?.[pragma === 'busy_timeout' ? 'timeout' : pragma];
    if (actual !== expected) throw new AppError('E_ENV_UNSUPPORTED', 'SQLite writer configuration assertion failed', {
      details: { pragma, expected, actual },
    });
  }
}

export function assertSchemaObjects(db: DatabaseSync, catalog: Catalog = loadCatalog('baseline')): void {
  const sql = [readSchemaSql(), ...catalog.migrations.flatMap(m => [...m.prepare, ...m.apply].map(f => f.sql))].join('\n');
  const expected = new Map<string, string>([['event_thread_seq', 'index']]);
  for (const m of sql.matchAll(/CREATE\s+(?:UNIQUE\s+)?(TRIGGER|VIEW|INDEX)\s+(\w+)/gi)) expected.set(m[2], m[1].toLowerCase());
  for (const [name, type] of expected) {
    if (!db.prepare('SELECT name FROM sqlite_master WHERE name=? AND type=?').get(name, type)) {
      throw new AppError('E_ENV_UNSUPPORTED', 'required schema object missing', { details: { name, type } });
    }
  }
  const uniqueIndexes = ['event_thread_seq', 'one_current_context', 'one_active_assignment',
    ...(catalog.toVersion >= 7 ? ['w2f_one_acceptance_per_revision'] : [])];
  for (const name of uniqueIndexes) {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE name=? AND type='index'").get(name);
    if (!/CREATE UNIQUE INDEX/i.test(String(row?.sql))) throw new AppError('E_ENV_UNSUPPORTED', 'required unique index missing', { details: { name } });
  }
}

/** 表名清单（探针/测试断言 schema 完整用）。 */
export function listTables(db: DatabaseSync): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name;")
    .all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

export function requireWal(db: DatabaseSync): void {
  const row = db.prepare("PRAGMA journal_mode;").get() as { journal_mode?: string } | undefined;
  const mode = (row?.journal_mode ?? "").toLowerCase();
  if (mode !== "wal") {
    throw new AppError("E_ENV_UNSUPPORTED", `SQLite journal_mode is ${mode || "unknown"}, expected wal`, {
      details: { journalMode: mode },
    });
  }
}

export type { DatabaseSync };
