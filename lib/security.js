'use strict';

const crypto = require('crypto');

function hasForbiddenKeys(obj) {
  if (!obj || typeof obj !== 'object') return false;
  return (
    Object.prototype.hasOwnProperty.call(obj, '__proto__') ||
    Object.prototype.hasOwnProperty.call(obj, 'constructor') ||
    Object.prototype.hasOwnProperty.call(obj, 'prototype')
  );
}

function securityHeadersMiddleware(req, res, next) {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
}

function sameOriginGuard(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    return next();
  }

  const secFetchSite = req.headers['sec-fetch-site'];
  if (typeof secFetchSite === 'string') {
    const normalized = secFetchSite.trim().toLowerCase();
    if (normalized && normalized !== 'same-origin' && normalized !== 'none') {
      return res.status(403).json({ error: 'Cross-site request blocked.' });
    }
  }

  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin.length > 0) {
    if (origin === 'null') {
      return res.status(403).json({ error: 'Cross-origin request blocked.' });
    }
    try {
      const parsedOrigin = new URL(origin);
      const requestHost = String(req.headers.host || '').trim().toLowerCase();
      if (!requestHost || parsedOrigin.host.toLowerCase() !== requestHost) {
        return res.status(403).json({ error: 'Cross-origin request blocked.' });
      }
    } catch {
      return res.status(403).json({ error: 'Invalid Origin header.' });
    }
  }

  return next();
}

function createRateLimiter({ max = 60, windowMs = 60 * 1000 } = {}) {
  const writeBuckets = new Map();

  return function rateLimitWrites(req, res, next) {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
      return next();
    }

    const now = Date.now();
    if (writeBuckets.size > 1000) {
      for (const [ip, entry] of writeBuckets) {
        if (now >= entry.resetAt) {
          writeBuckets.delete(ip);
        }
      }
    }

    const clientIp = req.ip || req.socket?.remoteAddress || '127.0.0.1';
    let bucket = writeBuckets.get(clientIp);
    if (!bucket || now >= bucket.resetAt) {
      bucket = { count: 0, resetAt: now + windowMs };
      writeBuckets.set(clientIp, bucket);
    }

    bucket.count += 1;
    const remaining = Math.max(0, max - bucket.count);
    const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));

    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(bucket.resetAt / 1000)));

    if (bucket.count > max) {
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: `Rate limit exceeded. Maximum ${max} writes per minute allowed.`
      });
    }
    return next();
  };
}

function parseCookies(cookieHeader) {
  const out = Object.create(null);
  if (typeof cookieHeader !== 'string' || !cookieHeader) return out;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function createTokenAuth({ token } = {}) {
  const configuredToken = typeof token === 'string' && token.length > 0 ? token : '';
  const isEnabled = configuredToken.length > 0;
  const expectedDigest = isEnabled
    ? crypto.createHash('sha256').update(configuredToken, 'utf8').digest()
    : null;
  const cookieValue = isEnabled
    ? crypto.createHmac('sha256', expectedDigest).update('clipdrop-session').digest('hex')
    : '';
  const cookieDigest = isEnabled ? Buffer.from(cookieValue, 'utf8') : null;

  function matchesToken(candidate) {
    if (!isEnabled || typeof candidate !== 'string' || !candidate) return false;
    const candidateDigest = crypto.createHash('sha256').update(candidate, 'utf8').digest();
    return crypto.timingSafeEqual(candidateDigest, expectedDigest);
  }

  function isAuthenticated(req) {
    if (!isEnabled) return true;

    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
      const bearer = authHeader.slice(7).trim();
      if (matchesToken(bearer)) return true;
    }

    const cookies = parseCookies(req.headers.cookie);
    const cookie = cookies.clipdrop_auth;
    if (typeof cookie === 'string' && cookie.length === cookieValue.length) {
      const provided = Buffer.from(cookie, 'utf8');
      if (crypto.timingSafeEqual(provided, cookieDigest)) return true;
    }

    return false;
  }

  function setAuthCookie(req, res) {
    if (!isEnabled) return;
    const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
    const attrs = ['Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=2592000'];
    if (isSecure) attrs.push('Secure');
    res.setHeader('Set-Cookie', `clipdrop_auth=${cookieValue}; ${attrs.join('; ')}`);
  }

  function clearAuthCookie(res) {
    res.setHeader('Set-Cookie', 'clipdrop_auth=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
  }

  function requireAuth(req, res, next) {
    if (!isEnabled) return next();
    if (req.path === '/health' || req.path === '/auth/status' || req.path === '/auth/login' || req.path === '/auth/logout') {
      return next();
    }
    if (isAuthenticated(req)) {
      return next();
    }
    return res.status(401).json({ error: 'Authentication required.' });
  }

  return {
    isEnabled,
    matchesToken,
    isAuthenticated,
    setAuthCookie,
    clearAuthCookie,
    requireAuth
  };
}

module.exports = {
  hasForbiddenKeys,
  securityHeadersMiddleware,
  sameOriginGuard,
  createRateLimiter,
  createTokenAuth
};
