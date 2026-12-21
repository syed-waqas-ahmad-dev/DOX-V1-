/**
 * @file app/api/db/health/route.ts
 * @description API endpoint to check MongoDB Atlas connection status.
 * Public callers receive only minimal liveness status; full pool, host,
 * collection, and schema diagnostics require verified Super Admin authentication.
 * Strict TypeScript: ZERO `any`.
 */

import { NextResponse } from 'next/server';
import { verifySuperAdminAuth } from '@/lib/auth-guard';
import {
  getConnectionState,
  connectToDatabase,
  isDatabaseConfigured,
  sanitizeMongoLogMessage,
} from '@/lib/db/connect';
import mongoose from 'mongoose';

export async function GET() {
  let canConnect = false;
  let latencyMs = 0;
  let activeCollections: string[] = [];
  let connectionError: string | null = null;

  const superAdmin = await verifySuperAdminAuth().catch(() => ({
    authorized: false,
    userId: null,
    role: null,
  }));

  if (isDatabaseConfigured()) {
    const start = Date.now();
    try {
      const conn = await connectToDatabase();
      latencyMs = Date.now() - start;
      canConnect = Boolean(conn && mongoose.connection.readyState === 1);
      if (superAdmin.authorized && canConnect && mongoose.connection.db) {
        const collections = await mongoose.connection.db.listCollections().toArray();
        activeCollections = collections.map((c) => c.name);
      } else if (!canConnect) {
        connectionError = 'Database connection unavailable';
      }
    } catch (err: unknown) {
      connectionError =
        err instanceof Error ? sanitizeMongoLogMessage(err.message) : 'Database connection unavailable';
    }
  }

  const updatedState = getConnectionState();

  if (!superAdmin.authorized) {
    return NextResponse.json({
      status: canConnect ? 'connected' : updatedState.status,
      connectionError: canConnect ? null : 'Database connection unavailable',
      timestamp: new Date().toISOString(),
    });
  }

  return NextResponse.json({
    status: canConnect ? 'connected' : updatedState.status,
    readyState: updatedState.readyState,
    database: updatedState.database,
    host: updatedState.host,
    isConfigured: updatedState.isConfigured,
    latencyMs,
    activeCollections,
    registeredModels: Object.keys(mongoose.models),
    connectionError,
    timestamp: new Date().toISOString(),
  });
}
