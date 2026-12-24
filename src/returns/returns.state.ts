import { BadRequestException } from '@nestjs/common';
import { ReturnResolution, ReturnStatus } from '@prisma/client';

/**
 * ReturnRequest state machine.
 *
 *   REQUESTED → APPROVED → RECEIVED → INSPECTED → REFUNDED | REPLACED | CREDITED | REPAIRED → CLOSED
 *   REQUESTED → REJECTED → CLOSED
 */
export const RETURN_TRANSITIONS: Record<ReturnStatus, ReturnStatus[]> = {
  [ReturnStatus.REQUESTED]: [ReturnStatus.APPROVED, ReturnStatus.REJECTED],
  [ReturnStatus.APPROVED]: [ReturnStatus.RECEIVED, ReturnStatus.REJECTED],
  [ReturnStatus.REJECTED]: [ReturnStatus.CLOSED],
  [ReturnStatus.RECEIVED]: [ReturnStatus.INSPECTED],
  [ReturnStatus.INSPECTED]: [
    ReturnStatus.REFUNDED,
    ReturnStatus.REPLACED,
    ReturnStatus.CREDITED,
    ReturnStatus.REPAIRED,
  ],
  [ReturnStatus.REFUNDED]: [ReturnStatus.CLOSED],
  [ReturnStatus.REPLACED]: [ReturnStatus.CLOSED],
  [ReturnStatus.CREDITED]: [ReturnStatus.CLOSED],
  [ReturnStatus.REPAIRED]: [ReturnStatus.CLOSED],
  [ReturnStatus.CLOSED]: [],
};

export const RESOLUTION_TO_STATUS: Record<ReturnResolution, ReturnStatus> = {
  [ReturnResolution.REFUND]: ReturnStatus.REFUNDED,
  [ReturnResolution.REPLACEMENT]: ReturnStatus.REPLACED,
  [ReturnResolution.STORE_CREDIT]: ReturnStatus.CREDITED,
  [ReturnResolution.REPAIR]: ReturnStatus.REPAIRED,
};

export const RESOLUTION_REQUIRES_REFUND: ReturnResolution[] = [ReturnResolution.REFUND];

export function assertReturnTransition(from: ReturnStatus, to: ReturnStatus): void {
  const allowed = RETURN_TRANSITIONS[from] ?? [];
  if (!(allowed as ReturnStatus[]).includes(to)) {
    throw new BadRequestException(`Cannot change return status from ${from} to ${to}.`);
  }
}

export function isTerminalStatus(status: ReturnStatus): boolean {
  return ([ReturnStatus.CLOSED, ReturnStatus.REJECTED] as ReturnStatus[]).includes(status);
}

export function isResolvedStatus(status: ReturnStatus): boolean {
  return ([ReturnStatus.REFUNDED, ReturnStatus.REPLACED, ReturnStatus.CREDITED, ReturnStatus.REPAIRED] as ReturnStatus[]).includes(status);
}

/** Which statuses count against the returnable quantity of a sale item. */
export const ACTIVE_RETURN_STATUSES: ReturnStatus[] = [
  ReturnStatus.REQUESTED,
  ReturnStatus.APPROVED,
  ReturnStatus.RECEIVED,
  ReturnStatus.INSPECTED,
  ReturnStatus.REFUNDED,
  ReturnStatus.REPLACED,
  ReturnStatus.CREDITED,
  ReturnStatus.REPAIRED,
  ReturnStatus.CLOSED,
];
