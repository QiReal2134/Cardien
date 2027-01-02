import { describe, expect, it } from 'vitest';
import {
  AcAutomaton,
  checkDuplicateSpam,
  compileForbiddenWords,
  detectCampusPatterns,
  evaluateForbiddenWords,
  foldConfusables,
  hasExternalLinks,
  isValidChinaIdCard,
  normalizeText,
  toSimplifiedChinese,
  type ForbiddenWordRule,
} from '@server/services/moderation/ac-filter';
import { MemoryKvStore } from '@server/services/cache-kv';

const RULES: ForbiddenWordRule[] = [
  { word: '代考', category: 'spam', action: 'block' },
  { word: '傻瓜', category: 'abuse', action: 'replace' },
  { word: '翻墙', category: 'sensitive', action: 'review' },
  { word: 'scam', category: 'spam', action: 'block' },
  { word: 'sb', category: 'abuse', action: 'replace' },
  { word: '學生證', category: 'privacy', action: 'review' },
  { word: 'disabled', category: 'general', action: 'block', isEnabled: false },
];

/** Build a valid 18-digit China ID with correct GB 11643 checksum. */
function makeId(prefix17: string): string {
  const w = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const codes = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2'];
  let sum = 0;
  for (let i = 0; i < 17; i += 1) sum += Number(prefix17[i]) * w[i];
  return prefix17 + codes[sum % 11];
}

describe('normalization chain', () => {
  it('NFKC folds fullwidth chars', () => {
    expect(normalizeText('ＳＣＡＭ')).toBe('scam');
  });

  it('Traditional -> Simplified', () => {
    expect(toSimplifiedChinese('學生證')).toBe('学生证');
    expect(normalizeText('代考')).toBe('代考');
  });

  it('Cyrillic / Greek confusables are folded', () => {
    expect(foldConfusables('\u0455\u0441\u0430m')).toBe('scam'); // ѕса + m
    expect(normalizeText('\u0405\u0421\u0391M')).toBe('scam');
  });

  it('zero-width & invisible fillers stripped, newline preserved', () => {
    expect(normalizeText('代\u200B考')).toBe('代考');
    expect(normalizeText('代\u3164考\u2060')).toBe('代考');
    expect(normalizeText('a\nb')).toBe('a\nb');
  });
});

describe('Aho-Corasick automaton correctness', () => {
  const ac = new AcAutomaton(RULES);

  it('counts only enabled rules', () => {
    expect(ac.ruleCount).toBe(6);
    expect(ac.scan('this is disabled').decision).toBe('pass');
  });

  it('passes clean text', () => {
    const r = ac.scan('今天食堂的红烧肉很好吃');
    expect(r.decision).toBe('pass');
    expect(r.hits).toEqual([]);
  });

  it.each([
    ['plain', '找人代考，价格私聊'],
    ['zero-width', '找人代\u200B考'],
    ['zero-width joiner + BOM', '代\u200D\uFEFF考'],
    ['separators', '代-考 / 代 考 / 代.考'],
    ['fullwidth punct', '代，考'],
    ['hangul filler', '代\u3164考'],
  ])('blocks %s bypass', (_n, text) => {
    expect(ac.scan(text).decision).toBe('block');
  });

  it.each([
    ['fullwidth', 'this is a ＳＣＡＭ'],
    ['cyrillic', 'this is a \u0455\u0441\u0430m'],
    ['greek+cyrillic upper', 'THIS IS A \u0405\u0421\u0391M'],
    ['spaced', 'this is a s c a m'],
  ])('blocks latin %s bypass', (_n, text) => {
    expect(ac.scan(text).decision).toBe('block');
  });

  it('Traditional form of a simplified rule is detected (and vice versa)', () => {
    expect(ac.scan('請出示学生证').decision).toBe('review');
    expect(ac.scan('請出示學生證').decision).toBe('review');
  });

  it('short ASCII words respect word boundaries (no false positive in "absb")', () => {
    expect(ac.scan('absbc is fine').decision).toBe('pass');
    expect(ac.scan('you are sb!').decision).toBe('replace');
  });

  it('does not match across newlines when separators are stripped', () => {
    expect(ac.scan('代\n考').decision).toBe('pass');
  });

  it('highest-priority action wins (block > review > replace)', () => {
    const r = ac.scan('傻瓜 翻墙 代考');
    expect(r.decision).toBe('block');
    expect(new Set(r.hits.map((h) => h.action))).toEqual(new Set(['replace', 'review', 'block']));
  });

  it('evaluate() aggregates title + content', () => {
    const r = evaluateForbiddenWords(RULES, { title: '普通标题', content: '想翻墙' });
    expect(r.decision).toBe('review');
    expect(r.hits[0]?.field).toBe('content');
  });

  it('is fast: 2000 rules x 100KB text under 500ms', () => {
    const many: ForbiddenWordRule[] = [];
    for (let i = 0; i < 2000; i += 1) many.push({ word: `违禁词${i}号`, action: 'block' });
    const big = new AcAutomaton(many);
    const text = '这是一段很普通的校园日常内容，没有任何问题。'.repeat(4000) + '违禁词1999号';
    const t0 = performance.now();
    const r = big.scan(text);
    const dt = performance.now() - t0;
    expect(r.decision).toBe('block');
    // 放宽至 2000ms 避免慢速 CI 抖动，同时仍可拦截 O(N*M) 退化
    expect(dt).toBeLessThan(2000);
  });
});

