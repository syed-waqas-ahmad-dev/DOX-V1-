/**
 * @file lib/order-idempotency.ts
 * @description Pure canonical request-intent comparison for checkout idempotency replay protection.
 * Ensures a duplicate `idempotencyKey` only replays an existing order when both ownership AND
 * canonical checkout intent (items, quantities, variant, city, phone, coupon, payment method) match.
 * Strict TypeScript: ZERO `any`.
 */

import { PaymentMethod } from '@/types';

export interface IdempotencyOrderItemShape {
  productId?: { toString(): string } | string | null;
  sku?: string | null;
  size?: string | null;
  color?: string | null;
  quantity?: number | null;
}

export interface IdempotencyOrderShape {
  userId?: { toString(): string } | string | null;
  guestEmail?: string | null;
  guestPhone?: string | null;
  paymentMethod?: PaymentMethod | string | null;
  couponCode?: string | null;
  shippingAddress?: {
    phone?: string | null;
    city?: string | null;
  } | null;
  orderItems?: IdempotencyOrderItemShape[] | null;
}

export interface IdempotencyRequestIntent {
  paymentMethod: PaymentMethod | string;
  shippingPhone: string;
  shippingCity: string;
  couponCode?: string | null;
  items: Array<{
    productId: string;
    sku?: string | null;
    size?: string | null;
    color?: string | null;
    quantity: number;
  }>;
}

function normStr(val?: string | null): string {
  return (val ?? '').trim().toLowerCase();
}

function canonicalizeItems(items: IdempotencyOrderItemShape[]): string[] {
  return items
    .map((item) => {
      const productId = item.productId ? normStr(item.productId.toString()) : '';
      const sku = normStr(item.sku);
      const size = normStr(item.size);
      const color = normStr(item.color);
      const qty = Number.isInteger(item.quantity) ? Number(item.quantity) : 0;
      return `${productId}|${size}|${color}|${qty}|${sku}`;
    })
    .sort();
}

/**
 * Compares an existing order stored under `idempotencyKey` against the incoming checkout intent.
 * Returns `false` if the same idempotency key is reused with a different cart, city, phone,
 * coupon code, or payment method.
 */
export function matchesIdempotencyRequestIntent(
  existingOrder: IdempotencyOrderShape,
  request: IdempotencyRequestIntent
): boolean {
  if (normStr(existingOrder.paymentMethod) !== normStr(request.paymentMethod)) {
    return false;
  }

  if (normStr(existingOrder.shippingAddress?.phone) !== normStr(request.shippingPhone)) {
    return false;
  }

  if (normStr(existingOrder.shippingAddress?.city) !== normStr(request.shippingCity)) {
    return false;
  }

  if (normStr(existingOrder.couponCode) !== normStr(request.couponCode)) {
    return false;
  }

  const existingItems = Array.isArray(existingOrder.orderItems) ? existingOrder.orderItems : [];
  if (existingItems.length !== request.items.length || request.items.length === 0) {
    return false;
  }

  // Compare productId|size|color|quantity strictly; compare SKU only if the incoming item supplied one
  const normalizedExisting = existingItems
    .map((item) => ({
      productId: item.productId ? normStr(item.productId.toString()) : '',
      size: normStr(item.size),
      color: normStr(item.color),
      qty: Number.isInteger(item.quantity) ? Number(item.quantity) : 0,
      sku: normStr(item.sku),
    }))
    .sort((a, b) =>
      `${a.productId}|${a.size}|${a.color}|${a.qty}|${a.sku}`.localeCompare(
        `${b.productId}|${b.size}|${b.color}|${b.qty}|${b.sku}`
      )
    );

  const normalizedIncoming = request.items
    .map((item) => ({
      productId: normStr(item.productId),
      size: normStr(item.size),
      color: normStr(item.color),
      qty: Number.isInteger(item.quantity) ? Number(item.quantity) : 0,
      sku: normStr(item.sku),
    }))
    .sort((a, b) =>
      `${a.productId}|${a.size}|${a.color}|${a.qty}|${a.sku}`.localeCompare(
        `${b.productId}|${b.size}|${b.color}|${b.qty}|${b.sku}`
      )
    );

  // If no SKU mismatch check needed (incoming omitted SKU), compare core tuple ignoring SKU
  const incomingUsesSku = normalizedIncoming.some((i) => i.sku.length > 0);
  if (incomingUsesSku) {
    const a = canonicalizeItems(existingItems);
    const b = canonicalizeItems(request.items);
    return a.every((entry, idx) => entry === b[idx]);
  }

  for (let i = 0; i < normalizedExisting.length; i++) {
    const e = normalizedExisting[i];
    const inc = normalizedIncoming[i];
    if (
      e.productId !== inc.productId ||
      e.size !== inc.size ||
      e.color !== inc.color ||
      e.qty !== inc.qty
    ) {
      return false;
    }
  }

  return true;
}
