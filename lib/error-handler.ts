/**
 * @file lib/error-handler.ts
 * @description Central error converter turning exceptions into safe ActionResult payloads.
 * Strict TypeScript: ZERO `any`.
 */

import { ZodError } from 'zod';
import { errorResponse, type ActionResult } from './response';

export class AppError extends Error {
  public readonly fieldErrors?: Record<string, string[]>;

  constructor(message: string, fieldErrors?: Record<string, string[]>) {
    super(message);
    this.name = 'AppError';
    this.fieldErrors = fieldErrors;
  }
}

interface DuplicateKeyErrorLike {
  code?: number;
  message?: string;
  keyPattern?: Record<string, unknown>;
}

function getDuplicateKeyMessage(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const candidate = error as DuplicateKeyErrorLike;
  const msg = typeof candidate.message === 'string' ? candidate.message : '';
  const isDup = candidate.code === 11000 || msg.includes('E11000');
  if (!isDup) return null;

  const keyPattern = candidate.keyPattern ?? {};
  if (
    ('partnerId' in keyPattern && 'bucket' in keyPattern) ||
    msg.includes('partner_bucket_opening_unique')
  ) {
    return 'An opening balance entry already exists for this rider and bucket.';
  }
  if ('reversesEntryId' in keyPattern || msg.includes('reverses_entry_unique') || msg.includes('reversesEntryId')) {
    return 'This ledger entry has already been reversed.';
  }
  if ('idempotencyKey' in keyPattern || msg.includes('partner_idempotency_unique') || msg.includes('idempotencyKey')) {
    return 'Duplicate request detected: this idempotency key has already been processed.';
  }
  if (
    msg.includes('assignment_delivery_commission_unique') ||
    msg.includes('assignment_cod_collected_unique')
  ) {
    return 'Delivery ledger entries have already been recorded for this assignment.';
  }
  return 'Duplicate record conflict. Operation was safely rejected.';
}

export function handleActionError<T = never>(error: unknown): ActionResult<T> {
  if (error instanceof ZodError) {
    const fieldErrors: Record<string, string[]> = {};
    for (const issue of error.issues) {
      const path = issue.path.join('.') || 'general';
      if (!fieldErrors[path]) {
        fieldErrors[path] = [];
      }
      fieldErrors[path].push(issue.message);
    }
    return errorResponse<T>('Validation failed. Please correct the highlighted fields.', fieldErrors);
  }

  if (error instanceof AppError) {
    return errorResponse<T>(error.message, error.fieldErrors);
  }

  if (error instanceof Error && error.name === 'TransactionUnavailableError') {
    return errorResponse<T>(
      'Transaction service unavailable. Financial operation was not applied; please retry when the database replica set is available.'
    );
  }

  const isCommitUncertain = (() => {
    if (!error || typeof error !== 'object') return false;
    if (error instanceof Error && error.name === 'TransactionCommitUncertainError') return true;
    const candidate = error as { errorLabels?: unknown; hasErrorLabel?: (label: string) => boolean };
    if (typeof candidate.hasErrorLabel === 'function') {
      try {
        if (candidate.hasErrorLabel('UnknownTransactionCommitResult')) return true;
      } catch {
        // Ignore custom error label getter failures
      }
    }
    return (
      Array.isArray(candidate.errorLabels) &&
      candidate.errorLabels.includes('UnknownTransactionCommitResult')
    );
  })();

  if (isCommitUncertain) {
    return errorResponse<T>(
      'Your request outcome could not be confirmed because final database confirmation was interrupted. Your changes may have been applied—please verify the status before submitting a new request with a different idempotency key.'
    );
  }

  if (error instanceof Error && error.name === 'TransactionRetryExhaustedError') {
    return errorResponse<T>(
      'High concurrent activity prevented completing this request. No changes were applied; please try again.'
    );
  }

  const dupMessage = getDuplicateKeyMessage(error);
  if (dupMessage) {
    return errorResponse<T>(dupMessage);
  }

  console.error('[ActionError] Unhandled internal error:', error);
  return errorResponse<T>('An unexpected error occurred. Please try again.');
}