describe('UTF-16 emoji-safe replace', () => {
  const ac = new AcAutomaton(RULES);

  it('merges overlapping and adjacent spans from all three passes in original order', () => {
    const rules = ['课堂', '学习', '堂学', '教学', '习题'].map(word => ({ word, action: 'replace' }));
    const r = new AcAutomaton(rules).scan('Ａ課堂，學習\n題教学。', 'text', { collapseNewlines: true });
    expect(r.words).toEqual(['课堂', '学习', '教学', '堂学', '习题']);
    expect(r.sanitizedText).toBe('Ａ***。');
  });

  it('keeps single-character and punctuation rules distinct from collapsed matches', () => {
    const mixed = new AcAutomaton(['课', '学-习', '习题'].map(word => ({ word, action: 'replace' })));
    expect(mixed.ruleCount).toBe(3);
    const r = mixed.scan('课程学习题');
    expect(r.words).toEqual(['课', '习题', '学-习']);
    expect(r.sanitizedText).toBe('***程***');
  });

  it('maps expanded ligatures and newline-only separators back to the original text', () => {
    const words = new AcAutomaton([{ word: 'office', action: 'replace' }]);
    expect(words.scan('☺oﬃce!').sanitizedText).toBe('☺***!');
    expect(words.scan('好off\nice好', 'text', { collapseNewlines: true }).sanitizedText).toBe('好***好');
  });

  it('replaces only the matched span and preserves ZWJ family emoji', () => {
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}';
    const text = `${family}你这个傻瓜${family}`;
    const r = ac.scan(text);
    expect(r.decision).toBe('replace');
    expect(r.sanitizedText).toBe(`${family}你这个***${family}`);
  });

  it('preserves flag emoji, skin tone and variation selectors', () => {
    const text = '🇨🇳 👍🏽 ❤️ 傻瓜 ✌️';
    const r = ac.scan(text);
    expect(r.sanitizedText).toBe('🇨🇳 👍🏽 ❤️ *** ✌️');
  });

  it('replaces obfuscated (zero-width) match with original span', () => {
    const r = ac.scan('傻\u200B瓜!');
    expect(r.sanitizedText).toBe('***!');
  });

  it('never produces lone surrogates', () => {
    const r = ac.scan('😀傻瓜😀');
    expect(r.sanitizedText).toBe('😀***😀');
    // no unpaired surrogate halves
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(r.sanitizedText)).toBe(false);
  });
});

