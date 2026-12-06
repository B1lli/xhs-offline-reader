// Background Service Worker: Unified IndexedDB storage + CORS-free image caching
importScripts('filter-engine.js');

const DB_NAME = 'XhsOfflineCacheDB';
const DB_VERSION = 1;
const STORE_NOTES = 'notes';
const STORE_MEDIA = 'media';

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_NOTES)) {
        const noteStore = db.createObjectStore(STORE_NOTES, { keyPath: 'id' });
        noteStore.createIndex('savedAt', 'savedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_MEDIA)) {
        db.createObjectStore(STORE_MEDIA, { keyPath: 'url' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function getSettings() {
  const res = await chrome.storage.local.get('xhs_settings');
  return { ...XhsFilterEngine.DEFAULT_SETTINGS, ...(res.xhs_settings || {}) };
}

async function saveSettings(partial) {
  const current = await getSettings();
  const next = { ...current, ...partial };
  await chrome.storage.local.set({ xhs_settings: next });
  return next;
}

async function getNoteById(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NOTES, 'readonly');
    const req = tx.objectStore(STORE_NOTES).get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function getAllNotes() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NOTES, 'readonly');
    const req = tx.objectStore(STORE_NOTES).getAll();
    req.onsuccess = () => {
      const list = req.result || [];
      list.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
      resolve(list);
    };
    req.onerror = () => reject(req.error);
  });
}

async function upsertNotes(incomingNotes) {
  const db = await openDB();
  const existingMap = new Map();
  const all = await getAllNotes();
  for (const n of all) existingMap.set(n.id, n);

  const tx = db.transaction(STORE_NOTES, 'readwrite');
  const store = tx.objectStore(STORE_NOTES);

  let addedCount = 0;
  let updatedCount = 0;

  for (const incoming of incomingNotes) {
    if (!incoming || !incoming.id) continue;
    const prev = existingMap.get(incoming.id);
    const merged = prev
      ? {
          ...prev,
          ...incoming,
          title: incoming.title || prev.title || '',
          desc: (incoming.desc && incoming.desc.length >= (prev.desc || '').length) ? incoming.desc : (prev.desc || ''),
          images: (incoming.images && incoming.images.length >= (prev.images || []).length) ? incoming.images : (prev.images || []),
          tags: (incoming.tags && incoming.tags.length > 0) ? incoming.tags : (prev.tags || []),
          comments: (incoming.comments && incoming.comments.length > 0) ? incoming.comments : (prev.comments || []),
          cover: incoming.cover || prev.cover || '',
          hasDetail: Boolean(prev.hasDetail || incoming.hasDetail),
          coverDataUrl: prev.coverDataUrl || incoming.coverDataUrl || '',
          imageDataUrls: (prev.imageDataUrls && prev.imageDataUrls.length > 0) ? prev.imageDataUrls : (incoming.imageDataUrls || []),
          savedAt: prev.savedAt || Date.now(),
          updatedAt: Date.now()
        }
      : {
          ...incoming,
          comments: incoming.comments || [],
          tags: incoming.tags || [],
          images: incoming.images || (incoming.cover ? [incoming.cover] : []),
          savedAt: Date.now(),
          updatedAt: Date.now()
        };

    store.put(merged);
    if (prev) updatedCount++;
    else addedCount++;
  }

  await new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });

  return { addedCount, updatedCount };
}

async function attachComments(noteId, comments) {
  const prev = await getNoteById(noteId);
  if (!prev) return false;
  prev.comments = comments;
  prev.updatedAt = Date.now();
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NOTES, 'readwrite');
    tx.objectStore(STORE_NOTES).put(prev);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  return true;
}

async function getMedia(url) {
  if (!url) return null;
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_MEDIA, 'readonly');
    const req = tx.objectStore(STORE_MEDIA).get(url);
    req.onsuccess = () => resolve(req.result ? req.result.dataUrl : null);
    req.onerror = () => reject(req.error);
  });
}

async function putMedia(url, dataUrl) {
  if (!url || !dataUrl) return;
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_MEDIA, 'readwrite');
    tx.objectStore(STORE_MEDIA).put({ url, dataUrl, savedAt: Date.now() });
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

async function compressBlobToDataUrl(blob, maxWidth = 1080, quality = 0.82) {
  try {
    if (typeof createImageBitmap === 'function' && typeof OffscreenCanvas === 'function') {
      const bitmap = await createImageBitmap(blob);
      const scale = bitmap.width > maxWidth ? maxWidth / bitmap.width : 1;
      const w = Math.max(1, Math.round(bitmap.width * scale));
      const h = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = new OffscreenCanvas(w, h);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0, w, h);
      bitmap.close();
      const outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
      return await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(outBlob);
      });
    }
  } catch (_) {}
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

