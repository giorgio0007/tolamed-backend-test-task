import { Queue, Worker } from 'bullmq';

import {
  getExpiredAccruals,
  spendBonus,
} from './services/bonus.service';
import { redis } from './redis';

const queueConnection = redis.duplicate();

export const bonusQueue = new Queue('bonusQueue', {
  connection: queueConnection,
});

let expireAccrualsWorker: Worker | null = null;

export function startExpireAccrualsWorker(): Worker {
  if (expireAccrualsWorker) {
    return expireAccrualsWorker;
  }

  expireAccrualsWorker = new Worker(
    'bonusQueue',
    async (job) => {
      if (job.name === 'expireAccruals') {
        const expired = await getExpiredAccruals();
        let created = 0;
        let skipped = 0;

        for (const accrual of expired) {
          const requestId = `expire:${accrual.id}`;
          const result = await spendBonus(accrual.user_id, accrual.amount, requestId);
          if (result.duplicated) {
            skipped++;
          } else {
            created++;
          }
        }

        console.log(
          `[worker] expireAccruals done: ${created} created, ${skipped} skipped (already existed), jobId=${job.id}`,
        );
        return { expiredCount: expired.length, created, skipped };
      }
    },
    {
      connection: redis.duplicate(),
    },
  );

  expireAccrualsWorker.on('failed', (job, err) => {
    console.error(`[worker] failed, jobId=${job?.id}`, err);
  });

  return expireAccrualsWorker;
}
