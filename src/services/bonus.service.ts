import { Op, Transaction } from 'sequelize';

import { sequelize } from '../db';
import { BonusTransaction } from '../models/BonusTransaction';

type AppError = Error & { status?: number };

function createAppError(message: string, status: number): AppError {
  const error = new Error(message) as AppError;
  error.status = status;
  return error;
}

/**
 * Возвращает доступный баланс пользователя.
 * Учитывает только не просроченные accrual (expires_at IS NULL или expires_at > NOW)
 * и вычитает все spend-транзакции.
 */
export async function getUserBalance(
  userId: string,
  transaction?: Transaction
): Promise<number> {
  const now = new Date();
  const options = transaction ? { transaction } : {};

  const accruals = await BonusTransaction.findAll({
    where: {
      user_id: userId,
      type: 'accrual',
      [Op.or]: [{ expires_at: null }, { expires_at: { [Op.gt]: now } }],
    },
    ...options,
  });

  const spends = await BonusTransaction.findAll({
    where: {
      user_id: userId,
      type: 'spend',
    },
    ...options,
  });

  const accrualSum = accruals.reduce((sum, tx) => sum + tx.amount, 0);
  const spendSum = spends.reduce((sum, tx) => sum + tx.amount, 0);

  return accrualSum - spendSum;
}

/**
 * Находит все accrual, у которых истёк срок действия (expires_at < NOW).
 * Используется worker'ом для обработки просроченных начислений.
 */
export async function getExpiredAccruals(): Promise<
  Array<{ id: string; user_id: string; amount: number }>
> {
  const now = new Date();

  const accruals = await BonusTransaction.findAll({
    where: {
      type: 'accrual',
      expires_at: { [Op.lt]: now },
    },
    attributes: ['id', 'user_id', 'amount'],
  });

  return accruals.map((a) => ({
    id: a.id,
    user_id: a.user_id,
    amount: a.amount,
  }));
}

export type SpendBonusResult = {
  duplicated: boolean;
};

/**
 * Списание бонусов с защитой от гонок и идемпотентностью.
 * @param userId - ID пользователя
 * @param amount - сумма списания
 * @param requestId - идентификатор запроса (обязателен, для идемпотентности)
 * @returns { duplicated: true } если это повтор запроса с тем же requestId
 */
export async function spendBonus(
  userId: string,
  amount: number,
  requestId: string
): Promise<SpendBonusResult> {
  // Храним как "userId:requestId" для области идемпотентности (user_id, requestId)
  const storageRequestId = `${userId}:${requestId}`;

  return await sequelize.transaction(
    { isolationLevel: Transaction.ISOLATION_LEVELS.SERIALIZABLE },
    async (transaction) => {
      const existingSpend = await BonusTransaction.findOne({
        where: { request_id: storageRequestId },
        transaction,
      });

      if (existingSpend) {
        if (existingSpend.amount !== amount) {
          throw createAppError(
            'requestId already used with different payload',
            409
          );
        }
        return { duplicated: true };
      }

      const balance = await getUserBalance(userId, transaction);

      if (balance < amount) {
        throw createAppError('Not enough bonus', 400);
      }

      await BonusTransaction.create(
        {
          user_id: userId,
          type: 'spend',
          amount,
          expires_at: null,
          request_id: storageRequestId,
        },
        { transaction }
      );

      return { duplicated: false };
    }
  );
}
