<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { ApiError } from '@web/api/client';
import IconSvg from './IconSvg.vue';

const auth = useAuthStore();
const site = useSiteStore();

const account = ref('');
const password = ref('');
const nickname = ref('');
const inviteCode = ref('');
const remember = ref(true);
const showPassword = ref(false);
const errorMsg = ref('');
const accountInputEl = ref<HTMLInputElement | null>(null);
const nicknameInputEl = ref<HTMLInputElement | null>(null);

watch(
  () => [auth.authModalOpen, auth.authModalTab] as const,
  ([open, tab]) => {
    if (open) {
      errorMsg.value = '';
      showPassword.value = false;
      if (auth.user?.studentId && !account.value) {
        account.value = auth.user.studentId;
      }
      nextTick(() => {
        if (tab === 'register') nicknameInputEl.value?.focus();
        else accountInputEl.value?.focus();
      });
    }
  }
);

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && auth.authModalOpen) {
    auth.closeAuthModal();
  }
}
onMounted(() => window.addEventListener('keydown', onKeydown));
onUnmounted(() => window.removeEventListener('keydown', onKeydown));

async function submit() {
  errorMsg.value = '';
  try {
    if (auth.authModalTab === 'login') {
      if (!account.value.trim() || !password.value) {
        errorMsg.value = '请输入学号/邮箱与密码';
        return;
      }
      await auth.login(account.value, password.value, remember.value);
      site.notify('欢迎回来！', 'success');
    } else {
      if (!nickname.value.trim() || !account.value.trim() || password.value.length < 8) {
        errorMsg.value = '请填写昵称、学号/邮箱与至少 8 位密码';
        return;
      }
      await auth.register({
        name: nickname.value,
        studentId: account.value,
        password: password.value,
        inviteCode: inviteCode.value,
      });
      site.notify('注册成功，已自动登录', 'success');
    }
    password.value = '';
    await site.loadBootstrap();
  } catch (err) {
    if (err instanceof ApiError) {
      errorMsg.value = err.message;
    } else {
      errorMsg.value = '操作失败，请稍后重试';
    }
  }
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="auth.authModalOpen"
      class="ds-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="账号认证"
      @click.self="auth.closeAuthModal()"
    >
      <div class="ds-modal">
        <div class="flex items-center justify-between gap-3 mb-4">
          <div class="flex items-center gap-2.5">
            <img src="/logo.svg" alt="" width="28" height="28" class="rounded-[6px]" />
            <h2 class="text-[1rem] font-semibold text-[var(--ds-color-text)] leading-tight">
              {{ auth.authModalTab === 'login' ? '登录' : '注册' }}
            </h2>
          </div>
          <button
            type="button"
            class="ds-btn ds-btn--ghost ds-btn--sm !px-1.5"
            aria-label="关闭弹窗"
            @click="auth.closeAuthModal()"
          >
            <IconSvg name="x" :size="18" />
          </button>
        </div>

        <div
          v-if="auth.sessionExpired || auth.sessionExpiredNotice"
          class="mb-4 px-3 py-2.5 rounded-[var(--ds-radius-md)] text-[0.8125rem] leading-relaxed"
          style="background: var(--ds-color-warning-soft); color: var(--ds-color-warning)"
        >
          {{ auth.sessionExpiredNotice || '登录已过期，请重新登录' }}
        </div>

        <div class="grid grid-cols-2 gap-1 p-1 rounded-[var(--ds-radius-md)] mb-4" style="background: var(--ds-color-surface-sink)">
          <button
            type="button"
            class="h-9 rounded-[8px] text-[0.8125rem] font-semibold border-0 cursor-pointer transition-all"
            :style="
              auth.authModalTab === 'login'
                ? { background: 'var(--ds-color-surface)', color: 'var(--ds-color-text)', boxShadow: '0 1px 3px rgba(0,0,0,0.08)' }
                : { background: 'transparent', color: 'var(--ds-color-text-3)' }
            "
            @click="auth.authModalTab = 'login'; errorMsg = ''"
          >
            登录
          </button>
          <button
            type="button"
            class="h-9 rounded-[8px] text-[0.8125rem] font-semibold border-0 cursor-pointer transition-all"
            :style="
              auth.authModalTab === 'register'
                ? { background: 'var(--ds-color-surface)', color: 'var(--ds-color-text)', boxShadow: '0 1px 3px rgba(0,0,0,0.08)' }
                : { background: 'transparent', color: 'var(--ds-color-text-3)' }
            "
            @click="auth.authModalTab = 'register'; errorMsg = ''"
          >
            注册新号
          </button>
        </div>

        <form class="flex flex-col gap-3.5" @submit.prevent="submit">
          <div v-if="auth.authModalTab === 'register'" class="flex flex-col gap-1.5">
            <label class="text-[0.8125rem] font-semibold text-[var(--ds-color-text-2)]" for="auth-nickname">昵称</label>
            <input
              id="auth-nickname"
              ref="nicknameInputEl"
              v-model="nickname"
              type="text"
              maxlength="24"
              autocomplete="nickname"
              class="ds-input"
              placeholder="昵称"
              required
            />
          </div>

          <div class="flex flex-col gap-1.5">
            <label class="text-[0.8125rem] font-semibold text-[var(--ds-color-text-2)]" for="auth-account">学号 / 校园邮箱</label>
            <input
              id="auth-account"
              ref="accountInputEl"
              v-model="account"
              type="text"
              maxlength="64"
              autocomplete="username"
              class="ds-input"
              :placeholder="site.config.studentIdHint || '请输入学号、工号或校园邮箱'"
              required
            />
          </div>

          <div class="flex flex-col gap-1.5">
            <label class="text-[0.8125rem] font-semibold text-[var(--ds-color-text-2)]" for="auth-password">密码</label>
            <div class="relative flex items-center">
              <input
                id="auth-password"
                v-model="password"
                :type="showPassword ? 'text' : 'password'"
                maxlength="128"
                :autocomplete="auth.authModalTab === 'login' ? 'current-password' : 'new-password'"
                class="ds-input !pr-10"
                :placeholder="auth.authModalTab === 'login' ? '请输入登录密码' : '请设置 8–128 位密码'"
                required
              />
              <button
                type="button"
                class="absolute right-1.5 w-7 h-7 rounded-full inline-flex items-center justify-center border-0 bg-transparent text-[var(--ds-color-text-3)] hover:text-[var(--ds-color-text)] cursor-pointer transition-colors"
                :aria-label="showPassword ? '隐藏密码' : '显示密码'"
                @click="showPassword = !showPassword"
              >
                <IconSvg :name="showPassword ? 'eye-off' : 'eye'" :size="16" />
              </button>
            </div>
          </div>

          <div v-if="auth.authModalTab === 'register'" class="flex flex-col gap-1.5">
            <label class="text-[0.8125rem] font-semibold text-[var(--ds-color-text-2)]" for="auth-invite">
              邀请码 <span class="font-normal text-[var(--ds-color-text-3)]">（选填）</span>
            </label>
            <input
              id="auth-invite"
              v-model="inviteCode"
              type="text"
              maxlength="128"
              class="ds-input"
              placeholder="选填"
            />
          </div>

          <label v-if="auth.authModalTab === 'login'" class="inline-flex items-center gap-2 text-[0.8125rem] text-[var(--ds-color-text-3)] cursor-pointer select-none">
            <input v-model="remember" type="checkbox" class="accent-[var(--ds-color-brand)]" />
            保持登录
          </label>

          <p
            v-if="errorMsg"
            class="px-3 py-2 rounded-[var(--ds-radius-sm)] text-[0.8125rem]"
            style="background: var(--ds-color-danger-soft); color: var(--ds-color-danger)"
          >
            {{ errorMsg }}
          </p>

          <button type="submit" class="ds-btn ds-btn--primary ds-btn--lg w-full mt-1" :disabled="auth.loading">
            {{ auth.loading ? '提交中…' : auth.authModalTab === 'login' ? '登录' : '注册' }}
          </button>
        </form>
      </div>
    </div>
  </Teleport>
</template>
