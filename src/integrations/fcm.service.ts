import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import { PrismaClient } from '@prisma/client';
import { env } from '../config/env';

function ensureFirebaseAdmin(): boolean {
  if (!env.FIREBASE_PROJECT_ID || !env.FIREBASE_CLIENT_EMAIL || !env.FIREBASE_PRIVATE_KEY) {
    return false;
  }
  if (!getApps().length) {
    initializeApp({
      credential: cert({
        projectId: env.FIREBASE_PROJECT_ID,
        clientEmail: env.FIREBASE_CLIENT_EMAIL,
        privateKey: env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
      }),
    });
  }
  return true;
}

export async function dispatchPushNotification(
  prisma: PrismaClient,
  params: {
    userId: string;
    notificationId: string;
    title: string;
    body: string;
    data?: Record<string, string>;
  }
): Promise<{ sentCount: number; status: 'SENT' | 'SKIPPED_NO_TOKENS' | 'UNCONFIGURED' | 'FAILED' }> {
  const ready = ensureFirebaseAdmin();
  if (!ready) {
    return { sentCount: 0, status: 'UNCONFIGURED' };
  }

  const tokens = await prisma.deviceToken.findMany({
    where: { userId: params.userId, isActive: true },
    select: { id: true, token: true },
  });

  if (tokens.length === 0) {
    return { sentCount: 0, status: 'SKIPPED_NO_TOKENS' };
  }

  try {
    const res = await getMessaging().sendEachForMulticast({
      tokens: tokens.map((t) => t.token),
      notification: {
        title: params.title,
        body: params.body,
      },
      data: params.data,
      android: {
        priority: 'high',
        notification: { channelId: 'bikesos_alerts' },
      },
    });

    // Deactivate expired/invalid FCM registration tokens
    const invalidTokenIds: string[] = [];
    res.responses.forEach((r, idx) => {
      if (!r.success && r.error?.code === 'messaging/registration-token-not-registered') {
        invalidTokenIds.push(tokens[idx].id);
      }
    });
    if (invalidTokenIds.length > 0) {
      await prisma.deviceToken.updateMany({
        where: { id: { in: invalidTokenIds } },
        data: { isActive: false },
      });
    }

    const status = res.successCount > 0 ? 'SENT' : 'FAILED';
    await prisma.notification.update({
      where: { id: params.notificationId },
      data: { deliveryStatus: status },
    });

    return { sentCount: res.successCount, status };
  } catch (err) {
    console.error('[FCM_DISPATCH_ERROR]', err instanceof Error ? err.message : 'Push failed');
    await prisma.notification
      .update({
        where: { id: params.notificationId },
        data: { deliveryStatus: 'FAILED' },
      })
      .catch(() => {});
    return { sentCount: 0, status: 'FAILED' };
  }
}
