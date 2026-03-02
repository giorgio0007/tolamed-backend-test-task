import request from 'supertest';

import { BonusTransaction } from '../src/models/BonusTransaction';
import {
  getExpiredAccruals,
  getUserBalance,
  spendBonus,
} from '../src/services/bonus.service';
import app from '../src/app';

const ALICE_ID = '11111111-1111-1111-1111-111111111111';
const BOB_ID = '22222222-2222-2222-2222-222222222222';
const EXPIRED_ACCRUAL_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

/**
 * Выполняет ту же логику, что и worker expireAccruals.
 */
async function processExpireAccruals(): Promise<{ created: number; skipped: number }> {
  const expired = await getExpiredAccruals();
  let created = 0;
  let skipped = 0;
  for (const accrual of expired) {
    const result = await spendBonus(
      accrual.user_id,
      accrual.amount,
      `expire:${accrual.id}`,
    );
    if (result.duplicated) skipped++;
    else created++;
  }
  return { created, skipped };
}

describe('Bonus API', () => {
  describe('1. Duplicate requestId does not create second spend', () => {
    it('repeated request with same requestId returns duplicated and creates only one spend', async () => {
      const requestId = `test-dup-${Date.now()}`;
      const amount = 10;

      const res1 = await request(app)
        .post(`/users/${ALICE_ID}/spend`)
        .send({ amount, requestId });

      expect(res1.status).toBe(200);
      expect(res1.body).toEqual({ success: true, duplicated: false });

      const res2 = await request(app)
        .post(`/users/${ALICE_ID}/spend`)
        .send({ amount, requestId });

      expect(res2.status).toBe(200);
      expect(res2.body).toEqual({ success: true, duplicated: true });

      const count = await BonusTransaction.count({
        where: {
          user_id: ALICE_ID,
          type: 'spend',
          request_id: `${ALICE_ID}:${requestId}`,
        },
      });
      expect(count).toBe(1);
    });
  });

  describe('2. Expired accrual is not included in balance', () => {
    it('balance excludes expired accruals', async () => {
      const balance = await getUserBalance(ALICE_ID);
      // Alice (seed): accrual 300 (valid), spend 50, accrual 100 (expired). Balance = 250.
      // If expired were counted, balance would be 350. Must be 250 (or 150 if expire job ran).
      expect(balance).toBeGreaterThan(0);
      expect(balance).toBeLessThanOrEqual(250);
    });

    it('spending more than available (excluding expired) fails', async () => {
      const balance = await getUserBalance(ALICE_ID);
      const requestId = `test-expired-${Date.now()}`;
      await request(app)
        .post(`/users/${ALICE_ID}/spend`)
        .send({ amount: balance + 1, requestId })
        .expect(400);
    });
  });

  describe('3. Concurrent spends do not lead to negative balance', () => {
    it('concurrent spends do not exceed available balance', async () => {
      const baseRequestId = `test-concurrent-${Date.now()}`;
      const balanceBefore = await getUserBalance(BOB_ID);
      const amountPerRequest = Math.max(1, Math.ceil(balanceBefore / 2));

      const promises = Array.from({ length: 5 }, (_, i) =>
        request(app)
          .post(`/users/${BOB_ID}/spend`)
          .send({ amount: amountPerRequest, requestId: `${baseRequestId}-${i}` }),
      );

      await Promise.allSettled(promises);

      const totalSpent = (
        await BonusTransaction.findAll({
          where: { user_id: BOB_ID, type: 'spend' },
          attributes: ['amount'],
        })
      ).reduce((sum, tx) => sum + tx.amount, 0);

      const totalAccrued = (
        await BonusTransaction.findAll({
          where: { user_id: BOB_ID, type: 'accrual' },
          attributes: ['amount', 'expires_at'],
        })
      )
        .filter((a) => !a.expires_at || (a.expires_at && a.expires_at > new Date()))
        .reduce((s, t) => s + t.amount, 0);

      expect(totalSpent).toBeLessThanOrEqual(totalAccrued);
    }, 10000);
  });

  describe('4. Queue: re-processing does not create duplicate business effects', () => {
    it('calling expire logic twice does not create duplicate spends', async () => {
      const result1 = await processExpireAccruals();
      const result2 = await processExpireAccruals();

      expect(result1.created).toBeGreaterThanOrEqual(0);
      expect(result2.created).toBe(0);
      expect(result2.skipped).toBe(result1.created + result1.skipped);

      const expireSpendCount = await BonusTransaction.count({
        where: { request_id: `${ALICE_ID}:expire:${EXPIRED_ACCRUAL_ID}` },
      });
      expect(expireSpendCount).toBe(1);
    });
  });
});