async function fetchImageAsDataUrl(url) {
  if (!url) return null;
  const cached = await getMedia(url);
  if (cached) return cached;

  try {
    const normalizedUrl = url.startsWith('//') ? 'https:' + url : url;
    const res = await fetch(normalizedUrl, { credentials: 'omit' });
    if (!res.ok) return null;
    const blob = await res.blob();
    const dataUrl = await compressBlobToDataUrl(blob);
    await putMedia(url, dataUrl);
    return dataUrl;
  } catch (_) {
    return null;
  }
}

async function cacheNoteMedia(noteId, maxImages = 6) {
  const note = await getNoteById(noteId);
  if (!note) return { ok: false };

  let changed = false;
  if (note.cover && !note.coverDataUrl) {
    const dataUrl = await fetchImageAsDataUrl(note.cover);
    if (dataUrl) {
      note.coverDataUrl = dataUrl;
      changed = true;
    }
  }

  const urls = (note.images || []).slice(0, maxImages);
  const existingDataUrls = note.imageDataUrls || [];
  if (urls.length > 0 && existingDataUrls.length < urls.length) {
    const nextDataUrls = [];
    for (const u of urls) {
      const d = await fetchImageAsDataUrl(u);
      if (d) nextDataUrls.push(d);
    }
    if (nextDataUrls.length > 0) {
      note.imageDataUrls = nextDataUrls;
      if (!note.coverDataUrl) note.coverDataUrl = nextDataUrls[0];
      changed = true;
    }
  }

  if (changed) {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NOTES, 'readwrite');
      tx.objectStore(STORE_NOTES).put(note);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  }
  return { ok: true, changed };
}

async function clearAllData() {
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_NOTES, STORE_MEDIA], 'readwrite');
    tx.objectStore(STORE_NOTES).clear();
    tx.objectStore(STORE_MEDIA).clear();
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  return { ok: true };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      switch (msg.action) {
        case 'GET_SETTINGS': {
          sendResponse({ ok: true, settings: await getSettings() });
          break;
        }
        case 'SAVE_SETTINGS': {
          const settings = await saveSettings(msg.settings || {});
          const notes = await getAllNotes();
          const stats = XhsFilterEngine.computeBudgetStats(notes, settings);
          sendResponse({ ok: true, settings, stats });
          break;
        }
        case 'UPSERT_NOTES': {
          const res = await upsertNotes(msg.notes || []);
          const settings = await getSettings();
          const notes = await getAllNotes();
          const stats = XhsFilterEngine.computeBudgetStats(notes, settings);
          // Background async image caching for newly added notes
          if (settings.cacheImages) {
            const toCache = (msg.notes || []).slice(0, 6);
            toCache.forEach((n) => {
              if (n && n.id) cacheNoteMedia(n.id, n.hasDetail ? 6 : 1).catch(() => {});
            });
          }
          sendResponse({ ok: true, ...res, stats });
          break;
        }
        case 'ATTACH_COMMENTS': {
          await attachComments(msg.noteId, msg.comments || []);
          sendResponse({ ok: true });
          break;
        }
        case 'CACHE_NOTE_MEDIA': {
          const res = await cacheNoteMedia(msg.noteId, msg.maxImages || 6);
          sendResponse(res);
          break;
        }
        case 'GET_STATS': {
          const settings = await getSettings();
          const notes = await getAllNotes();
          const stats = XhsFilterEngine.computeBudgetStats(notes, settings);
          sendResponse({ ok: true, stats, settings });
          break;
        }
        case 'GET_NOTE': {
          const note = await getNoteById(msg.noteId);
          sendResponse({ ok: true, note });
          break;
        }
        case 'GET_ALL_NOTES': {
          const settings = await getSettings();
          const notes = await getAllNotes();
          const stats = XhsFilterEngine.computeBudgetStats(notes, settings);
          sendResponse({ ok: true, notes, settings, stats });
          break;
        }
        case 'MARK_DISLIKED': {
          const settings = await getSettings();
          const set = new Set(settings.dislikedNoteIds || []);
          if (msg.noteId) set.add(msg.noteId);
          const next = await saveSettings({ dislikedNoteIds: Array.from(set) });
          const notes = await getAllNotes();
          const stats = XhsFilterEngine.computeBudgetStats(notes, next);
          sendResponse({ ok: true, settings: next, stats });
          break;
        }
        case 'OPEN_READER': {
          const url = chrome.runtime.getURL('src/reader.html');
          await chrome.tabs.create({ url });
          sendResponse({ ok: true });
          break;
        }
        case 'CLEAR_ALL': {
          await clearAllData();
          sendResponse({ ok: true });
          break;
        }
        default:
          sendResponse({ ok: false, error: 'Unknown action' });
      }
    } catch (err) {
      sendResponse({ ok: false, error: String(err && err.message ? err.message : err) });
    }
  })();
  return true;
});
