export interface MigrationFile { file: string; sql: string }
export interface Migration { version: number; prepare: MigrationFile[]; prechecks: MigrationFile[]; apply: MigrationFile[]; postchecks: MigrationFile[] }
export function loadMigrationCatalog(): { fromVersion: number; toVersion: number; migrations: Migration[] };
