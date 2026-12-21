import 'server-only';

/**
 * @file lib/email.ts
 * @description Centralized, server-only transactional email delivery service using Resend ONLY.
 * Strictly validates environment configuration, fails closed when credentials or verified sender
 * are absent, redacts all sensitive credentials from logs, and distinguishes provider API
 * acceptance from final inbox delivery.
 * Strict TypeScript: ZERO `any`.
 */

const RESEND_EMAILS_ENDPOINT = 'https://api.resend.com/emails';
const EMAIL_REQUEST_TIMEOUT_MS = 10_000;

export interface ResendConfigStatus {
  configured: boolean;
  fromEmail: string | null;
  reason?: string;
}

export interface SendEmailInput {
  to: string;
  subject: string;
  html: string;
  text: string;
}

export interface SendEmailResult {
  accepted: boolean;
  configured: boolean;
  provider: 'resend';
  messageId?: string;
  error?: string;
}

function isValidSenderAddress(rawFrom: string): boolean {
  const clean = rawFrom.trim();
  if (!clean || /[\r\n]/.test(clean)) return false;
  // Accepts "email@domain.com" or "Display Name <email@domain.com>"
  const bracketMatch = clean.match(/^[^<>]{1,100}<\s*([^<>\s@]+@[^<>\s@]+\.[^<>\s@]+)\s*>$/);
  if (bracketMatch) {
    return true;
  }
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(clean);
}

function isValidRecipientEmail(rawTo: string): boolean {
  const clean = rawTo.trim();
  if (!clean || /[\r\n]/.test(clean)) return false;
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(clean);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Validates server-side Resend environment configuration without inventing defaults.
 */
export function getResendConfigStatus(): ResendConfigStatus {
  const apiKey = process.env.RESEND_API_KEY?.trim() || '';
  const fromEmail = process.env.RESEND_FROM_EMAIL?.trim() || '';

  if (!apiKey || /[\r\n\s]/.test(apiKey)) {
    return {
      configured: false,
      fromEmail: null,
      reason: 'RESEND_API_KEY is not configured.',
    };
  }

  if (!fromEmail || !isValidSenderAddress(fromEmail)) {
    return {
      configured: false,
      fromEmail: null,
      reason: 'RESEND_FROM_EMAIL is missing or not a valid sender address.',
    };
  }

  return {
    configured: true,
    fromEmail,
  };
}

export function isResendConfigured(): boolean {
  return getResendConfigStatus().configured;
}

/**
 * Dispatches an email exclusively through the Resend REST API.
 * Never logs API keys, passwords, OTPs, or reset tokens.
 * Confirms HTTP 2xx AND a valid message `id` before reporting provider acceptance.
 */
export async function sendEmailViaResend(input: SendEmailInput): Promise<SendEmailResult> {
  const config = getResendConfigStatus();
  if (!config.configured || !config.fromEmail) {
    return {
      accepted: false,
      configured: false,
      provider: 'resend',
      error: 'Email delivery service is not configured. Please try again later.',
    };
  }

  const recipient = input.to.trim().toLowerCase();
  if (!isValidRecipientEmail(recipient)) {
    return {
      accepted: false,
      configured: true,
      provider: 'resend',
      error: 'Valid recipient email address is required.',
    };
  }

  const subject = input.subject.replace(/[\r\n]+/g, ' ').trim();
  if (!subject || !input.html.trim() || !input.text.trim()) {
    return {
      accepted: false,
      configured: true,
      provider: 'resend',
      error: 'Email subject and content are required.',
    };
  }

  const apiKey = process.env.RESEND_API_KEY!.trim();

  try {
    const response = await fetch(RESEND_EMAILS_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: config.fromEmail,
        to: [recipient],
        subject,
        html: input.html,
        text: input.text,
      }),
      signal: AbortSignal.timeout(EMAIL_REQUEST_TIMEOUT_MS),
    });

    const data = (await response.json().catch(() => ({}))) as {
      id?: unknown;
      message?: unknown;
      name?: unknown;
    };

    if (!response.ok) {
      // Map upstream errors safely without exposing credentials or internal provider details
      const status = response.status;
      let publicError = 'Email delivery provider could not accept the request. Please try again later.';
      if (status === 401 || status === 403) {
        publicError = 'Email delivery authentication failed on server.';
      } else if (status === 429) {
        publicError = 'Email delivery rate limit reached. Please wait a moment and try again.';
      }

      return {
        accepted: false,
        configured: true,
        provider: 'resend',
        error: publicError,
      };
    }

    const messageId = typeof data.id === 'string' && data.id.trim() ? data.id.trim() : '';
    if (!messageId) {
      return {
        accepted: false,
        configured: true,
        provider: 'resend',
        error: 'Email delivery provider returned an invalid acceptance response.',
      };
    }

    return {
      accepted: true,
      configured: true,
      provider: 'resend',
      messageId,
    };
  } catch {
    return {
      accepted: false,
      configured: true,
      provider: 'resend',
      error: 'Unable to reach email delivery service. Please try again later.',
    };
  }
}

