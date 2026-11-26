/**
 * Host-side OS process identity. The host never trusts a child's self-reported PID: it reads
 * the kernel creation time itself through one PowerShell call whose stdout is redirected to a
 * file (this sandbox denies stdio pipes, so every observation must use file descriptors).
 *
 * Observations are three-valued: `alive===null` means the process could not be observed
 * (access denied, unreadable start time, transient failure) and must never be read as death.
 *
 * The boot value is an approximation derived from the monotonic tick count. It is recorded for
 * diagnostics only and is never an exit proof.
 */
import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AppError } from '../contracts/errors.ts';

export interface ProcessObservation {
  readonly pid: number;
  /** true = observed alive, false = explicit not-found, null = unobservable. */
  readonly alive: boolean | null;
  readonly creationTime: string | null;
  readonly error: string | null;
}

export interface IdentitySnapshot {
  readonly ok: boolean;
  readonly observedAt: string;
  readonly bootApproxMs: number | null;
  readonly processes: readonly ProcessObservation[];
  readonly failures: readonly string[];
  readonly source: string;
}

export interface IdentityPort {
  snapshot(pids: readonly number[]): Promise<IdentitySnapshot>;
}

const OBSERVE_SCRIPT = [
  "$ErrorActionPreference='Continue'",
  "$input = Get-Content -Raw -LiteralPath $env:F1A_IDENTITY_IN | ConvertFrom-Json",
  '$rows = @()',
  'foreach ($p in @($input.pids)) {',
  '  $proc = $null',
  '  $failure = $null',
  '  try { $proc = Get-Process -Id ([int]$p) -ErrorAction Stop } catch {',
  '    $proc = $null',
  '    $failure = [string]$_.FullyQualifiedErrorId',
  '  }',
  '  if ($null -ne $proc) {',
  '    $start = $null',
  '    $startFailure = $null',
  "    try { $start = $proc.StartTime.ToUniversalTime().ToString('o') } catch { $startFailure = 'start-time:' + [string]$_.FullyQualifiedErrorId }",
  '    if ($null -eq $start) {',
  '      $rows += [pscustomobject]@{ pid = [int]$p; alive = $null; creationTime = $null; error = $startFailure }',
  '    } else {',
  '      $rows += [pscustomobject]@{ pid = [int]$p; alive = $true; creationTime = $start; error = $null }',
  '    }',
  '  } else {',
  "    if ($failure -match 'NoProcessFound|Cannot find a process') {",
  '      $rows += [pscustomobject]@{ pid = [int]$p; alive = $false; creationTime = $null; error = $null }',
  '    } else {',
  '      $rows += [pscustomobject]@{ pid = [int]$p; alive = $null; creationTime = $null; error = $failure }',
  '    }',
  '  }',
  '}',
  '$tick = [Environment]::TickCount',
  '$nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()',
  "$payload = [pscustomobject]@{ processes = $rows; bootApproxMs = ($nowMs - [int64]$tick); observedAt = ([DateTimeOffset]::UtcNow.ToString('o')) }",
  '$json = $payload | ConvertTo-Json -Depth 6 -Compress',
  '$utf8 = New-Object System.Text.UTF8Encoding($false)',
  '[System.IO.File]::WriteAllText($env:F1A_IDENTITY_OUT, $json, $utf8)',
].join('; ');

interface RawSnapshot {
  processes?: Array<{ pid?: unknown; alive?: unknown; creationTime?: unknown; error?: unknown }>;
  bootApproxMs?: unknown;
  observedAt?: unknown;
}

export class PowerShellIdentity implements IdentityPort {
  readonly #scratchDir: string;
  #sequence = 0;

  constructor(scratchDir: string) {
    this.#scratchDir = scratchDir;
    mkdirSync(scratchDir, { recursive: true });
  }

