// Content Script for xiaohongshu.com
// 1. Injects page-hook.js into MAIN world at document_start
// 2. Auto-scrolls & captures notes until effective (filtered) reading time reaches target (default 120 min)
// 3. Intercepts card clicks when offline or offline-first mode is on, rendering instant cached modal

(function () {
  const HOOK_SOURCE = 'XHS_OFFLINE_CACHE_HOOK';

  // 1. Inject MAIN world hook immediately
  function injectHook() {
    try {
      const script = document.createElement('script');
      script.src = chrome.runtime.getURL('src/page-hook.js');
      script.async = false;
      (document.head || document.documentElement).appendChild(script);
      script.onload = () => script.remove();
    } catch (_) {}
  }
  injectHook();

  // State
  let currentSettings = { ...XhsFilterEngine.DEFAULT_SETTINGS };
  let currentStats = null;
  let isCrawling = false;
  let crawlStatusText = '就绪';
  let detailAttempts = new Map(); // noteId -> attempt count (max 2 retries on failure)
  let detailArrivedResolvers = new Map(); // noteId -> resolver when API hook delivers detail
  let detailInFlight = false;
  let uiRefs = {};

  function sendBg(payload) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(payload, (res) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
          } else {
            resolve(res || { ok: false });
          }
        });
      } catch (e) {
        resolve({ ok: false, error: String(e) });
      }
    });
  }

  // Listen to messages from MAIN world hook
  window.addEventListener('message', async (event) => {
    if (event.source !== window || !event.data || event.data.source !== HOOK_SOURCE) return;
    const { type, payload } = event.data;

    if (type === 'FEED_BATCH' && payload && Array.isArray(payload.notes)) {
      const res = await sendBg({ action: 'UPSERT_NOTES', notes: payload.notes });
      if (res.ok && res.stats) {
        currentStats = res.stats;
        renderPanel();
      }
    } else if (type === 'NOTE_DETAIL' && payload && Array.isArray(payload.notes)) {
      const res = await sendBg({ action: 'UPSERT_NOTES', notes: payload.notes });
      for (const n of payload.notes) {
        if (n && n.id) {
          const resolveFn = detailArrivedResolvers.get(n.id);
          if (resolveFn) {
            detailArrivedResolvers.delete(n.id);
            resolveFn(true);
          }
          if (currentSettings.cacheImages) {
            sendBg({ action: 'CACHE_NOTE_MEDIA', noteId: n.id, maxImages: 8 });
          }
        }
      }
      if (res.ok && res.stats) {
        currentStats = res.stats;
        renderPanel();
      }
    } else if (type === 'NOTE_COMMENTS' && payload && payload.noteId) {
      await sendBg({
        action: 'ATTACH_COMMENTS',
        noteId: payload.noteId,
        comments: payload.comments || []
      });
    }
  });

  // DOM fallback extraction for visible cards
  function extractNoteIdFromElement(el) {
    if (!el) return null;
    const link = el.querySelector('a[href*="/explore/"], a[href*="/search_result/"]') || el.closest('a[href*="/explore/"], a[href*="/search_result/"]');
    const href = (link && link.getAttribute('href')) || '';
    const m = href.match(/\/(?:explore|search_result)\/([a-zA-Z0-9]{16,32})/);
    if (m) return m[1];
    const dataId = el.getAttribute('data-note-id') || el.getAttribute('data-id');
    return dataId || null;
  }

  function scanVisibleDomCards() {
    const cards = document.querySelectorAll('section.note-item, .note-item');
    const batch = [];
    cards.forEach((card) => {
      const id = extractNoteIdFromElement(card);
      if (!id) return;
      const titleEl = card.querySelector('.title, a.title, .footer .title span');
      const authorEl = card.querySelector('.author-wrapper .name, .name');
      const likeEl = card.querySelector('.like-wrapper .count, .count');
      const imgEl = card.querySelector('img');
      const isVideo = Boolean(card.querySelector('.play-icon, [class*="video"]'));

      const title = titleEl ? titleEl.textContent.trim() : '';
      const author = authorEl ? authorEl.textContent.trim() : '';
      const likes = likeEl ? likeEl.textContent.trim() : 0;
      const cover = imgEl ? imgEl.src || imgEl.getAttribute('data-src') || '' : '';
      const link = card.querySelector('a[href*="/explore/"], a[href*="/search_result/"]');
      const href = link ? link.getAttribute('href') : `/explore/${id}`;

      batch.push({
        id,
        title,
        author,
        likes,
        cover,
        images: cover ? [cover] : [],
        type: isVideo ? 'video' : 'normal',
        url: href.startsWith('http') ? href : `https://www.xiaohongshu.com${href}`,
        hasDetail: false
      });
    });
    return batch;
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function closeXhsNativeModal() {
    const closeBtn =
      document.querySelector('.close-circle, .close-box, [class*="close-mask"], .note-detail-mask .close') ||
      document.querySelector('button[aria-label="关闭"]');
    if (closeBtn) {
      closeBtn.click();
    } else {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
    }
  }

  function extractDetailFromOpenModal(noteId) {
    const modal = document.querySelector('#noteContainer, .note-detail-mask, .note-container');
    if (!modal) return null;
    const titleEl = modal.querySelector('#detail-title, .title');
    const descEl = modal.querySelector('#detail-desc, .desc, .note-text');
    const authorEl = modal.querySelector('.author-wrapper .username, .username, .author .name');
    const imgEls = modal.querySelectorAll('.swiper-slide img, .media-container img, .note-slider img');
    const tagEls = modal.querySelectorAll('a.tag, #hash-tag');
    const commentEls = modal.querySelectorAll('.comment-item');

    const title = titleEl ? titleEl.textContent.trim() : '';
    const desc = descEl ? descEl.textContent.trim() : '';
    const author = authorEl ? authorEl.textContent.trim() : '';
    const images = Array.from(new Set(
      Array.from(imgEls)
        .map((im) => im.src || im.getAttribute('data-src') || '')
        .filter((u) => u && !u.startsWith('data:') && !u.includes('avatar'))
    ));
    const tags = Array.from(tagEls).map((t) => t.textContent.replace(/^#/, '').trim()).filter(Boolean);
    const comments = Array.from(commentEls).slice(0, 10).map((c) => ({
      user: (c.querySelector('.author-wrapper .name, .name') || {}).textContent?.trim() || '匿名用户',
      content: (c.querySelector('.content, .note-text') || {}).textContent?.trim() || '',
      likes: 0,
      ipLocation: ''
    })).filter((c) => c.content);

    if (!desc && !title && images.length === 0) return null;
    return {
      id: noteId,
      title,
      desc,
      author,
      images,
      tags,
      comments,
      hasDetail: true
    };
  }

  async function tryOpenCardForDetail(card, noteId) {
    if (detailInFlight) return false;
    detailInFlight = true;
    const tries = (detailAttempts.get(noteId) || 0) + 1;
    detailAttempts.set(noteId, tries);

    try {
      card.scrollIntoView({ block: 'center', behavior: 'instant' });
      await sleep(150);

      // Prepare promise waiting for API hook NOTE_DETAIL
      let apiResolved = false;
      const apiWait = new Promise((resolve) => {
        detailArrivedResolvers.set(noteId, () => {
          apiResolved = true;
          resolve(true);
        });
        setTimeout(() => {
          detailArrivedResolvers.delete(noteId);
          resolve(false);
        }, 3200);
      });

      const clickTarget = card.querySelector('a.cover, img, .cover') || card;
      window.__XHS_BYPASS_INTERCEPT__ = true;
      clickTarget.click();
      window.__XHS_BYPASS_INTERCEPT__ = false;

      // Wait for either API hook detail or modal DOM ready (min 700ms for comments to arrive)
      await apiWait;
      if (apiResolved) {
        await sleep(300);
      } else {
        // Fallback: extract full detail directly from the rendered modal DOM
        const domDetail = extractDetailFromOpenModal(noteId);
        if (domDetail) {
          await sendBg({ action: 'UPSERT_NOTES', notes: [domDetail] });
          if (currentSettings.cacheImages) {
            sendBg({ action: 'CACHE_NOTE_MEDIA', noteId, maxImages: 8 });
          }
          apiResolved = true;
        }
      }

      closeXhsNativeModal();
      await sleep(350);
      return apiResolved;
    } catch (_) {
      window.__XHS_BYPASS_INTERCEPT__ = false;
      closeXhsNativeModal();
      return false;
    } finally {
      detailInFlight = false;
    }
  }

  async function runCrawlLoop() {
    if (isCrawling) return;
    isCrawling = true;
    crawlStatusText = '正在采集并计算 2 小时有效时长...';
    renderPanel();

    let stagnantRounds = 0;
    let lastTotal = (currentStats && currentStats.totalNotes) || 0;

    while (isCrawling) {
      // 1. Scan DOM cards as fallback & merge
      const domBatch = scanVisibleDomCards();
      if (domBatch.length > 0) {
        const res = await sendBg({ action: 'UPSERT_NOTES', notes: domBatch });
        if (res.ok && res.stats) {
          currentStats = res.stats;
          renderPanel();
        }
      } else {
        const st = await sendBg({ action: 'GET_STATS' });
        if (st.ok) {
          currentStats = st.stats;
          currentSettings = st.settings;
          renderPanel();
        }
      }

      // 2. Only auto-stop if user explicitly enabled stopAtTarget
      if (currentSettings.stopAtTarget && currentStats && currentStats.reachedGoal) {
        isCrawling = false;
        crawlStatusText = `已达标并自动停止！有效内容 ${currentStats.effectiveMinutes} 分钟`;
        renderPanel();
        break;
      }

      // 3. Open ALL visible cards (that pass pre-filter and lack full detail) before scrolling
      const inSearchPage = location.pathname.includes('/search_result');
      if (currentSettings.autoOpenDetail) {
        const allCards = Array.from(document.querySelectorAll('section.note-item, .note-item'));
        const pendingCards = [];
        for (const card of allCards) {
          const rect = card.getBoundingClientRect();
          if (rect.bottom < 40 || rect.top > window.innerHeight - 40) continue;
          const id = extractNoteIdFromElement(card);
          if (!id) continue;
          if ((detailAttempts.get(id) || 0) >= 2) continue;

          const existingRes = await sendBg({ action: 'GET_NOTE', noteId: id });
          const existing = existingRes.note;
          if (existing) {
            if (existing.hasDetail) continue;
            const preEval = XhsFilterEngine.passesPreFilter(existing, currentSettings, { inSearchPage });
            if (!preEval.pass) {
              detailAttempts.set(id, 99);
              continue;
            }
          }
          pendingCards.push({ card, id });
        }

        for (let i = 0; i < pendingCards.length; i++) {
          if (!isCrawling) break;
          if (currentSettings.stopAtTarget && currentStats && currentStats.reachedGoal) break;
          const { card, id } = pendingCards[i];
          if (!document.contains(card)) continue;

          crawlStatusText = `正在抓取本屏第 ${i + 1}/${pendingCards.length} 篇完整正文（已完整抓取 ${currentStats ? currentStats.detailFetchedNotes : 0} 篇）`;
          renderPanel();
          await tryOpenCardForDetail(card, id);

          const st = await sendBg({ action: 'GET_STATS' });
          if (st.ok && st.stats) {
            currentStats = st.stats;
            renderPanel();
          }
        }
      }

      if (!isCrawling) break;
      if (currentSettings.stopAtTarget && currentStats && currentStats.reachedGoal) {
        isCrawling = false;
        crawlStatusText = `已达标并自动停止！有效内容 ${currentStats.effectiveMinutes} 分钟`;
        renderPanel();
        break;
      }

      // 4. Scroll down with overlap (75% viewport) so no card at viewport edge is skipped
      const scrollHint = currentStats && currentStats.reachedGoal
        ? `已超目标（当前 ${currentStats.effectiveMinutes} 分钟），继续无限滚动囤帖...`
        : `本屏已全部缓存，向下滚动加载更多（距 ${currentSettings.targetMinutes} 分钟参考线还差 ${currentStats ? currentStats.remainingMinutes : currentSettings.targetMinutes} 分钟）`;
      crawlStatusText = scrollHint;
      renderPanel();
      const scrollStep = Math.round(window.innerHeight * 0.75);
      window.scrollBy({ top: scrollStep, behavior: 'smooth' });

      await sleep(Math.max(900, currentSettings.scrollDelayMs || 1800));

      const st = await sendBg({ action: 'GET_STATS' });
      if (st.ok && st.stats) {
        currentStats = st.stats;
        if (currentStats.totalNotes <= lastTotal) {
          stagnantRounds++;
          if (stagnantRounds >= 5) {
            window.scrollBy({ top: -300, behavior: 'instant' });
            await sleep(300);
            window.scrollBy({ top: 900, behavior: 'smooth' });
            stagnantRounds = 0;
          }
        } else {
          lastTotal = currentStats.totalNotes;
          stagnantRounds = 0;
        }
        renderPanel();
      }
    }
  }

  function stopCrawl() {
    isCrawling = false;
    crawlStatusText = '已暂停采集';
    renderPanel();
  }

  // Offline / Cached Instant Modal Viewer on xiaohongshu.com
  function showOfflineModal(note) {
    const old = document.getElementById('xhs-offline-modal-root');
    if (old) old.remove();

    const imgs = (note.imageDataUrls && note.imageDataUrls.length > 0)
      ? note.imageDataUrls
      : (note.images && note.images.length > 0)
        ? note.images
        : (note.coverDataUrl ? [note.coverDataUrl] : (note.cover ? [note.cover] : []));

    let imgIdx = 0;
    const readSec = XhsFilterEngine.estimateNoteReadSeconds(note, currentSettings);

    const root = document.createElement('div');
    root.id = 'xhs-offline-modal-root';
    root.innerHTML = `
      <div class="xhs-om-backdrop">
        <div class="xhs-om-card">
          <button class="xhs-om-close" title="关闭">✕</button>
          <div class="xhs-om-left">
            ${imgs.length > 0 ? `<img class="xhs-om-img" src="${imgs[0]}" alt="note image" />` : '<div class="xhs-om-noimg">暂无图片</div>'}
            ${imgs.length > 1 ? `
              <button class="xhs-om-nav prev">‹</button>
              <button class="xhs-om-nav next">›</button>
              <div class="xhs-om-counter">1 / ${imgs.length}</div>
            ` : ''}
          </div>
          <div class="xhs-om-right">
            <div class="xhs-om-badge-row">
              <span class="xhs-om-badge offline">离线秒开缓存</span>
              <span class="xhs-om-badge time">预计阅读 ${readSec}s</span>
              ${note.hasDetail ? '<span class="xhs-om-badge detail">完整正文</span>' : '<span class="xhs-om-badge light">仅卡片摘要</span>'}
            </div>
            <div class="xhs-om-author">
              <strong>${escapeHtml(note.author || '未知作者')}</strong>
              <span class="xhs-om-likes">❤️ ${escapeHtml(String(note.likes || 0))}</span>
            </div>
            <h2 class="xhs-om-title">${escapeHtml(note.title || '无标题')}</h2>
            <div class="xhs-om-desc">${escapeHtml(note.desc || '（该帖子暂未抓取正文详情，建议联网时开启“深度抓正文”重新滚动补充）').replace(/\n/g, '<br>')}</div>
            ${note.tags && note.tags.length > 0 ? `
              <div class="xhs-om-tags">
                ${note.tags.map((t) => `<span class="xhs-om-tag">#${escapeHtml(t)}</span>`).join('')}
              </div>
            ` : ''}
            <div class="xhs-om-actions">
              <button class="xhs-om-btn danger" id="xhs-om-dislike">不感兴趣（扣除时长并屏蔽）</button>
              <button class="xhs-om-btn" id="xhs-om-block-author">屏蔽作者</button>
            </div>
            ${note.comments && note.comments.length > 0 ? `
              <div class="xhs-om-comments">
                <h4>热门评论 (${note.comments.length})</h4>
                ${note.comments.map((c) => `
                  <div class="xhs-om-comment">
                    <div class="xhs-om-c-user">${escapeHtml(c.user)} ${c.ipLocation ? `<span>· ${escapeHtml(c.ipLocation)}</span>` : ''}</div>
                    <div class="xhs-om-c-text">${escapeHtml(c.content)}</div>
                  </div>
                `).join('')}
              </div>
            ` : ''}
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(root);

    const imgEl = root.querySelector('.xhs-om-img');
    const counterEl = root.querySelector('.xhs-om-counter');
    function updateImg() {
      if (imgEl && imgs[imgIdx]) imgEl.src = imgs[imgIdx];
      if (counterEl) counterEl.textContent = `${imgIdx + 1} / ${imgs.length}`;
    }

    root.querySelector('.xhs-om-close').onclick = () => root.remove();
    root.querySelector('.xhs-om-backdrop').onclick = (e) => {
      if (e.target.classList.contains('xhs-om-backdrop')) root.remove();
    };
    const prevBtn = root.querySelector('.xhs-om-nav.prev');
    const nextBtn = root.querySelector('.xhs-om-nav.next');
    if (prevBtn) prevBtn.onclick = () => { imgIdx = (imgIdx - 1 + imgs.length) % imgs.length; updateImg(); };
    if (nextBtn) nextBtn.onclick = () => { imgIdx = (imgIdx + 1) % imgs.length; updateImg(); };

    root.querySelector('#xhs-om-dislike').onclick = async () => {
      const res = await sendBg({ action: 'MARK_DISLIKED', noteId: note.id });
      if (res.ok) {
        currentSettings = res.settings;
        currentStats = res.stats;
        renderPanel();
      }
      root.remove();
    };

    root.querySelector('#xhs-om-block-author').onclick = async () => {
      if (!note.author) return;
      const list = Array.from(new Set([...(currentSettings.blockedAuthors || []), note.author]));
      const res = await sendBg({ action: 'SAVE_SETTINGS', settings: { blockedAuthors: list } });
      if (res.ok) {
        currentSettings = res.settings;
        currentStats = res.stats;
        renderPanel();
      }
      root.remove();
    };
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // Click interceptor for offline / cached instant open
  // IMPORTANT: preventDefault() & stopImmediatePropagation() MUST be called synchronously
  // before any await, otherwise XHS native handler fires and fails with network error offline!
  document.addEventListener(
    'click',
    (e) => {
      if (window.__XHS_BYPASS_INTERCEPT__) return;
      if (e.target.closest('#xhs-offline-panel') || e.target.closest('#xhs-offline-modal-root')) return;

      const card = e.target.closest('section.note-item, .note-item');
      if (!card) return;

      const shouldIntercept = !navigator.onLine || currentSettings.offlineIntercept;
      if (!shouldIntercept) return;

      const noteId = extractNoteIdFromElement(card);
      if (!noteId) return;

      // Synchronously block native XHS click/navigation first
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();

      sendBg({ action: 'GET_NOTE', noteId }).then((res) => {
        if (res && res.ok && res.note) {
          showOfflineModal(res.note);
        } else {
          // Not cached yet: if online, allow fallback open; if offline, show friendly toast
          if (navigator.onLine) {
            const target = card.querySelector('a.cover, img, .cover') || card;
            window.__XHS_BYPASS_INTERCEPT__ = true;
            target.click();
            window.__XHS_BYPASS_INTERCEPT__ = false;
          } else {
            crawlStatusText = `该帖子 (${noteId.slice(0, 6)}...) 未在本地缓存中，请点「离线阅读器」查看已囤帖子`;
            renderPanel();
          }
        }
      });
    },
    true
  );

  // Floating Control Panel UI
  function createPanel() {
    if (document.getElementById('xhs-offline-panel')) return;
    const panel = document.createElement('div');
    panel.id = 'xhs-offline-panel';
    panel.innerHTML = `
      <div class="xhs-op-header">
        <span class="xhs-op-logo">📕 离线刷2小时 <small style="opacity:0.85;font-weight:400;">v${chrome.runtime.getManifest().version}</small></span>
        <div class="xhs-op-hbtns">
          <button id="xhs-op-toggle-filter" title="筛选设置">筛选</button>
          <button id="xhs-op-minimize" title="折叠">—</button>
        </div>
      </div>
      <div class="xhs-op-body">
        <div class="xhs-op-progress-wrap">
          <div class="xhs-op-progress-text">
            <span>有效时长：<strong id="xhs-op-eff-min">0</strong> / <span id="xhs-op-target-min">120</span> 分钟</span>
            <span id="xhs-op-pct">0%</span>
          </div>
          <div class="xhs-op-bar"><div id="xhs-op-bar-fill"></div></div>
        </div>
        <div class="xhs-op-metrics">
          <div>有效帖：<strong id="xhs-op-pass">0</strong></div>
          <div>已过滤：<strong id="xhs-op-filtered">0</strong></div>
          <div>通过率：<strong id="xhs-op-rate">100%</strong></div>
          <div>总缓存：<strong id="xhs-op-total">0</strong></div>
        </div>
        <div class="xhs-op-status" id="xhs-op-status">就绪 · 仅计入筛选后感兴趣内容</div>
        <div class="xhs-op-btns">
          <button id="xhs-op-start" class="primary">开始自动滚动缓存</button>
          <button id="xhs-op-reader">离线阅读器</button>
        </div>
        <label class="xhs-op-check">
          <input type="checkbox" id="xhs-op-intercept" checked />
          点击卡片优先秒开本地缓存（无网必开）
        </label>
        <div class="xhs-op-filter-box" id="xhs-op-filter-box" style="display:none;">
          <div class="xhs-op-field">
            <label>领域热词快速选（点击添加/取消）</label>
            <div class="xhs-op-domain-tabs" id="xhs-f-domain-tabs"></div>
            <div class="xhs-op-tag-chips" id="xhs-f-tag-chips"></div>
          </div>
          <div class="xhs-op-field">
            <label>已选 Tag / 关键词（逗号分隔，留空不限）</label>
            <input type="text" id="xhs-f-include" placeholder="如：AI, 独立开发, 露营" />
          </div>
          <div class="xhs-op-field row">
            <span>多 Tag 匹配：</span>
            <label><input type="radio" name="xhs-match-mode" value="or" checked /> 并集 (任一)</label>
            <label><input type="radio" name="xhs-match-mode" value="and" /> 交集 (全部)</label>
          </div>
          <div class="xhs-op-field">
            <label>屏蔽关键词（逗号分隔）</label>
            <input type="text" id="xhs-f-exclude" placeholder="如：广告,代购,抽奖" />
          </div>
          <div class="xhs-op-field row">
            <label>参考时长 <input type="number" id="xhs-f-target" min="5" max="600" value="120" style="width:55px" /> 分</label>
            <label>最低赞 <input type="number" id="xhs-f-likes" min="0" value="0" style="width:55px" /></label>
            <label><input type="checkbox" id="xhs-f-imgonly" /> 仅图文</label>
          </div>
          <div class="xhs-op-field row">
            <label><input type="checkbox" id="xhs-f-detail" checked /> 深度抓正文与多图</label>
            <label><input type="checkbox" id="xhs-f-stop" /> 达标后自动停</label>
          </div>
          <button id="xhs-f-save" class="primary full">保存筛选并重算有效时长</button>
          <div class="xhs-op-btns" style="margin-top:6px;margin-bottom:0;">
            <button id="xhs-f-search-crawl" title="用已选 Tag 跳转到小红书搜索页并自动开囤">🔍 去搜索页定向囤帖</button>
            <button id="xhs-f-next-tag" style="display:none;" title="并集模式下切换到下一个 Tag 的搜索页">下个 Tag ➔</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(panel);

    uiRefs = {
      panel,
      body: panel.querySelector('.xhs-op-body'),
      effMin: panel.querySelector('#xhs-op-eff-min'),
      targetMin: panel.querySelector('#xhs-op-target-min'),
      pct: panel.querySelector('#xhs-op-pct'),
      barFill: panel.querySelector('#xhs-op-bar-fill'),
      pass: panel.querySelector('#xhs-op-pass'),
      filtered: panel.querySelector('#xhs-op-filtered'),
      rate: panel.querySelector('#xhs-op-rate'),
      total: panel.querySelector('#xhs-op-total'),
      status: panel.querySelector('#xhs-op-status'),
      startBtn: panel.querySelector('#xhs-op-start'),
      readerBtn: panel.querySelector('#xhs-op-reader'),
      interceptChk: panel.querySelector('#xhs-op-intercept'),
      filterBox: panel.querySelector('#xhs-op-filter-box'),
      fTarget: panel.querySelector('#xhs-f-target'),
      fInclude: panel.querySelector('#xhs-f-include'),
      fExclude: panel.querySelector('#xhs-f-exclude'),
      fLikes: panel.querySelector('#xhs-f-likes'),
      fImgOnly: panel.querySelector('#xhs-f-imgonly'),
      fDetail: panel.querySelector('#xhs-f-detail'),
      fStop: panel.querySelector('#xhs-f-stop'),
      fDomainTabs: panel.querySelector('#xhs-f-domain-tabs'),
      fTagChips: panel.querySelector('#xhs-f-tag-chips'),
      fSearchCrawl: panel.querySelector('#xhs-f-search-crawl'),
      fNextTag: panel.querySelector('#xhs-f-next-tag')
    };

    const parseList = (s) => s.split(/[,，\n]/).map((x) => x.trim()).filter(Boolean);
    const domainNames = Object.keys(XhsFilterEngine.DOMAIN_TAG_PRESETS || {});
    let activeDomain = domainNames[0] || '';

    function renderDomainChips() {
      if (!uiRefs.fDomainTabs || !uiRefs.fTagChips) return;
      const selectedSet = new Set(parseList(uiRefs.fInclude.value).map((x) => x.toLowerCase()));
      uiRefs.fDomainTabs.innerHTML = domainNames
        .map((d) => `<button type="button" class="xhs-domain-tab ${d === activeDomain ? 'active' : ''}" data-domain="${escapeHtml(d)}">${escapeHtml(d)}</button>`)
        .join('');
      const tags = (XhsFilterEngine.DOMAIN_TAG_PRESETS && XhsFilterEngine.DOMAIN_TAG_PRESETS[activeDomain]) || [];
      uiRefs.fTagChips.innerHTML = tags
        .map((t) => `<button type="button" class="xhs-tag-chip ${selectedSet.has(t.toLowerCase()) ? 'selected' : ''}" data-tag="${escapeHtml(t)}">#${escapeHtml(t)}</button>`)
        .join('');

      uiRefs.fDomainTabs.querySelectorAll('.xhs-domain-tab').forEach((btn) => {
        btn.onclick = () => {
          activeDomain = btn.getAttribute('data-domain');
          renderDomainChips();
        };
      });
      uiRefs.fTagChips.querySelectorAll('.xhs-tag-chip').forEach((btn) => {
        btn.onclick = () => {
          const tag = btn.getAttribute('data-tag');
          const list = parseList(uiRefs.fInclude.value);
          const idx = list.findIndex((x) => x.toLowerCase() === tag.toLowerCase());
          if (idx >= 0) list.splice(idx, 1);
          else list.push(tag);
          uiRefs.fInclude.value = list.join(', ');
          renderDomainChips();
        };
      });
    }

    uiRefs.fInclude.oninput = renderDomainChips;

    async function collectAndSaveFilters() {
      const checkedMode = panel.querySelector('input[name="xhs-match-mode"]:checked');
      const next = {
        targetMinutes: Math.max(5, parseInt(uiRefs.fTarget.value, 10) || 120),
        includeKeywords: parseList(uiRefs.fInclude.value),
        includeMatchMode: checkedMode ? checkedMode.value : 'or',
        excludeKeywords: parseList(uiRefs.fExclude.value),
        minLikes: Math.max(0, parseInt(uiRefs.fLikes.value, 10) || 0),
        onlyImageText: uiRefs.fImgOnly.checked,
        autoOpenDetail: uiRefs.fDetail.checked,
        stopAtTarget: uiRefs.fStop.checked
      };
      const res = await sendBg({ action: 'SAVE_SETTINGS', settings: next });
      if (res.ok) {
        currentSettings = res.settings;
        currentStats = res.stats;
      }
      return res;
    }

    function navigateToSearch(queryText, queueIdx = 0) {
      const url = `https://www.xiaohongshu.com/search_result?keyword=${encodeURIComponent(queryText)}&source=web_search_result_notes`;
      chrome.storage.local.set({ xhs_auto_search_crawl: { active: true, queueIdx, ts: Date.now() } }, () => {
        window.location.href = url;
      });
    }

    uiRefs.fSearchCrawl.onclick = async () => {
      await collectAndSaveFilters();
      const kws = currentSettings.includeKeywords || [];
      if (kws.length === 0) {
        crawlStatusText = '请先勾选或输入至少 1 个感兴趣 Tag / 关键词！';
        renderPanel();
        return;
      }
      const query = currentSettings.includeMatchMode === 'and' ? kws.join(' ') : kws[0];
      navigateToSearch(query, 0);
    };

    uiRefs.fNextTag.onclick = async () => {
      const kws = currentSettings.includeKeywords || [];
      if (kws.length <= 1) return;
      const stored = await new Promise((r) => chrome.storage.local.get('xhs_auto_search_crawl', r));
      const curIdx = (stored.xhs_auto_search_crawl && stored.xhs_auto_search_crawl.queueIdx) || 0;
      const nextIdx = (curIdx + 1) % kws.length;
      navigateToSearch(kws[nextIdx], nextIdx);
    };

    uiRefs.renderDomainChips = renderDomainChips;

    panel.querySelector('#xhs-op-minimize').onclick = () => {
      const hidden = uiRefs.body.style.display === 'none';
      uiRefs.body.style.display = hidden ? 'block' : 'none';
    };

    panel.querySelector('#xhs-op-toggle-filter').onclick = () => {
      const hidden = uiRefs.filterBox.style.display === 'none';
      uiRefs.filterBox.style.display = hidden ? 'block' : 'none';
    };

    uiRefs.startBtn.onclick = () => {
      if (isCrawling) stopCrawl();
      else runCrawlLoop();
    };

    uiRefs.readerBtn.onclick = () => {
      sendBg({ action: 'OPEN_READER' });
    };

    uiRefs.interceptChk.onchange = async () => {
      const res = await sendBg({
        action: 'SAVE_SETTINGS',
        settings: { offlineIntercept: uiRefs.interceptChk.checked }
      });
      if (res.ok) currentSettings = res.settings;
    };

    panel.querySelector('#xhs-f-save').onclick = async () => {
      const res = await collectAndSaveFilters();
      if (res.ok) {
        const modeLabel = currentSettings.includeMatchMode === 'and' ? '交集(AND)' : '并集(OR)';
        crawlStatusText = `筛选已保存（${modeLabel}）：当前完整有效 ${currentStats.effectiveMinutes} 分钟`;
        renderPanel();
      }
    };

    syncSettingsToInputs();
    renderPanel();
  }

  function syncSettingsToInputs() {
    if (!uiRefs.fTarget) return;
    uiRefs.fTarget.value = currentSettings.targetMinutes || 120;
    uiRefs.fInclude.value = (currentSettings.includeKeywords || []).join(', ');
    uiRefs.fExclude.value = (currentSettings.excludeKeywords || []).join(', ');
    uiRefs.fLikes.value = currentSettings.minLikes || 0;
    uiRefs.fImgOnly.checked = Boolean(currentSettings.onlyImageText);
    uiRefs.fDetail.checked = Boolean(currentSettings.autoOpenDetail);
    uiRefs.fStop.checked = Boolean(currentSettings.stopAtTarget);
    uiRefs.interceptChk.checked = Boolean(currentSettings.offlineIntercept);
    const mode = currentSettings.includeMatchMode === 'and' ? 'and' : 'or';
    const modeRadio = uiRefs.panel.querySelector(`input[name="xhs-match-mode"][value="${mode}"]`);
    if (modeRadio) modeRadio.checked = true;
    if (uiRefs.renderDomainChips) uiRefs.renderDomainChips();
    if (uiRefs.fNextTag) {
      const showNext = mode === 'or' && (currentSettings.includeKeywords || []).length > 1;
      uiRefs.fNextTag.style.display = showNext ? 'inline-block' : 'none';
    }
  }

  function renderPanel() {
    if (!uiRefs.effMin) return;
    if (currentStats) {
      uiRefs.effMin.textContent = currentStats.effectiveMinutes;
      uiRefs.targetMin.textContent = currentStats.targetMinutes;
      uiRefs.pct.textContent = `${currentStats.progressPercent}%`;
      uiRefs.barFill.style.width = `${currentStats.progressPercent}%`;
      uiRefs.pass.textContent = currentStats.passedNotes;
      uiRefs.filtered.textContent = currentStats.filteredNotes;
      uiRefs.rate.textContent = `${currentStats.passRate}%`;
      uiRefs.total.textContent = currentStats.totalNotes;
    }
    uiRefs.status.textContent = crawlStatusText;
    uiRefs.startBtn.textContent = isCrawling ? '暂停滚动缓存' : (currentStats && currentStats.totalNotes > 0 ? '继续无限滚动缓存' : '开始无限滚动缓存');
    uiRefs.startBtn.classList.toggle('running', isCrawling);
  }

  // Listen for commands from popup
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.action === 'TOGGLE_CRAWL') {
      if (isCrawling) stopCrawl();
      else runCrawlLoop();
      sendResponse({ ok: true, isCrawling });
    } else if (msg.action === 'REFRESH_STATS') {
      sendBg({ action: 'GET_STATS' }).then((res) => {
        if (res.ok) {
          currentSettings = res.settings;
          currentStats = res.stats;
          syncSettingsToInputs();
          renderPanel();
        }
        sendResponse({ ok: true });
      });
      return true;
    }
  });

  // Initialize UI once DOM is ready
  async function init() {
    const res = await sendBg({ action: 'GET_STATS' });
    if (res.ok) {
      currentSettings = res.settings;
      currentStats = res.stats;
    }
    createPanel();

    // Auto-start crawling if navigated here via "去搜索页定向囤帖"
    if (location.pathname.includes('/search_result')) {
      chrome.storage.local.get('xhs_auto_search_crawl', (stored) => {
        const flag = stored && stored.xhs_auto_search_crawl;
        if (flag && flag.active && Date.now() - (flag.ts || 0) < 30000) {
          chrome.storage.local.set({ xhs_auto_search_crawl: { ...flag, active: false } });
          setTimeout(() => {
            if (!isCrawling) runCrawlLoop();
          }, 1600);
        }
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
