'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { startServer, createApp } = require('../server');

const VALID_TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

let serverInstance;
let baseUrl;
let tempDir;
let dataFile;

function requestJson(urlPath, { method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, baseUrl);
    const payload =
      body === undefined
        ? null
        : typeof body === 'string'
        ? body
        : JSON.stringify(body);

    const reqHeaders = { ...headers };
    if (payload !== null && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    if (payload !== null) {
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(
      url,
      { method, headers: reqHeaders },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          const text = raw.toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // Non-JSON response
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text,
            json,
            buffer: raw
          });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipdrop-test-'));
  dataFile = path.join(tempDir, 'clips.json');
  const started = await startServer(0, '127.0.0.1', {
    dataFile,
    rateLimitMax: 500, // High limit for general suite; dedicated test checks 60/min
    rateLimitWindowMs: 60000
  });
  serverInstance = started;
  baseUrl = `http://127.0.0.1:${started.port}`;
});

after(async () => {
  if (serverInstance) {
    serverInstance.app.stopTimers?.();
    serverInstance.app.closeAllSse();
    await serverInstance.app.flushStorage?.();
    await new Promise((resolve) => serverInstance.server.close(resolve));
  }
  if (tempDir && fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

// 1-10: Core API & CRUD Lifecycle Tests

test('01. GET /api/health returns 200 OK with service metadata', async () => {
  const res = await requestJson('/api/health');
  assert.equal(res.status, 200);
  assert.equal(res.json.status, 'ok');
  assert.equal(res.json.service, 'clipdrop');
  assert.equal(typeof res.json.uptime, 'number');
});

test('02. POST /api/clips creates a plain text clip with UUID v4', async () => {
  const res = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: 'Hello from Windows 11', label: 'Greeting', device: 'test-pc' }
  });
  assert.equal(res.status, 201);
  assert.equal(res.json.clip.type, 'text');
  assert.equal(res.json.clip.content, 'Hello from Windows 11');
  assert.equal(res.json.clip.label, 'Greeting');
  assert.equal(res.json.clip.device, 'test-pc');
  assert.match(res.json.clip.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
});

test('03. GET /api/clips lists created clips newest first', async () => {
  await requestJson('/api/clips', {
    method: 'POST',
    body: { content: 'Second clip item' }
  });
  const res = await requestJson('/api/clips');
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.json.clips));
  assert.ok(res.json.clips.length >= 2);
  assert.equal(res.json.clips[0].content, 'Second clip item');
});

test('04. GET /api/clips/latest returns the most recent clip', async () => {
  const res = await requestJson('/api/clips/latest');
  assert.equal(res.status, 200);
  assert.equal(res.json.clip.content, 'Second clip item');
});

test('05. GET /api/clips/:id fetches a specific clip by UUID v4', async () => {
  const created = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: 'Lookup target clip' }
  });
  const id = created.json.clip.id;
  const res = await requestJson(`/api/clips/${id}`);
  assert.equal(res.status, 200);
  assert.equal(res.json.clip.id, id);
  assert.equal(res.json.clip.content, 'Lookup target clip');
});

test('06. PATCH /api/clips/:id toggles pinned status and updates label', async () => {
  const created = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: 'Pin me please' }
  });
  const id = created.json.clip.id;
  const patched = await requestJson(`/api/clips/${id}`, {
    method: 'PATCH',
    body: { pinned: true, label: 'Important Note' }
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.clip.pinned, true);
  assert.equal(patched.json.clip.label, 'Important Note');
});

test('07. GET /api/clips?pinned=true filters only pinned clips', async () => {
  const res = await requestJson('/api/clips?pinned=true');
  assert.equal(res.status, 200);
  assert.ok(res.json.clips.length >= 1);
  assert.ok(res.json.clips.every((c) => c.pinned === true));
});

test('08. GET /api/clips?q= filters clips by search query', async () => {
  const res = await requestJson('/api/clips?q=Important');
  assert.equal(res.status, 200);
  assert.ok(res.json.clips.some((c) => c.label === 'Important Note'));
});