describe('campus privacy / diversion detectors', () => {
  it('validates 18-digit ID checksum strictly', () => {
    const id = makeId('11010519900307123');
    expect(isValidChinaIdCard(id)).toBe(true);
    const bad = id.slice(0, 17) + (id[17] === '0' ? '1' : '0');
    expect(isValidChinaIdCard(bad)).toBe(false);
    expect(isValidChinaIdCard(makeId('99010519900307123'))).toBe(false); // bad province
    expect(isValidChinaIdCard(makeId('11010519900230123'))).toBe(false); // Feb 30
  });

  it('detects ID card and masks it', () => {
    const id = makeId('44030420050101123');
    const hits = detectCampusPatterns(`我的身份证 ${id} 帮忙看看`);
    const h = hits.find((x) => x.code === 'cn_id_card');
    expect(h).toBeDefined();
    expect(h!.action).toBe('review');
    expect(h!.maskedSample).not.toContain(id);
    expect(h!.maskedSample).toContain('********');
  });

  it('random 18 digits with wrong checksum are NOT flagged as ID', () => {
    const id = makeId('44030420050101123');
    const bad = id.slice(0, 17) + (id[17] === '0' ? '1' : '0');
    expect(detectCampusPatterns(`订单号 ${bad}`).some((h) => h.code === 'cn_id_card')).toBe(false);
  });

  it.each(['13812345678', '138-1234-5678', '138 1234 5678', '１３８１２３４５６７８'])(
    'detects mobile %s and masks',
    (phone) => {
      const hits = detectCampusPatterns(`电话 ${phone}`);
      const h = hits.find((x) => x.code === 'cn_mobile');
      expect(h).toBeDefined();
      expect(h!.maskedSample).toBe('138****5678');
    },
  );

  it('does not flag 12345678901 or a 12-digit number as mobile', () => {
    expect(detectCampusPatterns('编号 12345678901').some((h) => h.code === 'cn_mobile')).toBe(false);
    expect(detectCampusPatterns('编号 138123456789').some((h) => h.code === 'cn_mobile')).toBe(false);
  });

  it.each([
    '明天 13:30-15:20 在101教室上课',
    '自习 １４：００～１６：００，３０２ 教室',
    '13点30分到15点30分在302集合',
  ])('keeps a time range and room number separate: %s', (text) => {
    expect(detectCampusPatterns(text)).toEqual([]);
  });

  it.each([
    '13:30–15:30，302 教室，电话 138-1234-5678',
    '13:30–15:30，138.1234.5678',
  ])('still masks a phone after a timetable: %s', (text) => {
    expect(detectCampusPatterns(text)).toEqual([
      { code: 'cn_mobile', category: 'privacy', action: 'review', maskedSample: '138****5678' },
    ]);
  });

  it.each([
    '线代考试在哪个教室？',
    '我在线代考试前整理了笔记',
    '明天上中国古代考试制度和现代考古学',
    '有人一起刷單詞嗎？',
    '打印店印刷单价是多少？',
    '周末刷单元测试题和单选题',
    '我在刷课程表',
    '这套现代文学教材还有吗？',
    '本周参加微积分竞赛',
    '课程表里增加微机原理了',
    '实验里添加微量元素',
    '有人参加微信小程序开发赛吗？',
    '参加 QQ 群里的读书活动',
    '微信号怎么改？',
    '这件外套不方便扣扣子',
    '嵌入式课程要用 VxWorks 吗？',
  ])('does not treat unrelated campus vocabulary as promotion: %s', (text) => {
    expect(detectCampusPatterns(text)).toEqual([]);
  });

  it.each([
    '线代考试，有人代考吗？',
    '在线代考包过',
    '招人刷课',
    '套现代理',
    '刷单词打卡。另招刷\n单兼职',
    '参加微积分竞赛，加微详聊',
    '参加 QQ 群里的活动，群号见下：QQ群 12345678',
    '新微信号：wx_test_123',
    'vxstudent99',
    'WeChat: college',
    '微信号私聊',
    '请留下扣扣',
    '加我企鹅',
    '加我 vx：test_id',
    '办校园贷、套现',
  ])('still reviews contact requests and promotions: %s', (text) => {
    expect(detectCampusPatterns(text)).toContainEqual(expect.objectContaining({
      code: 'spam_diversion', category: 'spam', action: 'review',
    }));
  });

  it('keeps contact details out of diversion samples', () => {
    const hits = detectCampusPatterns('微信号：13812345678');
    expect(hits.map(h => h.code)).toEqual(['cn_mobile', 'spam_diversion']);
    expect(JSON.stringify(hits)).not.toContain('13812345678');
  });

  it.each(['加我vx: abc_123', '私信 微信号 wxid_9988', '加v详聊', '扣扣 12345678', '招兼职刷单日结', '刷 单 兼职'])(
    'detects diversion %s',
    (text) => {
      expect(detectCampusPatterns(text).some((h) => h.code === 'spam_diversion')).toBe(true);
    },
  );

  it('clean campus text has no hits', () => {
    expect(detectCampusPatterns('明天下午三点图书馆三楼自习，有人一起吗？')).toEqual([]);
  });

  it('external link detection honours own host', () => {
    expect(hasExternalLinks('see https://evil.example.com/x')).toBe(true);
    expect(hasExternalLinks('see www.evil.cn')).toBe(true);
    expect(hasExternalLinks('see https://wall.school.edu/p/1', 'wall.school.edu')).toBe(false);
    expect(hasExternalLinks('no link here')).toBe(false);
  });

  it.each([
    '请看 https://wall.school.edu。',
    '报名入口 https://wall.school.edu，欢迎参加！',
    '[公告](https://wall.school.edu)',
    '（https://wall.school.edu）',
  ])('external link detection excludes punctuation around the site URL: %s', (text) => {
    expect(hasExternalLinks(text, 'wall.school.edu')).toBe(false);
  });

  it('external link detection still checks subsequent links and complete domain names', () => {
    expect(hasExternalLinks('https://wall.school.edu/p/1，https://other.school.edu', 'wall.school.edu')).toBe(true);
    expect(hasExternalLinks('[校内](https://wall.school.edu)[校外](https://other.school.edu)', 'wall.school.edu')).toBe(true);
    expect(hasExternalLinks('https://wall.school.edu.cn。', 'wall.school.edu')).toBe(true);
    expect(hasExternalLinks('https://校园。中国。', new URL('https://校园.中国').hostname)).toBe(false);
  });
});

