import { readFileSync } from 'node:fs';
import { loadCatalogV7 } from './catalog-v7.mjs';

/** Frozen baseline + 007 + 008; default selection remains baseline. */
export function loadCatalogV8() {
  const v7 = loadCatalogV7();
  const increment = JSON.parse(readFileSync(new URL('./migrations.008.json', import.meta.url), 'utf8'));
  if (increment.fromVersion !== v7.toVersion || increment.toVersion !== 8 || increment.schemaVersion !== 'm0.2.1') {
    throw new Error('Invalid 008 catalog range or schema version');
  }
  if (!Array.isArray(increment.migrations) || increment.migrations.length !== 1) throw new Error('Incomplete 008 catalog');
  const migrations = increment.migrations.map(entry => {
    if (entry.version !== 8) throw new Error('Non-contiguous increment catalog');
    const result = { version: entry.version };
    for (const phase of ['prepare', 'prechecks', 'apply', 'postchecks']) {
      if (!Array.isArray(entry[phase])) throw new Error('Missing increment phase');
      result[phase] = entry[phase].map(file => {
        // Dot-containing schema version is intentional; paths and arbitrary suffixes are forbidden.
        if (!/^008-m0\.2\.1-(?:hardening|prechecks|postchecks)\.sql$/.test(file)) throw new Error('Invalid increment filename');
        return { file, sql: readFileSync(new URL('./' + file, import.meta.url), 'utf8') };
      });
    }
    for (const [phase, suffix] of [['prechecks', 'prechecks'], ['apply', 'hardening'], ['postchecks', 'postchecks']]) {
      if (result[phase].length !== 1 || result[phase][0].file !== `008-m0.2.1-${suffix}.sql`) throw new Error('Incomplete 008 phase');
    }
    if (result.prepare.length) throw new Error('008 prepare must be empty');
    return result;
  });
  return { fromVersion: v7.fromVersion, toVersion: 8, schemaVersion: increment.schemaVersion,
    baseline: v7.baseline, migrations: [...v7.migrations, ...migrations] };
}
