const DB_NAME = 'XhsOfflineCacheDB';
const DB_VERSION = 1;
const STORE_NOTES = 'notes';

function sendBg(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(payload, (res) => {
      if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
      else resolve(res || { ok: false });
    });
  });
}

(function showVersion() {
  const ver = chrome.runtime.getManifest().version;
  const titleSpan = document.querySelector('h1 span');
  if (titleSpan && ver) {
    titleSpan.textContent = `📕 小红书离线 2 小时 v${ver}`;
  }
})();

async function readStatsDirectly() {
  try {
    const stored = await chrome.storage.local.get('xhs_settings');
    const settings = { ...XhsFilterEngine.DEFAULT_SETTINGS, ...(stored.xhs_settings || {}) };
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const d = e.target.result;
        if (!d.objectStoreNames.contains(STORE_NOTES)) {
          const s = d.createObjectStore(STORE_NOTES, { keyPath: 'id' });
          s.createIndex('savedAt', 'savedAt', { unique: false });
        }
        if (!d.objectStoreNames.contains('media')) {
          d.createObjectStore('media', { keyPath: 'url' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const notes = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NOTES, 'readonly');
      const req = tx.objectStore(STORE_NOTES).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    return XhsFilterEngine.computeBudgetStats(notes, settings);
  } catch (_) {
    return null;
  }
}

async function refresh() {
  let s = await readStatsDirectly();
  if (!s) {
    const res = await sendBg({ action: 'GET_STATS' });
    if (res.ok && res.stats) s = res.stats;
  }
  if (!s) return;
  document.getElementById('p-eff').textContent = s.effectiveMinutes;
  document.getElementById('p-target').textContent = s.targetMinutes;
  document.getElementById('p-pct').textContent = `${s.progressPercent}%`;
  document.getElementById('p-fill').style.width = `${s.progressPercent}%`;
  document.getElementById('p-pass').textContent = s.passedNotes;
  document.getElementById('p-filtered').textContent = s.filteredNotes;
  document.getElementById('p-rate').textContent = `${s.passRate}%`;
  document.getElementById('p-total').textContent = s.totalNotes;
  document.getElementById('p-detail').textContent = s.detailFetchedNotes;
  document.getElementById('p-need').textContent = s.reachedGoal ? '0 (已够!)' : `${s.estimatedRawNotesToFetch} 篇`;
}

// Open reader directly without depending on background Service Worker wakeup
document.getElementById('btn-open-reader').onclick = () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('src/reader.html') });
};

document.getElementById('btn-toggle-crawl').onclick = async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.url || !tab.url.includes('xiaohongshu.com')) {
    chrome.tabs.create({ url: 'https://www.xiaohongshu.com/explore' });
    return;
  }
  chrome.tabs.sendMessage(tab.id, { action: 'TOGGLE_CRAWL' }, () => {
    window.close();
  });
};

document.getElementById('btn-clear').onclick = async () => {
  if (!confirm('确定要清空所有已缓存的小红书帖子和离线图片吗？')) return;
  await sendBg({ action: 'CLEAR_ALL' });
  refresh();
};

refresh();