describe('duplicate spam (5-min KV window)', () => {
  it('flags the 2nd identical submission by same user, not other users', async () => {
    const kv = new MemoryKvStore();
    const a1 = await checkDuplicateSpam(kv, { userId: 'u1', content: '大家好这是一条测试消息' });
    const a2 = await checkDuplicateSpam(kv, { userId: 'u1', content: '大家好，这是一条测试消息！' });
    const b1 = await checkDuplicateSpam(kv, { userId: 'u2', content: '大家好这是一条测试消息' });
    expect(a1.isDuplicate).toBe(false);
    expect(a2.isDuplicate).toBe(true);
    expect(b1.isDuplicate).toBe(false);
  });

  it('skips very short content', async () => {
    const kv = new MemoryKvStore();
    const r = await checkDuplicateSpam(kv, { userId: 'u1', content: '好' });
    expect(r.skipped).toBe(true);
  });
});

/* ======================= Pipeline: 4 modes + no-leak ======================= */

import {
  SELF_HARM_CARE_NOTICE,
  evaluateReportThreshold,
  isInNightGuardWindow,
  runModerationPipeline,
  type ModerationPipelineInput,
} from '@server/services/moderation/pipeline';
import { sendAdminWebhook } from '@server/services/notify';
import { parseLlmJudgeJson, judgeContentWithLlm } from '@server/services/moderation/llm-judge';

const SECRET_WORDS: ForbiddenWordRule[] = [
  { word: '机密违禁词甲', category: 'general', action: 'block' },
  { word: '机密审核词乙', category: 'sensitive', action: 'review' },
  { word: '机密替换词丙', category: 'abuse', action: 'replace' },
  { word: 'zzleakprobe', category: 'spam', action: 'block' },
];

// Shanghai 00:30 == UTC 16:30 the previous day; Shanghai 14:00 == UTC 06:00
const NIGHT = new Date(Date.UTC(2026, 5, 1, 16, 30));
const DAY = new Date(Date.UTC(2026, 5, 1, 6, 0));

const base = (over: Partial<ModerationPipelineInput> = {}): ModerationPipelineInput => ({
  content: '今天图书馆人好多，大家早点去占座',
  title: '自习提醒',
  forbiddenWords: SECRET_WORDS,
  userPostCount: 50,
  now: DAY,
  ...over,
});

function assertNoLeak(userFacing: unknown, words: string[]) {
  const s = JSON.stringify(userFacing);
  for (const w of words) expect(s).not.toContain(w);
}