  async snapshot(pids: readonly number[]): Promise<IdentitySnapshot> {
    const source = 'powershell:Get-Process.StartTime';
    if (pids.length === 0) {
      return { ok: false, observedAt: new Date().toISOString(), bootApproxMs: null, processes: [], failures: ['no pid requested'], source };
    }
    for (const pid of pids) {
      if (!Number.isSafeInteger(pid) || pid <= 0) {
        throw new AppError('E_VALIDATION', 'Invalid pid for identity observation', { details: { pid } });
      }
    }
    const stamp = `${process.pid}-${Date.now()}-${this.#sequence++}`;
    const inputPath = join(this.#scratchDir, `identity-${stamp}.in.json`);
    const outputPath = join(this.#scratchDir, `identity-${stamp}.out.json`);
    const logPath = join(this.#scratchDir, `identity-${stamp}.log`);
    writeFileSync(inputPath, JSON.stringify({ pids: [...pids] }), 'utf8');
    const outFd = openSync(logPath, 'w');
    let result: ReturnType<typeof spawnSync>;
    try {
      result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', OBSERVE_SCRIPT], {
        stdio: ['ignore', outFd, outFd],
        windowsHide: true,
        timeout: 60_000,
        env: { ...process.env, F1A_IDENTITY_IN: inputPath, F1A_IDENTITY_OUT: outputPath },
      });
    } finally {
      closeSync(outFd);
    }
    const failures: string[] = [];
    if (result.error) failures.push(`spawn:${(result.error as NodeJS.ErrnoException).code ?? result.error.message}`);
    if (typeof result.status === 'number' && result.status !== 0) failures.push(`exit:${result.status}`);
    let raw: RawSnapshot = {};
    try {
      raw = JSON.parse(readFileSync(outputPath, 'utf8')) as RawSnapshot;
    } catch (error) {
      failures.push(`output:${String((error as Error).message).slice(0, 120)}`);
    }
    const processes: ProcessObservation[] = [];
    for (const row of raw.processes ?? []) {
      const pid = Number(row.pid);
      if (!Number.isSafeInteger(pid) || pid <= 0) { failures.push('process-row-invalid'); continue; }
      const alive = row.alive === true ? true : row.alive === false ? false : null;
      const creationTime = typeof row.creationTime === 'string' && row.creationTime.length > 0 ? row.creationTime : null;
      const error = typeof row.error === 'string' && row.error.length > 0 ? row.error : null;
      if (alive === null) failures.push(`unobservable:${pid}:${error ?? 'unknown'}`);
      if (alive === true && creationTime === null) failures.push(`creation-time-unreadable:${pid}`);
      processes.push({ pid, alive, creationTime, error });
    }
    if (processes.length !== pids.length) failures.push(`process-count:${processes.length}/${pids.length}`);
    const bootApproxMs = Number.isFinite(Number(raw.bootApproxMs)) ? Number(raw.bootApproxMs) : null;
    if (bootApproxMs === null) failures.push('boot-unreadable');
    const observedAt = typeof raw.observedAt === 'string' ? new Date(String(raw.observedAt)).toISOString() : new Date().toISOString();
    try { rmSync(inputPath, { force: true }); } catch { /* scratch only */ }
    try { rmSync(outputPath, { force: true }); } catch { /* scratch only */ }
    return { ok: failures.length === 0, observedAt, bootApproxMs, processes, failures, source };
  }
}

/** Informational only: a boot-approximation difference is never proof that a PID died. */
export function sameBootId(stored: string | null, currentBootApproxMs: number | null): boolean {
  if (stored === null || currentBootApproxMs === null) return false;
  const parsed = Number(stored);
  if (!Number.isFinite(parsed)) return false;
  return Math.abs(parsed - currentBootApproxMs) <= 3_000;
}

export function bootIdString(bootApproxMs: number | null): string {
  if (bootApproxMs === null) throw new AppError('E_EVIDENCE_INVALID', 'Boot identity could not be observed');
  return String(Math.trunc(bootApproxMs));
}

export function observationFor(snapshot: IdentitySnapshot, pid: number): ProcessObservation {
  const found = snapshot.processes.find(item => item.pid === pid);
  if (!found) throw new AppError('E_EVIDENCE_INVALID', 'Process observation missing', { details: { pid } });
  return found;
}