test('09. DELETE /api/clips/:id removes a single clip and returns 404 thereafter', async () => {
  const created = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: 'Temporary clip to delete' }
  });
  const id = created.json.clip.id;
  const delRes = await requestJson(`/api/clips/${id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.json.deleted, true);

  const checkRes = await requestJson(`/api/clips/${id}`);
  assert.equal(checkRes.status, 404);
});

test('10. DELETE /api/clips clears unpinned clips while preserving pinned clips', async () => {
  const clearRes = await requestJson('/api/clips', { method: 'DELETE' });
  assert.equal(clearRes.status, 200);
  assert.equal(clearRes.json.cleared, true);

  const listRes = await requestJson('/api/clips');
  assert.ok(listRes.json.clips.length >= 1);
  assert.ok(listRes.json.clips.every((c) => c.pinned === true));
});

// 11-18: Smart OTP, URL, and Screenshot Detection Tests

test('11. Detects standalone 6-digit OTP code', async () => {
  const res = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: '492817' }
  });
  assert.equal(res.status, 201);
  assert.equal(res.json.clip.type, 'otp');
  assert.equal(res.json.clip.otp, '492817');
});

test('12. Detects contextual OTP in SMS verification message', async () => {
  const res = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: 'Your HDFC Bank verification OTP code is 739104. Do not share.' }
  });
  assert.equal(res.status, 201);
  assert.equal(res.json.clip.type, 'otp');
  assert.equal(res.json.clip.otp, '739104');
});

test('13. Detects OTP when code appears before keyword', async () => {
  const res = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: '884210 is your GitHub authentication code.' }
  });
  assert.equal(res.status, 201);
  assert.equal(res.json.clip.type, 'otp');
  assert.equal(res.json.clip.otp, '884210');
});

test('14. Detects standalone HTTPS URL as type=url', async () => {
  const res = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: 'https://example-host.ts.net:8443/api/health' }
  });
  assert.equal(res.status, 201);
  assert.equal(res.json.clip.type, 'url');
  assert.equal(res.json.clip.url, 'https://example-host.ts.net:8443/api/health');
});

test('15. Extracts embedded URL inside text message', async () => {
  const res = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: 'Check out the repo at https://github.com/ridaanshv/clipdrop right now!' }
  });
  assert.equal(res.status, 201);
  assert.equal(res.json.clip.url, 'https://github.com/ridaanshv/clipdrop');
});

test('16. Detects valid base64 PNG data URI as type=image', async () => {
  const res = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: VALID_TINY_PNG, label: 'Tiny Screenshot' }
  });
  assert.equal(res.status, 201);
  assert.equal(res.json.clip.type, 'image');
  assert.ok(res.json.clip.content.startsWith('data:image/png;base64,'));
});

test('17. Normalizes data:image/jpg;base64 to data:image/jpeg;base64', async () => {
  const fakeJpg = 'data:image/jpg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';
  const res = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: fakeJpg }
  });
  assert.equal(res.status, 201);
  assert.equal(res.json.clip.type, 'image');
  assert.ok(res.json.clip.content.startsWith('data:image/jpeg;base64,'));
});

test('18. GET /api/clips?type=otp returns only OTP clips', async () => {
  const res = await requestJson('/api/clips?type=otp');
  assert.equal(res.status, 200);
  assert.ok(res.json.clips.length >= 3);
  assert.ok(res.json.clips.every((c) => c.type === 'otp'));
});

// 19-25: Real-Time SSE Streaming & Atomic Persistence Tests

test('19. GET /api/stream establishes SSE connection and emits connected event', async () => {
  const eventText = await new Promise((resolve, reject) => {
    const req = http.get(`${baseUrl}/api/stream`, (res) => {
      assert.equal(res.statusCode, 200);
      assert.match(res.headers['content-type'], /text\/event-stream/);
      res.once('data', (chunk) => {
        req.destroy();
        resolve(chunk.toString('utf8'));
      });
    });
    req.on('error', reject);
  });
  assert.match(eventText, /event: connected/);
});

test('20. SSE stream broadcasts clip:created in real time when a clip is posted', async () => {
  const receivedPromise = new Promise((resolve, reject) => {
    const req = http.get(`${baseUrl}/api/stream`, (res) => {
      let buffer = '';
      res.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        if (buffer.includes('event: clip:created')) {
          req.destroy();
          resolve(buffer);
        }
      });
    });
    req.on('error', reject);
    setTimeout(() => {
      requestJson('/api/clips', {
        method: 'POST',
        body: { content: 'Live SSE broadcast test 991234' }
      }).catch(reject);
    }, 40);
  });

  const rawEvent = await receivedPromise;
  assert.match(rawEvent, /event: clip:created/);
  assert.match(rawEvent, /Live SSE broadcast test 991234/);
});

test('21. SSE stream broadcasts clip:updated when a clip is patched', async () => {
  const created = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: 'SSE update target' }
  });
  const clipId = created.json.clip.id;

  const receivedPromise = new Promise((resolve, reject) => {
    const req = http.get(`${baseUrl}/api/stream`, (res) => {
      let buffer = '';
      res.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        if (buffer.includes('event: clip:updated')) {
          req.destroy();
          resolve(buffer);
        }
      });
    });
    req.on('error', reject);
    setTimeout(() => {
      requestJson(`/api/clips/${clipId}`, {
        method: 'PATCH',
        body: { label: 'Updated via SSE' }
      }).catch(reject);
    }, 40);
  });

  const rawEvent = await receivedPromise;
  assert.match(rawEvent, /event: clip:updated/);
  assert.match(rawEvent, /Updated via SSE/);
});

test('22. SSE stream broadcasts clip:deleted when a clip is deleted', async () => {
  const created = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: 'SSE delete target' }
  });
  const clipId = created.json.clip.id;

  const receivedPromise = new Promise((resolve, reject) => {
    const req = http.get(`${baseUrl}/api/stream`, (res) => {
      let buffer = '';
      res.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        if (buffer.includes('event: clip:deleted')) {
          req.destroy();
          resolve(buffer);
        }
      });
    });
    req.on('error', reject);
    setTimeout(() => {
      requestJson(`/api/clips/${clipId}`, { method: 'DELETE' }).catch(reject);
    }, 40);
  });

  const rawEvent = await receivedPromise;
  assert.match(rawEvent, /event: clip:deleted/);
  assert.ok(rawEvent.includes(clipId));
});

test('23. Atomic persistence writes valid JSON to data/clips.json without leftover .tmp files', async () => {
  await requestJson('/api/clips', {
    method: 'POST',
    body: { content: 'Disk persistence verification' }
  });
  const rawDisk = fs.readFileSync(dataFile, 'utf8');
  const parsed = JSON.parse(rawDisk);
  assert.ok(Array.isArray(parsed));
  assert.ok(parsed.some((c) => c.content === 'Disk persistence verification'));

  const filesInTempDir = fs.readdirSync(tempDir);
  const tmpLeftovers = filesInTempDir.filter((f) => f.endsWith('.tmp'));
  assert.equal(tmpLeftovers.length, 0);
});

test('24. Concurrent POST writes serialize cleanly without corrupting clips.json', async () => {
  const writes = Array.from({ length: 10 }, (_, idx) =>
    requestJson('/api/clips', {
      method: 'POST',
      body: { content: `Concurrent clip #${idx}` }
    })
  );
  const results = await Promise.all(writes);
  assert.ok(results.every((r) => r.status === 201));

  const parsed = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  for (let idx = 0; idx < 10; idx++) {
    assert.ok(parsed.some((c) => c.content === `Concurrent clip #${idx}`));
  }
});

