import { createHash, createHmac } from 'node:crypto';

export function hashLedgerRecord(
  prevHash: string | null,
  eventType: string,
  entityType: string,
  entityId: string,
  runId: string | null | undefined,
  payloadJson: string,
  createdAt: number,
  key?: Buffer
): string {
  const data = `${prevHash}:${eventType}:${entityType}:${entityId}:${runId || ''}:${payloadJson}:${createdAt}`;
  return (key ? createHmac('sha256', key) : createHash('sha256')).update(data).digest('hex');
}
