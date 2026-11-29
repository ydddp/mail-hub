import { createHash, randomUUID } from 'crypto';
import { getDb, getRow, allRows } from './db.js';
import { runConcurrent } from './utils.js';
import { createLogger } from './logger.js';

export type BatchKind = 'outlook-check' | 'outlook-renew' | 'yyds-check';
export type OutlookRetryTarget = { email: string; action: 'check' | 'renew' | 'verify' };
type Outcome = { status?: string; valid?: boolean | null; renewed?: boolean };
type BatchOptions<T> = { target?: (item: T) => OutlookRetryTarget; retryOf?: string };
type JobRow = {
  id: string; pool: string; kind: BatchKind; scope_hash: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  total: number; completed: number; summary_json: string; error: string;
  created_at: string; updated_at: string;
  retry_of: string | null; retryable_unknown: number;
};
const log = createLogger('batch-jobs');
const JOB_SELECT = `SELECT *, (SELECT COUNT(*) FROM batch_job_unknowns WHERE job_id = batch_jobs.id) AS retryable_unknown FROM batch_jobs`;
export const SCHEDULED_OUTLOOK_SCOPE = 'scheduled-daily-check';

function scopeHash(kind: BatchKind, scope: string[]) {
  return createHash('sha256').update(JSON.stringify([kind, [...new Set(scope)].sort()])).digest('hex');
}

function publicJob(row: JobRow) {
  return {
    id: row.id, pool: row.pool, kind: row.kind, status: row.status,
    total: row.total, completed: row.completed, summary: JSON.parse(row.summary_json) as Record<string, number>,
    error: row.error, createdAt: row.created_at, updatedAt: row.updated_at,
    retryableUnknown: row.status === 'running' ? 0 : row.retryable_unknown, retryOf: row.retry_of,
  };
}

export function getBatchJob(id: string) {
  const row = getRow<JobRow>(getDb(), `${JOB_SELECT} WHERE id = ?`, id);
  return row ? publicJob(row) : undefined;
}

export function latestBatchJobs(pool: string, manualOnly = false) {
  const manualFilter = manualOnly && pool === 'outlook';
  return allRows<JobRow>(getDb(), `${JOB_SELECT} WHERE pool = ?${manualFilter ? ' AND scope_hash != ?' : ''} ORDER BY rowid DESC LIMIT 1`,
    ...(manualFilter ? [pool, scopeHash('outlook-check', [SCHEDULED_OUTLOOK_SCOPE])] : [pool])).map(publicJob);
}

export function runningBatchJob(pool: string) {
  const row = getRow<JobRow>(getDb(), `${JOB_SELECT} WHERE pool = ? AND status = 'running'`, pool);
  return row ? publicJob(row) : undefined;
}

export function getBatchRetry(jobId: string) {
  const row = getRow<JobRow>(getDb(), `${JOB_SELECT} WHERE retry_of = ?`, jobId);
  return row ? publicJob(row) : undefined;
}

export function getBatchUnknowns(jobId: string): OutlookRetryTarget[] {
  return allRows<OutlookRetryTarget>(getDb(), 'SELECT email, action FROM batch_job_unknowns WHERE job_id = ? ORDER BY email', jobId);
}

export class BatchConflictError extends Error {
  readonly status = 409;
  constructor() { super('This pool already has a running batch task; view its progress before starting another'); }
}

