'use strict';

const fs = require('fs');
const path = require('path');
const { isValidUuidV4, detectClipMetadata, DEFAULT_MAX_CLIPS } = require('./parser');

function createClipStore({ dataFile, blobsDir, maxClips = DEFAULT_MAX_CLIPS }) {
  const dataDir = path.dirname(dataFile);
  const resolvedBlobsDir = path.resolve(blobsDir || path.join(dataDir, 'blobs'));

  let clips = [];
  let writePromise = Promise.resolve();
  let writeSeq = 0;

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(resolvedBlobsDir, { recursive: true });

  function resolveBlobPath(blobFile) {
    if (typeof blobFile !== 'string' || !blobFile) return null;
    const safeName = path.basename(blobFile);
    if (!safeName || safeName !== blobFile) return null;
    const candidate = path.resolve(resolvedBlobsDir, safeName);
    if (!candidate.startsWith(resolvedBlobsDir + path.sep)) return null;
    return candidate;
  }

  async function writeFileAtomic(targetPath, data, encoding) {
    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
    const tmpFile = `${targetPath}.${process.pid}.${Date.now()}.${++writeSeq}.tmp`;
    await fs.promises.writeFile(tmpFile, data, encoding ? { encoding, flag: 'w' } : { flag: 'w' });
    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await fs.promises.rename(tmpFile, targetPath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY') {
          await new Promise((r) => setTimeout(r, 15 * (attempt + 1)));
        } else {
          break;
        }
      }
    }
    if (lastErr) {
      // Fallback direct write if rename is locked by an OS scanner.
      try {
        await fs.promises.writeFile(targetPath, data, encoding);
      } finally {
        await fs.promises.unlink(tmpFile).catch(() => {});
      }
    }
  }

  async function saveBlob(id, ext, buffer) {
    const filename = `${id}.${ext}`;
    const targetPath = resolveBlobPath(filename);
    if (!targetPath) {
      throw new Error('Invalid blob path.');
    }
    await writeFileAtomic(targetPath, buffer);
    return filename;
  }

  function saveBlobSync(id, ext, buffer) {
    const filename = `${id}.${ext}`;
    const targetPath = resolveBlobPath(filename);
    if (!targetPath) {
      throw new Error('Invalid blob path.');
    }
    fs.mkdirSync(resolvedBlobsDir, { recursive: true });
    fs.writeFileSync(targetPath, buffer);
    return filename;
  }

  function readBlobSync(blobFile) {
    const targetPath = resolveBlobPath(blobFile);
    if (!targetPath) return null;
    try {
      return fs.readFileSync(targetPath);
    } catch {
      return null;
    }
  }

  async function readBlob(blobFile) {
    const targetPath = resolveBlobPath(blobFile);
    if (!targetPath) return null;
    try {
      return await fs.promises.readFile(targetPath);
    } catch {
      return null;
    }
  }

  async function deleteBlob(blobFile) {
    const targetPath = resolveBlobPath(blobFile);
    if (!targetPath) return;
    await fs.promises.unlink(targetPath).catch(() => {});
  }

  function persist() {
    const payload = JSON.stringify(clips, null, 2) + '\n';
    const nextWrite = writePromise
      .catch(() => {})
      .then(() => writeFileAtomic(dataFile, payload, 'utf8'));
    writePromise = nextWrite;
    return nextWrite;
  }

  function flush() {
    return writePromise.catch(() => {});
  }

  function loadFromDisk() {
    try {
      if (!fs.existsSync(dataFile)) {
        fs.writeFileSync(dataFile, '[]\n', 'utf8');
        clips = [];
        return;
      }
      const raw = fs.readFileSync(dataFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        clips = [];
        return;
      }

      let migrated = false;
      const loaded = [];
      for (const item of parsed) {
        if (!item || typeof item !== 'object' || !isValidUuidV4(item.id)) {
          continue;
        }
        const hasTextContent = typeof item.content === 'string';
        const hasBlob = item.type === 'image' && typeof item.blobFile === 'string';
        if (!hasTextContent && !hasBlob) {
          continue;
        }

        if (item.type === 'image' && hasTextContent && item.content.startsWith('data:image/') && !item.blobFile) {
          const parsedImg = detectClipMetadata(item.content, 'image');
          if (!parsedImg.error && parsedImg.imageBuffer) {
            const blobFile = saveBlobSync(item.id, parsedImg.imageExt, parsedImg.imageBuffer);
            loaded.push({
              ...item,
              content: '',
              blobFile,
              imageMime: parsedImg.imageMime,
              imageSize: parsedImg.imageBuffer.length,
              imageUrl: `/api/clips/${item.id}/image`
            });
            migrated = true;
            continue;
          }
        }

        loaded.push(item);
      }

      clips = loaded;
      if (migrated) {
        fs.writeFileSync(dataFile, JSON.stringify(clips, null, 2) + '\n', 'utf8');
      }
    } catch {
      clips = [];
      try {
        fs.writeFileSync(dataFile, '[]\n', 'utf8');
      } catch {
        // Ignore write error on read-only paths.
      }
    }
  }

  loadFromDisk();

  function isExpired(clip, now = Date.now()) {
    if (!clip || clip.pinned || !clip.expiresAt) return false;
    const ts = Date.parse(clip.expiresAt);
    return Number.isFinite(ts) && ts <= now;
  }

  function toResponseClip(clip, { compact = false, inlineContent = null } = {}) {
    if (!clip) return null;
    const { blobFile, ...rest } = clip;
    if (clip.type !== 'image') {
      return rest;
    }

    const imageUrl = clip.imageUrl || `/api/clips/${clip.id}/image`;
    if (compact) {
      return {
        ...rest,
        content: '',
        imageUrl
      };
    }

    if (typeof inlineContent === 'string' && inlineContent) {
      return {
        ...rest,
        content: inlineContent,
        imageUrl
      };
    }

    let fullContent = typeof clip.content === 'string' ? clip.content : '';
    if (!fullContent && blobFile) {
      const buf = readBlobSync(blobFile);
      if (buf) {
        const mime = clip.imageMime || 'image/png';
        fullContent = `data:${mime};base64,${buf.toString('base64')}`;
      }
    }

    return {
      ...rest,
      content: fullContent,
      imageUrl
    };
  }

  async function pruneExpired(now = Date.now()) {
    const expiredBlobs = [];
    const expiredIds = [];
    const remaining = [];

    for (const clip of clips) {
      if (isExpired(clip, now)) {
        expiredIds.push(clip.id);
        if (clip.blobFile) expiredBlobs.push(clip.blobFile);
      } else {
        remaining.push(clip);
      }
    }

    if (expiredIds.length === 0) {
      return [];
    }

    clips = remaining;
    await persist();
    await Promise.all(expiredBlobs.map((b) => deleteBlob(b)));
    return expiredIds;
  }

  function enforceCap() {
    const evictedBlobs = [];
    if (clips.length <= maxClips) {
      return evictedBlobs;
    }

    const unpinnedIndices = [];
    for (let i = clips.length - 1; i >= 0; i--) {
      if (!clips[i].pinned) unpinnedIndices.push(i);
    }
    while (clips.length > maxClips && unpinnedIndices.length > 0) {
      const idx = unpinnedIndices.shift();
      const [removed] = clips.splice(idx, 1);
      if (removed?.blobFile) evictedBlobs.push(removed.blobFile);
    }
    while (clips.length > maxClips) {
      const removed = clips.pop();
      if (removed?.blobFile) evictedBlobs.push(removed.blobFile);
    }
    return evictedBlobs;
  }

  return {
    getAll: () => clips,
    setAll: (nextClips) => {
      clips = nextClips;
    },
    getCount: () => clips.length,
    findById: (id) => clips.find((c) => c.id.toLowerCase() === id.toLowerCase()),
    findIndexById: (id) => clips.findIndex((c) => c.id.toLowerCase() === id.toLowerCase()),
    addFirst: (clip) => {
      clips.unshift(clip);
      return enforceCap();
    },
    removeAt: (index) => {
      const [removed] = clips.splice(index, 1);
      return removed || null;
    },
    saveBlob,
    readBlob,
    deleteBlob,
    persist,
    flush,
    isExpired,
    pruneExpired,
    toResponseClip
  };
}

module.exports = {
  createClipStore
};
