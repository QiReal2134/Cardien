<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { RouterLink, useRouter } from 'vue-router';
import { api } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import IconSvg from '@web/components/IconSvg.vue';

const router = useRouter();
const auth = useAuthStore();

const quickCode = ref('');
const quizInviteCode = ref('');
const recentQuizzes = ref<
  Array<{ id: string; code: string; title: string; authorName: string; attemptCount: number }>
>([]);
const recentChallenges = ref<
  Array<{ id: string; code: string; theme: string; authorName: string; answeredCount: number; questionCount: number }>
>([]);
const previewLoading = ref(false);
const previewError = ref('');

function goQuickLookup() {
  const code = quickCode.value.trim();
  if (!/^\d{6}$/.test(code)) return;
  router.push(`/toys/transfer/${code}`);
}

function goQuizInvite() {
  const code = quizInviteCode.value.trim();
  if (!code) return;
  router.push(`/toys/quiz/${encodeURIComponent(code)}`);
}

function goQuizCreate() {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login');
    return;
  }
  router.push('/toys/quiz?create=1');
}

function goChallengeCreate() {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login');
    return;
  }
  router.push('/toys/ama?create=1');
}

async function loadPreview() {
  previewLoading.value = true;
  previewError.value = '';
  try {
    const [quizRes, amaRes] = await Promise.all([api.listQuizzes(6), api.listChallenges(6)]);
    recentQuizzes.value = quizRes.quizzes;
    recentChallenges.value = amaRes.items;
  } catch (err) {
    previewError.value = err instanceof Error ? err.message : '加载失败';
  } finally {
    previewLoading.value = false;
  }
}

onMounted(() => {
  void loadPreview();
});
</script>

<template>
  <div class="max-w-[1040px] mx-auto space-y-6">
    <!-- 三大玩具功能卡片 -->
    <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
      <!-- 1. 机房极速快传 -->
      <div class="toy-card group">
        <div class="toy-card-body">
          <div class="toy-icon-box toy-icon-blue">
            <IconSvg name="upload" :size="24" />
          </div>
          <h2 class="toy-title">机房极速快传</h2>
          <p class="toy-desc">6 位取件码互传文字、代码或文件</p>
        </div>
        <RouterLink to="/toys/transfer" class="toy-btn toy-btn-blue">
          <span>展开极速快传</span>
          <IconSvg name="arrow-right" :size="15" />
        </RouterLink>
      </div>

      <!-- 2. 发起默契考验 -->
      <div class="toy-card group">
        <div class="toy-card-body">
          <div class="toy-icon-box toy-icon-green">
            <IconSvg name="trophy" :size="24" />
          </div>
          <h2 class="toy-title">发起默契考验</h2>
          <p class="toy-desc">自拟 10 题，生成专属测试与排行榜</p>
        </div>
        <button type="button" class="toy-btn toy-btn-green" @click="goQuizCreate">
          <IconSvg name="plus" :size="15" />
          <span>编制 10 题并发布</span>
        </button>
      </div>

      <!-- 3. 发起真心话挑战 -->
      <div class="toy-card group">
        <div class="toy-card-body">
          <div class="toy-icon-box toy-icon-purple">
            <IconSvg name="heart" :size="24" />
          </div>
          <h2 class="toy-title">发起真心话挑战</h2>
          <p class="toy-desc">设立挑战主题，接收好友匿名提问</p>
        </div>
        <button type="button" class="toy-btn toy-btn-purple" @click="goChallengeCreate">
          <IconSvg name="plus" :size="15" />
          <span>设立专属挑战专页</span>
        </button>
      </div>
    </div>

    <!-- 快捷取件入口 -->
    <div class="ds-card p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <div class="flex items-center gap-2.5 text-[0.9375rem] font-semibold text-[var(--ds-color-text)]">
        <IconSvg name="download" :size="18" class="text-[#3b66f5]" />
        <span>取件码直达</span>
      </div>
      <form class="flex items-center gap-2 w-full sm:w-auto" @submit.prevent="goQuickLookup">
        <input
          v-model="quickCode"
          type="text"
          inputmode="numeric"
          maxlength="6"
          aria-label="6 位数字取件码"
          placeholder="6 位数字取件码"
          class="ds-input w-full sm:w-48 tracking-widest font-mono text-center"
        />
        <button
          type="submit"
          class="ds-btn ds-btn--primary shrink-0"
          :disabled="!/^\d{6}$/.test(quickCode.trim())"
        >
          提取
        </button>
      </form>
    </div>

    <!-- 全校活跃广场 -->
    <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
      <!-- 默契考验 -->
      <div class="ds-card p-5 space-y-3">
        <div class="flex items-center justify-between">
          <h3 class="text-[1rem] font-semibold text-[var(--ds-color-text)] flex items-center gap-2">
            <IconSvg name="trophy" :size="17" class="text-[#059669]" />
            <span>我的默契考验</span>
          </h3>
          <RouterLink to="/toys/quiz" class="text-[0.8125rem] text-[var(--ds-color-brand-text)] hover:underline">
            邀请码进入
          </RouterLink>
        </div>
        <form class="flex items-center gap-2" @submit.prevent="goQuizInvite">
          <input
            v-model="quizInviteCode"
            type="text"
            maxlength="32"
            aria-label="默契考验邀请码"
            placeholder="输入邀请码"
            class="ds-input w-full font-mono"
          />
          <button type="submit" class="ds-btn ds-btn--primary shrink-0" :disabled="!quizInviteCode.trim()">
            进入
          </button>
        </form>
        <div v-if="previewLoading" class="py-4 text-center text-[0.875rem] text-[var(--ds-color-text-3)]">
          加载中...
        </div>
        <div v-else-if="previewError" class="py-4 text-center space-y-2">
          <div class="text-[0.875rem] text-[var(--ds-color-danger)]">{{ previewError }}</div>
          <button type="button" class="ds-btn ds-btn--sm" @click="loadPreview">重试</button>
        </div>
        <div v-else-if="recentQuizzes.length === 0" class="py-4 text-center text-[0.875rem] text-[var(--ds-color-text-3)]">
          暂无我创建的默契考验
        </div>
        <div v-else class="space-y-2">
          <RouterLink
            v-for="q in recentQuizzes"
            :key="q.id"
            :to="`/toys/quiz/${q.code}`"
            class="flex items-center justify-between gap-3 p-2.5 rounded-[var(--ds-radius-md)] hover:bg-[var(--ds-color-surface-soft)] transition-colors"
          >
            <div class="min-w-0">
              <div class="text-[0.875rem] font-medium text-[var(--ds-color-text)] truncate">
                {{ q.title }}
              </div>
              <div class="text-[0.75rem] text-[var(--ds-color-text-3)]">
                {{ q.authorName }}
              </div>
            </div>
            <span class="text-[0.75rem] text-[var(--ds-color-text-3)] shrink-0">
              {{ q.attemptCount }} 人作答
            </span>
          </RouterLink>
        </div>
      </div>

      <!-- 真心话挑战 -->
      <div class="ds-card p-5 space-y-3">
        <div class="flex items-center justify-between">
          <h3 class="text-[1rem] font-semibold text-[var(--ds-color-text)] flex items-center gap-2">
            <IconSvg name="heart" :size="17" class="text-[#c026d3]" />
            <span>真心话挑战专页</span>
          </h3>
          <RouterLink to="/toys/ama" class="text-[0.8125rem] text-[var(--ds-color-brand-text)] hover:underline">
            全部专页
          </RouterLink>
        </div>
        <div v-if="previewLoading" class="py-6 text-center text-[0.875rem] text-[var(--ds-color-text-3)]">
          加载中...
        </div>
        <div v-else-if="previewError" class="py-6 text-center space-y-2">
          <div class="text-[0.875rem] text-[var(--ds-color-danger)]">{{ previewError }}</div>
          <button type="button" class="ds-btn ds-btn--sm" @click="loadPreview">重试</button>
        </div>
        <div v-else-if="recentChallenges.length === 0" class="py-6 text-center text-[0.875rem] text-[var(--ds-color-text-3)]">
          暂无真心话挑战
        </div>
        <div v-else class="space-y-2">
          <RouterLink
            v-for="c in recentChallenges"
            :key="c.id"
            :to="`/toys/ama/${c.code}`"
            class="flex items-center justify-between gap-3 p-2.5 rounded-[var(--ds-radius-md)] hover:bg-[var(--ds-color-surface-soft)] transition-colors"
          >
            <div class="min-w-0">
              <div class="text-[0.875rem] font-medium text-[var(--ds-color-text)] truncate">
                {{ c.theme }}
              </div>
              <div class="text-[0.75rem] text-[var(--ds-color-text-3)]">
                {{ c.authorName }}
              </div>
            </div>
            <span class="text-[0.75rem] text-[var(--ds-color-text-3)] shrink-0">
              {{ c.answeredCount }}/{{ c.questionCount }} 已答
            </span>
          </RouterLink>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.toy-card {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 20px;
  padding: 24px;
  border-radius: 22px;
  background: var(--ds-color-surface);
  border: 1px solid var(--ds-color-border);
  box-shadow: var(--td-shadow-1);
  transition: transform 180ms var(--ds-ease), box-shadow 180ms var(--ds-ease);
}

