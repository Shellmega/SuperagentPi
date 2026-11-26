/** Normative retry policy, used outside SQL transactions with the caller's Clock. */
export const LOCK_RETRY_DELAYS_MS=Object.freeze([50,100,200]);
export function isRetryableSqliteLock(error) {
  // Repositories preserve the raw SQLite error as cause when mapping E_IO_TRANSIENT.
  const raw=error?.code==='E_IO_TRANSIENT' ? error.cause : error;
  return Number.isInteger(raw?.errcode) && [5,6].includes(raw.errcode & 255);
}
export async function retrySqliteLock(operation,clock) {
  for(let attempt=0;;attempt++){
    try{return operation();}
    catch(error){
      if(!isRetryableSqliteLock(error) || attempt>=LOCK_RETRY_DELAYS_MS.length)throw error;
      await clock.sleep(LOCK_RETRY_DELAYS_MS[attempt]);
    }
  }
}