test('25. Recovers gracefully if data/clips.json is corrupted on startup', async () => {
  const corruptFile = path.join(tempDir, 'corrupt-clips.json');
  fs.writeFileSync(corruptFile, '{not valid json!!!', 'utf8');
  const app = createApp({ dataFile: corruptFile });
  assert.ok(app);
  const repaired = JSON.parse(fs.readFileSync(corruptFile, 'utf8'));
  assert.deepEqual(repaired, []);
});

// 26-39: Security Hardening & Attack Simulation Tests

test('26. Enforces strict Content-Security-Policy without unsafe-inline or unsafe-eval', async () => {
  const res = await requestJson('/api/health');
  const csp = res.headers['content-security-policy'];
  assert.ok(csp, 'CSP header must be present');
  assert.ok(csp.includes("default-src 'self'"));
  assert.ok(csp.includes("script-src 'self'"));
  assert.ok(csp.includes("style-src 'self'"));
  assert.ok(!csp.includes('unsafe-inline'), 'CSP must not allow unsafe-inline');
  assert.ok(!csp.includes('unsafe-eval'), 'CSP must not allow unsafe-eval');
});

test('27. Sets X-Content-Type-Options, X-Frame-Options, Referrer-Policy, and strips X-Powered-By', async () => {
  const res = await requestJson('/api/health');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(res.headers['x-frame-options'], 'DENY');
  assert.equal(res.headers['referrer-policy'], 'no-referrer');
  assert.equal(res.headers['cross-origin-resource-policy'], 'same-origin');
  assert.equal(res.headers['x-powered-by'], undefined);
});