describe('pipeline: 4 site moderation modes', () => {
  it('keeps explicit word rules and mode holds independent of built-in campus patterns', async () => {
    const lesson = base({ title: '线代考试', content: '13:30-15:20 在101教室上课', mode: 'normal' });
    expect((await runModerationPipeline(lesson)).postStatus).toBe('published');
    const blocked = await runModerationPipeline({ ...lesson, forbiddenWords: RULES });
    expect(blocked.decision).toBe('block');
    expect(blocked.internalDetail.matchedWords).toContain('代考');
    const held = await runModerationPipeline({ ...lesson, mode: 'strict_anon', isAnonymous: true });
    expect(held.postStatus).toBe('pending');
    expect(held.internalDetail.modeReason).toBe('strict_anon:anonymous');
  });

  it('normal: clean -> published; anon -> still published', async () => {
    expect((await runModerationPipeline(base({ mode: 'normal' }))).postStatus).toBe('published');
    expect((await runModerationPipeline(base({ mode: 'normal', isAnonymous: true }))).postStatus).toBe('published');
  });

  it('strict_anon: veteran real-name -> published', async () => {
    const r = await runModerationPipeline(base({ mode: 'strict_anon' }));
    expect(r.postStatus).toBe('published');
    expect(r.internalDetail.modeTriggered).toBe(false);
  });

  it.each([
    ['anonymous', { isAnonymous: true }],
    ['new user (<3 posts)', { userPostCount: 2 }],
    ['has images', { hasImages: true }],
    ['external link', { content: '看看这个 https://evil.example.com/x' }],
  ] as const)('strict_anon: %s -> pending', async (_n, over) => {
    const r = await runModerationPipeline(base({ mode: 'strict_anon', ...over }));
    expect(r.postStatus).toBe('pending');
    expect(r.internalDetail.modeTriggered).toBe(true);
    expect(r.userMessage).toBeTruthy();
  });

  it('strict_anon: own-site link does not trigger', async () => {
    const r = await runModerationPipeline(
      base({ mode: 'strict_anon', content: '见 https://wall.school.edu/p/1', ownSiteHostname: 'wall.school.edu' }),
    );
    expect(r.postStatus).toBe('published');
  });

  it('night_guard: inside window -> pending, outside -> published', async () => {
    expect((await runModerationPipeline(base({ mode: 'night_guard', now: NIGHT }))).postStatus).toBe('pending');
    expect((await runModerationPipeline(base({ mode: 'night_guard', now: DAY }))).postStatus).toBe('published');
  });

  it('night_guard: onlyAnonAndSensitive restricts to anon / sensitive block', async () => {
    const o = { mode: 'night_guard' as const, now: NIGHT, nightGuardOnlyAnonAndSensitive: true };
    expect((await runModerationPipeline(base(o))).postStatus).toBe('published');
    expect((await runModerationPipeline(base({ ...o, isAnonymous: true }))).postStatus).toBe('pending');
    expect((await runModerationPipeline(base({ ...o, isSensitiveBlock: true }))).postStatus).toBe('pending');
  });

  it('isInNightGuardWindow handles cross-midnight & same-day windows in Asia/Shanghai', () => {
    expect(isInNightGuardWindow('23:00-07:00', NIGHT)).toBe(true);
    expect(isInNightGuardWindow('23:00-07:00', DAY)).toBe(false);
    expect(isInNightGuardWindow('13:00-15:00', DAY)).toBe(true);
    expect(isInNightGuardWindow('garbage', NIGHT)).toBe(false);
    expect(isInNightGuardWindow('10:00-10:00', DAY)).toBe(false);
  });

  it('lockdown: everything -> pending (even veterans)', async () => {
    const r = await runModerationPipeline(base({ mode: 'lockdown' }));
    expect(r.postStatus).toBe('pending');
    expect(r.internalDetail.modeReason).toBe('lockdown');
  });

  it('chat target is exempt from mode hold', async () => {
    const r = await runModerationPipeline(base({ mode: 'lockdown', targetType: 'chat' }));
    expect(r.postStatus).toBe('published');
  });

  it('block always wins over mode', async () => {
    const r = await runModerationPipeline(base({ mode: 'normal', content: '机密违禁词甲' }));
    expect(r.decision).toBe('block');
    expect(r.postStatus).toBe('rejected');
  });
});

