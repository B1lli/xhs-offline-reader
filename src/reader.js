// Standalone Offline Reader (reads IndexedDB directly — zero 64MB IPC limit, works 100% offline!)
const DB_NAME = 'XhsOfflineCacheDB';
const DB_VERSION = 1;
const STORE_NOTES = 'notes';
const STORE_MEDIA = 'media';

let allNotes = [];
let settings = { ...XhsFilterEngine.DEFAULT_SETTINGS };
let stats = null;
let viewMode = 'valid'; // 'valid' | 'all' | 'filtered'
let searchQuery = '';
let activeNote = null;
let activeImages = [];
let activeImgIdx = 0;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_NOTES)) {
        const s = db.createObjectStore(STORE_NOTES, { keyPath: 'id' });
        s.createIndex('savedAt', 'savedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_MEDIA)) {
        db.createObjectStore(STORE_MEDIA, { keyPath: 'url' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGetAllNotes() {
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

async function idbGetMedia(url) {
  if (!url) return null;
  try {
    const db = await openDB();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_MEDIA, 'readonly');
      const req = tx.objectStore(STORE_MEDIA).get(url);
      req.onsuccess = () => resolve(req.result ? req.result.dataUrl : null);
      req.onerror = () => resolve(null);
    });
  } catch (_) {
    return null;
  }
}

async function getSettingsDirect() {
  const res = await chrome.storage.local.get('xhs_settings');
  return { ...XhsFilterEngine.DEFAULT_SETTINGS, ...(res.xhs_settings || {}) };
}

async function saveSettingsDirect(partial) {
  const cur = await getSettingsDirect();
  const next = { ...cur, ...partial };
  await chrome.storage.local.set({ xhs_settings: next });
  return next;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function loadData() {
  try {
    settings = await getSettingsDirect();
    allNotes = await idbGetAllNotes();
    stats = XhsFilterEngine.computeBudgetStats(allNotes, settings);
    // If user has cached notes but 0 complete-detail notes, auto-fallback to 'all' so screen is never blank!
    if (viewMode === 'valid' && stats.passedNotes === 0 && allNotes.length > 0) {
      viewMode = 'all';
      const sel = document.getElementById('r-view-mode');
      if (sel) sel.value = 'all';
    }
    syncFilterInputs();
    renderAll();
  } catch (err) {
    const empty = document.getElementById('empty-state');
    empty.style.display = 'block';
    empty.innerHTML = `<h3>读取本地缓存失败</h3><p>${escapeHtml(String(err))}</p>`;
  }
}

function syncFilterInputs() {
  document.getElementById('fd-target').value = settings.targetMinutes || 120;
  document.getElementById('fd-likes').value = settings.minLikes || 0;
  document.getElementById('fd-include').value = (settings.includeKeywords || []).join(', ');
  document.getElementById('fd-match-mode').value = settings.includeMatchMode === 'and' ? 'and' : 'or';
  document.getElementById('fd-exclude').value = (settings.excludeKeywords || []).join(', ');
  document.getElementById('fd-imgonly').checked = Boolean(settings.onlyImageText);
}

function renderStats() {
  if (!stats) return;
  document.getElementById('r-eff').textContent = stats.effectiveMinutes;
  document.getElementById('r-target').textContent = stats.targetMinutes;
  document.getElementById('r-pass').textContent = stats.passedNotes;
  document.getElementById('r-filtered').textContent = stats.filteredNotes;

  const hint = document.getElementById('fd-hint');
  const netLabel = navigator.onLine ? '在线' : '已断网（离线直读模式）';
  hint.textContent = `[${netLabel}] 总缓存 ${stats.totalNotes} 篇（含完整正文 ${stats.detailFetchedNotes} 篇，有效时长 ${stats.effectiveMinutes} 分钟，通过率 ${stats.passRate}%）。`;
}

function renderAll() {
  renderStats();
  const grid = document.getElementById('feed-grid');
  const empty = document.getElementById('empty-state');
  grid.innerHTML = '';

  const q = searchQuery.trim().toLowerCase();
  const visible = [];

  for (const note of allNotes) {
    const evalRes = XhsFilterEngine.evaluateNote(note, settings);
    if (viewMode === 'valid' && !evalRes.pass) continue;
    if (viewMode === 'filtered' && evalRes.pass) continue;

    if (q) {
      const hay = [note.title, note.desc, note.author, ...(note.tags || [])].join(' ').toLowerCase();
      if (!hay.includes(q)) continue;
    }
    visible.push({ note, evalRes });
  }

  if (visible.length === 0) {
    empty.style.display = 'block';
    return;
  }
  empty.style.display = 'none';

  const frag = document.createDocumentFragment();
  for (const { note, evalRes } of visible) {
    const card = document.createElement('div');
    card.className = 'note-card';
    // Prefer offline base64 dataUrl so it renders 100% offline
    const coverSrc =
      note.coverDataUrl ||
      (note.imageDataUrls && note.imageDataUrls[0]) ||
      (navigator.onLine ? (note.cover || (note.images && note.images[0]) || '') : '');

    card.innerHTML = `
      ${coverSrc ? `<img class="note-cover" src="${coverSrc}" loading="lazy" alt="" />` : '<div class="note-cover" style="display:flex;align-items:center;justify-content:center;color:#999;font-size:12px;">离线无图</div>'}
      <div class="note-body">
        <div class="note-badges">
          ${evalRes.pass ? `<span class="badge red">约 ${evalRes.readSeconds}s</span>` : `<span class="badge">${escapeHtml(evalRes.reason)}</span>`}
          ${note.hasDetail ? '<span class="badge">完整正文</span>' : '<span class="badge">仅摘要</span>'}
        </div>
        <div class="note-title">${escapeHtml(note.title || note.desc || '无标题')}</div>
        <div class="note-footer">
          <span>${escapeHtml(note.author || '匿名')}</span>
          <span>❤️ ${escapeHtml(String(note.likes || 0))}</span>
        </div>
      </div>
    `;
    card.onclick = () => openModal(note);
    frag.appendChild(card);
  }
  grid.appendChild(frag);
}

async function openModal(note) {
  activeNote = note;
  const resolvedImgs = [];
  if (note.imageDataUrls && note.imageDataUrls.length > 0) {
    resolvedImgs.push(...note.imageDataUrls);
  } else {
    // Try resolving from STORE_MEDIA in IndexedDB for 100% offline display
    const urls = (note.images && note.images.length > 0) ? note.images : (note.cover ? [note.cover] : []);
    for (const u of urls) {
      const cached = await idbGetMedia(u);
      if (cached) resolvedImgs.push(cached);
      else if (navigator.onLine) resolvedImgs.push(u);
    }
    if (resolvedImgs.length === 0 && note.coverDataUrl) {
      resolvedImgs.push(note.coverDataUrl);
    }
  }

  activeImages = resolvedImgs;
  activeImgIdx = 0;

  updateModalImage();
  document.getElementById('m-author').textContent = note.author || '未知作者';
  document.getElementById('m-likes').textContent = `❤️ ${note.likes || 0}`;
  document.getElementById('m-title').textContent = note.title || '无标题';
  document.getElementById('m-desc').textContent =
    note.desc || '（该帖子暂未抓到正文详情，联网后重新滚动可补全）';
  document.getElementById('m-tags').innerHTML = (note.tags || [])
    .map((t) => `<span>#${escapeHtml(t)}</span>`)
    .join('');

  const cWrap = document.getElementById('m-comments');
  if (note.comments && note.comments.length > 0) {
    cWrap.innerHTML =
      `<h4>热门评论 (${note.comments.length})</h4>` +
      note.comments
        .map(
          (c) => `
          <div class="m-comment">
            <div class="m-comment-user">${escapeHtml(c.user)} ${c.ipLocation ? `· ${escapeHtml(c.ipLocation)}` : ''}</div>
            <div>${escapeHtml(c.content)}</div>
          </div>`
        )
        .join('');
  } else {
    cWrap.innerHTML = '';
  }

  document.getElementById('modal-root').style.display = 'flex';
}

function updateModalImage() {
  const img = document.getElementById('m-img');
  const counter = document.getElementById('m-counter');
  if (activeImages.length > 0) {
    img.src = activeImages[activeImgIdx];
    img.style.display = 'block';
    counter.textContent = `${activeImgIdx + 1} / ${activeImages.length}`;
  } else {
    img.style.display = 'none';
    counter.textContent = '0 / 0';
  }
}

document.getElementById('m-close').onclick = () => {
  document.getElementById('modal-root').style.display = 'none';
};
document.getElementById('modal-root').onclick = (e) => {
  if (e.target.id === 'modal-root') {
    document.getElementById('modal-root').style.display = 'none';
  }
};
document.getElementById('m-prev').onclick = () => {
  if (activeImages.length <= 1) return;
  activeImgIdx = (activeImgIdx - 1 + activeImages.length) % activeImages.length;
  updateModalImage();
};
document.getElementById('m-next').onclick = () => {
  if (activeImages.length <= 1) return;
  activeImgIdx = (activeImgIdx + 1) % activeImages.length;
  updateModalImage();
};

document.addEventListener('keydown', (e) => {
  if (document.getElementById('modal-root').style.display !== 'flex') return;
  if (e.key === 'Escape') document.getElementById('modal-root').style.display = 'none';
  if (e.key === 'ArrowLeft') document.getElementById('m-prev').click();
  if (e.key === 'ArrowRight') document.getElementById('m-next').click();
});

document.getElementById('m-dislike').onclick = async () => {
  if (!activeNote) return;
  const set = new Set(settings.dislikedNoteIds || []);
  set.add(activeNote.id);
  settings = await saveSettingsDirect({ dislikedNoteIds: Array.from(set) });
  stats = XhsFilterEngine.computeBudgetStats(allNotes, settings);
  document.getElementById('modal-root').style.display = 'none';
  renderAll();
};

document.getElementById('m-block-author').onclick = async () => {
  if (!activeNote || !activeNote.author) return;
  const blockedAuthors = Array.from(new Set([...(settings.blockedAuthors || []), activeNote.author]));
  settings = await saveSettingsDirect({ blockedAuthors });
  stats = XhsFilterEngine.computeBudgetStats(allNotes, settings);
  document.getElementById('modal-root').style.display = 'none';
  renderAll();
};

document.getElementById('r-search').oninput = (e) => {
  searchQuery = e.target.value;
  renderAll();
};

document.getElementById('r-view-mode').onchange = (e) => {
  viewMode = e.target.value;
  renderAll();
};

document.getElementById('r-toggle-filters').onclick = () => {
  const d = document.getElementById('filter-drawer');
  d.style.display = d.style.display === 'none' ? 'block' : 'none';
};

document.getElementById('fd-save').onclick = async () => {
  const parseList = (s) => s.split(/[,，\n]/).map((x) => x.trim()).filter(Boolean);
  const next = {
    targetMinutes: Math.max(5, parseInt(document.getElementById('fd-target').value, 10) || 120),
    minLikes: Math.max(0, parseInt(document.getElementById('fd-likes').value, 10) || 0),
    includeKeywords: parseList(document.getElementById('fd-include').value),
    includeMatchMode: document.getElementById('fd-match-mode').value === 'and' ? 'and' : 'or',
    excludeKeywords: parseList(document.getElementById('fd-exclude').value),
    onlyImageText: document.getElementById('fd-imgonly').checked
  };
  settings = await saveSettingsDirect(next);
  stats = XhsFilterEngine.computeBudgetStats(allNotes, settings);
  renderAll();
};

loadData();
