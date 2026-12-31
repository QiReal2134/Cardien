import type { BlockItem } from '@web/api/client';

export interface CampusTopic {
  id: string;
  title: string;
  tag: string;
  placeholder?: string;
  body?: string;
  options?: string[];
  anonymous?: boolean;
}

// Only a short key travels in the URL. Never accept post text or anonymous flags from a link.
export const campusQuestions: CampusTopic[] = [
  { id: 'holiday', title: '如果明天突然放假，你第一件事想做什么？', tag: '课间闲聊' },
  { id: 'lunch', title: '食堂哪道菜值得再排一次队？', tag: '食堂推荐' },
  { id: 'local', title: '不说校名，用一句话证明你是本校的。', tag: '校园暗号' },
  { id: 'change', title: '如果能给学校改三件事，你选哪三件？', tag: '校园建议' },
  { id: 'finals', title: '期末复习，哪一科让你最头疼？', tag: '学习互助' },
  { id: 'court', title: '放学后去操场，最想约人打什么球？', tag: '运动搭子' },
  { id: 'show', title: '学校晚会里，你最想再看一遍哪个节目？', tag: '校园舞台' },
  { id: 'music', title: '广播站明天只放一首歌，你想点哪首？', tag: '校园广播' },
  { id: 'break', title: '课间多给十分钟，你会去哪儿？', tag: '课间闲聊' },
  { id: 'memory', title: '这个学期，哪件小事让你笑了一整天？', tag: '校园趣事' },
];

export const campusStarters: CampusTopic[] = [
  { id: 'story', title: '', tag: '校园趣事', placeholder: '今天在学校遇到了什么趣事？' },
  { id: 'lost', title: '', tag: '失物招领', placeholder: '丢失或拾到的物品、时间、地点和认领方式' },
  { id: 'study', title: '', tag: '学习互助', placeholder: '哪道题卡住了？你试过哪些方法？' },
  {
    id: 'poll', title: '食堂人气王，你投哪一票？', tag: '校园投票',
    body: '选出你最想再吃一次的午餐。没上榜的菜，评论区见！',
    options: ['红烧排骨', '番茄炒蛋', '土豆牛肉', '鸡腿饭', '其他'],
  },
  { id: 'anonymous', title: '', tag: '匿名投稿', anonymous: true, placeholder: '想说的话，别写真实姓名和联系方式' },
];

export function campusTopic(id: unknown, enabled: boolean, allowAnonymous: boolean, polls: boolean) {
  if (!enabled || typeof id !== 'string') return;
  const topic = [...campusQuestions, ...campusStarters].find(t => t.id === id);
  if (!topic || (topic.anonymous && !allowAnonymous) || (topic.options && !polls)) return;
  return topic;
}

const dayMs = 86_400_000;
const shanghaiOffset = 8 * 3600_000;

export function nextCampusMidnight(now: number) {
  return now + dayMs - (now + shanghaiOffset) % dayMs;
}

export function questionOfDay(now: number, offset = 0) {
  const day = Math.floor((now + shanghaiOffset) / dayMs);
  return campusQuestions[(day + offset) % campusQuestions.length]!;
}

export function campusBoard(boards: BlockItem[], topic: CampusTopic) {
  const candidates = boards.filter(b => b.canPost !== false && !b.isPrivate && (!b.isAnonymous || topic.anonymous));
  return candidates.find(b => b.name === topic.tag)
    ?? candidates.find(b => topic.anonymous && b.isAnonymous)
    ?? candidates.find(b => /讨论|交流|综合|闲聊/.test(b.name))
    ?? candidates[0];
}
