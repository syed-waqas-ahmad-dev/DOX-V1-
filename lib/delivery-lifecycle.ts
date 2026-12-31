/**
 * @file lib/delivery-lifecycle.ts
 * @description Pure domain helpers for delivery assignment lifecycle transitions,
 * Q16c snapshot restore semantics, and Q5/Q13 COD collection evaluation.
 * Strict TypeScript: ZERO `any`.
 */

import {
  CodCollectionStatus,
  DeliveryAssignmentStatus,
  OrderStatus,
  PaymentStatus,
} from '@/types';

export interface OrderRestoreSnapshotSource {
  trackingNumber?: string | null;
}

export interface AssignmentSnapshotSource {
  previousOrderStatus?: OrderStatus | string | null;
  previousCourier?: string | null;
}

export interface OrderRestoreUpdateSpec {
  $set: {
    status: OrderStatus;
    courier: string;
    riderId: null;
    riderStatus: 'pending' | 'failed';
    lastUpdatedBy?: string;
  };
  $inc: { version: number };
  $unset?: { trackingNumber: '' };
}

const RIDER_TRACKING_PREFIX_REGEX = /^OX-RIDER-/;

const VALID_ORDER_STATUSES = new Set<string>(Object.values(OrderStatus));

export const TERMINAL_ORDER_STATUSES: ReadonlySet<OrderStatus> = new Set<OrderStatus>([
  OrderStatus.DELIVERED,
  OrderStatus.CANCELLED,
  OrderStatus.RETURNED,
]);

const NON_ASSIGNABLE_ORDER_STATUSES: ReadonlySet<string> = TERMINAL_ORDER_STATUSES;

const ACTIVE_DROPDOWN_ORDER_STATUSES: readonly OrderStatus[] = [
  OrderStatus.CONFIRMED,
  OrderStatus.PROCESSING,
  OrderStatus.SHIPPED,
  OrderStatus.CANCELLED,
];

/**
 * Returns true if the order status is terminal (DELIVERED, CANCELLED, RETURNED).
 */
export function isTerminalOrderStatus(
  status: OrderStatus | string | undefined | null
): boolean {
  if (typeof status !== 'string') return false;
  return TERMINAL_ORDER_STATUSES.has(status.trim() as OrderStatus);
}

/**
 * Validates whether an order status transition is allowed under terminal-state rules:
 * - Terminal statuses (DELIVERED, CANCELLED, RETURNED) must not transition to another status.
 * - Same-status updates on CANCELLED/RETURNED remain allowed for idempotent retries and
 *   metadata/payment updates (direct status=DELIVERED is rejected separately by updateOrderStatus).
 * - Active-to-active and active-to-CANCELLED/RETURNED transitions remain unchanged.
 */
export function canTransitionOrderStatus(
  currentStatus: OrderStatus | string | undefined | null,
  targetStatus: OrderStatus | string | undefined | null
): boolean {
  const current = typeof currentStatus === 'string' ? currentStatus.trim() : '';
  const target = typeof targetStatus === 'string' ? targetStatus.trim() : '';
  if (!VALID_ORDER_STATUSES.has(current) || !VALID_ORDER_STATUSES.has(target)) {
    return false;
  }
  if (TERMINAL_ORDER_STATUSES.has(current as OrderStatus) && target !== current) {
    return false;
  }
  return true;
}

/**
 * Returns the order status options that may be rendered in admin status dropdowns.
 * - Terminal orders show only their current status (no invalid transitions offered).
 * - Active orders show the standard admin options (never DELIVERED, which requires delivery completion)
 *   and always include the order's current status so the select value stays accurate.
 */
export function getSelectableOrderStatuses(
  currentStatus: OrderStatus | string | undefined | null
): OrderStatus[] {
  const trimmed = typeof currentStatus === 'string' ? currentStatus.trim() : '';
  if (VALID_ORDER_STATUSES.has(trimmed)) {
    const typed = trimmed as OrderStatus;
    if (TERMINAL_ORDER_STATUSES.has(typed)) {
      return [typed];
    }
    if (ACTIVE_DROPDOWN_ORDER_STATUSES.includes(typed)) {
      return [...ACTIVE_DROPDOWN_ORDER_STATUSES];
    }
    return [typed, ...ACTIVE_DROPDOWN_ORDER_STATUSES];
  }
  return [...ACTIVE_DROPDOWN_ORDER_STATUSES];
}

/**
 * Q16c snapshot restore builder:
 * - Restores non-terminal `previousOrderStatus` or falls back to `OrderStatus.PROCESSING`.
 * - Restores `previousCourier` or falls back to `'TCS'`.
 * - Unsets `trackingNumber` ONLY if it matches `/^OX-RIDER-/`; preserves external courier tracking numbers.
 */
export function buildOrderSnapshotRestoreUpdate(
  order: OrderRestoreSnapshotSource,
  assignment: AssignmentSnapshotSource,
  options?: { actorId?: string; riderStatus?: 'pending' | 'failed' }
): OrderRestoreUpdateSpec {
  const rawPrevStatus =
    typeof assignment.previousOrderStatus === 'string'
      ? assignment.previousOrderStatus.trim()
      : '';
  const restoredStatus =
    VALID_ORDER_STATUSES.has(rawPrevStatus) && !TERMINAL_ORDER_STATUSES.has(rawPrevStatus as OrderStatus)
      ? (rawPrevStatus as OrderStatus)
      : OrderStatus.PROCESSING;

  const rawPrevCourier =
    typeof assignment.previousCourier === 'string' ? assignment.previousCourier.trim() : '';
  const restoredCourier = rawPrevCourier || 'TCS';

  const shouldUnsetTracking =
    typeof order.trackingNumber === 'string' &&
    RIDER_TRACKING_PREFIX_REGEX.test(order.trackingNumber);

  const spec: OrderRestoreUpdateSpec = {
    $set: {
      status: restoredStatus,
      courier: restoredCourier,
      riderId: null,
      riderStatus: options?.riderStatus ?? 'pending',
      ...(options?.actorId ? { lastUpdatedBy: options.actorId } : {}),
    },
    $inc: { version: 1 },
    ...(shouldUnsetTracking ? { $unset: { trackingNumber: '' } } : {}),
  };

  return spec;
}