test('28. Rejects SVG data URI (data:image/svg+xml) to prevent stored XSS', async () => {
  const svgXss =
    'data:image/svg+xml;base64,' +
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>').toString('base64');
  const res = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: svgXss }
  });
  assert.equal(res.status, 400);
  assert.match(res.json.error, /SVG/i);
});

test('29. Rejects javascript: URI scheme when submitted as type=url and never sets clip.url to javascript:', async () => {
  const res1 = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: 'javascript:alert(document.cookie)', type: 'url' }
  });
  assert.equal(res1.status, 400);

  const res2 = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: 'javascript:alert(1)' }
  });
  assert.equal(res2.status, 201);
  assert.equal(res2.json.clip.type, 'text');
  assert.equal(res2.json.clip.url, null);
});

test('30. Rejects prototype pollution payloads (__proto__, constructor, prototype)', async () => {
  const rawPayload = '{"content":"test","__proto__":{"polluted":true}}';
  const res = await requestJson('/api/clips', {
    method: 'POST',
    body: rawPayload
  });
  assert.equal(res.status, 400);
  assert.equal(({}).polluted, undefined);
});

test('31. Rejects non-string content payloads (objects, arrays, numbers)', async () => {
  const resObj = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: { nested: 'evil' } }
  });
  assert.equal(resObj.status, 400);

  const resArr = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: ['array'] }
  });
  assert.equal(resArr.status, 400);
});

test('32. Rejects empty or whitespace-only content', async () => {
  const res = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: '    \n\t  ' }
  });
  assert.equal(res.status, 400);
});

test('33. Rejects null bytes (\\0) in content, label, or device', async () => {
  const res1 = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: 'hello\0world' }
  });
  assert.equal(res1.status, 400);

  const res2 = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: 'clean text', label: 'bad\0label' }
  });
  assert.equal(res2.status, 400);
});

test('34. Rejects invalid UUID v4 on GET, PATCH, and DELETE /api/clips/:id', async () => {
  const badIds = [
    'not-a-uuid',
    '12345',
    '00000000-0000-1000-8000-000000000000', // UUID v1, not v4
    '..%2F..%2Fetc%2Fpasswd'
  ];
  for (const badId of badIds) {
    const getRes = await requestJson(`/api/clips/${badId}`);
    assert.equal(getRes.status, 400);

    const patchRes = await requestJson(`/api/clips/${badId}`, {
      method: 'PATCH',
      body: { pinned: true }
    });
    assert.equal(patchRes.status, 400);

    const delRes = await requestJson(`/api/clips/${badId}`, { method: 'DELETE' });
    assert.equal(delRes.status, 400);
  }
});

