/**
 * @file lib/api-error.ts
 * @description Central API route error responder that logs full internal error details
 * server-side while returning only safe, sanitized messages to HTTP clients.
 * Non-'use server' module for API route handlers only.
 * Strict TypeScript: ZERO `any`.
 */

import { NextResponse } from 'next/server';
import { ZodError } from 'zod';
import { AppError } from '@/lib/error-handler';

export interface ApiErrorOptions {
  route: string;
  publicMessage?: string;
  status?: number;
  includeSuccess?: boolean;
}

export function apiErrorResponse(error: unknown, opts: ApiErrorOptions): NextResponse {
  const includeSuccess = opts.includeSuccess !== false;
  const fallbackStatus = opts.status ?? 500;

  if (error instanceof ZodError) {
    const fieldErrors: Record<string, string[]> = {};
    for (const issue of error.issues) {
      const path = issue.path.join('.') || 'general';
      if (!fieldErrors[path]) {
        fieldErrors[path] = [];
      }
      fieldErrors[path].push(issue.message);
    }
    const firstMessage =
      error.issues[0]?.message || 'Validation failed. Please correct the highlighted fields.';
    return NextResponse.json(
      includeSuccess
        ? { success: false, error: firstMessage, fieldErrors }
        : { error: firstMessage, fieldErrors },
      { status: opts.status ?? 400 }
    );
  }

  if (error instanceof AppError) {
    return NextResponse.json(
      includeSuccess
        ? {
            success: false,
            error: error.message,
            ...(error.fieldErrors ? { fieldErrors: error.fieldErrors } : {}),
          }
        : {
            error: error.message,
            ...(error.fieldErrors ? { fieldErrors: error.fieldErrors } : {}),
          },
      { status: opts.status ?? 400 }
    );
  }

  console.error(`[API Error][${opts.route}]`, error);

  const safeMessage =
    opts.publicMessage || 'An unexpected error occurred. Please try again.';

  return NextResponse.json(
    includeSuccess ? { success: false, error: safeMessage } : { error: safeMessage },
    { status: fallbackStatus }
  );
}
