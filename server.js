'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { generateIcons } = require('./scripts/generate-icons');
const {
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
} = require('./lib/parser');
const { createClipStore } = require('./lib/storage');
const {
  hasForbiddenKeys,
  securityHeadersMiddleware,
  sameOriginGuard,
  createRateLimiter,
  createTokenAuth
} = require('./lib/security');

const MAX_SSE_CLIENTS = 50;

function parseTtlSeconds(rawTtl) {
  if (rawTtl === undefined) return { mode: 'auto', seconds: null };
  if (rawTtl === null || rawTtl === 0) return { mode: 'never', seconds: null };
  if (typeof rawTtl !== 'number' || !Number.isFinite(rawTtl) || rawTtl < 0 || rawTtl > MAX_TTL_SECONDS) {
    return { error: `ttlSeconds must be between 1 and ${MAX_TTL_SECONDS}, 0, or null.` };
  }
  return { mode: 'explicit', seconds: Math.round(rawTtl) };
}

function createApp(options = {}) {
  const dataFile = options.dataFile || path.join(__dirname, 'data', 'clips.json');
  const publicDir = options.publicDir || path.join(__dirname, 'public');
  const rateLimitMax = options.rateLimitMax ?? 60;
  const rateLimitWindowMs = options.rateLimitWindowMs ?? 60 * 1000;
  const maxClips = options.maxClips ?? DEFAULT_MAX_CLIPS;
  const defaultOtpTtlSeconds = options.defaultOtpTtlSeconds ?? DEFAULT_OTP_TTL_SECONDS;
  const expirySweepIntervalMs = options.expirySweepIntervalMs ?? 15000;
  const authToken = options.authToken !== undefined ? options.authToken : process.env.CLIPDROP_TOKEN || '';

  const iconsDir = path.join(publicDir, 'icons');
  if (!fs.existsSync(path.join(iconsDir, 'icon-192.png')) || !fs.existsSync(path.join(iconsDir, 'icon-512.png'))) {
    try {
      generateIcons(iconsDir);
    } catch {
      // Ignore if read-only in custom test dir.
    }
  }

  const store = createClipStore({
    dataFile,
    blobsDir: options.blobsDir,
    maxClips
  });

  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeadersMiddleware);

  const tokenAuth = createTokenAuth({ token: authToken });
  const rateLimitWrites = createRateLimiter({ max: rateLimitMax, windowMs: rateLimitWindowMs });

  app.use('/api', sameOriginGuard);
  app.use('/api', rateLimitWrites);
  app.use('/api', tokenAuth.requireAuth);

  app.use(
    '/api',
    express.json({
      limit: '12mb',
      strict: true
    })
  );

  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Payload too large. Maximum request size is 12 MB.' });
    }
    if (err instanceof SyntaxError && 'body' in err) {
      return res.status(400).json({ error: 'Malformed JSON payload.' });
    }
    next(err);
  });

  const sseClients = new Set();

  function broadcastSse(event, data) {
    const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(message);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  async function sweepExpiredClips() {
    const expiredIds = await store.pruneExpired();
    for (const id of expiredIds) {
      broadcastSse('clip:deleted', { id, reason: 'expired' });
    }
    return expiredIds;
  }

  const expiryTimer =
    expirySweepIntervalMs > 0
      ? setInterval(() => {
          sweepExpiredClips().catch(() => {});
        }, expirySweepIntervalMs)
      : null;
  if (expiryTimer && typeof expiryTimer.unref === 'function') {
    expiryTimer.unref();
  }

  app.get('/api/health', (req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'clipdrop',
      uptime: Math.floor(process.uptime()),
      count: store.getCount(),
      sseClients: sseClients.size,
      authEnabled: tokenAuth.isEnabled,
      timestamp: new Date().toISOString()
    });
  });

  app.get('/api/auth/status', (req, res) => {
    res.status(200).json({
      authRequired: tokenAuth.isEnabled,
      authenticated: tokenAuth.isAuthenticated(req)
    });
  });

  app.post('/api/auth/login', (req, res) => {
    if (!tokenAuth.isEnabled) {
      return res.status(200).json({ authenticated: true });
    }
    if (!req.body || typeof req.body !== 'object' || hasForbiddenKeys(req.body)) {
      return res.status(400).json({ error: 'Invalid login payload.' });
    }
    const candidate = typeof req.body.token === 'string' ? req.body.token : '';
    if (!tokenAuth.matchesToken(candidate)) {
      return res.status(401).json({ error: 'Invalid access token.' });
    }
    tokenAuth.setAuthCookie(req, res);
    return res.status(200).json({ authenticated: true });
  });

  app.post('/api/auth/logout', (req, res) => {
    tokenAuth.clearAuthCookie(res);
    return res.status(200).json({ authenticated: !tokenAuth.isEnabled });
  });

  app.get('/api/stream', (req, res) => {
    if (sseClients.size >= MAX_SSE_CLIENTS) {
      return res.status(503).json({ error: 'Too many active stream connections.' });
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });

    res.write(`event: connected\ndata: ${JSON.stringify({ status: 'connected', count: store.getCount() })}\n\n`);
    sseClients.add(res);

    const heartbeat = setInterval(() => {
      try {
        res.write(': heartbeat\n\n');
      } catch {
        clearInterval(heartbeat);
        sseClients.delete(res);
      }
    }, 25000);
    if (typeof heartbeat.unref === 'function') {
      heartbeat.unref();
    }

    req.on('close', () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
    });
  });

  app.get('/api/clips', async (req, res) => {
    await sweepExpiredClips();
    const typeFilter = typeof req.query.type === 'string' ? req.query.type.trim().toLowerCase() : '';
    const pinnedFilter = typeof req.query.pinned === 'string' ? req.query.pinned.trim().toLowerCase() : '';
    const searchQuery = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const compact = req.query.compact === '1' || req.query.compact === 'true';

    let result = store.getAll().slice();

    if (typeFilter && ['text', 'otp', 'url', 'image'].includes(typeFilter)) {
      result = result.filter((c) => c.type === typeFilter);
    }
    if (pinnedFilter === 'true') {
      result = result.filter((c) => c.pinned === true);
    }
    if (searchQuery) {
      result = result.filter(
        (c) =>
          (c.type !== 'image' && c.content.toLowerCase().includes(searchQuery)) ||
          (c.label && c.label.toLowerCase().includes(searchQuery)) ||
          (c.device && c.device.toLowerCase().includes(searchQuery)) ||
          (c.otp && c.otp.toLowerCase().includes(searchQuery)) ||
          (c.url && c.url.toLowerCase().includes(searchQuery))
      );
    }

    const serialized = result.map((c) => store.toResponseClip(c, { compact }));
    res.status(200).json({ clips: serialized, count: serialized.length });
  });

  app.get('/api/clips/latest', async (req, res) => {
    await sweepExpiredClips();
    const typeFilter = typeof req.query.type === 'string' ? req.query.type.trim().toLowerCase() : '';
    const compact = req.query.compact === '1' || req.query.compact === 'true';
    const all = store.getAll();
    const pool = typeFilter ? all.filter((c) => c.type === typeFilter) : all;
    if (pool.length === 0) {
      return res.status(404).json({ error: 'No clips available.' });
    }
    return res.status(200).json({ clip: store.toResponseClip(pool[0], { compact }) });
  });

  app.get('/api/clips/:id/image', async (req, res) => {
    const { id } = req.params;
    if (!isValidUuidV4(id)) {
      return res.status(400).json({ error: 'Invalid clip ID format (expected UUID v4).' });
    }
    await sweepExpiredClips();
    const clip = store.findById(id);
    if (!clip || clip.type !== 'image') {
      return res.status(404).json({ error: 'Image clip not found.' });
    }

    let imgBuf = clip.blobFile ? await store.readBlob(clip.blobFile) : null;
    let mime = clip.imageMime || 'image/png';
    if (!imgBuf && typeof clip.content === 'string' && clip.content.startsWith('data:image/')) {
      const parsed = detectClipMetadata(clip.content, 'image');
      if (!parsed.error && parsed.imageBuffer) {
        imgBuf = parsed.imageBuffer;
        mime = parsed.imageMime;
      }
    }
    if (!imgBuf) {
      return res.status(404).json({ error: 'Image data unavailable.' });
    }

    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Length', String(imgBuf.length));
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.setHeader('Content-Disposition', 'inline');
    return res.status(200).send(imgBuf);
  });

  app.get('/api/clips/:id', async (req, res) => {
    const { id } = req.params;
    if (!isValidUuidV4(id)) {
      return res.status(400).json({ error: 'Invalid clip ID format (expected UUID v4).' });
    }
    await sweepExpiredClips();
    const clip = store.findById(id);
    if (!clip) {
      return res.status(404).json({ error: 'Clip not found.' });
    }
    const compact = req.query.compact === '1' || req.query.compact === 'true';
    return res.status(200).json({ clip: store.toResponseClip(clip, { compact }) });
  });

  async function saveNewClip({ detected, label, device, pinned, ttlSpec }) {
    const id = crypto.randomUUID();
    const isPinned = Boolean(pinned);
    let expiresAt = null;
    if (!isPinned) {
      if (ttlSpec.mode === 'explicit' && ttlSpec.seconds > 0) {
        expiresAt = new Date(Date.now() + ttlSpec.seconds * 1000).toISOString();
      } else if (ttlSpec.mode === 'auto' && detected.type === 'otp' && defaultOtpTtlSeconds > 0) {
        expiresAt = new Date(Date.now() + defaultOtpTtlSeconds * 1000).toISOString();
      }
    }

    const baseRecord = {
      id,
      type: detected.type,
      content: detected.type === 'image' ? '' : detected.content,
      otp: detected.otp,
      url: detected.url,
      label,
      device: device || 'Local Device',
      pinned: isPinned,
      expiresAt,
      createdAt: new Date().toISOString()
    };

    if (detected.type === 'image') {
      const blobFile = await store.saveBlob(id, detected.imageExt, detected.imageBuffer);
      baseRecord.blobFile = blobFile;
      baseRecord.imageMime = detected.imageMime;
      baseRecord.imageSize = detected.imageBuffer.length;
      baseRecord.imageUrl = `/api/clips/${id}/image`;
    }

    const evictedBlobs = store.addFirst(baseRecord);
    await store.persist();
    if (evictedBlobs.length > 0) {
      await Promise.all(evictedBlobs.map((b) => store.deleteBlob(b)));
    }

    const compactClip = store.toResponseClip(baseRecord, { compact: true });
    broadcastSse('clip:created', { clip: compactClip });

    return store.toResponseClip(baseRecord, {
      compact: false,
      inlineContent: detected.type === 'image' ? detected.content : null
    });
  }

  app.post('/api/clips', async (req, res) => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ error: 'Request body must be a JSON object.' });
    }
    if (hasForbiddenKeys(req.body)) {
      return res.status(400).json({ error: 'Forbidden property keys in request body.' });
    }

    const { content, type, label, device, pinned, ttlSeconds } = req.body;
    const detected = detectClipMetadata(content, type);
    if (detected.error) {
      return res.status(400).json({ error: detected.error });
    }

    const cleanLabel = sanitizeShortString(label, MAX_LABEL_LENGTH, '');
    if (cleanLabel === null) {
      return res.status(400).json({ error: 'Invalid label value.' });
    }

    const cleanDevice = sanitizeShortString(device, MAX_DEVICE_LENGTH, '');
    if (cleanDevice === null) {
      return res.status(400).json({ error: 'Invalid device value.' });
    }

    if (pinned !== undefined && typeof pinned !== 'boolean') {
      return res.status(400).json({ error: 'Invalid pinned value (must be boolean).' });
    }

    const ttlSpec = parseTtlSeconds(ttlSeconds);
    if (ttlSpec.error) {
      return res.status(400).json({ error: ttlSpec.error });
    }

    const created = await saveNewClip({
      detected,
      label: cleanLabel,
      device: cleanDevice,
      pinned: Boolean(pinned),
      ttlSpec
    });

    return res.status(201).json({ clip: created });
  });

  app.patch('/api/clips/:id', async (req, res) => {
    const { id } = req.params;
    if (!isValidUuidV4(id)) {
      return res.status(400).json({ error: 'Invalid clip ID format (expected UUID v4).' });
    }
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ error: 'Request body must be a JSON object.' });
    }
    if (hasForbiddenKeys(req.body)) {
      return res.status(400).json({ error: 'Forbidden property keys in request body.' });
    }

    await sweepExpiredClips();
    const clip = store.findById(id);
    if (!clip) {
      return res.status(404).json({ error: 'Clip not found.' });
    }

    if (req.body.pinned !== undefined) {
      if (typeof req.body.pinned !== 'boolean') {
        return res.status(400).json({ error: 'pinned must be a boolean.' });
      }
      clip.pinned = req.body.pinned;
      if (clip.pinned) {
        clip.expiresAt = null;
      }
    }

    if (req.body.label !== undefined) {
      const cleanLabel = sanitizeShortString(req.body.label, MAX_LABEL_LENGTH, '');
      if (cleanLabel === null) {
        return res.status(400).json({ error: 'Invalid label value.' });
      }
      clip.label = cleanLabel;
    }

    if (req.body.ttlSeconds !== undefined) {
      const ttlSpec = parseTtlSeconds(req.body.ttlSeconds);
      if (ttlSpec.error) {
        return res.status(400).json({ error: ttlSpec.error });
      }
      if (!clip.pinned) {
        clip.expiresAt =
          ttlSpec.mode === 'explicit' && ttlSpec.seconds > 0
            ? new Date(Date.now() + ttlSpec.seconds * 1000).toISOString()
            : null;
      }
    }

    await store.persist();
    const compactClip = store.toResponseClip(clip, { compact: true });
    broadcastSse('clip:updated', { clip: compactClip });
    return res.status(200).json({ clip: compactClip });
  });

  app.delete('/api/clips/:id', async (req, res) => {
    const { id } = req.params;
    if (!isValidUuidV4(id)) {
      return res.status(400).json({ error: 'Invalid clip ID format (expected UUID v4).' });
    }
    const index = store.findIndexById(id);
    if (index === -1) {
      return res.status(404).json({ error: 'Clip not found.' });
    }
    const removed = store.removeAt(index);
    await store.persist();
    if (removed.blobFile) {
      await store.deleteBlob(removed.blobFile);
    }
    broadcastSse('clip:deleted', { id: removed.id });
    return res.status(200).json({ deleted: true, id: removed.id });
  });

  app.delete('/api/clips', async (req, res) => {
    const clearAll = req.query.all === 'true';
    const current = store.getAll();
    const beforeCount = current.length;
    const blobsToDelete = [];

    if (clearAll) {
      for (const c of current) {
        if (c.blobFile) blobsToDelete.push(c.blobFile);
      }
      store.setAll([]);
    } else {
      const kept = [];
      for (const c of current) {
        if (c.pinned) {
          kept.push(c);
        } else if (c.blobFile) {
          blobsToDelete.push(c.blobFile);
        }
      }
      store.setAll(kept);
    }

    const remainingCount = store.getCount();
    const removedCount = beforeCount - remainingCount;
    await store.persist();
    if (blobsToDelete.length > 0) {
      await Promise.all(blobsToDelete.map((b) => store.deleteBlob(b)));
    }
    broadcastSse('clip:cleared', { removedCount, remainingCount });
    return res.status(200).json({ cleared: true, removedCount, remainingCount });
  });

  app.post(
    '/share',
    sameOriginGuard,
    rateLimitWrites,
    express.raw({
      type: ['multipart/form-data', 'application/x-www-form-urlencoded'],
      limit: '10mb'
    }),
    async (req, res) => {
      if (tokenAuth.isEnabled && !tokenAuth.isAuthenticated(req)) {
        return res.redirect(303, '/?auth=required');
      }

      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      let fields = {};
      let file = null;

      if (contentType.includes('multipart/form-data') && Buffer.isBuffer(req.body)) {
        ({ fields, file } = parseMultipartShare(req.body, req.headers['content-type']));
      } else if (contentType.includes('application/x-www-form-urlencoded') && Buffer.isBuffer(req.body)) {
        const params = new URLSearchParams(req.body.toString('utf8'));
        for (const [k, v] of params.entries()) {
          fields[k] = v;
        }
      }

      let detected = null;
      let cleanLabel = sanitizeShortString(fields.title, MAX_LABEL_LENGTH, '') || '';

      if (file && file.buffer && file.buffer.length > 0) {
        const normalizedMime = file.mime === 'image/jpg' ? 'image/jpeg' : file.mime;
        if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(normalizedMime)) {
          return res.redirect(303, '/?shared=error');
        }
        if (!verifyImageMagicBytes(file.buffer, normalizedMime)) {
          return res.redirect(303, '/?shared=error');
        }
        detected = {
          type: 'image',
          content: '',
          imageBuffer: file.buffer,
          imageMime: normalizedMime,
          imageExt: mimeToExt(normalizedMime),
          otp: null,
          url: null
        };
        if (!cleanLabel) {
          cleanLabel = sanitizeShortString(file.filename, MAX_LABEL_LENGTH, '') || 'Shared image';
        }
      } else {
        const parts = [fields.url, fields.text, fields.title]
          .map((v) => (typeof v === 'string' ? v.trim() : ''))
          .filter(Boolean);
        const deduped = [...new Set(parts)].join('\n');
        if (!deduped) {
          return res.redirect(303, '/?shared=error');
        }
        detected = detectClipMetadata(deduped);
        if (detected.error) {
          return res.redirect(303, '/?shared=error');
        }
        if (fields.title && fields.title !== deduped && !cleanLabel) {
          cleanLabel = sanitizeShortString(fields.title, MAX_LABEL_LENGTH, '') || '';
        }
      }

      await saveNewClip({
        detected,
        label: cleanLabel,
        device: 'Mobile Share',
        pinned: false,
        ttlSpec: { mode: 'auto', seconds: null }
      });

      return res.redirect(303, '/?shared=1');
    }
  );

  app.use('/api', (req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  app.use(
    express.static(publicDir, {
      etag: true,
      maxAge: 0,
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('sw.js') || filePath.endsWith('manifest.json')) {
          res.setHeader('Cache-Control', 'no-cache');
        }
      }
    })
  );

  app.get('/', (req, res) => {
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  app.use((req, res) => {
    res.status(404).json({ error: 'Not found.' });
  });

  app.closeAllSse = () => {
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // Ignore closed socket errors.
      }
    }
    sseClients.clear();
  };

  app.stopTimers = () => {
    if (expiryTimer) {
      clearInterval(expiryTimer);
    }
  };

  app.flushStorage = () => store.flush();

  return app;
}

function startServer(port = Number(process.env.PORT) || 3220, host = process.env.HOST || '127.0.0.1', options = {}) {
  const app = createApp(options);
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, () => {
      resolve({ app, server, port: server.address().port, host });
    });
    server.on('error', reject);
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3220;
  const host = process.env.HOST || '127.0.0.1';
  startServer(port, host)
    .then(({ app, server, port: boundPort, host: boundHost }) => {
      console.log(`ClipDrop listening on http://${boundHost}:${boundPort}`);
      let shuttingDown = false;
      const shutdown = async () => {
        if (shuttingDown) return;
        shuttingDown = true;
        app.stopTimers();
        app.closeAllSse();
        server.close(async () => {
          await app.flushStorage();
          process.exit(0);
        });
        setTimeout(async () => {
          await app.flushStorage();
          process.exit(0);
        }, 3000).unref();
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('Failed to start ClipDrop:', err);
      process.exit(1);
    });
}

module.exports = {
  createApp,
  startServer,
  detectClipMetadata,
  extractOtp,
  extractSafeUrl,
  isValidUuidV4
};
