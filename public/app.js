'use strict';

(() => {
  const ALLOWED_CLIP_TYPES = new Set(['text', 'otp', 'url', 'image']);
  const MAX_CLIENT_IMAGE_BYTES = 8 * 1024 * 1024;
  const THEME_CYCLE = ['system', 'light', 'dark'];
  const DUPLICATE_WINDOW_MS = 3000;

  const state = {
    clips: [],
    filter: 'all',
    search: '',
    loading: true,
    loadError: '',
    sse: null,
    theme: 'system',
    editingLabelId: null,
    lightboxClip: null,
    lastSubmittedText: '',
    lastSubmittedAt: 0
  };

  let lastToastMessage = '';

  const els = {
    connectionBadge: document.getElementById('connectionBadge'),
    connectionText: document.getElementById('connectionText'),
    themeToggleBtn: document.getElementById('themeToggleBtn'),
    pasteSendBtn: document.getElementById('pasteSendBtn'),
    copyLatestBtn: document.getElementById('copyLatestBtn'),
    imageFileInput: document.getElementById('imageFileInput'),
    clearUnpinnedBtn: document.getElementById('clearUnpinnedBtn'),
    dropZone: document.getElementById('dropZone'),
    clipForm: document.getElementById('clipForm'),
    clipContent: document.getElementById('clipContent'),
    clipLabel: document.getElementById('clipLabel'),
    clipTtl: document.getElementById('clipTtl'),
    deviceNameInput: document.getElementById('deviceNameInput'),
    pinOnCreate: document.getElementById('pinOnCreate'),
    sendClipBtn: document.getElementById('sendClipBtn'),
    searchInput: document.getElementById('searchInput'),
    clipsContainer: document.getElementById('clipsContainer'),
    loadingState: document.getElementById('loadingState'),
    errorState: document.getElementById('errorState'),
    errorStateMessage: document.getElementById('errorStateMessage'),
    retryLoadBtn: document.getElementById('retryLoadBtn'),
    emptyState: document.getElementById('emptyState'),
    emptyStateTitle: document.getElementById('emptyStateTitle'),
    emptyStateSubtitle: document.getElementById('emptyStateSubtitle'),
    clearFiltersBtn: document.getElementById('clearFiltersBtn'),
    clearConfirmDialog: document.getElementById('clearConfirmDialog'),
    clearConfirmText: document.getElementById('clearConfirmText'),
    imageLightbox: document.getElementById('imageLightbox'),
    lightboxImg: document.getElementById('lightboxImg'),
    lightboxTitle: document.getElementById('lightboxTitle'),
    lightboxCopyBtn: document.getElementById('lightboxCopyBtn'),
    lightboxDownloadLink: document.getElementById('lightboxDownloadLink'),
    authDialog: document.getElementById('authDialog'),
    authForm: document.getElementById('authForm'),
    authTokenInput: document.getElementById('authTokenInput'),
    authErrorText: document.getElementById('authErrorText'),
    toastContainer: document.getElementById('toastContainer'),
    countAll: document.getElementById('countAll'),
    countOtp: document.getElementById('countOtp'),
    countUrl: document.getElementById('countUrl'),
    countImage: document.getElementById('countImage'),
    countPinned: document.getElementById('countPinned'),
    tabBtns: Array.from(document.querySelectorAll('.tab-btn'))
  };

  function applyTheme(mode) {
    const valid = THEME_CYCLE.includes(mode) ? mode : 'system';
    state.theme = valid;
    localStorage.setItem('clipdrop_theme', valid);

    if (valid === 'system') {
      delete document.documentElement.dataset.theme;
    } else {
      document.documentElement.dataset.theme = valid;
    }

    const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    const effectiveDark = valid === 'dark' || (valid === 'system' && prefersDark);
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', effectiveDark ? '#161b22' : '#f6f8fa');
    }

    if (els.themeToggleBtn) {
      const label = valid.charAt(0).toUpperCase() + valid.slice(1);
      els.themeToggleBtn.textContent = `Theme: ${label}`;
    }
  }

  function detectDefaultDeviceName() {
    const saved = localStorage.getItem('clipdrop_device_name');
    if (saved) return saved;
    const ua = navigator.userAgent || '';
    let guessed = 'Browser';
    if (/iPhone|iPad|iPod/i.test(ua)) guessed = 'iPhone';
    else if (/Android/i.test(ua)) guessed = 'Android';
    else if (/Windows/i.test(ua)) guessed = 'Windows PC';
    else if (/Macintosh|Mac OS/i.test(ua)) guessed = 'Mac';
    else if (/Linux/i.test(ua)) guessed = 'Linux';
    localStorage.setItem('clipdrop_device_name', guessed);
    return guessed;
  }

  function showToast(message, options = {}) {
    if (!els.toastContainer) return;
    let announced = message;
    // Append a non-breaking space on repeated messages so VoiceOver re-announces them.
    if (announced === lastToastMessage && !options.actionLabel) {
      announced += '\u00A0';
    }
    lastToastMessage = message;

    const toast = document.createElement('div');
    toast.className = 'toast';

    const msgSpan = document.createElement('span');
    msgSpan.textContent = announced;
    toast.appendChild(msgSpan);

    let timer = null;
    if (options.actionLabel && typeof options.onAction === 'function') {
      const actionBtn = document.createElement('button');
      actionBtn.type = 'button';
      actionBtn.className = 'toast-undo-btn';
      actionBtn.textContent = options.actionLabel;
      actionBtn.addEventListener('click', () => {
        if (timer) clearTimeout(timer);
        toast.remove();
        options.onAction();
      });
      toast.appendChild(actionBtn);
    }

    els.toastContainer.appendChild(toast);
    timer = setTimeout(() => {
      toast.remove();
    }, options.durationMs || 2800);
  }

  function setConnectionStatus(mode, text) {
    if (!els.connectionBadge || !els.connectionText) return;
    els.connectionBadge.className = `status-badge status-${mode}`;
    els.connectionText.textContent = text;
  }

  function legacyCopy(text) {
    const previousFocus = document.activeElement;
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.className = 'visually-hidden';
    document.body.appendChild(ta);
    ta.select();
    try {
      return document.execCommand('copy');
    } catch {
      return false;
    } finally {
      ta.remove();
      // Selecting the temporary field moves focus; restore it on exit.
      previousFocus?.focus?.({ preventScroll: true });
    }
  }

  async function copyTextToClipboard(text, label = 'Copied to clipboard') {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        showToast(label);
        return true;
      }
    } catch {
      // Fallback below when Clipboard API is unavailable or denied.
    }
    if (legacyCopy(text)) {
      showToast(label);
      return true;
    }
    showToast('Clipboard copy failed');
    return false;
  }

  async function blobToPng(blob) {
    if (blob.type === 'image/png') return blob;
    const bitmapUrl = URL.createObjectURL(blob);
    try {
      const img = new Image();
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = reject;
        img.src = bitmapUrl;
      });
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth || img.width;
      canvas.height = img.naturalHeight || img.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return await new Promise((resolve, reject) => {
        canvas.toBlob((out) => (out ? resolve(out) : reject(new Error('Canvas export failed'))), 'image/png');
      });
    } finally {
      URL.revokeObjectURL(bitmapUrl);
    }
  }

  async function copyImageClipToClipboard(clip) {
    const src = clip.imageUrl || clip.content;
    if (!src) {
      showToast('Image source unavailable');
      return;
    }
    if (!navigator.clipboard || !navigator.clipboard.write || typeof ClipboardItem === 'undefined') {
      showToast('Image copy is not supported on this browser. Use Download Image.');
      return;
    }
    try {
      const res = await fetch(src);
      if (!res.ok) throw new Error('Failed to load image');
      const rawBlob = await res.blob();
      const pngBlob = await blobToPng(rawBlob);
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
      showToast('Copied image to clipboard');
    } catch {
      showToast('Image copy blocked by browser. Use Download Image.');
    }
  }

  function formatRelativeTime(isoString) {
    const date = new Date(isoString);
    if (Number.isNaN(date.getTime())) return '';
    const diffMs = Date.now() - date.getTime();
    if (diffMs < 45 * 1000) return 'Just now';
    const mins = Math.floor(diffMs / 60000);
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24 && date.toDateString() === new Date().toDateString()) {
      return `${hours}h ago`;
    }
    const yesterday = new Date(Date.now() - 86400000);
    const timePart = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (date.toDateString() === yesterday.toDateString()) {
      return `Yesterday ${timePart}`;
    }
    const datePart = date.toLocaleDateString([], { month: 'short', day: 'numeric' });
    return `${datePart}, ${timePart}`;
  }

  function formatExpiryRemaining(expiresAt) {
    if (!expiresAt) return '';
    const remainingMs = Date.parse(expiresAt) - Date.now();
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) return 'Expiring';
    const secs = Math.ceil(remainingMs / 1000);
    if (secs < 60) return `Expires in ${secs}s`;
    const mins = Math.ceil(secs / 60);
    if (mins < 60) return `Expires in ${mins}m`;
    const hours = Math.ceil(mins / 60);
    return `Expires in ${hours}h`;
  }

  function getImageExtension(clip) {
    const mime = clip.imageMime || '';
    if (mime === 'image/jpeg') return 'jpg';
    if (mime === 'image/webp') return 'webp';
    if (mime === 'image/gif') return 'gif';
    const match = typeof clip.content === 'string' ? clip.content.match(/^data:image\/(png|jpeg|webp|gif);base64,/i) : null;
    if (!match) return 'png';
    return match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase();
  }

  function getSelectedTtlPayload() {
    const raw = els.clipTtl ? els.clipTtl.value : 'auto';
    if (raw === 'auto') return undefined;
    if (raw === '0') return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }

  function updateCounters() {
    const all = state.clips.length;
    const otp = state.clips.filter((c) => c.type === 'otp').length;
    const url = state.clips.filter((c) => c.type === 'url').length;
    const image = state.clips.filter((c) => c.type === 'image').length;
    const pinned = state.clips.filter((c) => c.pinned).length;

    if (els.countAll) els.countAll.textContent = String(all);
    if (els.countOtp) els.countOtp.textContent = String(otp);
    if (els.countUrl) els.countUrl.textContent = String(url);
    if (els.countImage) els.countImage.textContent = String(image);
    if (els.countPinned) els.countPinned.textContent = String(pinned);
  }

  function getFilteredClips() {
    const q = state.search.trim().toLowerCase();
    return state.clips.filter((clip) => {
      if (state.filter === 'pinned' && !clip.pinned) return false;
      if (state.filter !== 'all' && state.filter !== 'pinned' && clip.type !== state.filter) {
        return false;
      }
      if (!q) return true;
      const haystacks = [
        clip.type !== 'image' ? clip.content : '',
        clip.label || '',
        clip.device || '',
        clip.otp || '',
        clip.url || ''
      ];
      return haystacks.some((h) => h.toLowerCase().includes(q));
    });
  }

  function openLightbox(clip) {
    if (!els.imageLightbox || !els.lightboxImg) return;
    const src = clip.imageUrl || clip.content;
    if (!src) return;
    state.lightboxClip = clip;
    els.lightboxImg.src = src;
    els.lightboxImg.alt = clip.label || 'Dropped screenshot';
    if (els.lightboxTitle) {
      els.lightboxTitle.textContent = clip.label || 'Screenshot preview';
    }
    if (els.lightboxDownloadLink) {
      els.lightboxDownloadLink.href = src;
      els.lightboxDownloadLink.download = `clipdrop-${clip.id.slice(0, 8)}.${getImageExtension(clip)}`;
    }
    els.imageLightbox.showModal();
  }

  function buildClipCard(clip) {
    const safeType = ALLOWED_CLIP_TYPES.has(clip.type) ? clip.type : 'text';
    const deviceLabel = clip.device || 'Device';
    const targetDesc = clip.label || `${deviceLabel} clip`;
    const imageSrc = clip.imageUrl || clip.content;

    const card = document.createElement('article');
    card.className = `clip-card${clip.pinned ? ' clip-pinned' : ''}`;
    card.dataset.id = clip.id;

    const meta = document.createElement('div');
    meta.className = 'clip-meta';

    const badges = document.createElement('div');
    badges.className = 'clip-badges';

    const typeBadge = document.createElement('span');
    typeBadge.className = `type-badge type-${safeType}`;
    typeBadge.textContent = safeType === 'image' ? 'IMAGE' : safeType.toUpperCase();
    badges.appendChild(typeBadge);

    if (clip.pinned) {
      const pinSpan = document.createElement('span');
      pinSpan.className = 'pin-indicator';
      pinSpan.textContent = 'Pinned';
      badges.appendChild(pinSpan);
    }

    if (clip.expiresAt && !clip.pinned) {
      const expirySpan = document.createElement('span');
      expirySpan.className = 'expiry-badge';
      expirySpan.dataset.expiresAt = clip.expiresAt;
      expirySpan.textContent = formatExpiryRemaining(clip.expiresAt);
      badges.appendChild(expirySpan);
    }

    if (clip.label) {
      const labelTag = document.createElement('span');
      labelTag.className = 'clip-label-tag';
      labelTag.textContent = clip.label;
      badges.appendChild(labelTag);
    }

    const timeEl = document.createElement('time');
    timeEl.className = 'clip-info';
    timeEl.dateTime = clip.createdAt || '';
    timeEl.title = clip.createdAt ? new Date(clip.createdAt).toLocaleString() : '';
    timeEl.textContent = `${deviceLabel} | ${formatRelativeTime(clip.createdAt)}`;

    meta.appendChild(badges);
    meta.appendChild(timeEl);
    card.appendChild(meta);

    if (state.editingLabelId === clip.id) {
      const editForm = document.createElement('form');
      editForm.className = 'inline-label-form';

      const inputId = `edit-label-${clip.id}`;
      const editLabel = document.createElement('label');
      editLabel.className = 'visually-hidden';
      editLabel.htmlFor = inputId;
      editLabel.textContent = 'Edit clip label';

      const editInput = document.createElement('input');
      editInput.type = 'text';
      editInput.id = inputId;
      editInput.className = 'label-input';
      editInput.maxLength = 120;
      editInput.value = clip.label || '';
      editInput.placeholder = 'Clip label...';
      editInput.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          state.editingLabelId = null;
          renderClips();
          return;
        }
        if (event.key === 'Enter') {
          event.preventDefault();
          if (event.isComposing || event.keyCode === 229) return;
          editForm.requestSubmit();
        }
      });

      const saveBtn = document.createElement('button');
      saveBtn.type = 'submit';
      saveBtn.className = 'card-btn card-btn-primary';
      saveBtn.textContent = 'Save';

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'card-btn';
      cancelBtn.textContent = 'Cancel';
      cancelBtn.addEventListener('click', () => {
        state.editingLabelId = null;
        renderClips();
      });

      editForm.addEventListener('submit', async (event) => {
        event.preventDefault();
        await updateClipLabel(clip.id, editInput.value.trim());
      });

      editForm.appendChild(editLabel);
      editForm.appendChild(editInput);
      editForm.appendChild(saveBtn);
      editForm.appendChild(cancelBtn);
      card.appendChild(editForm);
      queueMicrotask(() => editInput.focus());
    }

    if (clip.otp) {
      const otpBanner = document.createElement('div');
      otpBanner.className = 'otp-banner';

      const otpCode = document.createElement('span');
      otpCode.className = 'otp-code';
      otpCode.textContent = clip.otp;

      const copyOtpBtn = document.createElement('button');
      copyOtpBtn.type = 'button';
      copyOtpBtn.className = 'card-btn card-btn-primary';
      copyOtpBtn.textContent = `Copy OTP (${clip.otp})`;
      copyOtpBtn.addEventListener('click', () => {
        copyTextToClipboard(clip.otp, `Copied OTP ${clip.otp}`);
      });

      otpBanner.appendChild(otpCode);
      otpBanner.appendChild(copyOtpBtn);
      card.appendChild(otpBanner);
    }

    if (safeType === 'image') {
      const imgWrap = document.createElement('div');
      imgWrap.className = 'clip-image-wrap';
      const zoomBtn = document.createElement('button');
      zoomBtn.type = 'button';
      zoomBtn.className = 'clip-image-btn';
      zoomBtn.setAttribute('aria-label', `Expand screenshot: ${targetDesc}`);
      zoomBtn.addEventListener('click', () => openLightbox(clip));

      const img = document.createElement('img');
      img.className = 'clip-image';
      img.src = imageSrc;
      img.alt = clip.label || 'Dropped screenshot';
      img.loading = 'lazy';
      zoomBtn.appendChild(img);
      imgWrap.appendChild(zoomBtn);
      card.appendChild(imgWrap);
    } else {
      const body = document.createElement('pre');
      body.className = 'clip-body';
      body.textContent = clip.content;
      card.appendChild(body);
    }

    const actions = document.createElement('div');
    actions.className = 'clip-actions';

    if (safeType === 'image') {
      const copyImgBtn = document.createElement('button');
      copyImgBtn.type = 'button';
      copyImgBtn.className = 'card-btn card-btn-primary';
      copyImgBtn.textContent = 'Copy Image';
      copyImgBtn.setAttribute('aria-label', `Copy Image: ${targetDesc}`);
      copyImgBtn.addEventListener('click', () => copyImageClipToClipboard(clip));
      actions.appendChild(copyImgBtn);

      const dlLink = document.createElement('a');
      dlLink.className = 'card-btn';
      dlLink.href = imageSrc;
      dlLink.download = `clipdrop-${clip.id.slice(0, 8)}.${getImageExtension(clip)}`;
      dlLink.textContent = 'Download';
      dlLink.setAttribute('aria-label', `Download Image: ${targetDesc}`);
      actions.appendChild(dlLink);
    } else {
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'card-btn card-btn-primary';
      copyBtn.textContent = 'Copy Text';
      copyBtn.setAttribute('aria-label', `Copy Text: ${targetDesc}`);
      copyBtn.addEventListener('click', () => {
        copyTextToClipboard(clip.content, 'Copied clip text');
      });
      actions.appendChild(copyBtn);
    }

    if (clip.url && /^https?:\/\//i.test(clip.url)) {
      const openLink = document.createElement('a');
      openLink.className = 'card-btn';
      openLink.href = clip.url;
      openLink.target = '_blank';
      openLink.rel = 'noopener noreferrer';
      openLink.textContent = 'Open Link';
      openLink.setAttribute('aria-label', `Open Link: ${clip.url}`);
      actions.appendChild(openLink);
    }

    const editLabelBtn = document.createElement('button');
    editLabelBtn.type = 'button';
    editLabelBtn.className = 'card-btn';
    editLabelBtn.textContent = 'Edit Label';
    editLabelBtn.setAttribute('aria-label', `Edit Label: ${targetDesc}`);
    editLabelBtn.addEventListener('click', () => {
      state.editingLabelId = state.editingLabelId === clip.id ? null : clip.id;
      renderClips();
    });
    actions.appendChild(editLabelBtn);

    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = 'card-btn';
    pinBtn.textContent = clip.pinned ? 'Unpin' : 'Pin';
    pinBtn.setAttribute('aria-pressed', clip.pinned ? 'true' : 'false');
    pinBtn.setAttribute('aria-label', `${clip.pinned ? 'Unpin' : 'Pin'}: ${targetDesc}`);
    pinBtn.addEventListener('click', () => togglePin(clip.id, !clip.pinned));
    actions.appendChild(pinBtn);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'card-btn card-btn-danger';
    delBtn.textContent = 'Delete';
    delBtn.setAttribute('aria-label', `Delete: ${targetDesc}`);
    delBtn.addEventListener('click', () => deleteClip(clip.id));
    actions.appendChild(delBtn);

    card.appendChild(actions);
    return card;
  }

  function renderClips() {
    updateCounters();
    els.clipsContainer.replaceChildren();

    if (state.loading) {
      els.loadingState?.classList.remove('hidden');
      els.errorState?.classList.add('hidden');
      els.emptyState?.classList.add('hidden');
      return;
    }

    els.loadingState?.classList.add('hidden');

    if (state.loadError && state.clips.length === 0) {
      if (els.errorStateMessage) els.errorStateMessage.textContent = state.loadError;
      els.errorState?.classList.remove('hidden');
      els.emptyState?.classList.add('hidden');
      return;
    }

    els.errorState?.classList.add('hidden');

    const filtered = getFilteredClips();
    if (filtered.length === 0) {
      const isFiltered = state.filter !== 'all' || state.search.trim() !== '';
      if (els.emptyStateTitle) {
        els.emptyStateTitle.textContent = isFiltered ? 'No matching clips' : 'No clips yet';
      }
      if (els.emptyStateSubtitle) {
        els.emptyStateSubtitle.textContent = isFiltered
          ? 'No saved clips match the active filter or search query.'
          : 'Paste text, an OTP code, a URL, or a screenshot above to sync across your Tailscale devices.';
      }
      els.clearFiltersBtn?.classList.toggle('hidden', !isFiltered);
      els.emptyState?.classList.remove('hidden');
      return;
    }

    els.emptyState?.classList.add('hidden');
    const frag = document.createDocumentFragment();
    for (const clip of filtered) {
      frag.appendChild(buildClipCard(clip));
    }
    els.clipsContainer.appendChild(frag);
  }

  async function fetchClips({ showLoading = false } = {}) {
    if (showLoading) {
      state.loading = true;
      state.loadError = '';
      renderClips();
    }
    try {
      const res = await fetch('/api/clips?compact=1', { headers: { Accept: 'application/json' } });
      if (res.status === 401) {
        state.loading = false;
        renderClips();
        els.authDialog?.showModal();
        return;
      }
      if (!res.ok) throw new Error('Failed to load clips from server.');
      const data = await res.json();
      state.clips = Array.isArray(data.clips) ? data.clips : [];
      state.loading = false;
      state.loadError = '';
      renderClips();
    } catch (err) {
      state.loading = false;
      state.loadError = err?.message || 'Could not fetch clips.';
      renderClips();
      if (!showLoading) {
        showToast('Could not fetch clips');
      }
    }
  }

  async function createClip({ content, type, label, pinned, ttlSeconds }) {
    const device = (els.deviceNameInput?.value || '').trim() || detectDefaultDeviceName();
    localStorage.setItem('clipdrop_device_name', device);

    if (type !== 'image') {
      const now = Date.now();
      if (content === state.lastSubmittedText && now - state.lastSubmittedAt < DUPLICATE_WINDOW_MS) {
        throw new Error('Duplicate clip ignored. Wait a moment to send again.');
      }
      state.lastSubmittedText = content;
      state.lastSubmittedAt = now;
    }

    const payload = { content, type, label, device, pinned };
    if (ttlSeconds !== undefined) {
      payload.ttlSeconds = ttlSeconds;
    }

    const res = await fetch('/api/clips', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      els.authDialog?.showModal();
      throw new Error('Authentication required.');
    }
    if (!res.ok) {
      throw new Error(data.error || 'Failed to drop clip');
    }
    state.loadError = '';
    if (data.clip && !state.clips.some((c) => c.id === data.clip.id)) {
      state.clips.unshift(data.clip);
      renderClips();
    }
    return data.clip;
  }

  async function updateClipLabel(id, label) {
    try {
      const res = await fetch(`/api/clips/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to update label');
      const idx = state.clips.findIndex((c) => c.id === id);
      if (idx !== -1 && data.clip) {
        state.clips[idx] = data.clip;
      }
      state.editingLabelId = null;
      renderClips();
      showToast('Label updated');
    } catch (err) {
      showToast(err.message);
    }
  }

  async function togglePin(id, pinned) {
    try {
      const res = await fetch(`/api/clips/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pinned })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to update clip');
      const idx = state.clips.findIndex((c) => c.id === id);
      if (idx !== -1 && data.clip) {
        state.clips[idx] = data.clip;
        renderClips();
      }
    } catch (err) {
      showToast(err.message);
    }
  }

  async function blobToDataUrl(blob) {
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Read failed'));
      reader.readAsDataURL(blob);
    });
  }

  async function deleteClip(id) {
    const existing = state.clips.find((c) => c.id === id);
    let undoContent = existing?.content || '';
    if (existing?.type === 'image' && !undoContent && existing.imageUrl) {
      try {
        const imgRes = await fetch(existing.imageUrl);
        if (imgRes.ok) {
          const blob = await imgRes.blob();
          undoContent = await blobToDataUrl(blob);
        }
      } catch {
        undoContent = '';
      }
    }

    try {
      const res = await fetch(`/api/clips/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!res.ok) throw new Error('Failed to delete clip');
      state.clips = state.clips.filter((c) => c.id !== id);
      renderClips();

      if (existing && (existing.type !== 'image' || undoContent)) {
        showToast('Clip deleted', {
          actionLabel: 'Undo',
          durationMs: 5000,
          onAction: async () => {
            try {
              state.lastSubmittedText = '';
              await createClip({
                content: undoContent,
                type: existing.type,
                label: existing.label || '',
                pinned: Boolean(existing.pinned),
                ttlSeconds: null
              });
              showToast('Clip restored');
            } catch (err) {
              showToast(err.message);
            }
          }
        });
      } else {
        showToast('Clip deleted');
      }
    } catch (err) {
      showToast(err.message);
    }
  }

  async function performClearUnpinned() {
    try {
      const res = await fetch('/api/clips', { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to clear clips');
      state.clips = state.clips.filter((c) => c.pinned);
      renderClips();
      showToast(`Cleared ${data.removedCount || 0} unpinned clips`);
    } catch (err) {
      showToast(err.message);
    }
  }

  function requestClearUnpinned() {
    const unpinnedCount = state.clips.filter((c) => !c.pinned).length;
    if (unpinnedCount === 0) {
      showToast('No unpinned clips to clear');
      return;
    }
    if (!els.clearConfirmDialog) {
      performClearUnpinned();
      return;
    }
    if (els.clearConfirmText) {
      els.clearConfirmText.textContent = `This will remove ${unpinnedCount} unpinned ${unpinnedCount === 1 ? 'clip' : 'clips'}. Pinned clips stay saved.`;
    }
    els.clearConfirmDialog.showModal();
  }

  function handleImageFile(file) {
    if (!file) return Promise.resolve();
    if (!/^image\/(png|jpeg|jpg|webp|gif)$/i.test(file.type)) {
      showToast('Only PNG, JPEG, WEBP, or GIF images are supported');
      return Promise.resolve();
    }
    if (file.size > MAX_CLIENT_IMAGE_BYTES) {
      showToast('Image exceeds 8 MB limit');
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const dataUrl = String(reader.result || '');
          const label = (els.clipLabel?.value || '').trim() || file.name || 'Screenshot';
          const pinned = Boolean(els.pinOnCreate?.checked);
          await createClip({
            content: dataUrl,
            type: 'image',
            label,
            pinned,
            ttlSeconds: getSelectedTtlPayload()
          });
          if (els.clipLabel) els.clipLabel.value = '';
          showToast('Screenshot dropped');
        } catch (err) {
          showToast(err.message);
        } finally {
          resolve();
        }
      };
      reader.onerror = () => {
        showToast('Failed to read image file');
        resolve();
      };
      reader.readAsDataURL(file);
    });
  }

  async function handleImageFiles(fileList) {
    const files = Array.from(fileList || []).slice(0, 5);
    for (const file of files) {
      await handleImageFile(file);
    }
  }

  function connectSse() {
    if (state.sse) {
      state.sse.close();
    }
    const es = new EventSource('/api/stream');
    state.sse = es;
    let wasOffline = false;

    es.addEventListener('connected', () => {
      setConnectionStatus('live', 'Live Sync');
      if (wasOffline) {
        wasOffline = false;
        fetchClips();
      }
    });

    es.addEventListener('clip:created', (e) => {
      try {
        const { clip } = JSON.parse(e.data);
        if (clip && !state.clips.some((c) => c.id === clip.id)) {
          state.clips.unshift(clip);
          renderClips();
        }
      } catch {
        // Ignore malformed SSE payload.
      }
    });

    es.addEventListener('clip:updated', (e) => {
      try {
        const { clip } = JSON.parse(e.data);
        if (!clip) return;
        const idx = state.clips.findIndex((c) => c.id === clip.id);
        if (idx !== -1) {
          state.clips[idx] = clip;
          renderClips();
        }
      } catch {
        // Ignore malformed SSE payload.
      }
    });

    es.addEventListener('clip:deleted', (e) => {
      try {
        const { id } = JSON.parse(e.data);
        state.clips = state.clips.filter((c) => c.id !== id);
        renderClips();
      } catch {
        // Ignore malformed SSE payload.
      }
    });

    es.addEventListener('clip:cleared', () => {
      fetchClips();
    });

    es.onerror = () => {
      wasOffline = true;
      setConnectionStatus('offline', 'Reconnecting...');
    };
  }

  function resetFilters() {
    state.filter = 'all';
    state.search = '';
    if (els.searchInput) els.searchInput.value = '';
    for (const btn of els.tabBtns) {
      const isAll = btn.dataset.filter === 'all';
      btn.classList.toggle('active', isAll);
      btn.setAttribute('aria-pressed', isAll ? 'true' : 'false');
    }
    renderClips();
  }

  function installLightDismissFallback() {
    if ('closedBy' in HTMLDialogElement.prototype) return;
    const isOutside = (e, dialog) => {
      const rect = dialog.getBoundingClientRect();
      return e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom;
    };
    for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => {
        pressedOutside = isOutside(e, dialog);
      });
      dialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && isOutside(e, dialog)) {
          dialog.close();
        }
      });
    }
  }

  function updateTimersAndExpiry() {
    const now = Date.now();
    const before = state.clips.length;
    state.clips = state.clips.filter((c) => c.pinned || !c.expiresAt || Date.parse(c.expiresAt) > now);
    if (state.clips.length !== before) {
      renderClips();
      return;
    }
    for (const badge of document.querySelectorAll('.expiry-badge[data-expires-at]')) {
      badge.textContent = formatExpiryRemaining(badge.dataset.expiresAt);
    }
    for (const timeEl of document.querySelectorAll('time.clip-info[datetime]')) {
      const iso = timeEl.getAttribute('datetime');
      const card = timeEl.closest('.clip-card');
      const clip = card ? state.clips.find((c) => c.id === card.dataset.id) : null;
      if (clip && iso) {
        timeEl.textContent = `${clip.device || 'Device'} | ${formatRelativeTime(iso)}`;
      }
    }
  }

  async function pasteAndDrop() {
    try {
      if (navigator.clipboard && navigator.clipboard.read) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const imgType = item.types.find((t) => /^image\/(png|jpeg|webp|gif)$/i.test(t));
          if (imgType) {
            const blob = await item.getType(imgType);
            const dataUrl = await blobToDataUrl(blob);
            await createClip({
              content: dataUrl,
              type: 'image',
              label: els.clipLabel?.value.trim() || 'Clipboard image',
              pinned: Boolean(els.pinOnCreate?.checked),
              ttlSeconds: getSelectedTtlPayload()
            });
            if (els.clipLabel) els.clipLabel.value = '';
            showToast('Clipboard image dropped');
            return;
          }
        }
      }
      if (!navigator.clipboard || !navigator.clipboard.readText) {
        els.clipContent?.focus();
        showToast('Press Ctrl+V in the box to paste');
        return;
      }
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) {
        showToast('Clipboard is empty');
        return;
      }
      await createClip({
        content: text,
        label: els.clipLabel?.value.trim() || '',
        pinned: Boolean(els.pinOnCreate?.checked),
        ttlSeconds: getSelectedTtlPayload()
      });
      showToast('Clipboard pasted and sent');
    } catch (err) {
      if (err && /Duplicate clip/i.test(err.message)) {
        showToast(err.message);
        return;
      }
      els.clipContent?.focus();
      showToast('Clipboard permission needed. Paste into the box instead.');
    }
  }

  function copyLatestClip() {
    const newest = state.clips[0];
    if (!newest) {
      showToast('No clips available to copy');
      return;
    }
    if (newest.otp) {
      copyTextToClipboard(newest.otp, `Copied latest OTP: ${newest.otp}`);
    } else if (newest.type !== 'image') {
      copyTextToClipboard(newest.content, 'Copied latest clip');
    } else {
      copyImageClipToClipboard(newest);
    }
  }

  function bindEvents() {
    const savedTheme = localStorage.getItem('clipdrop_theme') || 'system';
    applyTheme(savedTheme);
    if (window.matchMedia) {
      const mql = window.matchMedia('(prefers-color-scheme: dark)');
      mql.addEventListener?.('change', () => {
        if (state.theme === 'system') applyTheme('system');
      });
    }

    els.themeToggleBtn?.addEventListener('click', () => {
      const next = THEME_CYCLE[(THEME_CYCLE.indexOf(state.theme) + 1) % THEME_CYCLE.length];
      applyTheme(next);
    });

    if (els.deviceNameInput) {
      els.deviceNameInput.value = detectDefaultDeviceName();
      els.deviceNameInput.addEventListener('change', () => {
        const val = els.deviceNameInput.value.trim();
        if (val) localStorage.setItem('clipdrop_device_name', val);
      });
    }

    els.clipForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const content = els.clipContent.value.trim();
      if (!content) {
        showToast('Enter or paste content first');
        return;
      }
      if (els.sendClipBtn) els.sendClipBtn.disabled = true;
      try {
        const label = els.clipLabel.value.trim();
        const pinned = Boolean(els.pinOnCreate.checked);
        await createClip({
          content,
          label,
          pinned,
          ttlSeconds: getSelectedTtlPayload()
        });
        els.clipContent.value = '';
        els.clipLabel.value = '';
        els.pinOnCreate.checked = false;
        showToast('Clip sent');
      } catch (err) {
        showToast(err.message);
      } finally {
        if (els.sendClipBtn) els.sendClipBtn.disabled = false;
      }
    });

    els.clipContent?.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        if (e.isComposing || e.keyCode === 229) return;
        els.clipForm.requestSubmit();
      }
    });

    window.addEventListener('paste', (e) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (item.type && item.type.startsWith('image/')) {
          e.preventDefault();
          const file = item.getAsFile();
          handleImageFile(file);
          return;
        }
      }
    });

    els.dropZone?.addEventListener('dragover', (e) => {
      e.preventDefault();
      els.dropZone.classList.add('drag-over');
    });
    els.dropZone?.addEventListener('dragleave', () => {
      els.dropZone.classList.remove('drag-over');
    });
    els.dropZone?.addEventListener('drop', (e) => {
      e.preventDefault();
      els.dropZone.classList.remove('drag-over');
      if (e.dataTransfer?.files?.length) {
        handleImageFiles(e.dataTransfer.files);
      }
    });

    els.imageFileInput?.addEventListener('change', () => {
      if (els.imageFileInput.files?.length) {
        handleImageFiles(els.imageFileInput.files);
        els.imageFileInput.value = '';
      }
    });

    els.pasteSendBtn?.addEventListener('click', pasteAndDrop);
    els.copyLatestBtn?.addEventListener('click', copyLatestClip);
    els.clearUnpinnedBtn?.addEventListener('click', requestClearUnpinned);
    els.retryLoadBtn?.addEventListener('click', () => fetchClips({ showLoading: true }));
    els.clearFiltersBtn?.addEventListener('click', resetFilters);

    els.clearConfirmDialog?.addEventListener('close', () => {
      const choice = els.clearConfirmDialog.returnValue;
      els.clearConfirmDialog.returnValue = '';
      if (choice === 'confirm') {
        performClearUnpinned();
      }
    });

    els.imageLightbox?.addEventListener('close', () => {
      els.imageLightbox.returnValue = '';
      state.lightboxClip = null;
    });

    els.lightboxCopyBtn?.addEventListener('click', () => {
      if (state.lightboxClip) {
        copyImageClipToClipboard(state.lightboxClip);
      }
    });

    els.authForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const token = (els.authTokenInput?.value || '').trim();
      if (!token) return;
      try {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          if (els.authErrorText) {
            els.authErrorText.textContent = data.error || 'Invalid token';
            els.authErrorText.classList.remove('hidden');
          }
          return;
        }
        if (els.authErrorText) els.authErrorText.classList.add('hidden');
        if (els.authTokenInput) els.authTokenInput.value = '';
        els.authDialog?.close();
        fetchClips({ showLoading: true });
        connectSse();
      } catch {
        if (els.authErrorText) {
          els.authErrorText.textContent = 'Could not connect to server.';
          els.authErrorText.classList.remove('hidden');
        }
      }
    });

    for (const btn of els.tabBtns) {
      btn.addEventListener('click', () => {
        for (const b of els.tabBtns) {
          b.classList.remove('active');
          b.setAttribute('aria-pressed', 'false');
        }
        btn.classList.add('active');
        btn.setAttribute('aria-pressed', 'true');
        state.filter = btn.dataset.filter || 'all';
        renderClips();
      });
    }

    els.searchInput?.addEventListener('input', () => {
      state.search = els.searchInput.value || '';
      renderClips();
    });

    document.addEventListener('keydown', (e) => {
      if (document.querySelector('dialog[open]')) return;
      const target = e.target;
      const isEditing =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        target?.isContentEditable;
      if (isEditing) {
        if (e.key === 'Escape' && target === els.searchInput && els.searchInput.value) {
          resetFilters();
        }
        return;
      }
      if (e.key === '/') {
        e.preventDefault();
        els.searchInput?.focus();
      } else if (e.key === 'n' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        els.clipContent?.focus();
      } else if (e.key === 'c' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const selection = window.getSelection()?.toString();
        if (!selection) {
          e.preventDefault();
          copyLatestClip();
        }
      } else if (e.key === 'Escape' && (state.filter !== 'all' || state.search)) {
        resetFilters();
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        fetchClips();
        if (!state.sse || state.sse.readyState === EventSource.CLOSED) {
          connectSse();
        }
      }
    });

    window.addEventListener('online', () => {
      fetchClips();
      connectSse();
    });

    if (window.visualViewport) {
      const updateKeyboardState = () => {
        const isKeyboard = window.visualViewport.height < window.innerHeight * 0.75;
        document.body.classList.toggle('keyboard-open', isKeyboard);
      };
      window.visualViewport.addEventListener('resize', updateKeyboardState);
    }

    installLightDismissFallback();

    const params = new URLSearchParams(window.location.search);
    if (params.get('shared') === '1') {
      showToast('Shared item added to ClipDrop');
      window.history.replaceState({}, '', '/');
    } else if (params.get('shared') === 'error') {
      showToast('Could not import shared item');
      window.history.replaceState({}, '', '/');
    }

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }

    const interval = setInterval(updateTimersAndExpiry, 15000);
    window.addEventListener('beforeunload', () => clearInterval(interval));
  }

  async function init() {
    bindEvents();
    try {
      const authRes = await fetch('/api/auth/status', { headers: { Accept: 'application/json' } });
      if (authRes.ok) {
        const authData = await authRes.json();
        if (authData.authRequired && !authData.authenticated) {
          state.loading = false;
          renderClips();
          els.authDialog?.showModal();
          return;
        }
      }
    } catch {
      // Proceed to fetchClips so offline error state renders.
    }
    fetchClips({ showLoading: true });
    connectSse();
  }

  init();
})();
