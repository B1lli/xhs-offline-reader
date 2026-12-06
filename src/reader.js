// Standalone Offline Reader (works completely without network)
let allNotes = [];
let settings = { ...XhsFilterEngine.DEFAULT_SETTINGS };
let stats = null;
let showFilteredOnly = false;
let searchQuery = '';
let activeNote = null;
let activeImages = [];
let activeImgIdx = 0;

function sendBg(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(payload, (res) => resolve(res || { ok: false }));
  });
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function loadData() {
  const res = await sendBg({ action: 'GET_ALL_NOTES' });
  if (!res.ok) return;
  allNotes = res.notes || [];
  settings = res.settings || settings;
  stats = res.stats;
  syncFilterInputs();
  renderAll();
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
  if (stats.reachedGoal) {
    hint.textContent = `当前筛选条件下有效时长 ${stats.effectiveMinutes} 分钟，已满足 ${stats.targetMinutes} 分钟目标（通过率 ${stats.passRate}%）。`;
  } else {
    hint.textContent = `当前筛选后有效时长 ${stats.effectiveMinutes} 分钟，还差 ${stats.remainingMinutes} 分钟（按当前通过率 ${stats.passRate}% 估算，联网后需再自动滚动约 ${stats.estimatedRawNotesToFetch} 篇即可补齐）。`;
  }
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
    if (showFilteredOnly ? evalRes.pass : !evalRes.pass) continue;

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
    const coverSrc =
      note.coverDataUrl ||
      (note.imageDataUrls && note.imageDataUrls[0]) ||
      note.cover ||
      (note.images && note.images[0]) ||
      '';

    card.innerHTML = `
      ${coverSrc ? `<img class="note-cover" src="${coverSrc}" loading="lazy" alt="" />` : ''}
      <div class="note-body">
        <div class="note-badges">
          ${evalRes.pass ? `<span class="badge red">约 ${evalRes.readSeconds}s</span>` : `<span class="badge">已过滤: ${escapeHtml(evalRes.reason)}</span>`}
          ${note.hasDetail ? '<span class="badge">完整正文</span>' : ''}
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

function openModal(note) {
  activeNote = note;
  activeImages =
    note.imageDataUrls && note.imageDataUrls.length > 0
      ? note.imageDataUrls
      : note.images && note.images.length > 0
        ? note.images
        : note.coverDataUrl
          ? [note.coverDataUrl]
          : note.cover
            ? [note.cover]
            : [];
  activeImgIdx = 0;

  updateModalImage();
  document.getElementById('m-author').textContent = note.author || '未知作者';
  document.getElementById('m-likes').textContent = `❤️ ${note.likes || 0}`;
  document.getElementById('m-title').textContent = note.title || '无标题';
  document.getElementById('m-desc').textContent =
    note.desc || '（暂未抓取正文详情，联网后开启深度抓正文可补全）';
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
  const res = await sendBg({ action: 'MARK_DISLIKED', noteId: activeNote.id });
  if (res.ok) {
    settings = res.settings;
    stats = res.stats;
    document.getElementById('modal-root').style.display = 'none';
    renderAll();
  }
};

document.getElementById('m-block-author').onclick = async () => {
  if (!activeNote || !activeNote.author) return;
  const blockedAuthors = Array.from(new Set([...(settings.blockedAuthors || []), activeNote.author]));
  const res = await sendBg({ action: 'SAVE_SETTINGS', settings: { blockedAuthors } });
  if (res.ok) {
    settings = res.settings;
    stats = res.stats;
    document.getElementById('modal-root').style.display = 'none';
    renderAll();
  }
};

document.getElementById('r-search').oninput = (e) => {
  searchQuery = e.target.value;
  renderAll();
};

document.getElementById('r-toggle-filters').onclick = () => {
  const d = document.getElementById('filter-drawer');
  d.style.display = d.style.display === 'none' ? 'block' : 'none';
};

document.getElementById('r-show-filtered').onclick = (e) => {
  showFilteredOnly = !showFilteredOnly;
  e.target.textContent = showFilteredOnly ? '返回有效内容' : '查看被筛掉的';
  renderAll();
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
  const res = await sendBg({ action: 'SAVE_SETTINGS', settings: next });
  if (res.ok) {
    settings = res.settings;
    stats = res.stats;
    renderAll();
  }
};

loadData();
