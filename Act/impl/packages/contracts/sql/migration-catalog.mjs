import { readFileSync } from 'node:fs';

/** Shared ordered migration definitions; does not open a database or manage a transaction. */
export function loadMigrationCatalog() {
  const manifest=JSON.parse(readFileSync(new URL('./migrations.json',import.meta.url),'utf8'));
  if(manifest.fromVersion!==2 || manifest.toVersion!==6)throw new Error('Unsupported catalog range');
  if(manifest.migrations.length!==4)throw new Error('Incomplete catalog');
  const migrations=manifest.migrations.map((entry,index)=>{
    if(entry.version!==index+3)throw new Error('Non-contiguous catalog');
    const result={version:entry.version};
    for(const phase of ['prepare','prechecks','apply','postchecks']){
      if(!Array.isArray(entry[phase]))throw new Error('Missing migration phase');
      result[phase]=entry[phase].map(file=>{
        if(!/^00[3-6]-[a-z-]+\.sql$/.test(file))throw new Error('Invalid migration filename');
        return {file,sql:readFileSync(new URL('./'+file,import.meta.url),'utf8')};
      });
    }
    return result;
  });
  return {...manifest,migrations};
}