.toy-card:hover {
  transform: translateY(-2px);
  box-shadow: var(--ds-shadow-pop);
}

.toy-card-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.toy-icon-box {
  width: 48px;
  height: 48px;
  border-radius: 14px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: #ffffff;
  margin-bottom: 4px;
}

.toy-icon-blue {
  background: linear-gradient(135deg, #4b74ff 0%, #2f54eb 100%);
}

.toy-icon-green {
  background: linear-gradient(135deg, #10b981 0%, #059669 100%);
}

.toy-icon-purple {
  background: linear-gradient(135deg, #d946ef 0%, #9333ea 100%);
}

.toy-title {
  margin: 0;
  font-size: 1.125rem;
  font-weight: 600;
  color: var(--ds-color-text);
}

.toy-desc {
  margin: 0;
  font-size: 0.875rem;
  line-height: 1.55;
  color: var(--ds-color-text-3);
}

.toy-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  height: 42px;
  border-radius: 999px;
  font-size: 0.875rem;
  font-weight: 600;
  border: none;
  cursor: pointer;
  text-decoration: none;
  transition: filter 150ms ease, transform 150ms ease;
}

.toy-btn:hover {
  filter: brightness(0.96);
}

.toy-btn:active {
  transform: scale(0.985);
}

.toy-btn-blue {
  background: rgba(59, 102, 245, 0.1);
  color: #2f54eb;
}

.toy-btn-green {
  background: rgba(16, 185, 129, 0.12);
  color: #059669;
}

.toy-btn-purple {
  background: rgba(168, 85, 247, 0.1);
  color: #9333ea;
}

:global([data-theme='dark']) .toy-btn-blue {
  background: rgba(96, 165, 250, 0.16);
  color: #93c5fd;
}

:global([data-theme='dark']) .toy-btn-green {
  background: rgba(52, 211, 153, 0.16);
  color: #6ee7b7;
}

:global([data-theme='dark']) .toy-btn-purple {
  background: rgba(192, 132, 252, 0.16);
  color: #e9d5ff;
}
</style>