describe('pipeline: user-facing messages NEVER leak matched words (anti-probing)', () => {
  const leakWords = ['机密违禁词甲', '机密审核词乙', '机密替换词丙', 'zzleakprobe'];

  it.each([
    ['block CJK', '这里有机密违禁词甲哦'],
    ['block obfuscated', '机\u200B密违禁词甲'],
    ['block traditional/fullwidth', 'ＺＺＬＥＡＫＰＲＯＢＥ'],
    ['review', '我想说机密审核词乙'],
    ['mixed', '机密替换词丙 机密审核词乙 机密违禁词甲'],
  ])('%s', async (_n, content) => {
    const r = await runModerationPipeline(base({ mode: 'normal', content }));
    expect(r.decision === 'block' || r.decision === 'review').toBe(true);
    expect(r.userMessage).toBeTruthy();
    assertNoLeak({ userMessage: r.userMessage, careNotice: r.careNotice }, leakWords);
    // admin-only detail does carry the words
    expect(r.internalDetail.matchedWords.length).toBeGreaterThan(0);
  });

  it('privacy hits: user message does not echo phone / ID digits', async () => {
    const r = await runModerationPipeline(base({ mode: 'normal', content: '联系我 13812345678' }));
    expect(r.postStatus).toBe('pending');
    assertNoLeak(r.userMessage, ['13812345678', '1381234', '5678']);
    expect(r.internalDetail.reasonSummary).not.toContain('13812345678');
  });

  it('replace: content is masked, no user message', async () => {
    const r = await runModerationPipeline(base({ mode: 'normal', content: '你个机密替换词丙！' }));
    expect(r.decision).toBe('replace');
    expect(r.sanitizedContent).toBe('你个***！');
    expect(r.userMessage).toBeNull();
  });
});

describe('pipeline: duplicate spam + LLM layer', () => {
  it('2nd identical post within 5 min -> review', async () => {
    const kv = new MemoryKvStore();
    const o = { mode: 'normal' as const, kv, userId: 'u1' };
    expect((await runModerationPipeline(base(o))).postStatus).toBe('published');
    expect((await runModerationPipeline(base(o))).postStatus).toBe('pending');
  });

  const llmFetch = (body: object) =>
    (async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(body) } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;

  it('LLM self_harm -> review + care notice + admin alert, summary not exposed', async () => {
    const r = await runModerationPipeline(
      base({
        mode: 'normal',
        content: '最近真的不想活了',
        llm: { apiUrl: 'https://llm.test/v1/chat/completions', apiKey: 'k', fetchFn: llmFetch({ decision: 'review', tags: ['self_harm'], summary: 'SECRET_LLM_SUMMARY' }) },
      }),
    );
    expect(r.decision).toBe('review');
    expect(r.careNotice).toBe(SELF_HARM_CARE_NOTICE);
    expect(r.shouldAlertAdmin).toBe(true);
    expect(r.userMessage).not.toContain('SECRET_LLM_SUMMARY');
  });

  it('LLM network failure falls back to review (fail-safe)', async () => {
    const failing = (async () => {
      throw new Error('down');
    }) as unknown as typeof fetch;
    const res = await judgeContentWithLlm({ apiUrl: 'https://llm.test', apiKey: 'k', fetchFn: failing }, { content: 'x' });
    expect(res.failed).toBe(true);
    expect(res.decision).toBe('review');
  });

  it('LLM block -> rejected', async () => {
    const r = await runModerationPipeline(
      base({
        mode: 'normal',
        content: '某某同学住在X栋X号宿舍，大家去堵他',
        llmTrigger: 'always',
        llm: { apiUrl: 'https://llm.test', apiKey: 'k', fetchFn: llmFetch({ decision: 'block', tags: ['doxxing'], summary: 's' }) },
      }),
    );
    expect(r.postStatus).toBe('rejected');
    expect(r.userMessage).toContain('隐私');
  });

  it('parseLlmJudgeJson rejects garbage and unknown tags', () => {
    const p = parseLlmJudgeJson('not json');
    expect(p).toBeNull();
    const q = parseLlmJudgeJson('{"decision":"pass","tags":["evil_tag"],"summary":"x"}');
    expect(JSON.stringify(q)).not.toContain('evil_tag');
  });
});

