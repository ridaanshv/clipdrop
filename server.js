'use strict';

const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const path = require('path');

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OTP_RE = /(?:^|\s|is|:|-)\b(\d{4,8})\b(?!\d)/i;
const URL_RE = /^https?:\/\/\S+$/i;
const IMAGE_DATA_URI_RE = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;

const MAX_TEXT_LENGTH = 20000;
const MAX_IMAGE_BYTES = Math.floor(5.5 * 1024 * 1024);
const MAX_UNPINNED_CLIPS = 50;
const DEFAULT_TTL_MINUTES = 1440;
const MAX_TTL_MINUTES = 10080;
const DEFAULT_RATE_WINDOW_MS = 60000;
const DEFAULT_RATE_MAX_WRITES = 60;

function isValidUuidV4(id) {
  return typeof id === 'string' && UUID_V4_RE.test(id);
}

function extractOtp(text) {
  if (typeof text !== 'string' || !text) return null;
  const match = text.match(OTP_RE);
  return match ? match[1] : null;
}

function detectSafeUrl(text) {
  if (typeof text !== 'string' || !text) return false;
  if (!URL_RE.test(text)) return false;
  try {
    const parsed = new URL(text);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function sanitizeDevice(device) {
  if (typeof device !== 'string') return 'Unknown Device';
  const cleaned = device.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 32);
  return cleaned || 'Unknown Device';
}

function createClipStore(dataFile) {
  const dir = path.dirname(dataFile);
  fs.mkdirSync(dir, { recursive: true });

  if (!fs.existsSync(dataFile)) {
    const tmpFile = `${dataFile}.tmp`;
    fs.writeFileSync(tmpFile, '[]\n', 'utf8');
    fs.renameSync(tmpFile, dataFile);
  }

  function readRaw() {
    try {
      const content = fs.readFileSync(dataFile, 'utf8');
      const parsed = JSON.parse(content);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function writeAtomic(clips) {
    const tmpFile = `${dataFile}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(clips, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpFile, dataFile);
  }

  function normalizeAndPrune(clips, now = Date.now()) {
    const active = clips.filter((c) => {
      if (!c || typeof c !== 'object') return false;
      if (c.pinned) return true;
      if (c.expiresAt === null || c.expiresAt === undefined) return true;
      return c.expiresAt > now;
    });

    // Keep all pinned clips, and cap unpinned clips at MAX_UNPINNED_CLIPS (newest first)
    const pinned = [];
    const unpinned = [];
    for (const c of active) {
      if (c.pinned) {
        pinned.push(c);
      } else {
        unpinned.push(c);
      }
    }

    const cappedUnpinned = unpinned.slice(0, MAX_UNPINNED_CLIPS);
    const merged = [...pinned, ...cappedUnpinned].sort((a, b) => b.createdAt - a.createdAt);
    return merged;
  }

  function getClips() {
    const now = Date.now();
    const raw = readRaw();
    const pruned = normalizeAndPrune(raw, now);
    if (pruned.length !== raw.length) {
      writeAtomic(pruned);
    }
    return pruned;
  }

  function saveClips(clips) {
    const pruned = normalizeAndPrune(clips, Date.now());
    writeAtomic(pruned);
    return pruned;
  }

  return {
    getClips,
    saveClips
  };
}

function createApp(options = {}) {
  const dataFile = options.dataFile || path.join(__dirname, 'data', 'clips.json');
  const publicDir = options.publicDir || path.join(__dirname, 'public');
  const rateWindowMs = options.rateWindowMs ?? DEFAULT_RATE_WINDOW_MS;
  const rateMaxWrites = options.rateMaxWrites ?? DEFAULT_RATE_MAX_WRITES;

  const store = createClipStore(dataFile);
  const sseClients = new Set();
  const writeHits = new Map(); // ip -> number[]

  const app = express();
  app.disable('x-powered-by');

  // Security headers on every response
  app.use((req, res, next) => {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    next();
  });

  // Reject null bytes and path traversal sequences in raw URL
  app.use((req, res, next) => {
    const rawUrl = req.originalUrl || req.url || '';
    if (
      rawUrl.includes('\0') ||
      /%00/i.test(rawUrl) ||
      /(^|[\\/])\.\.([\\/]|$)/.test(rawUrl) ||
      /%2e%2e/i.test(rawUrl)
    ) {
      return res.status(400).json({ error: 'Malformed path' });
    }
    next();
  });

  // Rate limiter for write methods (POST, PATCH, DELETE)
  app.use('/api', (req, res, next) => {
    if (req.method !== 'POST' && req.method !== 'PATCH' && req.method !== 'DELETE') {
      return next();
    }
    const ip = req.ip || req.socket?.remoteAddress || '127.0.0.1';
    const now = Date.now();
    const cutoff = now - rateWindowMs;
    const timestamps = (writeHits.get(ip) || []).filter((ts) => ts > cutoff);

    if (timestamps.length >= rateMaxWrites) {
      writeHits.set(ip, timestamps);
      res.setHeader('Retry-After', String(Math.ceil(rateWindowMs / 1000)));
      return res.status(429).json({ error: 'Too many requests' });
    }

    timestamps.push(now);
    writeHits.set(ip, timestamps);
    next();
  });

  app.use(express.json({ limit: '6mb' }));

  // Handle JSON parse & payload size errors cleanly
  app.use((err, req, res, next) => {
    if (!err) return next();
    if (err.type === 'entity.too.large' || err.status === 413) {
      return res.status(413).json({ error: 'Payload too large' });
    }
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      return res.status(400).json({ error: 'Invalid JSON payload' });
    }
    return res.status(err.status || 500).json({ error: 'Internal server error' });
  });

  function broadcastClips(clips) {
    const payload = `data: ${JSON.stringify(clips)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  // API Routes
  app.get('/api/health', (req, res) => {
    const clips = store.getClips();
    res.json({
      ok: true,
      uptime: Math.floor(process.uptime()),
      count: clips.length
    });
  });

  app.get('/api/clips', (req, res) => {
    const clips = store.getClips();
    res.json(clips);
  });

  app.get('/api/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    sseClients.add(res);
    const clips = store.getClips();
    res.write(`data: ${JSON.stringify(clips)}\n\n`);

    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(keepAlive);
        sseClients.delete(res);
      }
    }, 25000);
    keepAlive.unref();

    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
  });

  app.post('/api/clips', (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'Request body must be a JSON object' });
    }

    // Block prototype pollution keys
    const keys = Object.keys(body);
    if (keys.some((k) => k === '__proto__' || k === 'constructor' || k === 'prototype')) {
      return res.status(400).json({ error: 'Forbidden property name in payload' });
    }

    let text = '';
    if (body.text !== undefined && body.text !== null) {
      if (typeof body.text !== 'string') {
        return res.status(400).json({ error: 'text must be a string' });
      }
      text = body.text.trim();
      if (text.length > MAX_TEXT_LENGTH) {
        return res.status(400).json({ error: `text exceeds ${MAX_TEXT_LENGTH} character limit` });
      }
    }

    let image = null;
    if (body.image !== undefined && body.image !== null) {
      if (typeof body.image !== 'string') {
        return res.status(400).json({ error: 'image must be a string or null' });
      }
      if (Buffer.byteLength(body.image, 'utf8') > MAX_IMAGE_BYTES) {
        return res.status(400).json({ error: 'image exceeds 5.5 MB limit' });
      }
      if (!IMAGE_DATA_URI_RE.test(body.image)) {
        return res.status(400).json({ error: 'image must be a valid png, jpeg, webp, or gif base64 data URI' });
      }
      image = body.image;
    }

    if (!text && !image) {
      return res.status(400).json({ error: 'Clip must contain non-empty text or an image' });
    }

    let ttlMinutes = DEFAULT_TTL_MINUTES;
    if (body.ttlMinutes !== undefined) {
      if (
        typeof body.ttlMinutes !== 'number' ||
        !Number.isInteger(body.ttlMinutes) ||
        body.ttlMinutes < 0 ||
        body.ttlMinutes > MAX_TTL_MINUTES
      ) {
        return res.status(400).json({ error: 'ttlMinutes must be an integer between 0 and 10080' });
      }
      ttlMinutes = body.ttlMinutes;
    }

    const now = Date.now();
    const pinned = ttlMinutes === 0;
    const expiresAt = pinned ? null : now + ttlMinutes * 60 * 1000;

    const clip = {
      id: crypto.randomUUID(),
      text,
      image,
      otp: extractOtp(text),
      isUrl: detectSafeUrl(text),
      pinned,
      device: sanitizeDevice(body.device),
      createdAt: now,
      expiresAt
    };

    const current = store.getClips();
    const updated = store.saveClips([clip, ...current]);
    broadcastClips(updated);

    return res.status(201).json(clip);
  });

  app.patch('/api/clips/:id/pin', (req, res) => {
    const { id } = req.params;
    if (!isValidUuidV4(id)) {
      return res.status(400).json({ error: 'Invalid clip ID format' });
    }

    const current = store.getClips();
    const idx = current.findIndex((c) => c.id === id);
    if (idx === -1) {
      return res.status(404).json({ error: 'Clip not found' });
    }

    const target = current[idx];
    const nextPinned = !target.pinned;
    const updatedClip = {
      ...target,
      pinned: nextPinned,
      expiresAt: nextPinned ? null : Date.now() + 86400000
    };

    current[idx] = updatedClip;
    const updatedList = store.saveClips(current);
    broadcastClips(updatedList);

    return res.json(updatedClip);
  });

  app.delete('/api/clips/:id', (req, res) => {
    const { id } = req.params;
    if (!isValidUuidV4(id)) {
      return res.status(400).json({ error: 'Invalid clip ID format' });
    }

    const current = store.getClips();
    const next = current.filter((c) => c.id !== id);
    if (next.length === current.length) {
      return res.status(404).json({ error: 'Clip not found' });
    }

    const updatedList = store.saveClips(next);
    broadcastClips(updatedList);

    return res.json({ ok: true, id });
  });

  app.delete('/api/clips', (req, res) => {
    const scope = req.query.scope;
    if (scope !== undefined && scope !== 'unpinned') {
      return res.status(400).json({ error: 'Invalid scope parameter' });
    }

    const current = store.getClips();
    const pinnedOnly = current.filter((c) => c.pinned);
    const removed = current.length - pinnedOnly.length;

    const updatedList = store.saveClips(pinnedOnly);
    broadcastClips(updatedList);

    return res.json({ ok: true, removed });
  });

  // Static files (PWA shell)
  app.use(
    express.static(publicDir, {
      dotfiles: 'ignore',
      index: 'index.html',
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('manifest.json')) {
          res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
        } else if (filePath.endsWith('sw.js')) {
          res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
          res.setHeader('Cache-Control', 'no-cache');
        }
      }
    })
  );

  // 404 fallback for unknown API or static routes
  app.use((req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  // Periodic pruning of expired clips
  const pruneInterval = setInterval(() => {
    const beforeCount = sseClients.size;
    if (beforeCount === 0) {
      store.getClips();
      return;
    }
    const rawBefore = (() => {
      try {
        return JSON.parse(fs.readFileSync(dataFile, 'utf8')).length;
      } catch {
        return 0;
      }
    })();
    const after = store.getClips();
    if (after.length !== rawBefore) {
      broadcastClips(after);
    }
  }, 30000);
  pruneInterval.unref();

  app.locals.stopPruner = () => clearInterval(pruneInterval);
  app.locals.closeSse = () => {
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
  };

  return app;
}

function startServer(options = {}) {
  const host = options.host || process.env.BIND_HOST || '127.0.0.1';
  const port = options.port !== undefined ? options.port : Number(process.env.PORT) || 3220;
  const app = createApp(options);

  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, () => {
      resolve({ app, server, host, port: server.address().port });
    });
    server.on('error', reject);
  });
}

if (require.main === module) {
  startServer()
    .then(({ host, port }) => {
      console.log(`ClipDrop listening on http://${host}:${port}`);
    })
    .catch((err) => {
      console.error('Failed to start ClipDrop:', err);
      process.exit(1);
    });
}

module.exports = {
  createApp,
  startServer,
  extractOtp,
  detectSafeUrl,
  isValidUuidV4
};
