<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { api } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { formatUnicodeUrl } from '@web/utils/punycode';
import { formatRelativeTime } from '@web/utils/format';
import IconSvg from '@web/components/IconSvg.vue';

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const site = useSiteStore();

// Hub 列表
const hubLoading = ref(false);
const hubError = ref('');
const challenges = ref<
  Array<{
    id: string;
    code: string;
    theme: string;
    description: string;
    questionCount: number;
    answeredCount: number;
    authorName: string;
  }>
>([]);

// 设立专页
const createTheme = ref('');
const createDesc = ref('');
const creating = ref(false);
const createError = ref('');

// 专页详情
const pageLoading = ref(false);
const pageError = ref('');
const challenge = ref<{
  id: string;
  code: string;
  theme: string;
  description: string;
  questionCount: number;
  answeredCount: number;
  authorId: string;
  authorName: string;
} | null>(null);
const isOwner = ref(false);
const answeredQuestions = ref<
  Array<{
    id: string;
    content: string;
    answer: string | null;
    answeredAt: string | null;
    createdAt: string;
  }>
>([]);
const pendingQuestions = ref<Array<{ id: string; content: string; createdAt: string }>>([]);

// 匿名提问
const askText = ref('');
const asking = ref(false);
const askError = ref('');

// 发起人回答
const replyDrafts = ref<Record<string, string>>({});
const replyingId = ref<string | null>(null);

const routeCode = computed(() => (typeof route.params.code === 'string' ? route.params.code.trim() : ''));
const isCreateMode = computed(() => !routeCode.value && route.query.create === '1');

function startCreate() {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login');
    return;
  }
  router.push('/toys/ama?create=1');
}

async function submitCreate() {
  createError.value = '';
  const theme = createTheme.value.trim();
  if (!theme) {
    createError.value = '请填写挑战主题';
    return;
  }
  creating.value = true;
  try {
    const created = await api.createChallenge({
      theme,
      description: createDesc.value.trim(),
    });
    createTheme.value = '';
    createDesc.value = '';
    site.notify('专属挑战专页已设立', 'success');
    await router.push(`/toys/ama/${created.code}`);
  } catch (err) {
    createError.value = err instanceof Error ? err.message : '创建失败';
  } finally {
    creating.value = false;
  }
}

let challengeLoadSeq = 0;

async function loadHub() {
  hubLoading.value = true;
  hubError.value = '';
  try {
    const res = await api.listChallenges(24);
    challenges.value = res.items;
  } catch (err) {
    hubError.value = err instanceof Error ? err.message : '加载失败';
  } finally {
    hubLoading.value = false;
  }
}

async function loadChallenge(code: string) {
  const seq = ++challengeLoadSeq;
  pageLoading.value = true;
  pageError.value = '';
  try {
    const res = await api.getChallenge(code);
    if (seq !== challengeLoadSeq) return;
    challenge.value = res.challenge;
    isOwner.value = res.isOwner;
    answeredQuestions.value = res.answeredQuestions;
    pendingQuestions.value = res.pendingQuestions;
  } catch (err) {
    if (seq !== challengeLoadSeq) return;
    challenge.value = null;
    pageError.value = err instanceof Error ? err.message : '真心话挑战专页不存在';
  } finally {
    if (seq === challengeLoadSeq) {
      pageLoading.value = false;
    }
  }
}

async function submitAsk() {
  if (!challenge.value) return;
  askError.value = '';
  const content = askText.value.trim();
  if (!content) {
    askError.value = '请输入匿名提问内容';
    return;
  }
  asking.value = true;
  try {
    await api.askChallengeQuestion({ code: challenge.value.code, content });
    askText.value = '';
    site.notify('匿名提问已投递', 'success');
    await loadChallenge(challenge.value.code);
  } catch (err) {
    askError.value = err instanceof Error ? err.message : '发送失败';
  } finally {
    asking.value = false;
  }
}

async function submitAnswer(questionId: string) {
  if (!challenge.value) return;
  const answer = (replyDrafts.value[questionId] || '').trim();
  if (!answer) return;
  replyingId.value = questionId;
  try {
    await api.answerChallengeQuestion({ questionId, answer });
    replyDrafts.value[questionId] = '';
    site.notify('回答已发布', 'success');
    await loadChallenge(challenge.value.code);
  } catch (err) {
    site.notify(err instanceof Error ? err.message : '发布失败', 'error');
  } finally {
    replyingId.value = null;
  }
}

async function removeQuestion(questionId: string) {
  if (!challenge.value) return;
  try {
    await api.deleteChallengeQuestion(questionId);
    site.notify('已删除', 'success');
    await loadChallenge(challenge.value.code);
  } catch (err) {
    site.notify(err instanceof Error ? err.message : '删除失败', 'error');
  }
}

async function copyShareLink() {
  if (!challenge.value) return;
  const url = formatUnicodeUrl(`${window.location.origin}/toys/ama/${challenge.value.code}`);
  try {
    await navigator.clipboard.writeText(url);
    site.notify('挑战专页链接已复制', 'success');
  } catch {
    site.notify('复制失败', 'error');
  }
}

