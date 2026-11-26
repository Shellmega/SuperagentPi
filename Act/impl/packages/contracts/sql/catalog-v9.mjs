import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { loadCatalogV8 } from './catalog-v8.mjs';

/** Frozen v8 baseline + the reviewed E0 v1.1 migration 009. Default selection is unchanged. */
const FILE_RE = /^009-(?:prechecks|space-services|postchecks)\.sql$/;
const PHASES = ['prepare', 'prechecks', 'apply', 'postchecks'];

export function loadCatalogV9() {
  const v8 = loadCatalogV8();
  const increment = JSON.parse(readFileSync(new URL('./migrations.009.json', import.meta.url), 'utf8'));
  if (increment.fromVersion !== v8.toVersion || increment.toVersion !== 9 || increment.schemaVersion !== 'm0.3.0') {
    throw new Error('Invalid 009 catalog range or schema version');
  }
  if (!Array.isArray(increment.migrations) || increment.migrations.length !== 1) throw new Error('Incomplete 009 catalog');
  if (!increment.sha256 || typeof increment.sha256 !== 'object') throw new Error('Missing 009 file digests');
  const entry = increment.migrations[0];
  if (entry.version !== 9) throw new Error('Non-contiguous increment catalog');
  const result = { version: 9 };
  for (const phase of PHASES) {
    if (!Array.isArray(entry[phase])) throw new Error('Missing increment phase');
    result[phase] = entry[phase].map(file => {
      if (!FILE_RE.test(file)) throw new Error('Invalid 009 filename');
      const declared = increment.sha256[file];
      if (typeof declared !== 'string' || !/^[a-f0-9]{64}$/.test(declared)) throw new Error('Missing/declared 009 digest');
      const bytes = readFileSync(new URL('./' + file, import.meta.url));
      const actual = createHash('sha256').update(bytes).digest('hex');
      if (actual !== declared) throw new Error('009 SQL digest mismatch: ' + file);
      return { file, sql: bytes.toString('utf8'), sha256: actual };
    });
  }
  if (result.prepare.length) throw new Error('009 prepare must be empty');
  for (const [phase, name] of [['prechecks', '009-prechecks.sql'], ['apply', '009-space-services.sql'], ['postchecks', '009-postchecks.sql']]) {
    if (result[phase].length !== 1 || result[phase][0].file !== name) throw new Error('Incomplete 009 phase');
  }
  return {
    fromVersion: v8.fromVersion,
    toVersion: 9,
    schemaVersion: increment.schemaVersion,
    baseline: v8.baseline,
    migrations: [...v8.migrations, result],
  };
}
