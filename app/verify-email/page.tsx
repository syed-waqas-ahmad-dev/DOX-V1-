'use client';

/**
 * @file app/verify-email/page.tsx
 * @description Single-use email verification confirmation page using explicit POST
 * so email security link-scanners do not prematurely consume tokens.
 * Strict TypeScript: ZERO `any`.
 */

import { Suspense, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Header } from '@/components/layout/Header';
import { AnnouncementBar } from '@/components/layout/AnnouncementBar';
import { Footer } from '@/components/layout/Footer';
import { Logo } from '@/components/layout/Logo';
import { Mail, CheckCircle2, AlertCircle } from 'lucide-react';

function VerifyEmailContent() {
  const searchParams = useSearchParams();
  const token = searchParams?.get('token')?.trim() || '';

  const [loading, setLoading] = useState(false);
  const [verified, setVerified] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleConfirm = async () => {
    if (!token || loading) {
      if (!token) setErrorMsg('Invalid or missing email verification token.');
      return;
    }

    setLoading(true);
    setErrorMsg(null);

    try {
      const response = await fetch('/api/auth/verify-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });

      const data = (await response.json().catch(() => ({}))) as {
        success?: boolean;
        verified?: boolean;
        error?: string;
      };

      if (!response.ok || !data.verified) {
        setErrorMsg(data.error || 'Invalid or expired verification link.');
        return;
      }

      setVerified(true);
    } catch {
      setErrorMsg('Network error while verifying email. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <main className="max-w-md mx-auto my-auto p-6 sm:p-8 w-full space-y-6">
      <div className="text-center space-y-3">
        <Logo size="lg" />
        <h1 className="text-2xl font-black uppercase tracking-tight text-neutral-950">
          Verify Email
        </h1>
        <p className="text-xs text-neutral-500">
          Confirm ownership of your registered Bajaur OX Shoes email address
        </p>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="p-3.5 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700 flex items-center gap-2"
        >
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {verified ? (
        <div className="bg-white p-6 sm:p-8 rounded-3xl border border-emerald-200 shadow-sm text-center space-y-4">
          <div className="h-14 w-14 bg-emerald-100 text-emerald-600 rounded-full flex items-center justify-center mx-auto">
            <CheckCircle2 className="h-8 w-8" />
          </div>
          <h3 className="font-bold text-base text-neutral-950">Email Verified</h3>
          <p className="text-xs text-neutral-600 leading-relaxed">
            Your email address has been verified successfully.
          </p>
          <Link
            href="/login"
            className="inline-block px-6 py-2.5 rounded-full bg-neutral-950 text-white text-xs font-bold uppercase tracking-wider"
          >
            Continue to Sign In
          </Link>
        </div>
      ) : (
        <div className="bg-white p-6 sm:p-8 rounded-3xl border border-neutral-200 shadow-sm text-center space-y-4">
          <div className="h-12 w-12 bg-neutral-100 text-neutral-800 rounded-full flex items-center justify-center mx-auto">
            <Mail className="h-6 w-6" />
          </div>
          <p className="text-xs text-neutral-600 leading-relaxed">
            Click the button below to confirm your email verification token.
          </p>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={loading || !token}
            className="w-full py-3.5 rounded-full bg-neutral-950 hover:bg-neutral-800 text-white text-xs font-black uppercase tracking-wider transition-colors shadow-md disabled:opacity-60 disabled:cursor-not-allowed"
          >
            {loading ? 'Verifying...' : 'Confirm Email Verification'}
          </button>
        </div>
      )}
    </main>
  );
}

export default function VerifyEmailPage() {
  return (
    <div className="min-h-screen bg-neutral-50 text-neutral-900 flex flex-col justify-between selection:bg-neutral-950 selection:text-white">
      <AnnouncementBar />
      <Header onOpenSearch={() => {}} />
      <Suspense fallback={<div className="text-center py-20 text-xs text-neutral-400">Loading...</div>}>
        <VerifyEmailContent />
      </Suspense>
      <Footer />
    </div>
  );
}