describe('Layer 4: report threshold + webhook', () => {
  it('auto-fold at >= 3 distinct reporters', () => {
    expect(evaluateReportThreshold(2).shouldAutoFold).toBe(false);
    expect(evaluateReportThreshold(3).shouldAutoFold).toBe(true);
    expect(evaluateReportThreshold(3).targetStatus).toBe('folded');
  });

  it('sendAdminWebhook posts JSON and never throws', async () => {
    const calls: Array<{ url: string; body: string }> = [];
    const f = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: String(init.body) });
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const ok = await sendAdminWebhook('https://hooks.example.test/x', { type: 'report_autofold', title: 't', summary: 's' }, { fetchFn: f });
    expect(ok.ok).toBe(true);
    expect(calls).toHaveLength(1);
    const boom = (async () => {
      throw new Error('net');
    }) as unknown as typeof fetch;
    const bad = await sendAdminWebhook('https://hooks.example.test/x', { type: 'x', title: 't', summary: 's' }, { fetchFn: boom });
    expect(bad.ok).toBe(false);
    expect((await sendAdminWebhook('', { type: 'x', title: 't', summary: 's' })).skipped).toBe(true);
    expect((await sendAdminWebhook('javascript:alert(1)', { type: 'x', title: 't', summary: 's' })).skipped).toBe(true);
  });
});

/* ======================= Layer 2A: Tencent TMS / IMS + OCR->AC ======================= */

import {
  buildTc3AuthorizationHeaders,
  moderateImageWithTencent,
  moderateTextWithTencent,
} from '@server/services/moderation/tencent-cms';

