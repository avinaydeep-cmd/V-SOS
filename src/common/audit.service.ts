import { PrismaClient } from '@prisma/client';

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
    await prisma.auditLog.create({
      data: {
        actorUserId: entry.actorUserId,
        actorName: entry.actorName,
        actorRole: entry.actorRole,
        action: entry.action,
        module: entry.module,
        entity: entry.entity,
        previousValue: entry.previousValue,
        updatedValue: entry.updatedValue,
      },
    });
  } catch (err) {
    console.error('[AUDIT_LOG_ERROR]', err instanceof Error ? err.message : 'Failed to write audit log');
  }
}
