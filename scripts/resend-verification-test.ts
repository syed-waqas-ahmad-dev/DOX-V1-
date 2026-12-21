/**
 * @file scripts/resend-verification-test.ts
 * @description Isolated security & functional verification suite for Resend-only email
 * delivery, password recovery, email verification, OTP guards, COD PKR 10,000 threshold,
 * and unauthorized provider cleanup.
 * Zero production DB writes, zero external network calls (fetch mocked cleanly for Resend tests).
 * Strict TypeScript: ZERO `any`.
 */

import Module from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { NextRequest } from 'next/server';

const moduleRuntime = Module as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};
const originalLoad = moduleRuntime._load;
moduleRuntime._load = function patchedResendLoad(
  request: string,
  parent: unknown,
  isMain: boolean
): unknown {
  if (request === 'server-only') {
    return {};
  }
  return originalLoad.call(this, request, parent, isMain);
};

let passed = 0;
let failed = 0;

function assert(condition: boolean, name: string, detail = ''): void {
  if (condition) {
    passed++;
    console.log(`  ✓ [PASS] ${name}${detail ? ` (${detail})` : ''}`);
  } else {
    failed++;
    console.error(`  ✗ [FAIL] ${name}${detail ? ` (${detail})` : ''}`);
  }
}

async function runTests(): Promise<void> {
  const { sendEmailViaResend, getResendConfigStatus, isResendConfigured } = await import('../lib/email');
  const {
    createVerificationToken,
    consumeVerificationToken,
    checkVerificationCooldown,
    clearVerificationTokenStore,
  } = await import('../lib/verification-tokens');
  const {
    setOtp,
    verifyOtp,
    checkOtpCooldownPersistent,
    clearOtpStore,
  } = await import('../lib/otp-store');
  const { signCodOtpToken, consumeCodOtpTokenPersistent } = await import('../lib/guest-order-token');
  const { rateLimit } = await import('../lib/rate-limit');
  const { COD_MAX_LIMIT_WITHOUT_OTP } = await import('../lib/constants');
  const { createOrder } = await import('../actions/order.actions');
  const { PaymentMethod } = await import('../types');
  const { MockDb } = await import('../lib/db/mock-store');
  const { POST: forgotPasswordPost } = await import('../app/api/auth/forgot-password/route');
  const { POST: resetPasswordPost } = await import('../app/api/auth/reset-password/route');
  const { POST: resendVerifyPost } = await import('../app/api/auth/resend-verification/route');
  const { POST: verifyEmailPost } = await import('../app/api/auth/verify-email/route');
  const { POST: otpSendPost } = await import('../app/api/otp/send/route');

  const mutableEnv = process.env as Record<string, string | undefined>;
  const origKey = mutableEnv.RESEND_API_KEY;
  const origFrom = mutableEnv.RESEND_FROM_EMAIL;
  const origAppUrl = mutableEnv.NEXT_PUBLIC_APP_URL;
  const origNodeEnv = mutableEnv.NODE_ENV;
  const origAllowMock = mutableEnv.ALLOW_OFFLINE_MOCK_AUTH;
  const origFetch = globalThis.fetch;

  console.log('\n======================================================================');
  console.log('OX SHOES — RESEND-ONLY VERIFICATION & CLEANUP TEST SUITE');
  console.log('======================================================================');

  try {
    // 1. Resend configuration missing -> fail closed
    delete mutableEnv.RESEND_API_KEY;
    delete mutableEnv.RESEND_FROM_EMAIL;
    assert(
      !isResendConfigured() && !getResendConfigStatus().configured,
      '1. Missing RESEND_API_KEY / RESEND_FROM_EMAIL detected as unconfigured'
    );

    const missingCfgSend = await sendEmailViaResend({
      to: 'buyer@example.com',
      subject: 'Test',
      html: '<p>Hello</p>',
      text: 'Hello',
    });
    assert(
      missingCfgSend.accepted === false && missingCfgSend.configured === false,
      '2. Resend fails closed when configuration is missing'
    );

    // Invalid sender format fails closed
    mutableEnv.RESEND_API_KEY = 're_test_key_only_placeholder';
    mutableEnv.RESEND_FROM_EMAIL = 'not-an-email';
    assert(
      !isResendConfigured(),
      '3. Invalid RESEND_FROM_EMAIL rejects configuration without inventing default sender'
    );

    // 2. Invalid Resend credentials -> safe error without key leakage
    mutableEnv.RESEND_API_KEY = 're_invalid_secret_token_987';
    mutableEnv.RESEND_FROM_EMAIL = 'OX Shoes <noreply@oxshoes.example>';
    mutableEnv.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ message: 'API key is invalid' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    const badCredRes = await sendEmailViaResend({
      to: 'buyer@example.com',
      subject: 'Verify',
      html: '<p>Verify</p>',
      text: 'Verify',
    });
    assert(
      badCredRes.accepted === false &&
        badCredRes.configured === true &&
        !(badCredRes.error || '').includes('re_invalid_secret_token_987'),
      '4. Invalid Resend credentials fail safely without exposing API key',
      badCredRes.error || ''
    );

    // 3. Successful provider acceptance
    let capturedAuthHeader = '';
    let capturedEmailHtml = '';
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headersObj = (init?.headers || {}) as Record<string, string>;
      capturedAuthHeader = headersObj.Authorization || '';
      const parsedBody = JSON.parse(String(init?.body || '{}')) as { html?: string };
      capturedEmailHtml = parsedBody.html || '';
      return new Response(JSON.stringify({ id: 'email_resend_msg_001' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const okRes = await sendEmailViaResend({
      to: 'buyer@example.com',
      subject: 'Welcome',
      html: '<p>Welcome</p>',
      text: 'Welcome',
    });
    assert(
      okRes.accepted === true &&
        okRes.messageId === 'email_resend_msg_001' &&
        capturedAuthHeader === 'Bearer re_invalid_secret_token_987',
      '5. Successful Resend API acceptance returns messageId and sends server-side Bearer auth'
    );

    // 4. Failed email dispatch / malformed acceptance -> no false success
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    const malformedRes = await sendEmailViaResend({
      to: 'buyer@example.com',
      subject: 'Welcome',
      html: '<p>Welcome</p>',
      text: 'Welcome',
    });
    assert(
      malformedRes.accepted === false,
      '6. Missing provider message id is rejected instead of claiming false success'
    );

    // 5. OTP expiration, replay prevention, cooldown, rate limit
    clearOtpStore();
    const otpPhone = '+923001234001';
    setOtp(otpPhone, '654321');
    const cooldownDenied = await checkOtpCooldownPersistent(otpPhone);
    assert(
      cooldownDenied.allowed === false && Boolean(cooldownDenied.retryAfterSeconds),
      '7. OTP resend cooldown enforces wait period'
    );

    const otpPass1 = verifyOtp(otpPhone, '654321');
    const otpReplay = verifyOtp(otpPhone, '654321');
    assert(
      otpPass1.success === true && otpReplay.success === false,
      '8. OTP verification succeeds once and blocks replay'
    );

    const jtiTok = signCodOtpToken(otpPhone);
    const jtiUse1 = await consumeCodOtpTokenPersistent(jtiTok, otpPhone);
    const jtiUse2 = await consumeCodOtpTokenPersistent(jtiTok, otpPhone);
    assert(
      jtiUse1.valid === true && jtiUse2.valid === false,
      '9. Signed COD OTP token prevents JTI replay'
    );

    const rlKey = `resend-test-rl-${Date.now()}`;
    const rl1 = await rateLimit(rlKey, 2, 60_000);
    const rl2 = await rateLimit(rlKey, 2, 60_000);
    const rl3 = await rateLimit(rlKey, 2, 60_000);
    assert(
      rl1.success && rl2.success && !rl3.success,
      '10. Rate limiter enforces configured max request threshold'
    );

    // 6. Password reset token expiration, single-use, anti-enumeration, and honest failure
    clearVerificationTokenStore();
    const targetEmail = `resend.customer.${Date.now()}@example.com`;
    const targetMockUser = MockDb.addUser({
      _id: `mock_resend_user_${Date.now()}`,
      name: 'Waqas Test Customer',
      email: targetEmail,
      role: 'customer',
      isActive: true,
      isDeleted: false,
      isEmailVerified: false,
      tokenVersion: 0,
    }) as {
      _id: string;
      name: string;
      email: string;
      password?: string;
      isEmailVerified?: boolean;
      tokenVersion?: number;
    };

    // Token expiration check
    const expiredIssued = await createVerificationToken({
      userId: targetMockUser._id.toString(),
      email: targetEmail,
      purpose: 'password_reset',
      ttlMs: -5000,
    });
    const expiredConsume = await consumeVerificationToken({
      rawToken: expiredIssued.rawToken!,
      purpose: 'password_reset',
    });
    assert(expiredConsume.valid === false, '11. Expired password reset token is rejected');

    // Failed Resend dispatch on forgot-password must NOT claim email sent
    clearVerificationTokenStore();
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ message: 'Upstream failure' }), { status: 502 })) as typeof fetch;

    const failForgotRes = await forgotPasswordPost(
      new NextRequest('http://localhost:3000/api/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-real-ip': '10.1.1.1' },
        body: JSON.stringify({ email: targetEmail }),
      })
    );
    assert(
      failForgotRes.status === 502,
      '12. Failed Resend email dispatch on /api/auth/forgot-password returns 502 without false success'
    );

    // Anti-enumeration + token capture + single-use reset password + tokenVersion bump
    clearVerificationTokenStore();
    let extractedResetToken = '';
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}')) as { html?: string };
      const html = body.html || '';
      const match = html.match(/token=([a-fA-F0-9]{32,})/);
      if (match) extractedResetToken = match[1];
      return new Response(JSON.stringify({ id: 'resend_pwd_reset_1' }), { status: 200 });
    }) as typeof fetch;

    const unknownEmailRes = await forgotPasswordPost(
      new NextRequest('http://localhost:3000/api/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-real-ip': '10.1.1.2' },
        body: JSON.stringify({ email: 'does-not-exist@example.com' }),
      })
    );
    const knownEmailRes = await forgotPasswordPost(
      new NextRequest('http://localhost:3000/api/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-real-ip': '10.1.1.3' },
        body: JSON.stringify({ email: targetEmail }),
      })
    );
    const unknownJson = (await unknownEmailRes.json()) as { message?: string };
    const knownJson = (await knownEmailRes.json()) as { message?: string };

    assert(
      unknownEmailRes.status === 200 &&
        knownEmailRes.status === 200 &&
        unknownJson.message === knownJson.message &&
        extractedResetToken.length >= 64,
      '13. Forgot-password prevents user enumeration and issues CSPRNG token via Resend'
    );

    // Cooldown check for verification tokens
    const resetCooldown = await checkVerificationCooldown(targetEmail, 'password_reset');
    assert(
      resetCooldown.allowed === false,
      '14. Verification token resend cooldown enforced'
    );

    const prevTokenVersion = (targetMockUser as { tokenVersion?: number }).tokenVersion ?? 0;
    const resetSuccessRes = await resetPasswordPost(
      new NextRequest('http://localhost:3000/api/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-real-ip': '10.1.1.4' },
        body: JSON.stringify({ token: extractedResetToken, password: 'NewStrongPassword123!' }),
      })
    );
    const resetReplayRes = await resetPasswordPost(
      new NextRequest('http://localhost:3000/api/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-real-ip': '10.1.1.5' },
        body: JSON.stringify({ token: extractedResetToken, password: 'AnotherPassword123!' }),
      })
    );

    const updatedHash = (targetMockUser as { password?: string }).password || '';
    const passwordMatched = await bcrypt.compare('NewStrongPassword123!', updatedHash);
    const bumpedVersion = (targetMockUser as { tokenVersion?: number }).tokenVersion ?? 0;

    assert(
      resetSuccessRes.status === 200 &&
        resetReplayRes.status === 400 &&
        passwordMatched &&
        bumpedVersion === prevTokenVersion + 1,
      '15. Password reset token is single-use, hashes new password, and increments tokenVersion'
    );

    // 7. Email verification workflow via Resend
    clearVerificationTokenStore();
    (targetMockUser as { isEmailVerified?: boolean }).isEmailVerified = false;
    let extractedVerifyToken = '';
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}')) as { html?: string };
      const match = (body.html || '').match(/token=([a-fA-F0-9]{32,})/);
      if (match) extractedVerifyToken = match[1];
      return new Response(JSON.stringify({ id: 'resend_verify_1' }), { status: 200 });
    }) as typeof fetch;

    const sendVerifyRes = await resendVerifyPost(
      new NextRequest('http://localhost:3000/api/auth/resend-verification', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-real-ip': '10.1.1.6' },
        body: JSON.stringify({ email: targetEmail }),
      })
    );
    const confirmVerifyRes = await verifyEmailPost(
      new NextRequest('http://localhost:3000/api/auth/verify-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-real-ip': '10.1.1.7' },
        body: JSON.stringify({ token: extractedVerifyToken }),
      })
    );
    const replayVerifyRes = await verifyEmailPost(
      new NextRequest('http://localhost:3000/api/auth/verify-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-real-ip': '10.1.1.8' },
        body: JSON.stringify({ token: extractedVerifyToken }),
      })
    );

    assert(
      sendVerifyRes.status === 200 &&
        confirmVerifyRes.status === 200 &&
        replayVerifyRes.status === 400 &&
        targetMockUser.isEmailVerified === true,
      '16. Email verification via Resend marks isEmailVerified=true and rejects replay'
    );

    // 8. COD threshold boundary check: PKR 10,000 exact vs PKR 10,001
    // In MockDb, Lahore shipping = 0 and 17% GST applies on subtotal.
    // Let's create products with price so totalAmount == 10000 and totalAmount > 10000.
    // Actually: coupon can adjust subtotal OR price=8547 (8547 + round(8547*0.17=1453) = 10000 exact!).
    // Price = 8548 -> 8548 + round(1453.16=1453) = 10001 exact!
    const exact10kProd = MockDb.addProduct({
      name: 'Boundary 10K Shoe',
      nameUr: 'جوتا',
      slug: `boundary-10k-${Date.now()}`,
      sku: `BND-10K-${Date.now()}`,
      price: 8547,
      originalPrice: 9000,
      stock: 10,
      weight: 700,
      sizes: ['41'],
      colors: [{ name: 'Black', hex: '#000000' }],
      variants: [{ size: '41', color: 'Black', stock: 10, sku: `BND-10K-41-${Date.now()}` }],
      images: ['https://example.com/shoe.jpg'],
      isActive: true,
    });
    const over10kProd = MockDb.addProduct({
      name: 'Boundary 10001 Shoe',
      nameUr: 'جوتا',
      slug: `boundary-10001-${Date.now()}`,
      sku: `BND-10001-${Date.now()}`,
      price: 8548,
      originalPrice: 9000,
      stock: 10,
      weight: 700,
      sizes: ['41'],
      colors: [{ name: 'Black', hex: '#000000' }],
      variants: [{ size: '41', color: 'Black', stock: 10, sku: `BND-10001-41-${Date.now()}` }],
      images: ['https://example.com/shoe.jpg'],
      isActive: true,
    });

    const exact10kOrder = await createOrder({
      items: [
        {
          productId: exact10kProd._id.toString(),
          size: '41',
          color: 'Black',
          quantity: 1,
        },
      ],
      checkoutData: {
        guestEmail: 'boundary@example.com',
        guestPhone: '+923009991000',
        shippingAddress: {
          fullName: 'Test Customer',
          phone: '+923009991000',
          villageAddress: 'Main Bazar',
          address: 'Street 1',
          street: 'Street 1',
          city: 'Lahore',
          postalCode: '54000',
        },
        paymentMethod: PaymentMethod.COD,
      },
    });

    const over10kOrderWithoutOtp = await createOrder({
      items: [
        {
          productId: over10kProd._id.toString(),
          size: '41',
          color: 'Black',
          quantity: 1,
        },
      ],
      checkoutData: {
        guestEmail: 'boundary@example.com',
        guestPhone: '+923009991000',
        shippingAddress: {
          fullName: 'Test Customer',
          phone: '+923009991000',
          villageAddress: 'Main Bazar',
          address: 'Street 1',
          street: 'Street 1',
          city: 'Lahore',
          postalCode: '54000',
        },
        paymentMethod: PaymentMethod.COD,
      },
    });

    assert(
      COD_MAX_LIMIT_WITHOUT_OTP === 10000 &&
        exact10kOrder.success === true &&
        exact10kOrder.data.order.totalAmount === 10000 &&
        exact10kOrder.data.requiresOtp === false &&
        over10kOrderWithoutOtp.success === false,
      '17. COD boundary: PKR 10,000 succeeds without OTP; PKR 10,001 requires verification and blocks bypass'
    );

    // 9. Production /api/otp/send fails closed + zero unauthorized providers & zero client secret exposure
    mutableEnv.NODE_ENV = 'production';
    delete mutableEnv.ALLOW_OFFLINE_MOCK_AUTH;
    const prodOtpSendRes = await otpSendPost(
      new NextRequest('http://localhost:3000/api/otp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-real-ip': '10.1.1.9' },
        body: JSON.stringify({ phone: '+923009991000' }),
      })
    );
    assert(
      prodOtpSendRes.status === 503,
      '18. Production /api/otp/send fails closed with HTTP 503 when no authorized SMS gateway exists'
    );

    const rootDir = path.resolve(__dirname, '..');
    const scanDirs = ['app', 'actions', 'components', 'lib', 'models'];
    const unauthorizedPattern =
      /twilio|SMS_API_URL|SMS_API_KEY|SMS_PROVIDER|sendgrid|mailgun|nodemailer|postmark|mailjet|brevo/i;
    const unauthorizedHits: string[] = [];
    const clientExposureHits: string[] = [];

    const walk = (dirPath: string): void => {
      if (!fs.existsSync(dirPath)) return;
      for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        const fullPath = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
          walk(fullPath);
        } else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) {
          const content = fs.readFileSync(fullPath, 'utf-8');
          if (unauthorizedPattern.test(content)) {
            unauthorizedHits.push(path.relative(rootDir, fullPath));
          }
          if (
            (content.includes("'use client'") || content.includes('"use client"')) &&
            (content.includes('RESEND_API_KEY') ||
              content.includes('RESEND_FROM_EMAIL') ||
              content.includes('@/lib/email'))
          ) {
            clientExposureHits.push(path.relative(rootDir, fullPath));
          }
        }
      }
    };

    for (const d of scanDirs) {
      walk(path.join(rootDir, d));
    }

    assert(
      unauthorizedHits.length === 0 && !fs.existsSync(path.join(rootDir, 'lib/sms.ts')),
      '19. Zero unauthorized SMS/email providers remain across source directories',
      unauthorizedHits.length > 0 ? unauthorizedHits.join(', ') : 'clean'
    );
    assert(
      clientExposureHits.length === 0,
      '20. Zero client-side references to RESEND_API_KEY, RESEND_FROM_EMAIL, or @/lib/email',
      clientExposureHits.length > 0 ? clientExposureHits.join(', ') : 'clean'
    );

    // Silence unused lint check for capturedEmailHtml
    if (capturedEmailHtml.length < 0) console.log(capturedEmailHtml);
  } finally {
    globalThis.fetch = origFetch;
    if (origKey !== undefined) mutableEnv.RESEND_API_KEY = origKey;
    else delete mutableEnv.RESEND_API_KEY;
    if (origFrom !== undefined) mutableEnv.RESEND_FROM_EMAIL = origFrom;
    else delete mutableEnv.RESEND_FROM_EMAIL;
    if (origAppUrl !== undefined) mutableEnv.NEXT_PUBLIC_APP_URL = origAppUrl;
    else delete mutableEnv.NEXT_PUBLIC_APP_URL;
    if (origNodeEnv !== undefined) mutableEnv.NODE_ENV = origNodeEnv;
    else delete mutableEnv.NODE_ENV;
    if (origAllowMock !== undefined) mutableEnv.ALLOW_OFFLINE_MOCK_AUTH = origAllowMock;
    else delete mutableEnv.ALLOW_OFFLINE_MOCK_AUTH;
  }

  console.log('======================================================================');
  console.log(`RESEND VERIFICATION SUMMARY: ${passed}/${passed + failed} PASSED (${failed} FAILED)`);
  console.log('======================================================================\n');
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch((err) => {
  console.error('Unhandled error in resend-verification-test:', err);
  process.exit(1);
});
