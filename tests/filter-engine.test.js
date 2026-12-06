const test = require('node:test');
const assert = require('node:assert/strict');
const engine = require('../src/filter-engine.js');

test('excludes filtered notes from effective 2-hour budget and computes raw compensation', () => {
  const notes = Array.from({ length: 100 }, (_, i) => ({
    id: `note_${i}`,
    title: i % 2 === 0 ? '极简桌面搭建灵感' : '代购广告抽奖推广',
    desc: '这是一段用来测试有效阅读时长估算的正文内容，包含一些实用经验和细节分享。',
    images: ['1.jpg', '2.jpg', '3.jpg'],
    likes: i % 2 === 0 ? 320 : 12,
    type: 'normal',
    hasDetail: true
  }));

  const stats = engine.computeBudgetStats(notes, engine.DEFAULT_SETTINGS);
  assert.equal(stats.totalNotes, 100);
  assert.equal(stats.passedNotes, 50);
  assert.equal(stats.filteredNotes, 50);
  assert.equal(stats.passRate, 50);
  assert.equal(stats.targetMinutes, 120);
  assert.equal(stats.reachedGoal, false);
  // With 50% pass rate, raw notes needed should be ~2x the remaining passed notes needed
  assert.ok(stats.estimatedRawNotesToFetch >= stats.estimatedMorePassNotesNeeded * 1.9);
});

test('supports includeKeywords, minLikes, onlyImageText, blockedAuthors, and dislikedNoteIds', () => {
  const settings = {
    ...engine.DEFAULT_SETTINGS,
    includeKeywords: ['摄影', '胶片'],
    minLikes: 100,
    onlyImageText: true,
    blockedAuthors: ['spam_user'],
    dislikedNoteIds: ['disliked_1']
  };

  assert.equal(
    engine.evaluateNote({ id: 'ok_1', title: '富士胶片色调分享', likes: '1.2万', type: 'normal', author: 'alice', hasDetail: true }, settings).pass,
    true
  );
  assert.equal(
    engine.evaluateNote({ id: 'no_detail', title: '富士胶片色调分享', likes: '1.2万', type: 'normal', author: 'alice', hasDetail: false }, settings).reason,
    'missing_detail'
  );
  assert.equal(
    engine.evaluateNote({ id: 'bad_kw', title: '今天吃什么', likes: 500, type: 'normal', author: 'alice', hasDetail: true }, settings).reason,
    'not_in_include'
  );
  assert.equal(
    engine.evaluateNote({ id: 'bad_video', title: '摄影vlog', likes: 500, type: 'video', author: 'alice', hasDetail: true }, settings).reason,
    'video_filtered'
  );
  assert.equal(
    engine.evaluateNote({ id: 'bad_likes', title: '摄影教程', likes: 20, type: 'normal', author: 'alice', hasDetail: true }, settings).reason,
    'low_likes'
  );
  assert.equal(
    engine.evaluateNote({ id: 'bad_author', title: '摄影教程', likes: 500, type: 'normal', author: 'spam_user', hasDetail: true }, settings).reason,
    'author:spam_user'
  );
  assert.equal(
    engine.evaluateNote({ id: 'disliked_1', title: '摄影教程', likes: 500, type: 'normal', author: 'alice', hasDetail: true }, settings).reason,
    'disliked'
  );
});

test('supports AND (intersection) and OR (union) matching for multiple tags', () => {
  const noteBoth = { id: 'n1', title: 'AI 独立开发实践', tags: ['AI', '独立开发'], hasDetail: true };
  const noteOne = { id: 'n2', title: 'AI 工具合集', tags: ['AI'], hasDetail: true };

  const orSettings = { ...engine.DEFAULT_SETTINGS, includeKeywords: ['AI', '独立开发'], includeMatchMode: 'or' };
  const andSettings = { ...engine.DEFAULT_SETTINGS, includeKeywords: ['AI', '独立开发'], includeMatchMode: 'and' };

  assert.equal(engine.evaluateNote(noteBoth, orSettings).pass, true);
  assert.equal(engine.evaluateNote(noteOne, orSettings).pass, true);
  assert.equal(engine.evaluateNote(noteBoth, andSettings).pass, true);
  assert.equal(engine.evaluateNote(noteOne, andSettings).pass, false);
  assert.equal(engine.evaluateNote(noteOne, andSettings).reason, 'not_match_all_tags');
  // Pre-filter relaxes AND to OR so cards with 1 tag in title can still open detail to check full body/tags
  assert.equal(engine.passesPreFilter({ id: 'n3', title: 'AI 教程', hasDetail: false }, andSettings).pass, true);
});
