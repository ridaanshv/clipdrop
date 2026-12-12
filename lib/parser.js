'use strict';

const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_DATA_IMAGE_REGEX = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\r\n]+)$/;
const STANDALONE_OTP_REGEX = /^\s*(\d{4,8})\s*$/;
const CONTEXTUAL_OTP_REGEX =
  /(?:otp|code|pin|passcode|verification|verify|token|auth|login|security|one[-\s]?time)[^\d\n]{0,30}\b(\d{4,8})\b|\b(\d{4,8})\b[^\n]{0,30}(?:is your|otp|code|pin|passcode|verification|token)/i;
const GENERIC_CODE_FALLBACK_REGEX = /\b(\d{5,8})\b/;
const URL_EXTRACT_REGEX = /\bhttps?:\/\/[^\s<>"'`]+/i;
const DANGEROUS_SCHEME_REGEX = /^\s*(javascript|vbscript|data|file|blob)\s*:/i;

const MAX_TEXT_LENGTH = 100 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_DATA_LENGTH = 11 * 1024 * 1024;
const MAX_LABEL_LENGTH = 120;
const MAX_DEVICE_LENGTH = 64;
const DEFAULT_MAX_CLIPS = 200;
const DEFAULT_OTP_TTL_SECONDS = 900;
const MAX_TTL_SECONDS = 7 * 24 * 3600;

function isValidUuidV4(id) {
  return typeof id === 'string' && UUID_V4_REGEX.test(id);
}

function sanitizeShortString(val, maxLen, fallback = '') {
  if (val === undefined || val === null) return fallback;
  if (typeof val !== 'string') return null;
  if (val.includes('\0')) return null;
  return val.trim().slice(0, maxLen);
}

function extractSafeUrl(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (DANGEROUS_SCHEME_REGEX.test(trimmed)) {
    return null;
  }
  const match = trimmed.match(URL_EXTRACT_REGEX);
  if (!match) return null;
  let rawUrl = match[0].replace(/[.,;!?]+$/, '');
  while (rawUrl.endsWith(')')) {
    const openParens = (rawUrl.match(/\(/g) || []).length;
    const closeParens = (rawUrl.match(/\)/g) || []).length;
    if (closeParens <= openParens) break;
    rawUrl = rawUrl.slice(0, -1).replace(/[.,;!?]+$/, '');
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function extractOtp(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (trimmed.length > 1000) return null;

  const standalone = trimmed.match(STANDALONE_OTP_REGEX);
  if (standalone) {
    return standalone[1];
  }

  const contextual = trimmed.match(CONTEXTUAL_OTP_REGEX);
  if (contextual) {
    return contextual[1] || contextual[2];
  }

  if (trimmed.length <= 160 && !URL_EXTRACT_REGEX.test(trimmed)) {
    const generic = trimmed.match(GENERIC_CODE_FALLBACK_REGEX);
    if (generic) {
      return generic[1];
    }
  }

  return null;
}

function verifyImageMagicBytes(buf, mime) {
  if (!Buffer.isBuffer(buf)) return false;
  switch (mime) {
    case 'image/png':
      return (
        buf.length >= 8 &&
        buf[0] === 0x89 &&
        buf[1] === 0x50 &&
        buf[2] === 0x4e &&
        buf[3] === 0x47 &&
        buf[4] === 0x0d &&
        buf[5] === 0x0a &&
        buf[6] === 0x1a &&
        buf[7] === 0x0a
      );
    case 'image/jpeg':
      return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    case 'image/gif': {
      if (buf.length < 6) return false;
      const header = buf.subarray(0, 6).toString('ascii');
      return header === 'GIF87a' || header === 'GIF89a';
    }
    case 'image/webp':
      return (
        buf.length >= 12 &&
        buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buf.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    default:
      return false;
  }
}

function mimeToExt(mime) {
  switch (mime) {
    case 'image/jpeg':
      return 'jpg';
    case 'image/png':
      return 'png';
    case 'image/webp':
      return 'webp';
    case 'image/gif':
      return 'gif';
    default:
      return 'png';
  }
}

function detectClipMetadata(rawContent, requestedType) {
  if (typeof rawContent !== 'string') {
    return { error: 'Content must be a string.' };
  }
  if (rawContent.includes('\0')) {
    return { error: 'Content must not contain null bytes.' };
  }

  const trimmed = rawContent.trim();
  if (!trimmed) {
    return { error: 'Content cannot be empty.' };
  }

  const allowedTypes = ['text', 'otp', 'url', 'image'];
  if (requestedType !== undefined && requestedType !== null && requestedType !== '') {
    if (typeof requestedType !== 'string' || !allowedTypes.includes(requestedType)) {
      return { error: 'Invalid clip type. Must be text, otp, url, or image.' };
    }
  }

  if (requestedType === 'image' || trimmed.startsWith('data:image/')) {
    if (trimmed.length > MAX_IMAGE_DATA_LENGTH) {
      return { error: 'Image payload exceeds maximum allowed size (8 MB).' };
    }
    if (/^data:image\/svg/i.test(trimmed)) {
      return { error: 'SVG images are not allowed for security reasons.' };
    }
    const imgMatch = trimmed.match(SAFE_DATA_IMAGE_REGEX);
    if (!imgMatch) {
      return {
        error: 'Invalid image data URI. Only base64-encoded PNG, JPEG, WEBP, or GIF images are allowed.'
      };
    }
    const base64Body = imgMatch[2].replace(/[\r\n]/g, '');
    if (base64Body.length < 8 || base64Body.length % 4 !== 0) {
      return { error: 'Malformed base64 image data.' };
    }

    const subtype = imgMatch[1].toLowerCase() === 'jpg' ? 'jpeg' : imgMatch[1].toLowerCase();
    const normalizedMime = `image/${subtype}`;
    const imageBuffer = Buffer.from(base64Body, 'base64');
    if (imageBuffer.length > MAX_IMAGE_BYTES) {
      return { error: 'Image payload exceeds maximum allowed size (8 MB).' };
    }
    if (!verifyImageMagicBytes(imageBuffer, normalizedMime)) {
      return { error: 'Image data does not match a valid PNG, JPEG, WEBP, or GIF signature.' };
    }

    return {
      type: 'image',
      content: `data:${normalizedMime};base64,${base64Body}`,
      imageBuffer,
      imageMime: normalizedMime,
      imageExt: mimeToExt(normalizedMime),
      otp: null,
      url: null
    };
  }

  if (requestedType === 'url' && DANGEROUS_SCHEME_REGEX.test(trimmed)) {
    return { error: 'Unsafe URL scheme is not allowed.' };
  }

  if (rawContent.length > MAX_TEXT_LENGTH) {
    return { error: 'Text content exceeds maximum allowed length (100 KB).' };
  }

  const detectedUrl = extractSafeUrl(trimmed);
  const detectedOtp = extractOtp(trimmed);

  if (requestedType === 'url') {
    if (!detectedUrl) {
      return { error: 'Content does not contain a valid http:// or https:// URL.' };
    }
    return {
      type: 'url',
      content: trimmed,
      otp: detectedOtp,
      url: detectedUrl
    };
  }

  if (requestedType === 'otp') {
    const code = detectedOtp || (STANDALONE_OTP_REGEX.test(trimmed) ? trimmed : null);
    if (!code) {
      return { error: 'Content does not contain a valid 4-8 digit OTP code.' };
    }
    return {
      type: 'otp',
      content: trimmed,
      otp: code,
      url: detectedUrl
    };
  }

  const isPureUrl = detectedUrl && trimmed === detectedUrl;
  if (detectedOtp && !isPureUrl) {
    return {
      type: 'otp',
      content: trimmed,
      otp: detectedOtp,
      url: detectedUrl
    };
  }

  if (isPureUrl || (detectedUrl && trimmed.split(/\s+/).length === 1)) {
    return {
      type: 'url',
      content: trimmed,
      otp: null,
      url: detectedUrl
    };
  }

  return {
    type: requestedType || (detectedUrl ? 'url' : 'text'),
    content: trimmed,
    otp: detectedOtp,
    url: detectedUrl
  };
}

function parseMultipartShare(bodyBuffer, contentType) {
  const fields = {};
  let file = null;
  if (!Buffer.isBuffer(bodyBuffer) || typeof contentType !== 'string') {
    return { fields, file };
  }

  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!boundaryMatch) {
    return { fields, file };
  }
  const boundary = boundaryMatch[1] || boundaryMatch[2];
  const delimiter = Buffer.from(`--${boundary}`, 'latin1');
  const headerSep = Buffer.from('\r\n\r\n', 'latin1');

  let cursor = bodyBuffer.indexOf(delimiter);
  while (cursor !== -1) {
    const afterDelim = cursor + delimiter.length;
    if (bodyBuffer[afterDelim] === 0x2d && bodyBuffer[afterDelim + 1] === 0x2d) {
      break;
    }

    const partStart =
      bodyBuffer[afterDelim] === 0x0d && bodyBuffer[afterDelim + 1] === 0x0a
        ? afterDelim + 2
        : afterDelim;
    const nextDelim = bodyBuffer.indexOf(delimiter, partStart);
    if (nextDelim === -1) break;

    const partEnd =
      nextDelim >= 2 && bodyBuffer[nextDelim - 2] === 0x0d && bodyBuffer[nextDelim - 1] === 0x0a
        ? nextDelim - 2
        : nextDelim;

    const part = bodyBuffer.subarray(partStart, partEnd);
    const sepIndex = part.indexOf(headerSep);
    if (sepIndex !== -1) {
      const headersText = part.subarray(0, sepIndex).toString('utf8');
      const payload = part.subarray(sepIndex + headerSep.length);
      const dispMatch = headersText.match(/content-disposition:[^\r\n]*name="([^"]+)"/i);
      const fileMatch = headersText.match(/content-disposition:[^\r\n]*filename="([^"]*)"/i);
      const typeMatch = headersText.match(/content-type:\s*([^\r\n;]+)/i);

      if (dispMatch) {
        const fieldName = dispMatch[1];
        if (fileMatch) {
          if (payload.length > 0 && !file) {
            file = {
              fieldName,
              filename: fileMatch[1] || 'shared-image',
              mime: typeMatch ? typeMatch[1].trim().toLowerCase() : 'application/octet-stream',
              buffer: Buffer.from(payload)
            };
          }
        } else {
          fields[fieldName] = payload.toString('utf8');
        }
      }
    }

    cursor = nextDelim;
  }

  return { fields, file };
}

module.exports = {
  MAX_TEXT_LENGTH,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_DATA_LENGTH,
  MAX_LABEL_LENGTH,
  MAX_DEVICE_LENGTH,
  DEFAULT_MAX_CLIPS,
  DEFAULT_OTP_TTL_SECONDS,
  MAX_TTL_SECONDS,
  isValidUuidV4,
  sanitizeShortString,
  extractSafeUrl,
  extractOtp,
  verifyImageMagicBytes,
  mimeToExt,
  detectClipMetadata,
  parseMultipartShare
};