test('35. Rejects malformed JSON body with 400 Bad Request', async () => {
  const res = await requestJson('/api/clips', {
    method: 'POST',
    body: '{"content": "unterminated',
    headers: { 'Content-Type': 'application/json' }
  });
  assert.equal(res.status, 400);
  assert.match(res.json.error, /Malformed JSON/i);
});

test('36. Rejects oversized text content (> 100 KB) with 400 Bad Request', async () => {
  const hugeText = 'A'.repeat(105 * 1024);
  const res = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: hugeText }
  });
  assert.equal(res.status, 400);
  assert.match(res.json.error, /maximum allowed length/i);
});

test('37. Rejects invalid clip type parameter', async () => {
  const res = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: 'Valid text', type: 'executable' }
  });
  assert.equal(res.status, 400);
});

test('38. Enforces 60 writes/min rate limit and returns 429 Too Many Requests on 61st write', async () => {
  const rlFile = path.join(tempDir, 'ratelimit-clips.json');
  const rlServer = await startServer(0, '127.0.0.1', {
    dataFile: rlFile,
    rateLimitMax: 60,
    rateLimitWindowMs: 60000
  });

  try {
    const rlBase = `http://127.0.0.1:${rlServer.port}`;
    for (let i = 1; i <= 60; i++) {
      const r = await fetch(`${rlBase}/api/clips`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: `Write #${i}` })
      });
      assert.equal(r.status, 201);
    }

    // 61st write must be blocked with 429
    const blocked = await fetch(`${rlBase}/api/clips`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Write #61' })
    });
    assert.equal(blocked.status, 429);
    assert.ok(blocked.headers.get('retry-after'));

    // Read requests (GET) must still succeed while write-limited
    const health = await fetch(`${rlBase}/api/health`);
    assert.equal(health.status, 200);
  } finally {
    rlServer.app.closeAllSse();
    await new Promise((resolve) => rlServer.server.close(resolve));
  }
});

test('39. DELETE /api/clips?all=true removes both pinned and unpinned clips', async () => {
  await requestJson('/api/clips', {
    method: 'POST',
    body: { content: 'Pinned item', pinned: true }
  });
  const res = await requestJson('/api/clips?all=true', { method: 'DELETE' });
  assert.equal(res.status, 200);
  assert.equal(res.json.remainingCount, 0);
});

// 40-45: PWA Frontend, Manifest, Service Worker, and Generated Icons Tests

test('40. GET / serves index.html with zero inline scripts or inline styles', async () => {
  const res = await requestJson('/');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /text\/html/);
  assert.ok(res.text.includes('<script src="/app.js" defer></script>'));
  assert.ok(!res.text.includes('style='), 'index.html must not contain inline style attributes');
  assert.ok(!res.text.includes('onclick='), 'index.html must not contain inline event handlers');
});

test('41. GET /manifest.json serves valid PWA manifest with 192 and 512 icons', async () => {
  const res = await requestJson('/manifest.json');
  assert.equal(res.status, 200);
  assert.equal(res.json.short_name, 'ClipDrop');
  assert.equal(res.json.display, 'standalone');
  assert.equal(res.json.icons.length, 2);
});

test('42. GET /sw.js serves the Service Worker script with Cache-Control: no-cache', async () => {
  const res = await requestJson('/sw.js');
  assert.equal(res.status, 200);
  assert.match(res.headers['cache-control'], /no-cache/);
  assert.ok(res.text.includes('clipdrop-shell-v1'));
});

test('43. GET /styles.css and GET /app.js serve frontend assets cleanly', async () => {
  const cssRes = await requestJson('/styles.css');
  assert.equal(cssRes.status, 200);
  assert.match(cssRes.headers['content-type'], /text\/css/);

  const jsRes = await requestJson('/app.js');
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers['content-type'], /javascript/);
});

