/**
 * @file lib/sanitize.ts
 * @description Enterprise input sanitization and XSS mitigation utilities.
 * Strips dangerous HTML tags, javascript: links, and malicious payloads from UGC.
 * Strict TypeScript: ZERO `any`.
 */

const HTML_ENTITY_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#x27;',
  '/': '&#x2F;',
  '`': '&#x60;',
};

/**
 * Escapes unsafe HTML characters to prevent XSS in rendered templates or outputs.
 */
export function escapeHtml(input: unknown): string {
  if (typeof input !== 'string') {
    if (input === null || input === undefined) return '';
    return String(input);
  }
  return input.replace(/[&<>"'/`]/g, (char) => HTML_ENTITY_MAP[char] || char);
}

/**
 * Strips all HTML markup from a string (plain-text conversion).
 */
export function stripHtml(input: unknown): string {
  if (typeof input !== 'string') {
    if (input === null || input === undefined) return '';
    return String(input);
  }
  return input.replace(/<\/?[^>]+(>|$)/g, '').trim();
}

/**
 * Sanitizes user review comments, customer notes, or feedback text.
 */
export function sanitizeUserComment(input: unknown): string {
  const stripped = stripHtml(input);
  // Remove dangerous script / javascript protocols
  const clean = stripped
    .replace(/javascript:/gi, '')
    .replace(/data:text\/html/gi, '')
    .replace(/vbscript:/gi, '');
  return clean.slice(0, 2000);
}

/**
 * Validates and normalizes Pakistani phone numbers (03xx-xxxxxxx, +923xxxxxxxxx).
 */
export function sanitizePakistaniPhone(phone: unknown): string {
  if (typeof phone !== 'string') return '';
  const digitsOnly = phone.replace(/\D/g, '');
  if (digitsOnly.startsWith('92') && digitsOnly.length === 12) {
    return `+${digitsOnly}`;
  }
  if (digitsOnly.startsWith('03') && digitsOnly.length === 11) {
    return `+92${digitsOnly.slice(1)}`;
  }
  if (digitsOnly.startsWith('3') && digitsOnly.length === 10) {
    return `+92${digitsOnly}`;
  }
  return phone.trim();
}

/**
 * Escapes all RegExp metacharacters in user search terms and bounds length to prevent ReDoS.
 */
export function escapeRegex(input: unknown, maxLength = 100): string {
  if (typeof input !== 'string') return '';
  const trimmed = input.trim().slice(0, maxLength);
  return trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Validates that a URL is either a safe relative app path (starting with single `/`)
 * or an HTTPS URL (optionally restricted to same-origin or allowed hosts).
 * Rejects `javascript:`, `data:`, `vbscript:`, protocol-relative `//`, and control characters.
 */
export function sanitizeSafeLinkUrl(
  rawUrl: unknown,
  options: { allowExternalHttps?: boolean; allowedOrigins?: string[] } = {}
): { valid: boolean; sanitized?: string; error?: string } {
  if (rawUrl === undefined || rawUrl === null || rawUrl === '') {
    return { valid: true, sanitized: undefined };
  }
  if (typeof rawUrl !== 'string') {
    return { valid: false, error: 'Invalid link URL type.' };
  }

  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: true, sanitized: undefined };
  }

  // Block control chars, backslashes, or dangerous schemes
  if (/[\u0000-\u001F\u007F\\]/.test(trimmed)) {
    return { valid: false, error: 'Link contains invalid characters.' };
  }

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) {
      return { valid: false, error: 'Protocol-relative redirect links are not allowed.' };
    }
    return { valid: true, sanitized: trimmed };
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') {
      return { valid: false, error: 'Only relative paths or HTTPS links are permitted.' };
    }
    if (!options.allowExternalHttps) {
      const envOrigin = process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || process.env.NEXTAUTH_URL;
      const allowed = new Set<string>(options.allowedOrigins || []);
      if (envOrigin) {
        try {
          allowed.add(new URL(envOrigin).origin);
        } catch {
          // Ignore malformed env origin
        }
      }
      if (allowed.size > 0 && !allowed.has(parsed.origin)) {
        return { valid: false, error: 'External link origin is not permitted.' };
      }
      if (allowed.size === 0) {
        return { valid: false, error: 'External links are not allowed; use an internal path starting with /.' };
      }
    }
    return { valid: true, sanitized: parsed.toString() };
  } catch {
    return { valid: false, error: 'Invalid link URL format.' };
  }
}