function launchBatchJob<T, R extends Outcome>(
  kind: BatchKind, scope: string[], items: T[], concurrency: number, fn: (item: T) => Promise<R>, reuse: boolean,
  options: BatchOptions<T>,
) {
  const db = getDb();
  const pool = kind.split('-')[0];
  const hash = scopeHash(kind, scope);
  const running = getRow<JobRow>(db, `${JOB_SELECT} WHERE pool = ? AND status = 'running'`, pool);
  if (running) {
    if (!reuse || running.scope_hash !== hash || running.retry_of !== (options.retryOf ?? null)) throw new BatchConflictError();
    return { job: publicJob(running), completion: undefined };
  }
  const id = randomUUID();
  const now = new Date().toISOString();
  const summary = { valid: 0, invalid: 0, unknown: 0, renewed: 0, failed: 0, revalidated: 0, skipped: 0 };
  db.prepare(`INSERT INTO batch_jobs (id, pool, kind, scope_hash, total, summary_json, created_at, updated_at, retry_of) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, pool, kind, hash, items.length, JSON.stringify(summary), now, now, options.retryOf ?? null);
  const initial = getBatchJob(id)!;

  // Checkpoint the unknown target and the corresponding progress in one commit.
  // The target contains an email and an action only.
  const saveProgress = db.transaction((completed: number, unknowns: OutlookRetryTarget[]) => {
    if (unknowns.length) {
      const insert = db.prepare('INSERT INTO batch_job_unknowns (job_id, email, action) VALUES (?, ?, ?)');
      for (const target of unknowns) insert.run(id, target.email, target.action);
    }
    db.prepare('UPDATE batch_jobs SET completed = ?, summary_json = ?, updated_at = ? WHERE id = ?')
      .run(completed, JSON.stringify(summary), new Date().toISOString(), id);
  });
  // Yield to the HTTP response before issuing any upstream requests.
  const completion = new Promise<R[]>((resolve, reject) => setImmediate(() => {
    let completed = 0;
    let failure = false;
    let storageFailure = false;
    const pendingUnknowns: OutlookRetryTarget[] = [];
    void runConcurrent(items, Math.min(50, Math.max(1, concurrency)), async item => {
      const target = options.target?.(item);
      const verifying = target?.action === 'verify';
      let unknown: OutlookRetryTarget | undefined;
      try {
        const result = await fn(item);
        const status = result.status || (result.valid === null ? 'unknown' : result.valid ? 'valid' : 'invalid');
        if (status === 'skipped') summary.skipped++;
        else if (status === 'unknown') {
          summary.unknown++;
          unknown = target && result.renewed ? { ...target, action: 'verify' } : target;
        } else if (status === 'invalid' || status === 'no_token') summary.invalid++;
        else if (status === 'valid' || status === 'renewed' || status === 'not_rotated') summary.valid++;
        if (verifying && status === 'valid') summary.revalidated++;
        if (kind === 'outlook-renew' && !verifying && status !== 'skipped') {
          if (result.renewed) summary.renewed++;
          else summary.failed++;
        }
        return result;
      } catch {
        // Do not expose or persist arbitrary upstream error text containing secrets.
        failure = true;
        summary.unknown++;
        unknown = target;
        if (kind === 'outlook-renew' && !verifying) summary.failed++;
      } finally {
        completed++;
        if (unknown) pendingUnknowns.push(unknown);
        try {
          saveProgress(completed, pendingUnknowns);
          pendingUnknowns.length = 0;
        } catch {
          // Keep the pool owned until all workers settle, even if a progress
          // write fails. Rejecting Promise.all here would unlock it too early.
          if (!storageFailure) log.error('batch task progress storage failed', { id, kind });
          storageFailure = true;
          failure = true;
        }
      }
    }).then(results => {
      if (pendingUnknowns.length) saveProgress(completed, pendingUnknowns);
      const error = storageFailure ? 'Task progress storage failed; account operations may have completed'
        : failure ? 'Some accounts could not be processed; completed results were kept' : '';
      db.prepare('UPDATE batch_jobs SET status = ?, error = ?, completed = ?, summary_json = ?, updated_at = ? WHERE id = ?')
        .run(failure ? 'failed' : 'completed', error, completed, JSON.stringify(summary), new Date().toISOString(), id);
      log.info('batch task finished', { id, kind, completed, total: items.length, ...summary });
      if (failure) reject(new Error('Some accounts could not be processed'));
      else resolve(results as R[]);
    }).catch(() => {
      // All workers settle their account failures above; this covers storage failure.
      log.error('batch task storage failed', { id, kind });
      try {
        db.prepare(`UPDATE batch_jobs SET status = 'failed', error = 'Task storage failed', updated_at = ? WHERE id = ?`)
          .run(new Date().toISOString(), id);
      } catch { /* Startup recovery will mark a remaining running row interrupted. */ }
      reject(new Error('Task storage failed'));
    });
  }));
  return { job: initial, completion };
}

export function startBatchJob<T, R extends Outcome>(
  kind: BatchKind, scope: string[], items: T[], concurrency: number, fn: (item: T) => Promise<R>, options: BatchOptions<T> = {},
) {
  const { job, completion } = launchBatchJob(kind, scope, items, concurrency, fn, true, options);
  // Failure details are represented by the durable job state.
  void completion?.catch(() => undefined);
  return job;
}

export async function runSynchronousBatch<T, R extends Outcome>(
  kind: BatchKind, scope: string[], items: T[], concurrency: number, fn: (item: T) => Promise<R>, options: BatchOptions<T> = {},
): Promise<{ jobId: string; results: R[] }> {
  const { job, completion } = launchBatchJob(kind, scope, items, concurrency, fn, false, options);
  return { jobId: job.id, results: await completion! };
}
