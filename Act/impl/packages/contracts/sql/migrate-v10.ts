/**
 * E010 v10 migration entry. Kept separate so the protected 1..9 loaders, bytes and default
 * selections stay unchanged. Same statement splitting, transaction and every-pre/postcheck
 * semantics as the frozen entry: any diagnostic row rejects and rolls back the whole upgrade.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Clock } from '../clock.ts';
import { AppError } from '../errors.ts';
import { decodeUtf8Strict } from '../text.ts';
import { resolveLongPath } from '../paths.ts';
import { loadCatalogV10 } from './catalog-v10.mjs';
import type { MigrationFile } from './migration-catalog.mjs';
import {
  atomic, assertSchemaObjects, assertWritePragmas, configureDatabase, readSchemaSql, splitPragmas, splitStatements,
} from './migrate.ts';
import type { DatabaseSync } from 'node:sqlite';
import { repositoryOperation } from './repository.ts';

const EVENT_SEQUENCE_MIGRATION_URL = new URL('./002-event-thread-seq.sql', import.meta.url);

export interface DiagnosticFileResult {
  readonly file: string;
  readonly phase: 'prechecks' | 'postchecks';
  readonly statements: number;
}

export interface ApplyV10Result {
  readonly applied: boolean;
  readonly version: number;
  readonly schemaVersion: string;
  readonly catalog: 'm0.3.1-v10';
  readonly journalMode: string;
  readonly migrationRecordsInserted: number;
  readonly diagnosticExecutions: number;
  readonly diagnosticFiles: ReadonlyArray<DiagnosticFileResult>;
}

export function applySchemaV10(db: DatabaseSync, options: { clock: Clock }): ApplyV10Result {
  return repositoryOperation(() => {
    if (db.isTransaction) throw new AppError('E_ENV_UNSUPPORTED', 'migration requires an exclusive connection outside a transaction');
    const { ddl } = splitPragmas(readSchemaSql());
    const catalog = loadCatalogV10();
    const journalMode = configureDatabase(db);
    const appliedAt = new Date(options.clock.now()).toISOString();
    let inserted = 0;
    let diagnosticExecutions = 0;
    const diagnosticFiles: DiagnosticFileResult[] = [];
    try {
      db.exec('PRAGMA foreign_keys = OFF');
      if (db.prepare('PRAGMA foreign_keys').get()?.foreign_keys !== 0) throw new AppError('E_ENV_UNSUPPORTED', 'cannot disable migration foreign keys');
      atomic(db, () => {
        const existing = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migration'").get();
        const versions = existing ? db.prepare('SELECT version FROM schema_migration ORDER BY version').all().map(row => Number(row.version)) : [];
        let version = versions.at(-1) ?? 0;
        if (versions.some((v, i) => v !== i + 1)) throw new AppError('E_ENV_UNSUPPORTED', 'non-contiguous migration history');
        if ((existing && version < 1) || version > catalog.toVersion) {
          throw new AppError('E_ENV_UNSUPPORTED', 'unsupported schema migration history', { details: { version, toVersion: catalog.toVersion } });
        }
        const record = (next: number): void => {
          db.prepare('INSERT INTO schema_migration (version, applied_at) VALUES (?, ?)').run(next, appliedAt);
          inserted += 1;
        };
        if (version === 0) {
          db.exec(ddl);
          record(1);
          version = 1;
        }
        if (version < 2) {
          const duplicate = db.prepare('SELECT thread_id, sequence, COUNT(*) AS count FROM event GROUP BY thread_id, sequence HAVING COUNT(*) > 1 LIMIT 1').get();
          if (duplicate) throw new AppError('E_ENV_UNSUPPORTED', 'event sequence duplicates prevent migration', { details: { reason: 'duplicate_event_sequence', ...duplicate } });
          db.exec(decodeUtf8Strict(readFileSync(resolveLongPath(fileURLToPath(EVENT_SEQUENCE_MIGRATION_URL))), '002-event-thread-seq.sql'));
          record(2);
          version = 2;
        }
        const diagnostics = (files: MigrationFile[], phase: 'prechecks' | 'postchecks'): void => {
          for (const file of files) {
            const statements = splitStatements(file.sql);
            if (statements.length === 0) throw new AppError('E_ENV_UNSUPPORTED', 'empty migration diagnostic file', { details: { file: file.file, phase } });
            let executed = 0;
            for (const statement of statements) {
              const rows = db.prepare(statement).all();
              executed += 1;
              diagnosticExecutions += 1;
              if (rows.length) throw new AppError('E_ENV_UNSUPPORTED', 'migration diagnostics rejected existing data', {
                details: { file: file.file, phase, statement: statement.slice(0, 120), rows },
              });
            }
            diagnosticFiles.push({ file: file.file, phase, statements: executed });
          }
        };
        const checkForeignKeys = (): void => {
          const rows = db.prepare('PRAGMA foreign_key_check').all();
          if (rows.length) throw new AppError('E_ENV_UNSUPPORTED', 'migration foreign key check failed', { details: { rows } });
        };
        for (const migration of catalog.migrations.filter(m => m.version > version)) {
          for (const file of migration.prepare) db.exec(file.sql);
          diagnostics(migration.prechecks, 'prechecks');
          for (const file of migration.apply) db.exec(file.sql);
          diagnostics(migration.postchecks, 'postchecks');
          checkForeignKeys();
          record(migration.version);
        }
        checkForeignKeys();
        assertSchemaObjects(db, catalog as unknown as Parameters<typeof assertSchemaObjects>[1]);
      });
    } finally {
      try {
        if (db.isTransaction) db.exec('ROLLBACK');
        db.exec('PRAGMA foreign_keys = ON');
        assertWritePragmas(db);
      } catch (cause) {
        db.close();
        throw new AppError('E_ENV_UNSUPPORTED', 'migration connection could not restore writer protection', { cause });
      }
    }
    return {
      applied: inserted > 0, version: catalog.toVersion, schemaVersion: catalog.schemaVersion, catalog: 'm0.3.1-v10',
      journalMode: journalMode.journalMode, migrationRecordsInserted: inserted, diagnosticExecutions, diagnosticFiles,
    };
  });
}
