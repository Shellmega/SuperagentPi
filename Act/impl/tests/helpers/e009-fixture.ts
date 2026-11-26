/** E009 fixture: non-empty valid v8 database, consistent backup, and post-upgrade helpers. */
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ManualClock } from '../../packages/contracts/clock.ts';
import { openDatabase, applySchema } from '../../packages/contracts/sql/migrate.ts';
import { applySchemaV9 } from '../../packages/contracts/sql/migrate-v9.ts';
import { E009Repository } from '../../packages/contracts/sql/e009-repository.ts';

export const NOW = '2026-11-03T03:30:00.000Z';
export const DEADLINE = '2026-11-04T03:30:00.000Z';
export const fixtureClock = () => new ManualClock(Date.UTC(2026, 10, 3, 3, 30, 0));

export interface FixturePaths {
  readonly dir: string;
  readonly v8: string;
  readonly backup: string;
  readonly upgraded: string;
  readonly restored: string;
  readonly failed: string;
}

export function paths(dir: string): FixturePaths {
  return {
    dir, v8: join(dir, 'fixture-v8.sqlite'), backup: join(dir, 'backup-v8.sqlite'),
    upgraded: join(dir, 'upgraded-v9.sqlite'), restored: join(dir, 'restored-v9.sqlite'), failed: join(dir, 'failed-v9.sqlite'),
  };
}

export function fresh(path: string): void {
  for (const suffix of ['', '-wal', '-shm']) rmSync(path + suffix, { force: true });
}

