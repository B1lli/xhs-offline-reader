function sendBg(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(payload, (res) => resolve(res || { ok: false }));
  });
}

(function showVersion() {
  const ver = chrome.runtime.getManifest().version;
  const titleSpan = document.querySelector('h1 span');
  if (titleSpan && ver) {
    titleSpan.textContent = `📕 小红书离线 2 小时 v${ver}`;
  }
})();

async function refresh() {
  const res = await sendBg({ action: 'GET_STATS' });
  if (!res.ok || !res.stats) return;
  const s = res.stats;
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

document.getElementById('btn-open-reader').onclick = () => {
  sendBg({ action: 'OPEN_READER' });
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
