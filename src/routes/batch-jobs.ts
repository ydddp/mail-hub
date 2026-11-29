import { Hono } from 'hono';
import { requireAdmin, type AdminEnv } from './admin.js';
import { getBatchJob, latestBatchJobs } from '../batch-jobs.js';
import { retryOutlookBatch } from './outlook.js';

export const batchJobRoutes = new Hono<AdminEnv>();
batchJobRoutes.use('/batch-jobs', requireAdmin);
batchJobRoutes.use('/batch-jobs/*', requireAdmin);
batchJobRoutes.get('/batch-jobs', c => {
  c.header('Cache-Control', 'no-store');
  const pool = c.req.query('pool');
  if (pool !== 'outlook' && pool !== 'yyds') return c.json({ error: 'pool must be outlook or yyds' }, 400);
  return c.json({ jobs: latestBatchJobs(pool, c.req.query('manual') === 'true') });
});
batchJobRoutes.post('/batch-jobs/:id/retry-unknown', c => {
  c.header('Cache-Control', 'no-store');
  const result = retryOutlookBatch(c.req.param('id'));
  if (result.status === 404) return c.json({ error: 'Outlook batch task not found' }, 404);
  if (result.status === 409) return c.json({ error: 'Outlook batch has no unknown accounts available to retry' }, 409);
  return c.json({ job: result.job }, result.job.status === 'running' ? 202 : 200);
});
batchJobRoutes.get('/batch-jobs/:id', c => {
  c.header('Cache-Control', 'no-store');
  const job = getBatchJob(c.req.param('id'));
  return job ? c.json({ job }) : c.json({ error: 'Batch task not found' }, 404);
});
