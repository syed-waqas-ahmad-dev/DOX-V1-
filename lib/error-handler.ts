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

  console.error('[ActionError] Unhandled internal error:', error);
  return errorResponse<T>('An unexpected error occurred. Please try again.');
}
