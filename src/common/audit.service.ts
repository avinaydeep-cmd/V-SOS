import { PrismaClient } from '@prisma/client';
import { createWithSerial } from './serial.service';

export interface AuditEntryInput {
  actorUserId?: string;
  actorName: string;
  actorRole: string;
  action: string;
  module: string;
  entity: string;
  previousValue?: string;
  updatedValue?: string;
}

export async function recordAuditLog(prisma: PrismaClient, entry: AuditEntryInput): Promise<void> {
  try {
        await createWithSerial(
          'AUD',
          async () => {
            const latest = await prisma.auditLog.findFirst?.({
              where: { code: { not: null } },
              orderBy: { code: 'desc' },
              select: { code: true },
            });
            const count = (await prisma.auditLog.count?.()) ?? 0;
            return { code: latest?.code, count };
          },
    (code) =>
      prisma.auditLog.create({
        data: {
          code,
          actorUserId: entry.actorUserId,
          actorName: entry.actorName,
          actorRole: entry.actorRole,
          action: entry.action,
          module: entry.module,
          entity: entry.entity,
          previousValue: entry.previousValue,
          updatedValue: entry.updatedValue,
        },
      })
    );
  } catch (err) {
    console.error('[AUDIT_LOG_ERROR]', err instanceof Error ? err.message : 'Failed to write audit log');
  }
}