watch(
  () => [route.params.code, route.query.create],
  () => {
    if (routeCode.value) {
      void loadChallenge(routeCode.value);
    } else if (!isCreateMode.value) {
      void loadHub();
    }
  }
);

onMounted(() => {
  if (routeCode.value) {
    void loadChallenge(routeCode.value);
  } else if (!isCreateMode.value) {
    void loadHub();
  }
});
</script>

<template>
  <div class="max-w-[780px] mx-auto space-y-5">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex items-center gap-3">
        <RouterLink :to="routeCode || isCreateMode ? '/toys/ama' : '/toys'" class="ds-btn ds-btn--ghost ds-btn--sm">
          <IconSvg name="back" :size="16" />
          <span>{{ routeCode || isCreateMode ? '全部专页' : '玩具' }}</span>
        </RouterLink>
        <h1 class="text-[1.25rem] font-semibold text-[var(--ds-color-text)] m-0">
          真心话挑战
        </h1>
      </div>
      <button v-if="!isCreateMode" type="button" class="ds-btn ds-btn--primary ds-btn--sm" @click="startCreate">
        <IconSvg name="plus" :size="15" />
        <span>设立专属挑战专页</span>
      </button>
    </div>

    <!-- 模式 1：设立专属挑战专页 -->
    <form v-if="isCreateMode" class="ds-card p-5 sm:p-6 space-y-4" @submit.prevent="submitCreate">
      <div class="space-y-1.5">
        <label for="ama-theme" class="block text-[0.875rem] font-medium text-[var(--ds-color-text-2)]">挑战主题</label>
        <input
          id="ama-theme"
          v-model="createTheme"
          type="text"
          maxlength="80"
          placeholder="输入挑战主题"
          class="ds-input w-full"
        />
      </div>
      <div class="space-y-1.5">
        <label for="ama-desc" class="block text-[0.875rem] font-medium text-[var(--ds-color-text-2)]">专页简介</label>
        <textarea
          id="ama-desc"
          v-model="createDesc"
          rows="3"
          maxlength="300"
          placeholder="输入专页简介"
          class="ds-textarea w-full"
        />
      </div>
      <p v-if="createError" class="text-[0.875rem] text-[var(--ds-color-danger)] m-0">
        {{ createError }}
      </p>
      <div class="flex justify-end gap-2">
        <RouterLink to="/toys/ama" class="ds-btn ds-btn--ghost">取消</RouterLink>
        <button type="submit" class="ds-btn ds-btn--primary" :disabled="creating">
          {{ creating ? '创建中...' : '立即设立专页' }}
        </button>
      </div>
    </form>

    <!-- 模式 2：专属挑战专页 -->
    <template v-else-if="routeCode">
      <div v-if="pageLoading" class="ds-card p-10 text-center text-[var(--ds-color-text-3)]">
        加载中...
      </div>
      <div v-else-if="pageError" class="ds-card p-10 text-center space-y-3">
        <div class="text-[var(--ds-color-danger)]">{{ pageError }}</div>
        <button type="button" class="ds-btn ds-btn--sm" @click="loadChallenge(routeCode)">重试</button>
      </div>
      <template v-else-if="challenge">
        <!-- 专页头部 -->
        <div class="ds-card p-5 sm:p-6 space-y-3">
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div class="space-y-1">
              <h2 class="text-[1.25rem] font-semibold text-[var(--ds-color-text)] m-0">
                {{ challenge.theme }}
              </h2>
              <div class="text-[0.8125rem] text-[var(--ds-color-text-3)]">
                发起人：{{ challenge.authorName }} · {{ challenge.answeredCount }} 已答 / {{ challenge.questionCount }} 提问
              </div>
            </div>
            <button type="button" class="ds-btn ds-btn--sm" @click="copyShareLink">
              <IconSvg name="share" :size="14" />
              <span>邀请好友发问</span>
            </button>
          </div>
          <p v-if="challenge.description" class="text-[0.9375rem] text-[var(--ds-color-text-2)] m-0">
            {{ challenge.description }}
          </p>
        </div>

        <!-- 匿名发问框 -->
        <form class="ds-card p-5 space-y-3" @submit.prevent="submitAsk">
          <label for="ama-ask" class="block text-[0.875rem] font-medium text-[var(--ds-color-text)]">匿名发问</label>
          <textarea
            id="ama-ask"
            v-model="askText"
            rows="3"
            maxlength="500"
            placeholder="输入你想问的问题..."
            class="ds-textarea w-full"
          />
          <div class="flex items-center justify-between gap-3">
            <p v-if="askError" class="text-[0.8125rem] text-[var(--ds-color-danger)] m-0">
              {{ askError }}
            </p>
            <span v-else />
            <button type="submit" class="ds-btn ds-btn--primary ds-btn--sm" :disabled="asking">
              {{ asking ? '投递中...' : '匿名投递' }}
            </button>
          </div>
        </form>

        <!-- 发起人待回答队列 -->
        <div v-if="isOwner" class="ds-card p-5 space-y-3">
          <h3 class="text-[1rem] font-semibold text-[var(--ds-color-text)] m-0">
            待回答提问（{{ pendingQuestions.length }}）
          </h3>
          <div v-if="pendingQuestions.length === 0" class="py-4 text-center text-[0.875rem] text-[var(--ds-color-text-3)]">
            暂无待回答提问
          </div>
          <div v-else class="space-y-3">
            <div
              v-for="pq in pendingQuestions"
              :key="pq.id"
              class="p-4 rounded-[var(--ds-radius-lg)] bg-[var(--ds-color-surface-soft)] space-y-2.5"
            >
              <div class="flex items-start justify-between gap-2">
                <div class="text-[0.9375rem] font-medium text-[var(--ds-color-text)]">
                  {{ pq.content }}
                </div>
                <button
                  type="button"
                  class="text-[0.75rem] text-[var(--ds-color-text-3)] hover:text-[var(--ds-color-danger)] shrink-0"
                  @click="removeQuestion(pq.id)"
                >
                  忽略
                </button>
              </div>
              <div class="flex items-center gap-2">
                <input
                  v-model="replyDrafts[pq.id]"
                  type="text"
                  maxlength="1000"
                  :aria-label="`回答：${pq.content}`"
                  placeholder="写下你的回答..."
                  class="ds-input flex-1"
                  @keydown.enter.prevent="submitAnswer(pq.id)"
                />
                <button
                  type="button"
                  class="ds-btn ds-btn--primary ds-btn--sm shrink-0"
                  :disabled="replyingId === pq.id || !(replyDrafts[pq.id] || '').trim()"
                  @click="submitAnswer(pq.id)"
                >
                  {{ replyingId === pq.id ? '发布中...' : '发布回答' }}
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- 已回答公开墙 -->
        <div class="ds-card p-5 space-y-3">
          <h3 class="text-[1rem] font-semibold text-[var(--ds-color-text)] m-0">
            已回答（{{ answeredQuestions.length }}）
          </h3>
          <div v-if="answeredQuestions.length === 0" class="py-6 text-center text-[0.875rem] text-[var(--ds-color-text-3)]">
            暂无公开回答
          </div>
          <div v-else class="space-y-3">
            <div
              v-for="aq in answeredQuestions"
              :key="aq.id"
              class="p-4 rounded-[var(--ds-radius-lg)] bg-[var(--ds-color-surface-soft)] space-y-2"
            >
              <div class="flex items-start justify-between gap-2">
                <div class="text-[0.9375rem] font-medium text-[var(--ds-color-text)]">
                  Q：{{ aq.content }}
                </div>
                <button
                  v-if="isOwner"
                  type="button"
                  class="text-[0.75rem] text-[var(--ds-color-text-3)] hover:text-[var(--ds-color-danger)] shrink-0"
                  @click="removeQuestion(aq.id)"
                >
                  删除
                </button>
              </div>
              <div class="text-[0.9375rem] text-[var(--ds-color-text-2)] pl-3 border-l-2 border-[#c026d3]">
                A：{{ aq.answer }}
              </div>
              <div class="text-[0.75rem] text-[var(--ds-color-text-3)]">
                {{ formatRelativeTime(aq.answeredAt || aq.createdAt) }}
              </div>
            </div>
          </div>
        </div>
      </template>
    </template>

    <!-- 模式 3：挑战专页广场 -->
    <div v-else class="ds-card p-5 space-y-3">
      <h2 class="text-[1rem] font-semibold text-[var(--ds-color-text)] m-0">全部挑战专页</h2>
      <div v-if="hubLoading" class="py-8 text-center text-[var(--ds-color-text-3)]">加载中...</div>
      <div v-else-if="hubError" class="py-8 text-center space-y-2">
        <div class="text-[var(--ds-color-danger)]">{{ hubError }}</div>
        <button type="button" class="ds-btn ds-btn--sm" @click="loadHub">重试</button>
      </div>
      <div v-else-if="challenges.length === 0" class="py-8 text-center text-[var(--ds-color-text-3)]">
        暂无真心话挑战
      </div>
      <div v-else class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <RouterLink
          v-for="item in challenges"
          :key="item.id"
          :to="`/toys/ama/${item.code}`"
          class="p-4 rounded-[var(--ds-radius-lg)] bg-[var(--ds-color-surface-soft)] hover:opacity-90 transition-opacity space-y-1.5"
        >
          <div class="text-[0.9375rem] font-semibold text-[var(--ds-color-text)] truncate">
            {{ item.theme }}
          </div>
          <div v-if="item.description" class="text-[0.8125rem] text-[var(--ds-color-text-3)] line-clamp-2">
            {{ item.description }}
          </div>
          <div class="text-[0.75rem] text-[var(--ds-color-text-3)] pt-1 flex items-center justify-between">
            <span>{{ item.authorName }}</span>
            <span>{{ item.answeredCount }}/{{ item.questionCount }} 已答</span>
          </div>
        </RouterLink>
      </div>
    </div>
  </div>
</template>