export async function sendPasswordResetEmail(params: {
  to: string;
  name?: string;
  resetUrl: string;
  expiresMinutes: number;
}): Promise<SendEmailResult> {
  const safeName = escapeHtml((params.name || 'Valued Customer').trim().slice(0, 80));
  const safeUrl = escapeHtml(params.resetUrl);
  const mins = Math.max(1, Math.floor(params.expiresMinutes));

  const html = `
    <div style="font-family: Arial, sans-serif; color: #171717; max-width: 560px; margin: 0 auto; padding: 24px;">
      <h2 style="margin: 0 0 12px; font-size: 20px;">Bajaur OX Shoes — Password Reset Request</h2>
      <p style="margin: 0 0 16px; font-size: 14px; line-height: 1.5;">As-salamu alaykum ${safeName},</p>
      <p style="margin: 0 0 16px; font-size: 14px; line-height: 1.5;">
        We received a request to reset the password for your Bajaur OX Shoes account.
        This link is single-use and expires in ${mins} minutes.
      </p>
      <p style="margin: 24px 0;">
        <a href="${safeUrl}" style="background: #0a0a0a; color: #ffffff; text-decoration: none; padding: 12px 24px; border-radius: 9999px; font-size: 13px; font-weight: bold; display: inline-block;">
          Reset Your Password
        </a>
      </p>
      <p style="margin: 0 0 8px; font-size: 12px; color: #525252;">
        If you did not request a password reset, you can safely ignore this email.
      </p>
    </div>
  `.trim();

  const text = [
    'Bajaur OX Shoes - Password Reset Request',
    '',
    `As-salamu alaykum ${(params.name || 'Valued Customer').trim().slice(0, 80)},`,
    `Use this single-use link (valid for ${mins} minutes) to reset your password:`,
    params.resetUrl,
    '',
    'If you did not request a password reset, please ignore this email.',
  ].join('\n');

  return sendEmailViaResend({
    to: params.to,
    subject: 'Reset your Bajaur OX Shoes password',
    html,
    text,
  });
}

export async function sendEmailVerificationEmail(params: {
  to: string;
  name?: string;
  verifyUrl: string;
  expiresMinutes: number;
}): Promise<SendEmailResult> {
  const safeName = escapeHtml((params.name || 'Valued Customer').trim().slice(0, 80));
  const safeUrl = escapeHtml(params.verifyUrl);
  const mins = Math.max(1, Math.floor(params.expiresMinutes));

  const html = `
    <div style="font-family: Arial, sans-serif; color: #171717; max-width: 560px; margin: 0 auto; padding: 24px;">
      <h2 style="margin: 0 0 12px; font-size: 20px;">Verify Your Bajaur OX Shoes Email</h2>
      <p style="margin: 0 0 16px; font-size: 14px; line-height: 1.5;">As-salamu alaykum ${safeName},</p>
      <p style="margin: 0 0 16px; font-size: 14px; line-height: 1.5;">
        Please confirm your email address using the single-use button below. This link expires in ${mins} minutes.
      </p>
      <p style="margin: 24px 0;">
        <a href="${safeUrl}" style="background: #0a0a0a; color: #ffffff; text-decoration: none; padding: 12px 24px; border-radius: 9999px; font-size: 13px; font-weight: bold; display: inline-block;">
          Verify Email Address
        </a>
      </p>
      <p style="margin: 0 0 8px; font-size: 12px; color: #525252;">
        If you did not create an account on Bajaur OX Shoes, you can safely ignore this message.
      </p>
    </div>
  `.trim();

  const text = [
    'Bajaur OX Shoes - Verify Your Email',
    '',
    `As-salamu alaykum ${(params.name || 'Valued Customer').trim().slice(0, 80)},`,
    `Confirm your email address with this single-use link (valid for ${mins} minutes):`,
    params.verifyUrl,
    '',
    'If you did not create this account, you can safely ignore this message.',
  ].join('\n');

  return sendEmailViaResend({
    to: params.to,
    subject: 'Verify your Bajaur OX Shoes email address',
    html,
    text,
  });
}
