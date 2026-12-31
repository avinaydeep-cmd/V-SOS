import { Job, Queue, Worker } from 'bullmq';
import { getRedisClient } from './redis';
import { SOS_GARAGE_RESPONSE_WINDOW_MS } from '../modules/sos/sos.constants';

export const SOS_TIMEOUT_QUEUE = 'bikesos-sos-dispatch-timeout';

export interface SosTimeoutJobData {
  sosRequestId: string;
  garageBranchId: string;
  attemptOrder: number;
}

let dispatchQueue: Queue<SosTimeoutJobData> | null = null;
let dispatchWorker: Worker<SosTimeoutJobData> | null = null;

export function initSosDispatchQueue(onTimeout: (data: SosTimeoutJobData) => Promise<void>) {
  const connection = getRedisClient();
  if (!connection) {
    return { active: false };
  }

  if (!dispatchQueue) {
    dispatchQueue = new Queue<SosTimeoutJobData>(SOS_TIMEOUT_QUEUE, {
      connection,
      defaultJobOptions: {
        removeOnComplete: 500,
        removeOnFail: 500,
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
      },
    });
  }

  if (!dispatchWorker) {
    dispatchWorker = new Worker<SosTimeoutJobData>(
      SOS_TIMEOUT_QUEUE,
      async (job: Job<SosTimeoutJobData>) => {
        await onTimeout(job.data);
      },
      { connection, concurrency: 10 }
    );
    dispatchWorker.on('failed', (job, err) => {
      console.error(`[SOS_DISPATCH_DLQ] job=${job?.id} error=${err.message}`);
    });
  }

  return { active: true };
}

export async function scheduleSosAttemptTimeout(
  data: SosTimeoutJobData,
  delayMs = SOS_GARAGE_RESPONSE_WINDOW_MS
): Promise<void> {
  if (!dispatchQueue) return;
  const jobId = `sos-${data.sosRequestId}-attempt-${data.attemptOrder}`;
  await dispatchQueue.add('sos-attempt-timeout', data, {
    jobId,
    delay: delayMs,
  });
}

export async function cancelSosAttemptTimeout(sosRequestId: string, attemptOrder: number): Promise<void> {
  if (!dispatchQueue) return;
  const jobId = `sos-${sosRequestId}-attempt-${attemptOrder}`;
  const job = await dispatchQueue.getJob(jobId);
  if (job) {
    await job.remove().catch(() => {});
  }
}

export async function closeSosDispatchQueue(): Promise<void> {
  if (dispatchWorker) {
    await dispatchWorker.close();
    dispatchWorker = null;
  }
  if (dispatchQueue) {
    await dispatchQueue.close();
    dispatchQueue = null;
  }
}
