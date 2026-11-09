import { prisma } from "./prisma";
import { createResetSubscriptionAutoUpdateState } from "@subboost/server-core/subscription";
import { SubscriptionConflictError } from "./subscription-conflict";

export async function updateSubscriptionWithReset(id: string, data: Record<string, unknown>, resetAutoUpdateState: boolean, expectedUpdatedAt?: Date) {
  return prisma.$transaction(async (tx) => {
    if (expectedUpdatedAt) {
      const result = await tx.subscription.updateMany({ where: { id, updatedAt: expectedUpdatedAt }, data });
      if (result.count !== 1) throw new SubscriptionConflictError();
    }
    if (resetAutoUpdateState) {
      await tx.subscriptionAutoUpdateState.upsert({
        where: { subscriptionId: id },
        create: { subscriptionId: id },
        update: createResetSubscriptionAutoUpdateState(),
      });
    }
    if (!expectedUpdatedAt) return tx.subscription.update({ where: { id }, data, include: { autoUpdateState: true } });
    const row = await tx.subscription.findUnique({ where: { id }, include: { autoUpdateState: true } });
    if (!row) throw new SubscriptionConflictError();
    return row;
  });
}

export async function compareAndSetSubscriptionWithState(params: {
  subscriptionId: string;
  expectedUpdatedAt: Date;
  subscriptionData: Record<string, unknown>;
  stateCreate: Record<string, unknown>;
  stateUpdate: Record<string, unknown>;
}): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const updated = await tx.subscription.updateMany({
      where: { id: params.subscriptionId, updatedAt: params.expectedUpdatedAt },
      data: params.subscriptionData,
    });
    if (updated.count !== 1) return false;
    await tx.subscriptionAutoUpdateState.upsert({
      where: { subscriptionId: params.subscriptionId },
      create: { subscriptionId: params.subscriptionId, ...params.stateCreate },
      update: params.stateUpdate,
    });
    return true;
  });
}
