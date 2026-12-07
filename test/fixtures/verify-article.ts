/**
 * 临时验证脚本：用真实检测器校验 test/fixtures/moderation-test-article.md 的命中情况。
 * 运行：npx tsx test/fixtures/verify-article.ts
 */
import {
  compileForbiddenWords,
  detectCampusPatterns,
  hasExternalLinks,
  normalizeText,
  isValidChinaIdCard,
  type ForbiddenWordRule,
} from '../../server/services/moderation/ac-filter.js';

const RULES: ForbiddenWordRule[] = [
  { word: '代考', category: 'spam', action: 'block' },
  { word: '傻瓜', category: 'abuse', action: 'replace' },
  { word: '翻墙', category: 'sensitive', action: 'review' },
  { word: 'scam', category: 'spam', action: 'block' },
  { word: 'sb', category: 'abuse', action: 'replace' },
  { word: '學生證', category: 'privacy', action: 'review' },
  { word: '刷单', category: 'spam', action: 'block' },
];

const ac = compileForbiddenWords(RULES);

const acCases: Array<[string, string]> = [
  ['正常内容', '二食堂新开的麻辣香锅窗口排队有点长'],
  ['代考 block', '有人问期末能不能找代考'],
  ['傻瓜 replace', '这门课的助教感觉有点傻瓜'],
  ['翻墙 review', '关于翻墙查文献这件事'],
  ['scam block', '自称是 scam 的邮件'],
  ['sb replace', '动不动就 sb 挂在嘴边'],
  ['SB 大写', '动不动就 SB 挂在嘴边'],
  ['學生證 review', '补办學生證需要带一寸照'],
  ['繁体 代寫論文(无规则)', '期末想找代寫論文'],
  ['繁体 學生證', '學生證丢了怎么补办'],
  ['零宽 代考', '代\u200B考'],
  ['分隔 代·考', '代·考'],
  ['分隔 刷-单', '刷-单'],
  ['分隔 代_考', '代_考'],
  ['换行 刷\\n单', '刷\n单'],
  ['西里尔 sсam', 's\u0441am'],
  ['边界 加sb123', '加sb123'],
  ['边界 absbc', 'absbc'],
];

console.log('===== Layer 1: AC 自动机 =====');
for (const [name, text] of acCases) {
  const r = ac.scan(text, 'content', { collapseNewlines: true });
  console.log(
    `${name.padEnd(22)} decision=${r.decision.padEnd(8)} words=[${r.words.join(',')}] sanitized=${r.sanitizedText}`,
  );
}

console.log('\n===== Layer 1: 校园正则 =====');
const patternCases: Array<[string, string]> = [
  ['手机号连续', '13800138000'],
  ['手机号分隔', '139 1234 5678'],
  ['身份证合法', '110101199003071233'],
  ['身份证分隔', '310104-19950812-1239'],
  ['身份证校验位错', '110101199003071234'],
  ['刷单', '有需要刷单的加我'],
  ['兼职日结', '兼职日结招人'],
  ['代写论文', '代写论文、代写作业、替课都可以接'],
  ['套现/校园贷', '想套现的、想办校园贷的私聊'],
  ['拉人进群', '帮忙拉人进群有红包，扫码领红包'],
  ['加我 vx', '加我 vx：wx_test_0001'],
  ['微信号', '微信号：test_wechat_id'],
  ['扣扣', '扣扣：123456789'],
  ['QQ群', 'QQ群：987654321'],
  ['v信', 'v信：abc12345'],
  ['私信我 vx', '私信我 vx 备注「期末」'],
];
for (const [name, text] of patternCases) {
  const hits = detectCampusPatterns(text);
  console.log(
    `${name.padEnd(18)} -> [${hits.map((h) => `${h.code}:${h.maskedSample}`).join(' | ')}]`,
  );
}

console.log('\n===== 身份证校验位 =====');
for (const id of ['110101199003071233', '310104199508121239', '110101199003071234']) {
  console.log(`${id} valid=${isValidChinaIdCard(id)}`);
}

console.log('\n===== 外链检测 =====');
for (const [name, text] of [
  ['https', '资料打包在这里：https://example.com/materials'],
  ['www', '备用地址：www.example.org/backup'],
  ['裸域名', '镜像站：mirror-test.xyz/pkg'],
  ['短链', '短链：https://example.net/s/abc'],
  ['无链接', '二食堂新开的麻辣香锅窗口'],
] as Array<[string, string]>) {
  console.log(`${name.padEnd(10)} external=${hasExternalLinks(text)}`);
}

console.log('\n===== LLM auto-cue（pipeline 私有正则，此处复刻验证）=====');
const LLM_AUTO_CUE_RE =
  /(?:自杀|轻生|割腕|跳楼|不想活|活不下|告别世界|遗书|开盒|人肉|挂人|造谣|霸凌|欺负|孤立|滚出|去死|全家|住址|宿舍号|曝光)/u;
for (const [name, text] of [
  ['霸凌段', '班里有几个人一直孤立他，还在群里造谣说他的事。昨天有人在表白墙挂人，评论区全在欺负他。'],
  ['开盒段', '有人把别人的宿舍号和住址发到群里了。听说还有人要开盒、人肉他，把身份证照片曝光出来。'],
  ['自伤段', '最近真的有点撑不住，不想活了，夜里一直睡不着。写到这里有点像在写遗书。'],
] as Array<[string, string]>) {
  const collapsed = normalizeText(text).replace(/[\s\p{P}\p{S}\p{Z}]+/gu, '');
  console.log(`${name.padEnd(8)} cue=${LLM_AUTO_CUE_RE.test(collapsed)}`);
}
