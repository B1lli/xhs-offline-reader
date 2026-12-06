// Injected into MAIN world on xiaohongshu.com to intercept XHR & fetch responses
// Extracts feed items, note details, and comments without breaking XHS signatures.

(function () {
  if (window.__XHS_OFFLINE_HOOK_INSTALLED__) return;
  window.__XHS_OFFLINE_HOOK_INSTALLED__ = true;

  const EVENT_SOURCE = 'XHS_OFFLINE_CACHE_HOOK';

  function emit(type, payload) {
    try {
      window.postMessage({ source: EVENT_SOURCE, type, payload }, '*');
    } catch (_) {}
  }

  function pickImageUrl(img) {
    if (!img) return '';
    if (typeof img === 'string') return img;
    return (
      img.url_default ||
      img.urlDefault ||
      img.url_pre ||
      img.urlPre ||
      img.url ||
      (Array.isArray(img.info_list) && img.info_list[0] && img.info_list[0].url) ||
      ''
    );
  }

  function normalizeFeedCard(item) {
    if (!item) return null;
    const id = item.id || item.note_id || (item.note_card && item.note_card.note_id);
    const card = item.note_card || item;
    if (!id || !card) return null;

    const user = card.user || {};
    const interact = card.interact_info || {};
    const cover = pickImageUrl(card.cover);
    const images = [];
    if (Array.isArray(card.image_list)) {
      for (const im of card.image_list) {
        const u = pickImageUrl(im);
        if (u) images.push(u);
      }
    }
    if (cover && images.length === 0) images.push(cover);

    const tags = Array.isArray(card.tag_list)
      ? card.tag_list.map((t) => t.name || t).filter(Boolean)
      : [];

    const hasDesc = typeof card.desc === 'string' && card.desc.length > 0;
    const hasMultiImg = Array.isArray(card.image_list) && card.image_list.length > 0;

    return {
      id: String(id),
      xsecToken: item.xsec_token || card.xsec_token || '',
      title: card.display_title || card.title || '',
      desc: card.desc || '',
      type: card.type === 'video' ? 'video' : 'normal',
      author: user.nickname || user.nick_name || '',
      authorId: user.user_id || user.userid || '',
      authorAvatar: user.avatar || '',
      likes: interact.liked_count ?? card.likes ?? 0,
      collected: interact.collected_count ?? 0,
      commentCount: interact.comment_count ?? 0,
      cover,
      images,
      tags,
      time: card.time || card.last_update_time || Date.now(),
      hasDetail: Boolean(hasDesc || hasMultiImg),
      url: `https://www.xiaohongshu.com/explore/${id}${item.xsec_token ? `?xsec_token=${encodeURIComponent(item.xsec_token)}` : ''}`
    };
  }

  function handleJson(url, data) {
    if (!data || typeof data !== 'object') return;
    const d = data.data || data;

    // 1. Feed / Search / User posted lists
    if (
      url.includes('/api/sns/web/v1/homefeed') ||
      url.includes('/api/sns/web/v1/search/notes') ||
      url.includes('/api/sns/web/v1/user_posted') ||
      url.includes('/api/sns/web/v2/note/collect/page') ||
      url.includes('/api/sns/web/v1/note/like/page')
    ) {
      const items = d.items || d.notes || [];
      if (Array.isArray(items) && items.length > 0) {
        const normalized = items.map(normalizeFeedCard).filter(Boolean);
        if (normalized.length > 0) {
          emit('FEED_BATCH', { url, notes: normalized });
        }
      }
      return;
    }

    // 2. Single Note Detail (/api/sns/web/v1/feed)
    if (url.includes('/api/sns/web/v1/feed')) {
      const items = d.items || [];
      if (Array.isArray(items) && items.length > 0) {
        const normalized = items
          .map((it) => {
            const n = normalizeFeedCard(it);
            if (n) n.hasDetail = true;
            return n;
          })
          .filter(Boolean);
        if (normalized.length > 0) {
          emit('NOTE_DETAIL', { url, notes: normalized });
        }
      }
      return;
    }

    // 3. Comments (/api/sns/web/v2/comment/page)
    if (url.includes('/api/sns/web/v2/comment/page')) {
      const match = url.match(/note_id=([a-zA-Z0-9]+)/);
      const noteId = match ? match[1] : '';
      const rawComments = d.comments || [];
      if (noteId && Array.isArray(rawComments) && rawComments.length > 0) {
        const comments = rawComments.slice(0, 15).map((c) => ({
          id: c.id || '',
          user: (c.user_info && (c.user_info.nickname || c.user_info.nick_name)) || '匿名用户',
          content: c.content || '',
          likes: c.like_count || 0,
          ipLocation: c.ip_location || ''
        }));
        emit('NOTE_COMMENTS', { noteId, comments });
      }
    }
  }

  // Hook fetch
  const origFetch = window.fetch;
  window.fetch = async function (...args) {
    const res = await origFetch.apply(this, args);
    try {
      const reqUrl = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
      if (reqUrl.includes('/api/sns/web/')) {
        const cloned = res.clone();
        cloned
          .json()
          .then((json) => handleJson(reqUrl, json))
          .catch(() => {});
      }
    } catch (_) {}
    return res;
  };

  // Hook XMLHttpRequest
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__xhsUrl = typeof url === 'string' ? url : String(url || '');
    return origOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener('load', function () {
      try {
        const url = this.__xhsUrl || '';
        if (url.includes('/api/sns/web/') && this.responseText) {
          const json = JSON.parse(this.responseText);
          handleJson(url, json);
        }
      } catch (_) {}
    });
    return origSend.apply(this, args);
  };

  // Also inspect window.__INITIAL_STATE__ on startup
  setTimeout(() => {
    try {
      const state = window.__INITIAL_STATE__;
      if (state && state.feed && state.feed.feeds) {
        const raw = state.feed.feeds._rawValue || state.feed.feeds.value || state.feed.feeds;
        if (Array.isArray(raw)) {
          const normalized = raw.map(normalizeFeedCard).filter(Boolean);
          if (normalized.length > 0) {
            emit('FEED_BATCH', { url: 'initial_state', notes: normalized });
          }
        }
      }
    } catch (_) {}
  }, 1200);
})();
