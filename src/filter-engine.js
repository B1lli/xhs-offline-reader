// Filter & 2-Hour Effective Reading Duration Engine
// Shared by content.js, background.js, popup.js, and reader.js

(function (global) {
  const DOMAIN_TAG_PRESETS = {
    '科技/AI': ['AI', '效率工具', '独立开发', 'Mac', '数码', '开源'],
    '旅行/攻略': ['旅行攻略', '自驾游', '小众景点', '酒店推荐', '露营', '出国游'],
    '美食/探店': ['探店', '家常菜', '减脂餐', '咖啡', '烘焙', '奶茶'],
    '穿搭/美妆': ['穿搭', '极简穿搭', '护肤', '妆容', '配饰', 'OOTD'],
    '学习/职场': ['读书笔记', '英语学习', '副业', '职场', '考研', '时间管理'],
    '摄影/生活': ['摄影', '胶片', '桌面搭建', '租房改造', '健身', '极简生活']
  };

  const DEFAULT_SETTINGS = {
    targetMinutes: 120, // 默认参考目标 2 小时 (120 分钟)
    stopAtTarget: false, // 默认无限滚动，不强行停机；勾选后才在达到目标时长时自动停止
    baseReadSeconds: 18, // 每篇基础阅读耗时（秒）
    secondsPerImage: 4, // 每多一张图增加的耗时（秒）
    secondsPer100Chars: 7, // 每 100 字正文增加的耗时（秒）
    maxSecondsPerNote: 90, // 单篇上限，防止单篇长文虚高时长
    minLikes: 0, // 最低点赞数筛选
    onlyImageText: false, // 仅看图文（过滤视频）
    includeKeywords: [], // 感兴趣 tag / 关键词（非空时，按 includeMatchMode 筛选）
    includeMatchMode: 'or', // 'or' = 并集（满足任一 tag），'and' = 交集（必须同时包含所有 tag）
    excludeKeywords: ['广告', '推广', '代购', '招商', '加盟', '抽奖', '互粉'], // 屏蔽关键词
    blockedAuthors: [], // 屏蔽作者名/ID
    dislikedNoteIds: [], // 用户点过「不感兴趣」的帖子 ID
    autoOpenDetail: true, // 采集时自动点开卡片抓取完整正文、多图与评论
    cacheImages: true, // 将图片转存为离线 DataURL
    offlineIntercept: true, // 在小红书页面拦截点击，离线或开启时秒开缓存
    scrollDelayMs: 1800 // 滚动间隔（毫秒）
  };

  function parseCount(val) {
    if (typeof val === 'number') return val;
    if (!val) return 0;
    const s = String(val).trim().replace(/,/g, '');
    if (s.includes('万') || s.toLowerCase().includes('w')) {
      const n = parseFloat(s);
      return isNaN(n) ? 0 : Math.round(n * 10000);
    }
    if (s.includes('千') || s.toLowerCase().includes('k')) {
      const n = parseFloat(s);
      return isNaN(n) ? 0 : Math.round(n * 1000);
    }
    const n = parseInt(s, 10);
    return isNaN(n) ? 0 : n;
  }

  function estimateNoteReadSeconds(note, settings = DEFAULT_SETTINGS) {
    const cfg = { ...DEFAULT_SETTINGS, ...settings };
    const titleLen = (note.title || '').length;
    const descLen = (note.desc || '').length;
    const totalChars = titleLen + descLen;
    const imgCount = Math.max(1, (note.images && note.images.length) || (note.cover ? 1 : 0));
    const commentBoost = Math.min(20, ((note.comments && note.comments.length) || 0) * 2.5);

    let sec =
      cfg.baseReadSeconds +
      Math.max(0, imgCount - 1) * cfg.secondsPerImage +
      (totalChars / 100) * cfg.secondsPer100Chars +
      commentBoost;

    if (note.type === 'video') {
      sec += 15;
    }
    return Math.min(cfg.maxSecondsPerNote, Math.max(10, Math.round(sec)));
  }

  function evaluateNote(note, settings = DEFAULT_SETTINGS) {
    const cfg = { ...DEFAULT_SETTINGS, ...settings };
    if (!note || !note.id) {
      return { pass: false, reason: 'invalid', readSeconds: 0 };
    }

    // 必须抓取过正文详情，才视为完整可阅读帖子；仅封面摘要不计入有效阅读时长
    if (!note.hasDetail) {
      return { pass: false, reason: 'missing_detail', readSeconds: 0 };
    }

    const dislikedSet = new Set(cfg.dislikedNoteIds || []);
    if (dislikedSet.has(note.id) || note.disliked) {
      return { pass: false, reason: 'disliked', readSeconds: 0 };
    }

    if (cfg.onlyImageText && note.type === 'video') {
      return { pass: false, reason: 'video_filtered', readSeconds: 0 };
    }

    const likes = parseCount(note.likes);
    if (cfg.minLikes > 0 && likes < cfg.minLikes) {
      return { pass: false, reason: 'low_likes', readSeconds: 0 };
    }

    const authorName = (note.author || '').toLowerCase();
    const authorId = (note.authorId || '').toLowerCase();
    const blockedAuthors = (cfg.blockedAuthors || []).map((x) => x.trim().toLowerCase()).filter(Boolean);
    if (blockedAuthors.length > 0) {
      for (const b of blockedAuthors) {
        if ((authorName && authorName.includes(b)) || (authorId && authorId === b)) {
          return { pass: false, reason: `author:${b}`, readSeconds: 0 };
        }
      }
    }

    const searchable = [
      note.title || '',
      note.desc || '',
      note.author || '',
      ...(note.tags || [])
    ]
      .join(' ')
      .toLowerCase();

    const excludes = (cfg.excludeKeywords || []).map((x) => x.trim().toLowerCase()).filter(Boolean);
    for (const kw of excludes) {
      if (searchable.includes(kw)) {
        return { pass: false, reason: `exclude:${kw}`, readSeconds: 0 };
      }
    }

    const includes = (cfg.includeKeywords || []).map((x) => x.trim().toLowerCase()).filter(Boolean);
    if (includes.length > 0) {
      const mode = cfg.includeMatchMode === 'and' ? 'and' : 'or';
      const matched =
        mode === 'and'
          ? includes.every((kw) => searchable.includes(kw))
          : includes.some((kw) => searchable.includes(kw));
      if (!matched) {
        return {
          pass: false,
          reason: mode === 'and' ? 'not_match_all_tags' : 'not_in_include',
          readSeconds: 0
        };
      }
    }

    return {
      pass: true,
      reason: 'ok',
      readSeconds: estimateNoteReadSeconds(note, cfg)
    };
  }

  function computeBudgetStats(notes, settings = DEFAULT_SETTINGS) {
    const cfg = { ...DEFAULT_SETTINGS, ...settings };
    const targetSeconds = Math.max(60, (cfg.targetMinutes || 120) * 60);

    let totalNotes = 0;
    let passedNotes = 0;
    let filteredNotes = 0;
    let incompleteNotes = 0;
    let detailFetchedNotes = 0;
    let mediaCachedNotes = 0;
    let effectiveSeconds = 0;
    const filteredReasons = {};

    for (const note of notes) {
      totalNotes++;
      if (note.hasDetail) detailFetchedNotes++;
      else incompleteNotes++;
      if (note.coverDataUrl || (note.imageDataUrls && note.imageDataUrls.length > 0)) {
        mediaCachedNotes++;
      }
      const res = evaluateNote(note, cfg);
      if (res.pass) {
        passedNotes++;
        effectiveSeconds += res.readSeconds;
      } else {
        filteredNotes++;
        filteredReasons[res.reason] = (filteredReasons[res.reason] || 0) + 1;
      }
    }

    const remainingSeconds = Math.max(0, targetSeconds - effectiveSeconds);
    // 通过率按已完整抓详情的帖子算，避免把待抓摘要算成“被屏蔽”
    const evaluatedDetailBase = detailFetchedNotes > 0 ? detailFetchedNotes : totalNotes;
    const passRate = evaluatedDetailBase > 0 ? passedNotes / evaluatedDetailBase : 1;
    const avgEffectiveSecPerPass = passedNotes > 0 ? effectiveSeconds / passedNotes : cfg.baseReadSeconds + 8;
    const estimatedMorePassNotesNeeded = Math.ceil(remainingSeconds / Math.max(10, avgEffectiveSecPerPass));
    // 算入不感兴趣比例后，预计还需抓取的总帖子数
    const safePassRate = Math.max(0.15, passRate);
    const estimatedRawNotesToFetch = Math.ceil(estimatedMorePassNotesNeeded / safePassRate);

    return {
      totalNotes,
      passedNotes,
      filteredNotes,
      incompleteNotes,
      detailFetchedNotes,
      mediaCachedNotes,
      effectiveSeconds,
      effectiveMinutes: +(effectiveSeconds / 60).toFixed(1),
      targetSeconds,
      targetMinutes: cfg.targetMinutes || 120,
      remainingSeconds,
      remainingMinutes: +(remainingSeconds / 60).toFixed(1),
      progressPercent: Math.min(100, +((effectiveSeconds / targetSeconds) * 100).toFixed(1)),
      passRate: +(passRate * 100).toFixed(1),
      estimatedMorePassNotesNeeded,
      estimatedRawNotesToFetch,
      reachedGoal: effectiveSeconds >= targetSeconds,
      filteredReasons
    };
  }

  // Pre-filter check on card summary before opening detail modal:
  // ignores missing_detail; in 'and' mode or search page, relaxes include match to 'or' so full detail + tags can be inspected
  function passesPreFilter(note, settings = DEFAULT_SETTINGS, options = {}) {
    const cfg = { ...DEFAULT_SETTINGS, ...settings };
    if (options.inSearchPage) {
      // On search page, XHS already matched the query; still enforce exclude/minLikes/onlyImageText/author
      return evaluateNote({ ...note, hasDetail: true }, { ...cfg, includeKeywords: [] });
    }
    if (cfg.includeMatchMode === 'and' && (cfg.includeKeywords || []).length > 1) {
      return evaluateNote({ ...note, hasDetail: true }, { ...cfg, includeMatchMode: 'or' });
    }
    return evaluateNote({ ...note, hasDetail: true }, cfg);
  }

  const api = {
    DOMAIN_TAG_PRESETS,
    DEFAULT_SETTINGS,
    parseCount,
    estimateNoteReadSeconds,
    evaluateNote,
    passesPreFilter,
    computeBudgetStats
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.XhsFilterEngine = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : window));
