/**
 * @file lib/image-validation.ts
 * @description Server-side structural FormData File detection and binary magic-byte validation
 * for uploaded images and videos. Blocks SVG, HTML, scripts, and disguised polyglots.
 * Strict TypeScript: ZERO `any`.
 */

export interface ReadableFileEntry {
  size: number;
  name?: string;
  type?: string;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

export interface MediaValidationResult {
  valid: boolean;
  error?: string;
  detectedMime?: string;
}

const DISALLOWED_EXTENSIONS = ['.svg', '.svgz', '.html', '.htm', '.xhtml', '.xml', '.js', '.mjs', '.php'];
const DISALLOWED_MIME_PREFIXES = ['image/svg', 'text/html', 'application/xhtml', 'text/xml', 'application/xml', 'application/javascript', 'text/javascript'];

export function isReadableFileEntry(entry: unknown): entry is ReadableFileEntry {
  if (!entry || typeof entry !== 'object') return false;
  const candidate = entry as Partial<ReadableFileEntry>;
  return (
    typeof candidate.size === 'number' &&
    Number.isFinite(candidate.size) &&
    candidate.size > 0 &&
    typeof candidate.arrayBuffer === 'function'
  );
}

function getFileExtension(name?: string): string {
  if (!name || typeof name !== 'string') return '';
  const clean = name.trim().toLowerCase();
  const idx = clean.lastIndexOf('.');
  return idx >= 0 ? clean.slice(idx) : '';
}

function containsMarkupSignature(bytes: Uint8Array): boolean {
  const sampleLen = Math.min(bytes.length, 512);
  let text = '';
  for (let i = 0; i < sampleLen; i++) {
    text += String.fromCharCode(bytes[i]);
  }
  const trimmed = text.trimStart().toLowerCase();
  return (
    trimmed.startsWith('<svg') ||
    trimmed.startsWith('<?xml') ||
    trimmed.startsWith('<!doctype') ||
    trimmed.startsWith('<html') ||
    trimmed.startsWith('<script') ||
    trimmed.includes('<svg') ||
    trimmed.includes('<script')
  );
}

export function detectAllowedImageMime(bytes: Uint8Array): string | null {
  if (!bytes || bytes.length < 12) return null;

  if (containsMarkupSignature(bytes)) {
    return null;
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }

  // WEBP: "RIFF" + 4 bytes + "WEBP"
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }

  // AVIF: ISO BMFF ftyp box with 'avif' or 'avis' brand
  if (
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (brand === 'avif' || brand === 'avis') {
      return 'image/avif';
    }
  }

  return null;
}

export function detectAllowedVideoMime(bytes: Uint8Array): string | null {
  if (!bytes || bytes.length < 12) return null;

  if (containsMarkupSignature(bytes)) {
    return null;
  }

  // WebM / Matroska EBML header: 1A 45 DF A3
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return 'video/webm';
  }

  // MP4 / QuickTime MOV: 'ftyp' at bytes 4..7
  if (
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (brand === 'qt  ') {
      return 'video/quicktime';
    }
    return 'video/mp4';
  }

  return null;
}

export function validateUploadedImageBuffer(
  fileMeta: { name?: string; type?: string; size: number },
  bytes: Uint8Array,
  maxSizeBytes = 10 * 1024 * 1024
): MediaValidationResult {
  if (!fileMeta || typeof fileMeta.size !== 'number' || !Number.isFinite(fileMeta.size) || fileMeta.size <= 0) {
    return { valid: false, error: 'Image file is empty or invalid.' };
  }

  if (fileMeta.size > maxSizeBytes) {
    const maxMb = Math.round(maxSizeBytes / (1024 * 1024));
    return { valid: false, error: `Image exceeds maximum allowed size (${maxMb}MB).` };
  }

  const ext = getFileExtension(fileMeta.name);
  if (ext && DISALLOWED_EXTENSIONS.includes(ext)) {
    return { valid: false, error: 'Disallowed file format. Only JPG, PNG, WEBP, and AVIF images are permitted.' };
  }

  const declaredMime = (fileMeta.type || '').trim().toLowerCase();
  if (declaredMime && DISALLOWED_MIME_PREFIXES.some((prefix) => declaredMime.startsWith(prefix))) {
    return { valid: false, error: 'SVG and markup files are not permitted.' };
  }

  if (ext && !['.jpg', '.jpeg', '.png', '.webp', '.avif'].includes(ext)) {
    return { valid: false, error: 'Unsupported image extension. Allowed: JPG, JPEG, PNG, WEBP, AVIF.' };
  }

  const detectedMime = detectAllowedImageMime(bytes);
  if (!detectedMime) {
    return { valid: false, error: 'Invalid or corrupted image file. Only genuine JPG, PNG, WEBP, or AVIF images are allowed.' };
  }

  return { valid: true, detectedMime };
}

export function validateUploadedVideoBuffer(
  fileMeta: { name?: string; type?: string; size: number },
  bytes: Uint8Array,
  maxSizeBytes = 50 * 1024 * 1024
): MediaValidationResult {
  if (!fileMeta || typeof fileMeta.size !== 'number' || !Number.isFinite(fileMeta.size) || fileMeta.size <= 0) {
    return { valid: false, error: 'Video file is empty or invalid.' };
  }

  if (fileMeta.size > maxSizeBytes) {
    const maxMb = Math.round(maxSizeBytes / (1024 * 1024));
    return { valid: false, error: `Video exceeds maximum allowed size (${maxMb}MB).` };
  }

  const ext = getFileExtension(fileMeta.name);
  if (ext && DISALLOWED_EXTENSIONS.includes(ext)) {
    return { valid: false, error: 'Disallowed file format.' };
  }

  if (ext && !['.mp4', '.webm', '.mov', '.m4v'].includes(ext)) {
    return { valid: false, error: 'Unsupported video extension. Allowed: MP4, WEBM, MOV.' };
  }

  const detectedMime = detectAllowedVideoMime(bytes);
  if (!detectedMime) {
    return { valid: false, error: 'Invalid or corrupted video file. Only genuine MP4, WEBM, or MOV videos are allowed.' };
  }

  return { valid: true, detectedMime };
}