export function isAssignmentActive(assignment: { isActive?: boolean | null }): boolean {
  return assignment.isActive !== false;
}

export function canReassignAssignment(assignment: {
  isActive?: boolean | null;
  status: DeliveryAssignmentStatus | string;
}): boolean {
  return isAssignmentActive(assignment) && assignment.status === DeliveryAssignmentStatus.ASSIGNED;
}

export function canUnassignAssignment(assignment: {
  isActive?: boolean | null;
  status: DeliveryAssignmentStatus | string;
}): boolean {
  return isAssignmentActive(assignment) && assignment.status !== DeliveryAssignmentStatus.DELIVERED;
}

/**
 * Matches the existing fleet assignment rule (app/admin/fleet/actions.ts):
 * order city and delivery partner city must both be present and match
 * case-insensitively after trimming whitespace.
 */
export function isCityCompatible(
  orderCity: string | undefined | null,
  partnerCity: string | undefined | null
): boolean {
  const normalizedOrderCity =
    typeof orderCity === 'string' ? orderCity.trim().toLowerCase() : '';
  const normalizedPartnerCity =
    typeof partnerCity === 'string' ? partnerCity.trim().toLowerCase() : '';
  return Boolean(
    normalizedOrderCity &&
      normalizedPartnerCity &&
      normalizedOrderCity === normalizedPartnerCity
  );
}

/**
 * Rejects assigning or reassigning terminal order statuses
 * (DELIVERED, CANCELLED, RETURNED).
 */
export function canAssignOrderStatus(
  status: OrderStatus | string | undefined | null
): boolean {
  if (typeof status !== 'string') return false;
  const trimmed = status.trim();
  return VALID_ORDER_STATUSES.has(trimmed) && !NON_ASSIGNABLE_ORDER_STATUSES.has(trimmed);
}

export interface DeliveryCodEvaluation {
  effectiveCodAmount: number;
  didCollectCod: boolean;
  codCollectionStatus: CodCollectionStatus;
  shouldMarkOrderPaid: boolean;
}

/**
 * Q5 / Q12 / Q13 delivery completion COD evaluation:
 * - Prepaid (`paymentStatus === PAID`) or zero-total order:
 *   effectiveCodAmount = 0, didCollectCod = false, codCollectionStatus = 'not_applicable'.
 * - Order `paymentStatus` becomes `PAID` when COD is collected, order total is 0, or already `PAID`.
 * - Fails closed (throws) when an unpaid positive-total order has `assignment.codAmount === 0`,
 *   ensuring it is never finalized or marked `PAID`.
 * - Throws if `assignment.codAmount` or `orderTotalAmount` is negative or non-finite.
 */
export function evaluateDeliveryCompletionCod(params: {
  assignmentCodAmount: number | undefined | null;
  orderPaymentStatus: PaymentStatus | string;
  orderTotalAmount: number | undefined | null;
}): DeliveryCodEvaluation {
  const rawCod = params.assignmentCodAmount ?? 0;
  if (typeof rawCod !== 'number' || !Number.isFinite(rawCod) || rawCod < 0) {
    throw new Error('Invalid COD amount on delivery assignment.');
  }

  const orderTotal = params.orderTotalAmount ?? 0;
  if (typeof orderTotal !== 'number' || !Number.isFinite(orderTotal) || orderTotal < 0) {
    throw new Error('Invalid total amount on order.');
  }

  const isPrepaid = params.orderPaymentStatus === PaymentStatus.PAID;
  const isZeroTotal = orderTotal === 0;

  if (!isPrepaid && !isZeroTotal && rawCod === 0) {
    throw new Error(
      `COD amount mismatch: unpaid order with positive total (${orderTotal}) cannot complete delivery with zero COD amount.`
    );
  }

  const effectiveCodAmount = isPrepaid || isZeroTotal ? 0 : rawCod;
  const didCollectCod = effectiveCodAmount > 0;

  return {
    effectiveCodAmount,
    didCollectCod,
    codCollectionStatus: didCollectCod
      ? CodCollectionStatus.COLLECTED
      : CodCollectionStatus.NOT_APPLICABLE,
    shouldMarkOrderPaid: didCollectCod || isZeroTotal || isPrepaid,
  };
}

/**
 * Helper to determine if an order should appear in the unassigned dispatch queue.
 * Only active assignments in ASSIGNED/PICKED/OUT_FOR_DELIVERY block re-dispatch.
 */
export function isOrderBlockedFromDispatchQueue(
  assignments: Array<{ orderId: { toString(): string }; isActive?: boolean | null; status: string }>,
  orderId: string
): boolean {
  return assignments.some(
    (a) =>
      a.orderId.toString() === orderId &&
      isAssignmentActive(a) &&
      (a.status === DeliveryAssignmentStatus.ASSIGNED ||
        a.status === DeliveryAssignmentStatus.PICKED ||
        a.status === DeliveryAssignmentStatus.OUT_FOR_DELIVERY)
  );
}
