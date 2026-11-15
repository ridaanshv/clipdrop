'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { startServer, isValidUuidV4 } = require('../server');

function request(port, method, reqPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload =
      body === null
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
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: reqHeaders
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {
            // non-JSON response
          }
          resolve({ status: res.statusCode, headers: res.headers, raw, json });
        });
      }
    );

    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function openSseClient(port) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/stream'
      },
      (res) => {
        let buffer = '';
        const events = [];
        const waiters = [];

        res.on('data', (chunk) => {
          buffer += chunk.toString('utf8');
          const parts = buffer.split('\n\n');
          buffer = parts.pop();
          for (const part of parts) {
            const line = part
              .split('\n')
              .find((l) => l.startsWith('data: '));
            if (line) {
              const data = JSON.parse(line.slice(6));
              if (waiters.length > 0) {
                const w = waiters.shift();
                w(data);
              } else {
                events.push(data);
              }
            }
          }
        });

        resolve({
          status: res.statusCode,
          headers: res.headers,
          nextEvent(timeoutMs = 3000) {
            if (events.length > 0) return Promise.resolve(events.shift());
            return new Promise((resWait, rejWait) => {
              const timer = setTimeout(() => {
                rejWait(new Error('Timed out waiting for SSE event'));
              }, timeoutMs);
              waiters.push((data) => {
                clearTimeout(timer);
                resWait(data);
              });
            });
          },
          close() {
            req.destroy();
          }
        });
      }
    );
    req.on('error', reject);
  });
}

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipdrop-test-'));
  const dataFile = path.join(tmpDir, 'clips.json');
  const { app, server, port } = await startServer({ port: 0, dataFile });

  const tests = [];
  function test(name, fn) {
    tests.push({ name, fn });
  }

  let createdTextId = null;
  let createdPinnedId = null;

  // =========================================================================
  // 1. Core CRUD & Lifecycle (10 tests)
  // =========================================================================
  test('1.1 GET /api/health returns 200 and uptime/count', async () => {
    const res = await request(port, 'GET', '/api/health');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.json.ok, true);
    assert.strictEqual(typeof res.json.uptime, 'number');
    assert.strictEqual(res.json.count, 0);
  });

  test('1.2 POST /api/clips creates plain text clip', async () => {
    const res = await request(port, 'POST', '/api/clips', {
      text: 'Hello from Windows 11 PC',
      device: 'Windows 11 PC',
      ttlMinutes: 1440
    });
    assert.strictEqual(res.status, 201);
    assert.ok(isValidUuidV4(res.json.id));
    assert.strictEqual(res.json.text, 'Hello from Windows 11 PC');
    assert.strictEqual(res.json.pinned, false);
    assert.strictEqual(res.json.otp, null);
    assert.strictEqual(res.json.isUrl, false);
    createdTextId = res.json.id;
  });

  test('1.3 POST /api/clips creates OTP clip', async () => {
    const res = await request(port, 'POST', '/api/clips', {
      text: 'Your code is 482910',
      ttlMinutes: 15
    });
    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.json.otp, '482910');
  });

  test('1.4 POST /api/clips creates URL clip', async () => {
    const res = await request(port, 'POST', '/api/clips', {
      text: 'https://tailscale.com/kb/1312/serve'
    });
    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.json.isUrl, true);
  });

  test('1.5 GET /api/clips returns active clips', async () => {
    const res = await request(port, 'GET', '/api/clips');
    assert.strictEqual(res.status, 200);
    assert.ok(Array.isArray(res.json));
    assert.strictEqual(res.json.length, 3);
  });

  test('1.6 PATCH /api/clips/:id/pin toggles pinned ON', async () => {
    const res = await request(port, 'PATCH', `/api/clips/${createdTextId}/pin`);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.json.pinned, true);
    assert.strictEqual(res.json.expiresAt, null);
    createdPinnedId = res.json.id;
  });

  test('1.7 PATCH /api/clips/:id/pin toggles pinned OFF', async () => {
    const res = await request(port, 'PATCH', `/api/clips/${createdPinnedId}/pin`);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.json.pinned, false);
    assert.ok(typeof res.json.expiresAt === 'number' && res.json.expiresAt > Date.now());
    // Re-pin for sweep test
    await request(port, 'PATCH', `/api/clips/${createdPinnedId}/pin`);
  });

  test('1.8 DELETE /api/clips/:id deletes single clip', async () => {
    const extra = await request(port, 'POST', '/api/clips', { text: 'to delete' });
    const del = await request(port, 'DELETE', `/api/clips/${extra.json.id}`);
    assert.strictEqual(del.status, 200);
    assert.strictEqual(del.json.ok, true);
    const delAgain = await request(port, 'DELETE', `/api/clips/${extra.json.id}`);
    assert.strictEqual(delAgain.status, 404);
  });

  test('1.9 DELETE /api/clips?scope=unpinned sweeps unpinned while preserving pinned', async () => {
    const sweep = await request(port, 'DELETE', '/api/clips?scope=unpinned');
    assert.strictEqual(sweep.status, 200);
    assert.strictEqual(sweep.json.removed, 2);
    const list = await request(port, 'GET', '/api/clips');
    assert.strictEqual(list.json.length, 1);
    assert.strictEqual(list.json[0].id, createdPinnedId);
  });

  test('1.10 TTL expiry auto-pruning removes expired clips', async () => {
    const raw = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    raw.push({
      id: '11111111-1111-4111-8111-111111111111',
      text: 'expired clip',
      image: null,
      otp: null,
      isUrl: false,
      pinned: false,
      device: 'Test',
      createdAt: Date.now() - 100000,
      expiresAt: Date.now() - 1000
    });
    fs.writeFileSync(dataFile, JSON.stringify(raw));

    const list = await request(port, 'GET', '/api/clips');
    assert.strictEqual(list.status, 200);
    assert.strictEqual(list.json.some((c) => c.text === 'expired clip'), false);
  });

  // =========================================================================
  // 2. Smart Detection Accuracy (8 tests)
  // =========================================================================
  test('2.1 Extracts 4-digit OTP', async () => {
    const res = await request(port, 'POST', '/api/clips', { text: 'Code: 1234' });
    assert.strictEqual(res.json.otp, '1234');
  });

  test('2.2 Extracts 6-digit OTP', async () => {
    const res = await request(port, 'POST', '/api/clips', { text: 'Your login code is 908172' });
    assert.strictEqual(res.json.otp, '908172');
  });

  test('2.3 Extracts 8-digit OTP', async () => {
    const res = await request(port, 'POST', '/api/clips', { text: 'OTP-87654321' });
    assert.strictEqual(res.json.otp, '87654321');
  });

  test('2.4 Ignores 9+ digit strings', async () => {
    const res = await request(port, 'POST', '/api/clips', { text: 'Order 123456789' });
    assert.strictEqual(res.json.otp, null);
  });

  test('2.5 Detects valid https:// URL', async () => {
    const res = await request(port, 'POST', '/api/clips', { text: 'https://example.com/a?b=1' });
    assert.strictEqual(res.json.isUrl, true);
  });

  test('2.6 Detects valid http:// URL', async () => {
    const res = await request(port, 'POST', '/api/clips', { text: 'http://127.0.0.1:3220' });
    assert.strictEqual(res.json.isUrl, true);
  });

  test('2.7 Rejects javascript:alert(1) as URL', async () => {
    const res = await request(port, 'POST', '/api/clips', { text: 'javascript:alert(1)' });
    assert.strictEqual(res.json.isUrl, false);
  });

  test('2.8 Rejects data:text/html as URL', async () => {
    const res = await request(port, 'POST', '/api/clips', { text: 'data:text/html,<script>alert(1)</script>' });
    assert.strictEqual(res.json.isUrl, false);
  });

  // =========================================================================
  // 3. SSE Real-Time Broadcast (5 tests)
  // =========================================================================
  let sseClient = null;
  let sseClipId = null;

  test('3.1 GET /api/stream returns text/event-stream headers', async () => {
    sseClient = await openSseClient(port);
    assert.strictEqual(sseClient.status, 200);
    assert.ok(sseClient.headers['content-type'].includes('text/event-stream'));
  });

  test('3.2 SSE pushes initial clip list on connect', async () => {
    const initial = await sseClient.nextEvent();
    assert.ok(Array.isArray(initial));
  });

  test('3.3 SSE pushes live update on POST /api/clips', async () => {
    const p = sseClient.nextEvent();
    const created = await request(port, 'POST', '/api/clips', { text: 'SSE live clip' });
    sseClipId = created.json.id;
    const pushed = await p;
    assert.ok(pushed.some((c) => c.id === sseClipId));
  });

  test('3.4 SSE pushes live update on PATCH /api/clips/:id/pin', async () => {
    const p = sseClient.nextEvent();
    await request(port, 'PATCH', `/api/clips/${sseClipId}/pin`);
    const pushed = await p;
    const found = pushed.find((c) => c.id === sseClipId);
    assert.strictEqual(found.pinned, true);
  });

  test('3.5 SSE pushes live update on DELETE /api/clips/:id', async () => {
    const p = sseClient.nextEvent();
    await request(port, 'DELETE', `/api/clips/${sseClipId}`);
    const pushed = await p;
    assert.strictEqual(pushed.some((c) => c.id === sseClipId), false);
    sseClient.close();
  });

  // =========================================================================
  // 4. XSS, Injection & Payload Attacks (10 tests)
  // =========================================================================
  test('4.1 <script>alert(1)</script> stored safely as raw text', async () => {
    const payload = '<script>alert(1)</script>';
    const res = await request(port, 'POST', '/api/clips', { text: payload });
    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.json.text, payload);
  });

  test('4.2 Attribute injection payload stored safely as literal text', async () => {
    const payload = '" onmouseover="alert(1)" autofocus="';
    const res = await request(port, 'POST', '/api/clips', { text: payload });
    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.json.text, payload);
  });

  test('4.3 Prototype pollution __proto__ rejected without polluting Object.prototype', async () => {
    const res = await request(
      port,
      'POST',
      '/api/clips',
      '{"__proto__":{"polluted":true},"text":"test"}'
    );
    assert.strictEqual(res.status, 400);
    assert.strictEqual(({}).polluted, undefined);
  });

  test('4.4 Prototype pollution constructor key rejected', async () => {
    const res = await request(
      port,
      'POST',
      '/api/clips',
      '{"constructor":{"prototype":{"polluted":true}},"text":"test"}'
    );
    assert.strictEqual(res.status, 400);
  });

  test('4.5 Oversized text (>20,000 chars) rejected with 400', async () => {
    const res = await request(port, 'POST', '/api/clips', { text: 'a'.repeat(20001) });
    assert.strictEqual(res.status, 400);
  });

  test('4.6 Invalid ttlMinutes rejected with 400', async () => {
    const r1 = await request(port, 'POST', '/api/clips', { text: 'bad ttl', ttlMinutes: -5 });
    const r2 = await request(port, 'POST', '/api/clips', { text: 'bad ttl', ttlMinutes: '15' });
    const r3 = await request(port, 'POST', '/api/clips', { text: 'bad ttl', ttlMinutes: 99999 });
    assert.strictEqual(r1.status, 400);
    assert.strictEqual(r2.status, 400);
    assert.strictEqual(r3.status, 400);
  });

  test('4.7 Empty clip (no text and no image) rejected with 400', async () => {
    const res = await request(port, 'POST', '/api/clips', { text: '   ', image: null });
    assert.strictEqual(res.status, 400);
  });

  test('4.8 SVG image data URI rejected with 400', async () => {
    const svg = 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+';
    const res = await request(port, 'POST', '/api/clips', { image: svg });
    assert.strictEqual(res.status, 400);
  });

  test('4.9 Valid PNG data URI accepted with 201', async () => {
    const png1x1 =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const res = await request(port, 'POST', '/api/clips', { image: png1x1 });
    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.json.image, png1x1);
  });

  test('4.10 Oversized JSON payload (>6mb) rejected with 413', async () => {
    const huge = JSON.stringify({ text: 'x'.repeat(6.2 * 1024 * 1024) });
    const res = await request(port, 'POST', '/api/clips', huge);
    assert.strictEqual(res.status, 413);
  });

  // =========================================================================
  // 5. Path Traversal & Malformed IDs (6 tests)
  // =========================================================================
  test('5.1 DELETE /api/clips/../../package.json rejected', async () => {
    const res = await request(port, 'DELETE', '/api/clips/../../package.json');
    assert.ok(res.status === 400 || res.status === 404);
  });

  test('5.2 Non-UUID :id rejected with 400', async () => {
    const res = await request(port, 'DELETE', '/api/clips/not-a-valid-uuid');
    assert.strictEqual(res.status, 400);
  });

  test('5.3 Encoded traversal %2e%2e rejected with 400', async () => {
    const res = await request(port, 'GET', '/api/clips/%2e%2e/server.js');
    assert.strictEqual(res.status, 400);
  });

  test('5.4 Null byte in path rejected with 400', async () => {
    const res = await request(port, 'GET', '/api/clips/abc%00def');
    assert.strictEqual(res.status, 400);
  });

  test('5.5 Static file traversal /../server.js blocked', async () => {
    const res = await request(port, 'GET', '/../server.js');
    assert.ok(res.status === 400 || res.status === 403 || res.status === 404);
  });

  test('5.6 Invalid JSON body handled cleanly with 400', async () => {
    const res = await request(port, 'POST', '/api/clips', '{bad json');
    assert.strictEqual(res.status, 400);
    assert.ok(res.json && res.json.error);
  });

  // =========================================================================
  // 6. Security Headers & Rate Limiting (6 tests)
  // =========================================================================
  test('6.1 Strict CSP header present without unsafe-inline', async () => {
    const res = await request(port, 'GET', '/');
    assert.strictEqual(res.status, 200);
    const csp = res.headers['content-security-policy'];
    assert.ok(csp && csp.includes("script-src 'self'"));
    assert.ok(!csp.includes('unsafe-inline'));
  });

  test('6.2 X-Content-Type-Options: nosniff present', async () => {
    const res = await request(port, 'GET', '/api/health');
    assert.strictEqual(res.headers['x-content-type-options'], 'nosniff');
  });

  test('6.3 X-Frame-Options: DENY present', async () => {
    const res = await request(port, 'GET', '/');
    assert.strictEqual(res.headers['x-frame-options'], 'DENY');
  });

  test('6.4 Referrer-Policy and Cross-Origin-Resource-Policy present', async () => {
    const res = await request(port, 'GET', '/');
    assert.strictEqual(res.headers['referrer-policy'], 'no-referrer');
    assert.strictEqual(res.headers['cross-origin-resource-policy'], 'same-origin');
  });

  test('6.5 PWA manifest.json & sw.js served with correct MIME types', async () => {
    const manifest = await request(port, 'GET', '/manifest.json');
    const sw = await request(port, 'GET', '/sw.js');
    assert.strictEqual(manifest.status, 200);
    assert.ok(manifest.headers['content-type'].includes('application/manifest+json'));
    assert.strictEqual(sw.status, 200);
    assert.ok(sw.headers['content-type'].includes('application/javascript'));
  });

  test('6.6 Burst >60 writes triggers 429 Too Many Requests', async () => {
    const rlDataFile = path.join(tmpDir, 'rl-clips.json');
    const rlInstance = await startServer({ port: 0, dataFile: rlDataFile });
    try {
      let got429 = false;
      for (let i = 0; i < 65; i++) {
        const res = await request(rlInstance.port, 'POST', '/api/clips', { text: `burst ${i}` });
        if (res.status === 429) {
          got429 = true;
          break;
        }
      }
      assert.strictEqual(got429, true);
    } finally {
      rlInstance.app.locals.stopPruner();
      rlInstance.app.locals.closeSse();
      await new Promise((r) => rlInstance.server.close(r));
    }
  });

  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log(`  PASS  ${t.name}`);
    } catch (err) {
      failed++;
      console.error(`  FAIL  ${t.name}`);
      console.error(`        ${err.stack || err.message}`);
    }
  }

  app.locals.stopPruner();
  app.locals.closeSse();
  await new Promise((r) => server.close(r));
  fs.rmSync(tmpDir, { recursive: true, force: true });

  console.log(`\nResults: ${passed} passed, ${failed} failed (total ${tests.length})`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error('Test runner crashed:', err);
  process.exit(1);
});
