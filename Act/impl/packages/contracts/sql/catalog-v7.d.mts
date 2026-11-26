export interface MigrationFile { file: string; sql: string }
export interface Migration { version: number; prepare: MigrationFile[]; prechecks: MigrationFile[]; apply: MigrationFile[]; postchecks: MigrationFile[] }
export interface BaselineCatalog {
  fromVersion: number;
  toVersion: number;
  migrations: Migration[];
}
export interface ComposedCatalog extends BaselineCatalog {
  schemaVersion: string;
  baseline: BaselineCatalog;
}
export function loadCatalogV7(): ComposedCatalog;
