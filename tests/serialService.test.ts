import { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import {
  createWithSerial,
  formatSerial,
  nextSerialFromLatest,
  parseSerialSequence,
} from '../src/common/serial.service';

describe('serial.service', () => {
  it('formats standard codes and expands cleanly past 9999 for 10,000+ records', () => {
    expect(formatSerial('GAR', 1)).toBe('BKS-GAR-0001');
    expect(formatSerial('RDR', 9999)).toBe('BKS-RDR-9999');
    expect(formatSerial('RDR', 10000)).toBe('BKS-RDR-10000');
  });

  it('parses and increments from the highest stored code in the table', () => {
    expect(parseSerialSequence('BKS-SUP-0042', 'SUP')).toBe(42);
    expect(parseSerialSequence('INVALID', 'SUP')).toBe(0);
    expect(nextSerialFromLatest('BKS-MEC-0012', 5, 'MEC')).toBe('BKS-MEC-0013');
    expect(nextSerialFromLatest(null, 10000, 'RDR')).toBe('BKS-RDR-10001');
  });

  it('retries safely on Prisma P2002 unique constraint collision without an extra table', async () => {
    const attempts: string[] = [];
    let call = 0;
    const result = await createWithSerial(
      'VEH',
      async () => ({ code: call === 0 ? 'BKS-VEH-0001' : 'BKS-VEH-0002', count: call + 1 }),
      async (code) => {
        attempts.push(code);
        call += 1;
        if (call === 1) {
          throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
            code: 'P2002',
            clientVersion: '6.19.3',
          });
        }
        return { id: 'veh-1', code };
      }
    );

    expect(attempts).toEqual(['BKS-VEH-0002', 'BKS-VEH-0003']);
    expect(result.code).toBe('BKS-VEH-0003');
  });
});