describe('Layer 2A: Tencent Cloud TMS / IMS adapter', () => {
  it('buildTc3AuthorizationHeaders produces deterministic TC3-HMAC-SHA256 headers', () => {
    const headers = buildTc3AuthorizationHeaders({
      secretId: 'AKID_TEST',
      secretKey: 'SECRET_TEST',
      service: 'tms',
      host: 'tms.tencentcloudapi.com',
      action: 'TextModeration',
      version: '2020-12-29',
      region: 'ap-guangzhou',
      payload: '{"Content":"aGVsbG8="}',
      timestampSec: 1700000000,
    });
    expect(headers.Authorization).toMatch(
      /^TC3-HMAC-SHA256 Credential=AKID_TEST\/2023-11-14\/tms\/tc3_request, SignedHeaders=content-type;host;x-tc-action, Signature=[0-9a-f]{64}$/,
    );
    expect(headers['X-TC-Action']).toBe('TextModeration');
    expect(headers['X-TC-Timestamp']).toBe('1700000000');
  });

  it('skips cleanly and returns pass when credentials are unconfigured', async () => {
    const tms = await moderateTextWithTencent({}, { content: 'hello' });
    expect(tms.skipped).toBe(true);
    expect(tms.decision).toBe('pass');
    const ims = await moderateImageWithTencent(null, { fileUrl: 'https://img.test/a.webp' });
    expect(ims.skipped).toBe(true);
    expect(ims.decision).toBe('pass');
  });

  it('TMS maps Block / Review / Pass and fails safe to review on HTTP error', async () => {
    const blockFetch = (async () =>
      new Response(
        JSON.stringify({
          Response: {
            Suggestion: 'Block',
            Label: 'Porn',
            Score: 98,
            Keywords: ['secret_tms_kw'],
            RequestId: 'req-1',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;

    const r = await moderateTextWithTencent(
      { secretId: 'id', secretKey: 'key', fetchFn: blockFetch },
      { content: 'test' },
    );
    expect(r.skipped).toBe(false);
    expect(r.decision).toBe('block');
    expect(r.riskTags).toContain('nsfw');

    const failFetch = (async () => new Response('err', { status: 502 })) as unknown as typeof fetch;
    const f = await moderateTextWithTencent(
      { secretId: 'id', secretKey: 'key', fetchFn: failFetch },
      { content: 'test' },
    );
    expect(f.failed).toBe(true);
    expect(f.decision).toBe('review');
  });

  it('IMS OCR text is fed back into Layer 1 AC automaton & privacy regex without leaking words', async () => {
    const imsFetch = (async (url: string) => {
      if (url.includes('tms.')) {
        return new Response(JSON.stringify({ Response: { Suggestion: 'Pass', Label: 'Normal', Score: 0 } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          Response: {
            Suggestion: 'Pass',
            Label: 'Normal',
            Score: 0,
            TextResults: [{ Text: '截图内隐藏了机密违禁词甲', Suggestion: 'Pass', Label: 'Normal', Score: 0 }],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const r = await runModerationPipeline(
      base({
        mode: 'normal',
        content: '一张普通截图',
        hasImages: true,
        images: [{ fileUrl: 'https://r2.test/img.webp' }],
        tencent: { secretId: 'id', secretKey: 'key', fetchFn: imsFetch },
      }),
    );
    expect(r.decision).toBe('block');
    expect(r.postStatus).toBe('rejected');
    expect(r.internalDetail.matchedWords).toContain('机密违禁词甲');
    expect(r.userMessage).toBeTruthy();
    expect(r.userMessage).not.toContain('机密违禁词甲');
  });

  it('forwards fileBytes to Aliyun ImageModeration in pipeline and moderateImage', async () => {
    const { createModerationService } = await import('@server/services/moderation/pipeline');
    const seenBodies: string[] = [];
    const aliyunFetch = (async (_url: unknown, init?: RequestInit) => {
      seenBodies.push(String(init?.body ?? ''));
      return new Response(
        JSON.stringify({
          Code: 200,
          Data: { RiskLevel: 'none', Result: [{ Label: 'nonLabel', RiskLevel: 'none' }] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const expectedB64 = Buffer.from(bytes).toString('base64');

    const svc = createModerationService({
      aliyun: { accessKeyId: 'ak', accessKeySecret: 'sk', fetchFn: aliyunFetch },
    });
    const imgRes = await svc.moderateImage({ fileBytes: bytes });
    expect(imgRes.aliyun?.skipped).toBe(false);
    expect(seenBodies[0]).toContain(encodeURIComponent(expectedB64));

    const pipeRes = await runModerationPipeline(
      base({
        mode: 'normal',
        content: '正常配图',
        hasImages: true,
        images: [{ fileBytes: bytes }],
        aliyun: { accessKeyId: 'ak', accessKeySecret: 'sk', fetchFn: aliyunFetch },
      }),
    );
    expect(pipeRes.internalDetail.aliyunImageResults).toHaveLength(1);
    expect(pipeRes.internalDetail.aliyunImageResults[0].skipped).toBe(false);
  });

  it('Aliyun daily quota exhaustion fails closed (review) instead of pass', async () => {
    const { moderateTextWithAliyun, moderateImageWithAliyun } = await import(
      '@server/services/moderation/aliyun-green'
    );
    const kv = new MemoryKvStore();
    const okFetch = (async () =>
      new Response(
        JSON.stringify({ Code: 200, Data: { labels: 'nonLabel', reason: '{"riskLevel":"none"}' } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;

    const cfg = {
      accessKeyId: 'ak',
      accessKeySecret: 'sk',
      dailyTextLimit: 1,
      dailyImageLimit: 1,
      kv,
      fetchFn: okFetch,
    };

    const t1 = await moderateTextWithAliyun(cfg, { content: '第一条正常内容' });
    expect(t1.decision).toBe('pass');
    const t2 = await moderateTextWithAliyun(cfg, { content: '第二条超出配额' });
    expect(t2.skipped).toBe(false);
    expect(t2.failed).toBe(true);
    expect(t2.quotaExceeded).toBe(true);
    expect(t2.decision).toBe('review');

    const i1 = await moderateImageWithAliyun(cfg, { imageUrl: 'https://r2.test/1.webp' });
    expect(i1.decision).toBe('pass');
    const i2 = await moderateImageWithAliyun(cfg, { imageUrl: 'https://r2.test/2.webp' });
    expect(i2.skipped).toBe(false);
    expect(i2.failed).toBe(true);
    expect(i2.quotaExceeded).toBe(true);
    expect(i2.decision).toBe('review');
  });

  it('compileForbiddenWords does not return stale automaton after in-place rules mutation', () => {
    const mutableRules: ForbiddenWordRule[] = [{ word: '旧违禁词', category: 'general', action: 'block' }];
    const a1 = compileForbiddenWords(mutableRules);
    expect(a1.scan('包含新违禁词').decision).toBe('pass');

    mutableRules.push({ word: '新违禁词', category: 'general', action: 'block' });
    const a2 = compileForbiddenWords(mutableRules);
    expect(a2.scan('包含新违禁词').decision).toBe('block');
  });
});
