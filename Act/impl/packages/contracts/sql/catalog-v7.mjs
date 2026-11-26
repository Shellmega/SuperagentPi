import { readFileSync } from 'node:fs';
import { loadMigrationCatalog } from './migration-catalog.mjs';

/**
 * 组合 catalog：冻结基线（迁移 2..6）+ 增量 007。
 * 基线文件与 migration-catalog.mjs 一律不改；增量只在这里追加。
 */
export function loadCatalogV7() {
  const baseline = loadMigrationCatalog();
  const increment = JSON.parse(readFileSync(new URL('./migrations.007.json', import.meta.url), 'utf8'));
  if (increment.fromVersion !== baseline.toVersion) throw new Error('Increment does not start at baseline toVersion');
  if (!Array.isArray(increment.migrations) || increment.migrations.length !== 1) throw new Error('Incomplete 007 catalog');
  const migrations = increment.migrations.map((entry, index) => {
    if (entry.version !== baseline.toVersion + index + 1) throw new Error('Non-contiguous increment catalog');
    const result = { version: entry.version };
    for (const phase of ['prepare', 'prechecks', 'apply', 'postchecks']) {
      if (!Array.isArray(entry[phase])) throw new Error('Missing increment phase');
      result[phase] = entry[phase].map(file => {
        if (!/^007-[a-z0-9-]+\.sql$/.test(file)) throw new Error('Invalid increment filename');
        return { file, sql: readFileSync(new URL('./' + file, import.meta.url), 'utf8') };
      });
    }
    return result;
  });
  return {
    fromVersion: baseline.fromVersion,
    toVersion: increment.toVersion,
    schemaVersion: increment.schemaVersion,
    baseline,
    migrations: [...baseline.migrations, ...migrations],
  };
}
