import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { loadCatalogV9 } from './catalog-v9.mjs';

/**
 * Frozen v9 baseline + the reviewed E0 v1.1 migration 010.
 * Strictly appended after 1..9: this loader never upgrades by default, never skips a version,
 * and never relaxes the legacy 1..9 digests/phase shapes.
 */
const FILE_RE = /^010-(?:prechecks|control-intents|postchecks)\.sql$/;
const PHASES = ['prepare', 'prechecks', 'apply', 'postchecks'];

export function loadCatalogV10() {
  const v9 = loadCatalogV9();
  const increment = JSON.parse(readFileSync(new URL('./migrations.010.json', import.meta.url), 'utf8'));
  if (increment.fromVersion !== v9.toVersion || increment.toVersion !== 10 || increment.schemaVersion !== 'm0.3.1') {
    throw new Error('Invalid 010 catalog range or schema version');
  }
  if (!Array.isArray(increment.migrations) || increment.migrations.length !== 1) throw new Error('Incomplete 010 catalog');
  if (!increment.sha256 || typeof increment.sha256 !== 'object') throw new Error('Missing 010 file digests');
  const entry = increment.migrations[0];
  if (entry.version !== 10) throw new Error('Non-contiguous increment catalog');
  const result = { version: 10 };
  for (const phase of PHASES) {
    if (!Array.isArray(entry[phase])) throw new Error('Missing increment phase');
    result[phase] = entry[phase].map((file) => {
      if (!FILE_RE.test(file)) throw new Error('Invalid 010 filename');
      const declared = increment.sha256[file];
      if (typeof declared !== 'string' || !/^[a-f0-9]{64}$/.test(declared)) throw new Error('Missing/declared 010 digest');
      const bytes = readFileSync(new URL('./' + file, import.meta.url));
      const actual = createHash('sha256').update(bytes).digest('hex');
      if (actual !== declared) throw new Error('010 SQL digest mismatch: ' + file);
      return { file, sql: bytes.toString('utf8'), sha256: actual };
    });
  }
  if (result.prepare.length) throw new Error('010 prepare must be empty');
  for (const [phase, name] of [['prechecks', '010-prechecks.sql'], ['apply', '010-control-intents.sql'], ['postchecks', '010-postchecks.sql']]) {
    if (result[phase].length !== 1 || result[phase][0].file !== name) throw new Error('Incomplete 010 phase');
  }
  return {
    fromVersion: v9.fromVersion,
    toVersion: 10,
    schemaVersion: increment.schemaVersion,
    baseline: v9.baseline,
    migrations: [...v9.migrations, result],
  };
}