export function buildV8Fixture(file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  fresh(file);
  const clock = fixtureClock();
  const db = openDatabase(file);
  try {
    applySchema(db, { clock, catalog: 'm0.2.1' });
    db.exec("INSERT INTO space(id,name,policy_version,quota_json,created_at) VALUES('sp1','Space One',1,'{}','2026-11-03T00:00:00.000Z')");
    db.exec("INSERT INTO thread(id,space_id,topic,created_at) VALUES('th1','sp1','Main','2026-11-03T00:00:00.000Z')");
    db.exec("INSERT INTO event(id,space_id,source,source_event_id,thread_id,actor_kind,actor_id,type,sequence,occurred_at,received_at,payload_ref,sensitivity) VALUES('ev1','sp1','fixture','se1','th1','human','u1','message',1,'2026-11-03T00:00:01.000Z','2026-11-03T00:00:01.000Z','payload:ev1','normal')");
    db.exec("INSERT INTO event(id,space_id,source,source_event_id,thread_id,actor_kind,actor_id,type,sequence,occurred_at,received_at,payload_ref,sensitivity) VALUES('ev2','sp1','fixture','se2','th1','human','u1','message',2,'2026-11-03T00:00:02.000Z','2026-11-03T00:00:02.000Z','payload:ev2','normal')");
    db.exec("INSERT INTO request_unit(id,space_id,thread_id,actor_ref,opened_at,closed_at) VALUES('ru1','sp1','th1','u1','2026-11-03T00:00:03.000Z',NULL)");
    db.exec("INSERT INTO admission_request(id,request_unit_id,task_kind,origin_event_id,payload_digest,merged_into_id,created_at) VALUES('ar1','ru1','work','ev1','" + 'e'.repeat(64) + "',NULL,'2026-11-03T00:00:03.000Z')");
    db.exec("INSERT INTO router_batch(id,space_id,policy_version,created_at,closed_at) VALUES('rb1','sp1',1,'2026-11-03T00:00:04.000Z',NULL)");
    db.exec("INSERT INTO batch_attempt(id,batch_id,attempt_seq,snapshot_json,snapshot_digest,opened_at,closed_at) VALUES('ba1','rb1',1,'{}','" + 'a'.repeat(64) + "','2026-11-03T00:00:04.000Z',NULL)");
    db.exec("INSERT INTO trigger(id,event_id,thread_id,request_unit_id,admission_request_id,admitted_at,disposition) VALUES('trg1','ev1','th1','ru1','ar1','2026-11-03T00:00:05.000Z','pending')");
    db.exec("INSERT INTO trigger(id,event_id,thread_id,request_unit_id,admission_request_id,admitted_at,disposition) VALUES('trg2','ev2','th1','ru1','ar1','2026-11-03T00:00:05.000Z','pending')");
    db.exec("INSERT INTO task(id,space_id,kind,objective,revision,acceptance_criteria_ref,criteria_revision,parent_task_id,root_task_id,control_mode,closure,batch_id,credit_trigger_id,initial_input_set_digest,deadline_at,created_at,closed_at,archived_at) VALUES('t1','sp1','work','open task',1,'crit1',1,NULL,'t1','run',NULL,'rb1','trg1','" + 'b'.repeat(64) + "','" + DEADLINE + "','2026-11-03T00:00:06.000Z',NULL,NULL)");
    db.exec("INSERT INTO task(id,space_id,kind,objective,revision,acceptance_criteria_ref,criteria_revision,parent_task_id,root_task_id,control_mode,closure,batch_id,credit_trigger_id,initial_input_set_digest,deadline_at,created_at,closed_at,archived_at) VALUES('t2','sp1','work','closed task',1,'crit2',1,NULL,'t2','run',NULL,'rb1','trg2','" + 'c'.repeat(64) + "','" + DEADLINE + "','2026-11-03T00:00:07.000Z',NULL,NULL)");
    db.exec("INSERT INTO acceptance(id,task_id,manifest_digest,task_revision,criteria_revision,initial_input_set_digest,accepted_by,accepted_at) VALUES('acc-t2','t2','" + 'f'.repeat(64) + "',1,1,'" + 'c'.repeat(64) + "','u1','2026-11-03T00:09:00.000Z')");
    db.exec("UPDATE task SET closure='succeeded', closed_at='2026-11-03T00:10:00.000Z' WHERE id='t2'");
    db.exec("INSERT INTO budget_account(id,scope,owner_id,unit,allocated,spent) VALUES('acct-i','task','t1','input_tokens',1000,100)");
    db.exec("INSERT INTO budget_account(id,scope,owner_id,unit,allocated,spent) VALUES('acct-o','task','t1','output_tokens',1000,200)");
    db.exec("INSERT INTO budget_account(id,scope,owner_id,unit,allocated,spent) VALUES('acct-t','task','t1','tool_calls',100,2)");
    db.exec("INSERT INTO reservation(id,group_id,account_id,task_id,request_id,amount,state,created_at) VALUES('old-res-i','old-req','acct-i','t1','old-req',50,'reserved','2026-11-03T00:00:08.000Z')");
    db.exec("INSERT INTO reservation(id,group_id,account_id,task_id,request_id,amount,state,created_at) VALUES('old-res-o','old-req','acct-o','t1','old-req',100,'reserved','2026-11-03T00:00:08.000Z')");
    db.exec("INSERT INTO reservation(id,group_id,account_id,task_id,request_id,amount,state,created_at) VALUES('old-res-t','old-req','acct-t','t1','old-req',1,'reserved','2026-11-03T00:00:08.000Z')");
    db.exec("INSERT INTO w2f_run(id,space_id,task_id,role,protocol,binding_kind,batch_id,attempt_id,owner_epoch,state,state_version,created_at,updated_at) VALUES('run-old','sp1',NULL,'router','pi.v2','router','rb1','ba1',0,'starting',0,'2026-11-03T00:00:09.000Z','2026-11-03T00:00:09.000Z')");
    db.exec("INSERT INTO w2f_run_fact(run_id,fact_version,from_state,to_state,evidence_kind,evidence_ref,observed_at,producer_id) VALUES('run-old',1,'starting','stopped','exit_observed','fixture:run-old','2026-11-03T00:00:10.000Z','fixture')");
    db.exec("UPDATE w2f_run SET state='stopped', state_version=1, updated_at='2026-11-03T00:00:10.000Z' WHERE id='run-old'");
    db.exec("UPDATE w2f_task_fact_state SET watermark=1 WHERE task_id='t1' AND domain='job'");
    db.exec("INSERT INTO idempotency(key,request_digest,receipt_json,created_at) VALUES('fixture-key','" + 'd'.repeat(64) + "','{}','2026-11-03T00:00:11.000Z')");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    if (db.isTransaction) throw new Error('fixture left a transaction open');
  } finally { db.close(); }
}

export function consistentBackup(source: string, target: string): void {
  fresh(target);
  const db = openDatabase(source);
  try { db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`); } finally { db.close(); }
}

export function copyDatabase(source: string, target: string): void {
  fresh(target);
  copyFileSync(source, target);
}

export function upgrade(file: string): ReturnType<typeof applySchemaV9> {
  const db = openDatabase(file);
  try { return applySchemaV9(db, { clock: fixtureClock() }); } finally { db.close(); }
}

export function tableNames(db: DatabaseSync): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map(row => row.name);
}

export function snapshot(db: DatabaseSync, tables = tableNames(db)): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const table of tables) out[table] = db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all() as unknown[];
  return out;
}

export function digestSnapshot(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function open(file: string): DatabaseSync {
  return openDatabase(file);
}

export function repository(file: string): { db: DatabaseSync; repo: E009Repository; clock: ManualClock } {
  const clock = fixtureClock();
  const db = open(file);
  return { db, repo: new E009Repository(db, clock), clock };
}

export function insertSecondSpace(db: DatabaseSync, id = 'sp2'): void {
  db.prepare("INSERT INTO space(id,name,policy_version,quota_json,created_at) VALUES(?,?,1,'{}','2026-11-03T00:20:00.000Z')").run(id, id);
}