test('44. GET /icons/icon-192.png returns a valid PNG binary', async () => {
  const res = await requestJson('/icons/icon-192.png');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /image\/png/);
  // Verify PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
  assert.equal(res.buffer[0], 0x89);
  assert.equal(res.buffer[1], 0x50);
  assert.equal(res.buffer[2], 0x4e);
  assert.equal(res.buffer[3], 0x47);
});

test('45. GET /icons/icon-512.png returns a valid PNG binary', async () => {
  const res = await requestJson('/icons/icon-512.png');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /image\/png/);
  assert.equal(res.buffer[0], 0x89);
  assert.equal(res.buffer[1], 0x50);
  assert.equal(res.buffer[2], 0x4e);
  assert.equal(res.buffer[3], 0x47);
});

// 46-48: Regression checks for URL extraction, PATCH hardening, and frontend hygiene

test('46. Preserves balanced parentheses in URLs while stripping trailing punctuation', async () => {
  const res = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: 'Read https://en.wikipedia.org/wiki/Node.js_(runtime).' }
  });
  assert.equal(res.status, 201);
  assert.equal(res.json.clip.url, 'https://en.wikipedia.org/wiki/Node.js_(runtime)');
});

test('47. Rejects prototype pollution keys in PATCH /api/clips/:id', async () => {
  const created = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: 'Patch target clip' }
  });
  const id = created.json.clip.id;
  const res = await requestJson(`/api/clips/${id}`, {
    method: 'PATCH',
    body: '{"pinned":true,"__proto__":{"pollutedPatch":true}}'
  });
  assert.equal(res.status, 400);
  assert.equal(({}).pollutedPatch, undefined);
});

test('48. Served frontend assets contain no em dashes, pill buttons, or purple gradients', async () => {
  const [htmlRes, manifestRes, cssRes, jsRes] = await Promise.all([
    requestJson('/'),
    requestJson('/manifest.json'),
    requestJson('/styles.css'),
    requestJson('/app.js')
  ]);
  for (const r of [htmlRes, manifestRes, cssRes, jsRes]) {
    assert.equal(r.status, 200);
    assert.ok(!r.text.includes('\u2014'), 'Asset must not contain em dash');
  }
  assert.ok(!/border-radius:\s*9999?px/i.test(cssRes.text), 'CSS must not use pill border-radius');
  for (const hex of ['#1e1b4b', '#4f46e5', '#a855f7']) {
    assert.ok(!cssRes.text.toLowerCase().includes(hex), `CSS must not contain ${hex}`);
  }
});

// 49-55: Workstream 1-4 & Mobile PWA Integration Tests

