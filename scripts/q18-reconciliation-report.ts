/**
 * @file scripts/q18-reconciliation-report.ts
 * @description Standalone READ-ONLY Q18 reconciliation report script.
 * Identifies historical Delivered COD orders and zero-total orders whose `paymentStatus !== 'Paid'`.
 * NEVER mutates, updates, deletes, or auto-backfills any documents (per owner decision Q18).
 *
 * Usage (explicit operator invocation against a target DB; never auto-run by app/build):
 *   MONGODB_URI="<uri>" npx tsx scripts/q18-reconciliation-report.ts
 *
 * Strict TypeScript: ZERO `any`.
 */

import { connectToDatabase, disconnectFromDatabase, isDatabaseConnected } from '../lib/db/connect';
import { Order } from '../models/Order';
import { OrderStatus, PaymentMethod, PaymentStatus } from '../types';

interface Q18OrderRow {
  _id: unknown;
  orderNumber?: string;
  paymentMethod?: string;
  paymentStatus?: string;
  status?: string;
  totalAmount?: number;
  deliveredAt?: Date | string | null;
  createdAt?: Date | string | null;
}

export interface Q18ReconciliationSummary {
  readOnly: true;
  generatedAt: string;
  deliveredCodUnpaidCount: number;
  deliveredCodUnpaidTotalPkr: number;
  deliveredZeroTotalUnpaidCount: number;
  sampleDeliveredCodUnpaid: Array<{
    orderNumber: string;
    totalAmount: number;
    paymentStatus: string;
    deliveredAt: string | null;
  }>;
  sampleDeliveredZeroTotalUnpaid: Array<{
    orderNumber: string;
    paymentMethod: string;
    paymentStatus: string;
    deliveredAt: string | null;
  }>;
}

export async function generateQ18ReconciliationReport(): Promise<Q18ReconciliationSummary> {
  const deliveredCodFilter = {
    status: OrderStatus.DELIVERED,
    paymentMethod: PaymentMethod.COD,
    paymentStatus: { $ne: PaymentStatus.PAID },
    totalAmount: { $gt: 0 },
  };

  const deliveredZeroTotalFilter = {
    status: OrderStatus.DELIVERED,
    paymentStatus: { $ne: PaymentStatus.PAID },
    totalAmount: 0,
  };

  const [deliveredCodUnpaidCount, codSumAgg, deliveredZeroTotalUnpaidCount, codSamples, zeroSamples] =
    await Promise.all([
      Order.countDocuments(deliveredCodFilter),
      Order.aggregate<{ _id: null; total: number }>([
        { $match: deliveredCodFilter },
        { $group: { _id: null, total: { $sum: '$totalAmount' } } },
      ]),
      Order.countDocuments(deliveredZeroTotalFilter),
      Order.find(deliveredCodFilter)
        .select('orderNumber totalAmount paymentStatus deliveredAt createdAt')
        .sort({ deliveredAt: -1, createdAt: -1 })
        .limit(50)
        .lean<Q18OrderRow[]>(),
      Order.find(deliveredZeroTotalFilter)
        .select('orderNumber paymentMethod paymentStatus deliveredAt createdAt')
        .sort({ deliveredAt: -1, createdAt: -1 })
        .limit(50)
        .lean<Q18OrderRow[]>(),
    ]);

  return {
    readOnly: true,
    generatedAt: new Date().toISOString(),
    deliveredCodUnpaidCount,
    deliveredCodUnpaidTotalPkr: codSumAgg[0]?.total ?? 0,
    deliveredZeroTotalUnpaidCount,
    sampleDeliveredCodUnpaid: codSamples.map((row) => ({
      orderNumber: String(row.orderNumber || row._id),
      totalAmount: Number(row.totalAmount ?? 0),
      paymentStatus: String(row.paymentStatus || 'UNKNOWN'),
      deliveredAt: row.deliveredAt ? new Date(row.deliveredAt).toISOString() : null,
    })),
    sampleDeliveredZeroTotalUnpaid: zeroSamples.map((row) => ({
      orderNumber: String(row.orderNumber || row._id),
      paymentMethod: String(row.paymentMethod || 'UNKNOWN'),
      paymentStatus: String(row.paymentStatus || 'UNKNOWN'),
      deliveredAt: row.deliveredAt ? new Date(row.deliveredAt).toISOString() : null,
    })),
  };
}

async function main() {
  if (!process.env.MONGODB_URI) {
    console.error('Missing MONGODB_URI. Refusing to run Q18 read-only report without explicit URI.');
    process.exitCode = 1;
    return;
  }

  try {
    await connectToDatabase({ autoIndex: false });
    if (!isDatabaseConnected()) {
      throw new Error('Database connection unavailable. Cannot generate Q18 report.');
    }

    const report = await generateQ18ReconciliationReport();
    console.log(JSON.stringify(report, null, 2));
    console.log(
      '\nNOTE (Q18): Read-only report complete. No orders were updated or auto-backfilled.'
    );
  } catch (err: unknown) {
    console.error('Q18 report failed:', err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  } finally {
    await disconnectFromDatabase().catch(() => null);
  }
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1]?.includes('q18-reconciliation-report');

if (isDirectExecution) {
  main().catch((err) => {
    console.error('Unhandled error:', err);
    process.exit(1);
  });
}
