'use strict';

(() => {
  const OTP_RE = /(?:^|\s|is|:|-)\b(\d{4,8})\b(?!\d)/i;
  const URL_RE = /^https?:\/\/\S+$/i;

  const state = {
    clips: [],
    filter: 'all',
    search: '',
    ttlMinutes: 1440,
    stagedImage: null,
    device: detectDefaultDevice()
  };

  // DOM refs
  const sseBadge = document.getElementById('sse-badge');
  const sseLabel = document.getElementById('sse-label');
  const deviceSelect = document.getElementById('device-select');
  const clipInput = document.getElementById('clip-input');
  const liveDetection = document.getElementById('live-detection');
  const stagedImageWrap = document.getElementById('staged-image-wrap');
  const stagedImagePreview = document.getElementById('staged-image-preview');
  const removeImageBtn = document.getElementById('remove-image-btn');
  const pasteBtn = document.getElementById('paste-btn');
  const imageFileInput = document.getElementById('image-file-input');
  const dropBtn = document.getElementById('drop-btn');
  const searchInput = document.getElementById('search-input');
  const sweepBtn = document.getElementById('sweep-btn');
  const clipsGrid = document.getElementById('clips-grid');
  const qrModal = document.getElementById('qr-modal');
  const qrCloseBtn = document.getElementById('qr-close-btn');
  const qrSvgContainer = document.getElementById('qr-svg-container');
  const qrPreviewText = document.getElementById('qr-preview-text');
  const toastContainer = document.getElementById('toast-container');

  const ttlButtons = Array.from(document.querySelectorAll('[data-ttl]'));
  const filterButtons = Array.from(document.querySelectorAll('[data-filter]'));

  function detectDefaultDevice() {
    try {
      const saved = localStorage.getItem('clipdrop_device');
      if (saved) return saved;
    } catch {
      // ignore storage errors
    }
    const ua = navigator.userAgent || '';
    if (/iPhone|iPad|iPod/i.test(ua)) return 'iPhone 14 Pro Max';
    if (/Android/i.test(ua)) return 'Android Phone';
    return 'Windows 11 PC';
  }

  function showToast(message) {
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.textContent = message;
    toastContainer.appendChild(toast);
    setTimeout(() => {
      toast.remove();
    }, 2400);
  }

  async function copyToClipboard(text, label = 'Copied to clipboard') {
    if (!text) return;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        showToast(label);
        return;
      }
    } catch {
      // fallback below
    }

    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.className = 'sr-only';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      showToast(label);
    } catch {
      showToast('Copy failed — please copy manually');
    } finally {
      ta.remove();
    }
  }

  function extractOtp(text) {
    if (!text) return null;
    const match = text.match(OTP_RE);
    return match ? match[1] : null;
  }

  function isSafeUrl(text) {
    if (!text || !URL_RE.test(text)) return false;
    try {
      const u = new URL(text);
      return u.protocol === 'http:' || u.protocol === 'https:';
    } catch {
      return false;
    }
  }

  function updateLiveDetection() {
    const text = clipInput.value.trim();
    const otp = extractOtp(text);
    const url = isSafeUrl(text);

    liveDetection.replaceChildren();
    if (!otp && !url) {
      liveDetection.classList.add('hidden');
      return;
    }

    liveDetection.classList.remove('hidden');
    if (otp) {
      const pill = document.createElement('span');
      pill.className = 'detect-pill detect-pill-otp';
      pill.textContent = `OTP Detected: ${otp}`;
      liveDetection.appendChild(pill);
    }
    if (url) {
      const pill = document.createElement('span');
      pill.className = 'detect-pill detect-pill-url';
      pill.textContent = 'Safe Link Detected';
      liveDetection.appendChild(pill);
    }
  }

  function autoExpandTextarea() {
    clipInput.style.height = 'auto';
    clipInput.style.height = `${Math.min(clipInput.scrollHeight, 280)}px`;
  }

  function setStagedImage(dataUrl) {
    state.stagedImage = dataUrl;
    if (dataUrl) {
      stagedImagePreview.src = dataUrl;
      stagedImageWrap.classList.remove('hidden');
    } else {
      stagedImagePreview.removeAttribute('src');
      stagedImageWrap.classList.add('hidden');
    }
  }

  function readImageFile(file) {
    if (!file) return;
    const allowed = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
    if (!allowed.includes(file.type)) {
      showToast('Only PNG, JPEG, WebP, or GIF images are supported');
      return;
    }
    if (file.size > 5.5 * 1024 * 1024) {
      showToast('Image exceeds 5.5 MB limit');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setStagedImage(reader.result);
      }
    };
    reader.readAsDataURL(file);
  }

  function formatRelativeTime(ts) {
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return 'just now';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    return `${Math.floor(diffHr / 24)}d ago`;
  }

  function formatExpiry(clip) {
    if (clip.pinned || clip.expiresAt === null) return 'Pinned';
    const remMin = Math.max(1, Math.ceil((clip.expiresAt - Date.now()) / 60000));
    if (remMin < 60) return `${remMin}m left`;
    return `${Math.ceil(remMin / 60)}h left`;
  }

  async function dropClip() {
    const text = clipInput.value.trim();
    const image = state.stagedImage;
    if (!text && !image) {
      showToast('Enter text or attach an image first');
      return;
    }

    dropBtn.disabled = true;
    try {
      const res = await fetch('/api/clips', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          image,
          ttlMinutes: state.ttlMinutes,
          device: state.device
        })
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showToast(err.error || 'Failed to drop clip');
        return;
      }

      clipInput.value = '';
      autoExpandTextarea();
      updateLiveDetection();
      setStagedImage(null);
      showToast('Clip dropped');
    } catch {
      showToast('Network error while dropping clip');
    } finally {
      dropBtn.disabled = false;
    }
  }

  async function togglePin(id) {
    try {
      const res = await fetch(`/api/clips/${encodeURIComponent(id)}/pin`, { method: 'PATCH' });
      if (!res.ok) showToast('Failed to update pin');
    } catch {
      showToast('Network error');
    }
  }

  async function deleteClip(id) {
    try {
      const res = await fetch(`/api/clips/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!res.ok) showToast('Failed to delete clip');
    } catch {
      showToast('Network error');
    }
  }

  async function sweepUnpinned() {
    try {
      const res = await fetch('/api/clips?scope=unpinned', { method: 'DELETE' });
      if (res.ok) {
        const data = await res.json();
        showToast(`Swept ${data.removed} unpinned clip(s)`);
      }
    } catch {
      showToast('Failed to sweep clips');
    }
  }

  function getFilteredClips() {
    const q = state.search.trim().toLowerCase();
    return state.clips.filter((clip) => {
      if (state.filter === 'otp' && !clip.otp) return false;
      if (state.filter === 'url' && !clip.isUrl) return false;
      if (state.filter === 'pinned' && !clip.pinned) return false;

      if (q) {
        const inText = (clip.text || '').toLowerCase().includes(q);
        const inDevice = (clip.device || '').toLowerCase().includes(q);
        const inOtp = (clip.otp || '').toLowerCase().includes(q);
        if (!inText && !inDevice && !inOtp) return false;
      }
      return true;
    });
  }

  function renderClips() {
    const visible = getFilteredClips();
    clipsGrid.replaceChildren();

    if (visible.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state glass-panel';
      const title = document.createElement('p');
      title.className = 'empty-title';
      title.textContent = state.clips.length === 0 ? 'No clips yet' : 'No matching clips';
      const desc = document.createElement('p');
      desc.className = 'empty-desc';
      desc.textContent =
        state.clips.length === 0
          ? 'Paste text, a verification code, or a screenshot above to sync across your devices.'
          : 'Try clearing your search or switching filter tabs.';
      empty.append(title, desc);
      clipsGrid.appendChild(empty);
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const clip of visible) {
      const card = document.createElement('article');
      card.className = `glass-panel clip-card${clip.pinned ? ' is-pinned' : ''}`;

      const meta = document.createElement('div');
      meta.className = 'clip-meta';
      const devSpan = document.createElement('span');
      devSpan.className = 'clip-device';
      devSpan.textContent = clip.device || 'Unknown Device';
      const timeSpan = document.createElement('span');
      timeSpan.textContent = `${formatRelativeTime(clip.createdAt)} · ${formatExpiry(clip)}`;
      meta.append(devSpan, timeSpan);
      card.appendChild(meta);

      if (clip.otp) {
        const otpBtn = document.createElement('button');
        otpBtn.type = 'button';
        otpBtn.className = 'otp-badge';
        otpBtn.textContent = `OTP: ${clip.otp} (Tap to Copy)`;
        otpBtn.addEventListener('click', () => copyToClipboard(clip.otp, `Copied OTP ${clip.otp}`));
        card.appendChild(otpBtn);
      }

      if (clip.text) {
        const textEl = document.createElement('p');
        textEl.className = 'clip-text';
        textEl.textContent = clip.text;
        card.appendChild(textEl);
      }

      if (clip.image) {
        const img = document.createElement('img');
        img.className = 'clip-image';
        img.src = clip.image;
        img.alt = 'Shared screenshot';
        img.loading = 'lazy';
        card.appendChild(img);
      }

      const actions = document.createElement('div');
      actions.className = 'clip-actions';

      if (clip.text) {
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'btn btn-secondary btn-sm';
        copyBtn.textContent = 'Copy Text';
        copyBtn.addEventListener('click', () => copyToClipboard(clip.text));
        actions.appendChild(copyBtn);

        const qrBtn = document.createElement('button');
        qrBtn.type = 'button';
        qrBtn.className = 'btn btn-ghost btn-sm';
        qrBtn.textContent = 'QR Handoff';
        qrBtn.addEventListener('click', () => openQrModal(clip.text));
        actions.appendChild(qrBtn);
      }

      if (clip.isUrl && isSafeUrl(clip.text)) {
        const openLink = document.createElement('a');
        openLink.className = 'btn btn-primary btn-sm';
        openLink.href = clip.text;
        openLink.target = '_blank';
        openLink.rel = 'noopener noreferrer';
        openLink.textContent = 'Open Link';
        actions.appendChild(openLink);
      }

      const pinBtn = document.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = 'btn btn-ghost btn-sm';
      pinBtn.textContent = clip.pinned ? 'Unpin' : 'Pin';
      pinBtn.addEventListener('click', () => togglePin(clip.id));
      actions.appendChild(pinBtn);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-danger-ghost btn-sm';
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', () => deleteClip(clip.id));
      actions.appendChild(delBtn);

      card.appendChild(actions);
      fragment.appendChild(card);
    }

    clipsGrid.appendChild(fragment);
  }

  // Minimal QR Code Generator (Byte mode, ECC-L, Versions 1..10)
  const QR = (() => {
    const EXP = new Uint8Array(512);
    const LOG = new Uint8Array(256);
    let x = 1;
    for (let i = 0; i < 255; i++) {
      EXP[i] = x;
      LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];

    function gfMul(a, b) {
      return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
    }

    function rsGenPoly(ecCount) {
      let poly = [1];
      for (let i = 0; i < ecCount; i++) {
        const next = new Array(poly.length + 1).fill(0);
        for (let j = 0; j < poly.length; j++) {
          next[j] ^= poly[j];
          next[j + 1] ^= gfMul(poly[j], EXP[i]);
        }
        poly = next;
      }
      return poly;
    }

    function rsEncode(data, ecCount) {
      const gen = rsGenPoly(ecCount);
      const res = new Uint8Array(data.length + ecCount);
      res.set(data);
      for (let i = 0; i < data.length; i++) {
        const coef = res[i];
        if (coef !== 0) {
          for (let j = 1; j < gen.length; j++) {
            res[i + j] ^= gfMul(gen[j], coef);
          }
        }
      }
      return res.slice(data.length);
    }

    // Version specs (ECC-L): [totalCodewords, ecPerBlock, numBlocks, alignCenters]
    const SPECS = [
      null,
      [26, 7, 1, []],
      [44, 10, 1, [6, 18]],
      [70, 15, 1, [6, 22]],
      [100, 20, 1, [6, 26]],
      [134, 26, 1, [6, 30]],
      [172, 18, 2, [6, 34]],
      [196, 20, 2, [6, 22, 38]],
      [242, 24, 2, [6, 24, 42]],
      [292, 30, 2, [6, 26, 46]],
      [346, 18, 4, [6, 28, 50]]
    ];

    function encodeMatrix(text) {
      const bytes = new TextEncoder().encode(text.slice(0, 250));
      let version = 1;
      while (version <= 10) {
        const [total, ecPer, blocks] = SPECS[version];
        const dataCap = total - ecPer * blocks;
        const headerBytes = version < 10 ? 2 : 3;
        if (bytes.length + headerBytes <= dataCap) break;
        version++;
      }
      if (version > 10) version = 10;

      const [totalCw, ecPer, blocks, align] = SPECS[version];
      const dataCw = totalCw - ecPer * blocks;
      const bits = [];
      const pushBits = (val, len) => {
        for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
      };

      pushBits(0b0100, 4); // Byte mode
      pushBits(bytes.length, version < 10 ? 8 : 16);
      for (const b of bytes) pushBits(b, 8);
      for (let i = 0; i < 4 && bits.length < dataCw * 8; i++) bits.push(0);
      while (bits.length % 8 !== 0) bits.push(0);

      const cw = [];
      for (let i = 0; i < bits.length; i += 8) {
        let v = 0;
        for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
        cw.push(v);
      }
      let padIdx = 0;
      while (cw.length < dataCw) {
        cw.push(padIdx % 2 === 0 ? 0xec : 0x11);
        padIdx++;
      }

      // Split into blocks & compute EC
      const baseLen = Math.floor(dataCw / blocks);
      const extra = dataCw % blocks;
      const dataBlocks = [];
      const ecBlocks = [];
      let offset = 0;
      for (let b = 0; b < blocks; b++) {
        const len = baseLen + (b >= blocks - extra ? 1 : 0);
        const slice = cw.slice(offset, offset + len);
        offset += len;
        dataBlocks.push(slice);
        ecBlocks.push(Array.from(rsEncode(slice, ecPer)));
      }

      const finalCw = [];
      const maxDataLen = baseLen + (extra > 0 ? 1 : 0);
      for (let i = 0; i < maxDataLen; i++) {
        for (let b = 0; b < blocks; b++) {
          if (i < dataBlocks[b].length) finalCw.push(dataBlocks[b][i]);
        }
      }
      for (let i = 0; i < ecPer; i++) {
        for (let b = 0; b < blocks; b++) finalCw.push(ecBlocks[b][i]);
      }

      const size = version * 4 + 17;
      const mat = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
      const reserved = Array.from({ length: size }, () => new Uint8Array(size));

      const setMod = (r, c, val, res = true) => {
        if (r < 0 || r >= size || c < 0 || c >= size) return;
        mat[r][c] = val ? 1 : 0;
        if (res) reserved[r][c] = 1;
      };

      const placeFinder = (r0, c0) => {
        for (let dr = -1; dr <= 7; dr++) {
          for (let dc = -1; dc <= 7; dc++) {
            const r = r0 + dr;
            const c = c0 + dc;
            if (r < 0 || r >= size || c < 0 || c >= size) continue;
            const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
            const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
            const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
            setMod(r, c, inOuter && (onBorder || inCenter), true);
          }
        }
      };

      placeFinder(0, 0);
      placeFinder(0, size - 7);
      placeFinder(size - 7, 0);

      for (let i = 8; i < size - 8; i++) {
        setMod(6, i, i % 2 === 0, true);
        setMod(i, 6, i % 2 === 0, true);
      }
      setMod(size - 8, 8, 1, true);

      // Alignment patterns
      for (const r of align) {
        for (const c of align) {
          if (reserved[r][c]) continue;
          for (let dr = -2; dr <= 2; dr++) {
            for (let dc = -2; dc <= 2; dc++) {
              const dark = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
              setMod(r + dr, c + dc, dark, true);
            }
          }
        }
      }

      // Reserve format info
      for (let i = 0; i < 9; i++) {
        if (i !== 6) {
          reserved[8][i] = 1;
          reserved[i][8] = 1;
        }
      }
      for (let i = size - 8; i < size; i++) {
        reserved[8][i] = 1;
        reserved[i][8] = 1;
      }

      // Place data bits (mask 0: (r + c) % 2 === 0)
      const allBits = [];
      for (const b of finalCw) {
        for (let i = 7; i >= 0; i--) allBits.push((b >> i) & 1);
      }

      let bitIdx = 0;
      let up = true;
      for (let col = size - 1; col > 0; col -= 2) {
        if (col === 6) col--;
        for (let step = 0; step < size; step++) {
          const r = up ? size - 1 - step : step;
          for (let dc = 0; dc < 2; dc++) {
            const c = col - dc;
            if (!reserved[r][c]) {
              const bit = bitIdx < allBits.length ? allBits[bitIdx++] : 0;
              const masked = (r + c) % 2 === 0 ? bit ^ 1 : bit;
              mat[r][c] = masked;
            }
          }
        }
        up = !up;
      }

      // Format info for ECC-L (01) + Mask 0 (000) -> 0b111011111000100
      const fmt = 0b111011111000100;
      for (let i = 0; i < 15; i++) {
        const bit = (fmt >> (14 - i)) & 1;
        if (i < 6) mat[8][i] = bit;
        else if (i < 8) mat[8][i + 1] = bit;
        else mat[8][size - 15 + i] = bit;

        if (i < 8) mat[size - 1 - i][8] = bit;
        else if (i < 9) mat[15 - i][8] = bit;
        else mat[14 - i][8] = bit;
      }

      return mat;
    }

    return { encodeMatrix };
  })();

  function openQrModal(text) {
    const matrix = QR.encodeMatrix(text);
    const size = matrix.length;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', `0 0 ${size + 4} ${size + 4}`);
    svg.setAttribute('width', '220');
    svg.setAttribute('height', '220');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'QR code for clip text');

    const bg = document.createElementNS(ns, 'rect');
    bg.setAttribute('x', '0');
    bg.setAttribute('y', '0');
    bg.setAttribute('width', String(size + 4));
    bg.setAttribute('height', String(size + 4));
    bg.setAttribute('fill', '#ffffff');
    svg.appendChild(bg);

    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (matrix[r][c] === 1) {
          const rect = document.createElementNS(ns, 'rect');
          rect.setAttribute('x', String(c + 2));
          rect.setAttribute('y', String(r + 2));
          rect.setAttribute('width', '1');
          rect.setAttribute('height', '1');
          rect.setAttribute('fill', '#09090b');
          svg.appendChild(rect);
        }
      }
    }

    qrSvgContainer.replaceChildren(svg);
    qrPreviewText.textContent = text.length > 140 ? `${text.slice(0, 140)}...` : text;
    qrModal.classList.remove('hidden');
  }

  function closeQrModal() {
    qrModal.classList.add('hidden');
  }

  function connectSse() {
    const es = new EventSource('/api/stream');

    es.onopen = () => {
      sseBadge.className = 'status-badge status-live';
      sseLabel.textContent = 'Live';
    };

    es.onmessage = (event) => {
      try {
        const clips = JSON.parse(event.data);
        if (Array.isArray(clips)) {
          state.clips = clips;
          renderClips();
        }
      } catch {
        // ignore malformed frames
      }
    };

    es.onerror = () => {
      sseBadge.className = 'status-badge status-connecting';
      sseLabel.textContent = 'Reconnecting...';
    };
  }

  // Event bindings
  deviceSelect.value = state.device;
  deviceSelect.addEventListener('change', () => {
    state.device = deviceSelect.value;
    try {
      localStorage.setItem('clipdrop_device', state.device);
    } catch {
      // ignore
    }
  });

  clipInput.addEventListener('input', () => {
    autoExpandTextarea();
    updateLiveDetection();
  });

  clipInput.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      dropClip();
    }
  });

  document.addEventListener('paste', (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          readImageFile(file);
          showToast('Screenshot staged');
          break;
        }
      }
    }
  });

  pasteBtn.addEventListener('click', async () => {
    try {
      if (!navigator.clipboard?.readText) {
        showToast('Clipboard read unavailable — press Ctrl+V');
        return;
      }
      const text = await navigator.clipboard.readText();
      if (text) {
        clipInput.value = text;
        autoExpandTextarea();
        updateLiveDetection();
        showToast('Pasted from clipboard');
      } else {
        showToast('Clipboard is empty');
      }
    } catch {
      showToast('Clipboard permission denied — press Ctrl+V');
    }
  });

  imageFileInput.addEventListener('change', () => {
    const file = imageFileInput.files?.[0];
    if (file) readImageFile(file);
    imageFileInput.value = '';
  });

  removeImageBtn.addEventListener('click', () => setStagedImage(null));
  dropBtn.addEventListener('click', dropClip);

  ttlButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      ttlButtons.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.ttlMinutes = Number(btn.dataset.ttl);
    });
  });

  filterButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      filterButtons.forEach((b) => {
        b.classList.remove('active');
        b.setAttribute('aria-selected', 'false');
      });
      btn.classList.add('active');
      btn.setAttribute('aria-selected', 'true');
      state.filter = btn.dataset.filter;
      renderClips();
    });
  });

  searchInput.addEventListener('input', () => {
    state.search = searchInput.value;
    renderClips();
  });

  sweepBtn.addEventListener('click', sweepUnpinned);
  qrCloseBtn.addEventListener('click', closeQrModal);
  qrModal.addEventListener('click', (e) => {
    if (e.target === qrModal) closeQrModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !qrModal.classList.contains('hidden')) {
      closeQrModal();
    }
  });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  connectSse();
})();