test('49. Stores images as binary blobs, supports ?compact=1, migrates legacy inline JSON, and cleans up blobs', async () => {
  const created = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: VALID_TINY_PNG, label: 'Blob test' }
  });
  assert.equal(created.status, 201);
  const clip = created.json.clip;
  assert.equal(clip.imageUrl, `/api/clips/${clip.id}/image`);

  const blobPath = path.join(tempDir, 'blobs', `${clip.id}.png`);
  assert.ok(fs.existsSync(blobPath), 'Blob file should exist on disk');

  const diskJson = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  const diskEntry = diskJson.find((c) => c.id === clip.id);
  assert.equal(diskEntry.content, '');
  assert.equal(diskEntry.blobFile, `${clip.id}.png`);

  const compactRes = await requestJson('/api/clips?compact=1&type=image');
  assert.equal(compactRes.status, 200);
  const compactItem = compactRes.json.clips.find((c) => c.id === clip.id);
  assert.equal(compactItem.content, '');
  assert.equal(compactItem.imageUrl, `/api/clips/${clip.id}/image`);

  const imgRes = await requestJson(clip.imageUrl);
  assert.equal(imgRes.status, 200);
  assert.match(imgRes.headers['content-type'], /image\/png/);
  assert.equal(imgRes.buffer[0], 0x89);
  assert.equal(imgRes.buffer[1], 0x50);

  const delRes = await requestJson(`/api/clips/${clip.id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  assert.ok(!fs.existsSync(blobPath), 'Blob file should be deleted when clip is deleted');

  // Startup migration from legacy inline base64 JSON
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipdrop-migrate-'));
  try {
    const legacyFile = path.join(legacyDir, 'clips.json');
    const legacyId = '11111111-1111-4111-8111-111111111111';
    fs.writeFileSync(
      legacyFile,
      JSON.stringify([{ id: legacyId, type: 'image', content: VALID_TINY_PNG, createdAt: new Date().toISOString() }])
    );
    const migratedApp = createApp({ dataFile: legacyFile, expirySweepIntervalMs: 0 });
    assert.ok(migratedApp);
    assert.ok(fs.existsSync(path.join(legacyDir, 'blobs', `${legacyId}.png`)));
    const migratedJson = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
    assert.equal(migratedJson[0].content, '');
    assert.equal(migratedJson[0].blobFile, `${legacyId}.png`);
  } finally {
    fs.rmSync(legacyDir, { recursive: true, force: true });
  }
});

test('50. Rejects spoofed image data URI whose bytes do not match PNG/JPEG/WEBP/GIF magic numbers', async () => {
  const spoofedPng = 'data:image/png;base64,' + Buffer.from('not really a png file at all').toString('base64');
  const res = await requestJson('/api/clips', {
    method: 'POST',
    body: { content: spoofedPng }
  });
  assert.equal(res.status, 400);
  assert.match(res.json.error, /signature/i);
});

test('51. Blocks cross-origin and cross-site mutating requests with 403 Forbidden', async () => {
  const badOrigin = await requestJson('/api/clips', {
    method: 'POST',
    headers: { Origin: 'https://evil.example' },
    body: { content: 'Should fail' }
  });
  assert.equal(badOrigin.status, 403);

  const badFetchSite = await requestJson('/api/clips', {
    method: 'DELETE',
    headers: { 'Sec-Fetch-Site': 'cross-site' }
  });
  assert.equal(badFetchSite.status, 403);
});

test('52. Enforces optional CLIPDROP_TOKEN auth via Bearer header and HttpOnly cookie login', async () => {
  const authDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipdrop-auth-'));
  const authServer = await startServer(0, '127.0.0.1', {
    dataFile: path.join(authDir, 'clips.json'),
    authToken: 'tailnet-secret-123',
    expirySweepIntervalMs: 0
  });
  try {
    const authBase = `http://127.0.0.1:${authServer.port}`;
    const healthRes = await fetch(`${authBase}/api/health`);
    assert.equal(healthRes.status, 200);

    const unauthRes = await fetch(`${authBase}/api/clips`);
    assert.equal(unauthRes.status, 401);

    const bearerRes = await fetch(`${authBase}/api/clips`, {
      headers: { Authorization: 'Bearer tailnet-secret-123' }
    });
    assert.equal(bearerRes.status, 200);

    const loginRes = await fetch(`${authBase}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'tailnet-secret-123' })
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get('set-cookie');
    assert.ok(setCookie && setCookie.includes('clipdrop_auth='));
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);

    const cookieVal = setCookie.split(';')[0];
    const authedRes = await fetch(`${authBase}/api/clips`, {
      headers: { Cookie: cookieVal }
    });
    assert.equal(authedRes.status, 200);
  } finally {
    authServer.app.stopTimers?.();
    authServer.app.closeAllSse();
    await new Promise((resolve) => authServer.server.close(resolve));
    fs.rmSync(authDir, { recursive: true, force: true });
  }
});

test('53. OTP clips auto-expire and get swept while pinned OTP clips stay saved', async () => {
  const ttlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipdrop-ttl-'));
  const ttlServer = await startServer(0, '127.0.0.1', {
    dataFile: path.join(ttlDir, 'clips.json'),
    defaultOtpTtlSeconds: 1,
    expirySweepIntervalMs: 0
  });
  try {
    const ttlBase = `http://127.0.0.1:${ttlServer.port}`;

    const otpRes = await fetch(`${ttlBase}/api/clips`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Your login OTP is 654321' })
    });
    const otpData = await otpRes.json();
    assert.equal(otpRes.status, 201);
    assert.ok(otpData.clip.expiresAt, 'OTP clip must receive automatic expiresAt');

    const pinOtpRes = await fetch(`${ttlBase}/api/clips`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Your backup OTP is 112233' })
    });
    const pinOtpData = await pinOtpRes.json();
    const patchRes = await fetch(`${ttlBase}/api/clips/${pinOtpData.clip.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: true })
    });
    const patched = await patchRes.json();
    assert.equal(patched.clip.expiresAt, null, 'Pinning clears expiresAt');

    await new Promise((r) => setTimeout(r, 1100));

    const listRes = await fetch(`${ttlBase}/api/clips`);
    const listData = await listRes.json();
    assert.ok(!listData.clips.some((c) => c.id === otpData.clip.id), 'Expired OTP clip should be swept');
    assert.ok(listData.clips.some((c) => c.id === pinOtpData.clip.id), 'Pinned OTP clip should stay');
  } finally {
    ttlServer.app.stopTimers?.();
    ttlServer.app.closeAllSse();
    await new Promise((resolve) => ttlServer.server.close(resolve));
    fs.rmSync(ttlDir, { recursive: true, force: true });
  }
});

test('54. Web Share Target POST /share imports shared URLs and multipart PNG images', async () => {
  const formRes = await requestJson('/share', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'title=Shared+Doc&url=https%3A%2F%2Fexample.com%2Fmobile-share'
  });
  assert.equal(formRes.status, 303);
  assert.equal(formRes.headers.location, '/?shared=1');

  const pngBytes = Buffer.from(VALID_TINY_PNG.split(',')[1], 'base64');
  const boundary = '----ClipDropShareBoundary123';
  const partHeader = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="title"\r\n\r\nPhone Shot\r\n` +
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="image"; filename="shot.png"\r\n` +
      `Content-Type: image/png\r\n\r\n`,
    'utf8'
  );
  const partFooter = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const multipartBody = Buffer.concat([partHeader, pngBytes, partFooter]);

  const mpRes = await new Promise((resolve, reject) => {
    const req = http.request(
      new URL('/share', baseUrl),
      {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': multipartBody.length
        }
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
      }
    );
    req.on('error', reject);
    req.write(multipartBody);
    req.end();
  });
  assert.equal(mpRes.status, 303);
  assert.equal(mpRes.headers.location, '/?shared=1');

  const latest = await requestJson('/api/clips/latest?compact=1');
  assert.equal(latest.status, 200);
  assert.equal(latest.json.clip.type, 'image');
  assert.equal(latest.json.clip.label, 'Phone Shot');
});

test('55. Mobile ergonomics, theme metadata, share_target, and native dialog protections are present', async () => {
  const [htmlRes, manifestRes, cssRes] = await Promise.all([
    requestJson('/'),
    requestJson('/manifest.json'),
    requestJson('/styles.css')
  ]);

  assert.ok(htmlRes.text.includes('viewport-fit=cover'));
  assert.ok(htmlRes.text.includes('<meta name="color-scheme" content="light dark" />'));
  assert.ok(htmlRes.text.includes('<dialog id="clearConfirmDialog"'));
  assert.ok(htmlRes.text.includes('<dialog id="imageLightbox"'));

  assert.equal(manifestRes.json.share_target.action, '/share');
  assert.equal(manifestRes.json.share_target.method, 'POST');

  assert.ok(cssRes.text.includes('safe-area-inset-bottom'));
  assert.ok(cssRes.text.includes('overscroll-behavior: contain'));
  assert.ok(cssRes.text.includes('font-size: 1rem'));
  assert.ok(cssRes.text.includes('keyboard-open'));
});
