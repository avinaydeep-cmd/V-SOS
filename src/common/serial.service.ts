import { Prisma } from '@prisma/client';

export type SerialModule =
  | 'SOS'
  | 'BK'
  | 'GAR'
  | 'SHW'
  | 'RDR'
  | 'REF'
  | 'CMP'
  | 'INV'
  | 'MKT'
  | 'SPR'
  | 'ORD'
  | 'PLN'
  | 'ADM'
  | 'AUD'
  | 'ANN'
  | 'SUP'
  | 'MEC'
  | 'VEH'
  | 'TKT'
  | 'SET';

const SERIAL_PREFIX = 'BKS';
const DEFAULT_PAD_WIDTH = 4;

/**
 * Formats an organization serial number such as `BKS-GAR-0001`.
 * Expands naturally past 9999 (e.g. `BKS-RDR-10000`) to support 10,000+ records.
 */
export function formatSerial(module: SerialModule, sequence: number): string {
  const safeSeq = Math.max(1, Math.floor(Number.isFinite(sequence) ? sequence : 1));
  return `${SERIAL_PREFIX}-${module}-${String(safeSeq).padStart(DEFAULT_PAD_WIDTH, '0')}`;
}

/**
 * Extracts the trailing numeric sequence from a `BKS-<MODULE>-<N>` code.
 */
export function parseSerialSequence(code: string | null | undefined, module: SerialModule): number {
  if (!code) return 0;
  const pattern = new RegExp(`^${SERIAL_PREFIX}-${module}-(\\d+)$`, 'i');
  const match = code.trim().match(pattern);
  if (!match) return 0;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Computes the next serial code directly from an existing highest code in the table
 * (no extra sequence table required).
 */
export function nextSerialFromLatest(
  latestCode: string | null | undefined,
  fallbackCount: number,
  module: SerialModule
): string {
  const parsed = parseSerialSequence(latestCode, module);
  const nextSeq = Math.max(parsed, Math.max(0, fallbackCount)) + 1;
  return formatSerial(module, nextSeq);
}

/**
 * Executes a Prisma create/upsert using a generated serial code stored directly on
 * the target table. Retries on PostgreSQL unique violation (P2002) for concurrency
 * safety without needing an extra sequence table.
 */
export async function createWithSerial<T>(
  module: SerialModule,
  getLatest: () => Promise<{ code?: string | null; count?: number }>,
  createFn: (code: string) => Promise<T>,
  maxAttempts = 5
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const { code: latestCode, count = 0 } = await getLatest();
    const candidate = nextSerialFromLatest(latestCode, count, module);
    try {
      return await createFn(candidate);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        lastError = error;
        continue;
      }
      throw error;
    }
  }
  throw lastError ?? new Error(`Failed to allocate unique serial for ${module}.`);
}
