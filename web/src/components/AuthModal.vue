<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { useModalA11y } from '@web/composables/useModalA11y';
import { api, ApiError } from '@web/api/client';
import IconSvg from './IconSvg.vue';

type LegalDocKey = 'privacy' | 'guidelines';

const LegalDocModal = defineAsyncComponent(() => import('./LegalDocModal.vue'));

const auth = useAuthStore();
const router = useRouter();
const site = useSiteStore();

const account = ref('');
const password = ref('');
const nickname = ref('');
const inviteCode = ref('');
const inviteExpanded = ref(false);
const inviteInput = ref<HTMLInputElement>();
const inviteStatus = ref<'idle' | 'checking' | 'valid' | 'invalid' | 'unknown'>('idle');
const phone = ref('');
const smsCode = ref('');
const smsSending = ref(false);
const smsCooldown = ref(0);
const email = ref('');
const emailCode = ref('');
const emailSending = ref(false);
const emailCooldown = ref(0);
const resetChannel = ref<'phone' | 'email'>('phone');
const oauthProviders = ref<Array<{ id: string; label: string }>>([]);
const remember = ref(false);
const showPassword = ref(false);
const agreed = ref(false);
const legalOpen = ref(false);
const legalDoc = ref<LegalDocKey>('privacy');
const errorMsg = ref('');
const invitesEnabled = computed(() => site.isPluginEnabled('invites'));
const inviteRequired = computed(() => invitesEnabled.value && site.config.requireInviteCode === true);
const showInviteField = computed(() => inviteRequired.value || inviteExpanded.value || !!inviteCode.value);
async function expandInvite() {
  inviteExpanded.value = true;
  await nextTick();
  inviteInput.value?.focus();
}
watch(
  () => auth.authModalOpen && auth.authModalTab === 'register' && invitesEnabled.value
    ? inviteCode.value.trim().toUpperCase() : '',
  (code, _, cleanup) => {
    inviteStatus.value = 'idle';
    if (!code) return;
    let current = true;
    const timer = setTimeout(async () => {
      inviteStatus.value = 'checking';
      try {
        const { valid } = await api.checkInvite(code);
        if (current) inviteStatus.value = valid ? 'valid' : 'invalid';
      } catch {
        // A transient error or an older plugin must not prevent registration.
        if (current) inviteStatus.value = 'unknown';
      }
    }, 350);
    cleanup(() => {
      current = false;
      clearTimeout(timer);
    });
  },
);
watch(invitesEnabled, enabled => {
  if (!enabled) {
    inviteExpanded.value = false;
    inviteCode.value = '';
    auth.pendingInviteCode = '';
    if (errorMsg.value === '请输入有效邀请码') errorMsg.value = '';
  }
});
const registrationMode = computed(() =>
  site.config.registrationMode === 'account'
    ? 'account'
    : site.config.registrationMode === 'email'
      ? 'email'
      : 'sms'
);
const isSmsRegistration = computed(() => registrationMode.value === 'sms');
const isEmailRegistration = computed(() => registrationMode.value === 'email');
const loginAccountLabel = computed(() =>
  isSmsRegistration.value ? '手机号或用户名' : isEmailRegistration.value ? '邮箱或用户名' : '用户名或手机号'
);
const showPhoneFields = computed(
  () =>
    (auth.authModalTab === 'reset' && resetChannel.value === 'phone') ||
    (auth.authModalTab === 'register' && isSmsRegistration.value)
);
const showEmailFields = computed(
  () =>
    (auth.authModalTab === 'reset' && resetChannel.value === 'email') ||
    (auth.authModalTab === 'register' && isEmailRegistration.value)
);
const dialogRef = ref<HTMLElement | null>(null);
const accountInputEl = ref<HTMLInputElement | null>(null);
const phoneInputEl = ref<HTMLInputElement | null>(null);
const nicknameInputEl = ref<HTMLInputElement | null>(null);
let smsTimer: ReturnType<typeof setInterval> | null = null;
let emailTimer: ReturnType<typeof setInterval> | null = null;

useModalA11y(computed(() => auth.authModalOpen), dialogRef, {
  onClose: () => auth.closeAuthModal(),
});

function onAuthTabKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
  const key = event.key;
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return;
  event.preventDefault();
  if (key === 'Home') auth.authModalTab = 'login';
  else if (key === 'End') auth.authModalTab = 'register';
  else auth.authModalTab = auth.authModalTab === 'login' ? 'register' : 'login';
}

watch(
  () => [auth.authModalOpen, auth.authModalTab, auth.pendingInviteCode] as const,
  ([open, tab, pendingInvite]) => {
    if (!open) {
      remember.value = false;
      errorMsg.value = '';
      clearSensitiveFields(!auth.sessionExpired);
      return;
    }
    if (open) {
      errorMsg.value = '';
      showPassword.value = false;
      legalOpen.value = false;
      if (auth.user?.username && !account.value) {
        account.value = auth.user.username;
      }
      if (tab === 'register' && pendingInvite) {
        inviteCode.value = invitesEnabled.value ? pendingInvite : '';
        inviteExpanded.value = invitesEnabled.value;
        auth.pendingInviteCode = '';
        return;
      }
      if (tab === 'reset') {
        resetChannel.value = isEmailRegistration.value ? 'email' : 'phone';
      }
      if (typeof api.listOAuthProviders === 'function') {
        void api.listOAuthProviders().then((res) => {
          oauthProviders.value = res.providers || [];
        }).catch(() => {
          oauthProviders.value = [];
        });
      }
      nextTick(() => {
        // Keep arrows inside the tab list. Tab then enters the selected form.
        const tabs = dialogRef.value?.querySelector('[role="tablist"]');
        if (tabs?.contains(document.activeElement)) {
          tabs.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
        } else if (tab === 'register') nicknameInputEl.value?.focus();
        else if (tab === 'reset') phoneInputEl.value?.focus();
        else accountInputEl.value?.focus();
      });
    }
  },
  { immediate: true }
);

function clearSensitiveFields(clearAccount: boolean) {
  nickname.value = '';
  phone.value = '';
  smsCode.value = '';
  email.value = '';
  emailCode.value = '';
  inviteCode.value = '';
  inviteExpanded.value = false;
  password.value = '';
  showPassword.value = false;
  agreed.value = false;
  legalOpen.value = false;
  if (clearAccount) {
    account.value = '';
  }
}

watch(
  () => auth.user,
  (nextUser, prevUser) => {
    if (!nextUser && prevUser && !auth.sessionExpired) {
      clearSensitiveFields(true);
    }
  }
);

watch(phone, () => {
  smsCode.value = '';
  smsCooldown.value = 0;
  if (smsTimer) {
    clearInterval(smsTimer);
    smsTimer = null;
  }
});

onBeforeUnmount(() => {
  if (smsTimer) clearInterval(smsTimer);
  if (emailTimer) clearInterval(emailTimer);
});

function startEmailCooldown(seconds: number) {
  emailCooldown.value = Math.max(0, seconds);
  if (emailTimer) clearInterval(emailTimer);
  const deadline = Date.now() + emailCooldown.value * 1000;
  emailTimer = setInterval(() => {
    emailCooldown.value = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    if (emailCooldown.value === 0 && emailTimer) {
      clearInterval(emailTimer);
      emailTimer = null;
    }
  }, 250);
}

async function sendEmailCode() {
  errorMsg.value = '';
  const clean = email.value.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
    errorMsg.value = '请输入有效邮箱';
    return;
  }
  if (emailSending.value || emailCooldown.value > 0) return;
  emailSending.value = true;
  try {
    const res = await api.sendEmailCode(clean, auth.authModalTab === 'reset' ? 'reset' : 'register');
    startEmailCooldown(res.resendAfter);
    if (res.devCode) emailCode.value = res.devCode;
    site.notify('验证码已发送', 'success');
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.status === 429 && typeof err.retryAfterSec === 'number' && err.retryAfterSec > 0) {
        startEmailCooldown(err.retryAfterSec);
      }
      errorMsg.value = err.message;
    } else {
      errorMsg.value = '验证码发送失败，请稍后重试';
    }
  } finally {
    emailSending.value = false;
  }
}

function startOAuthLogin(providerId: string) {
  if (typeof window === 'undefined') return;
  const next = encodeURIComponent(auth.pendingAdminPath || `${window.location.pathname}${window.location.search}`);
  window.location.assign(`/api/auth/oauth/${encodeURIComponent(providerId)}/start?redirect=${next}`);
}

function startSmsCooldown(seconds: number) {
  smsCooldown.value = Math.max(0, seconds);
  if (smsTimer) clearInterval(smsTimer);
  const deadline = Date.now() + smsCooldown.value * 1000;
  smsTimer = setInterval(() => {
    smsCooldown.value = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    if (smsCooldown.value === 0 && smsTimer) {
      clearInterval(smsTimer);
      smsTimer = null;
    }
  }, 250);
}

async function sendSmsCode() {
  errorMsg.value = '';
  const normalizedPhone = phone.value.trim();
  if (!/^1[3-9]\d{9}$/.test(normalizedPhone)) {
    errorMsg.value = '请输入有效的 11 位手机号';
    return;
  }
  if (smsSending.value || smsCooldown.value > 0) return;

  smsSending.value = true;
  try {
    const result = await auth.sendPhoneCode(
      normalizedPhone,
      auth.authModalTab === 'reset' ? 'reset' : 'register'
    );
    startSmsCooldown(result.resendAfter);
    if (result.devCode) smsCode.value = result.devCode;
    site.notify('验证码已发送', 'success');
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.status === 429 && typeof err.retryAfterSec === 'number' && err.retryAfterSec > 0) {
        startSmsCooldown(err.retryAfterSec);
      }
      errorMsg.value = err.message;
    } else {
      errorMsg.value = '验证码发送失败，请稍后重试';
    }
  } finally {
    smsSending.value = false;
  }
}

function openLegal(doc: LegalDocKey) {
  legalDoc.value = doc;
  legalOpen.value = true;
}

async function submit() {
  if (auth.loading) return;
  errorMsg.value = '';
  try {
    if (auth.authModalTab === 'login') {
      if (!account.value.trim() || !password.value) {
        errorMsg.value = `请输入${loginAccountLabel.value}与密码`;
        return;
      }
      await auth.login(account.value, password.value, remember.value);
      site.notify('欢迎回来！', 'success');
    } else if (auth.authModalTab === 'reset') {
      if (password.value.length < 8 || password.value.length > 128) {
        errorMsg.value = '请输入 8–128 位新密码';
        return;
      }
      if (resetChannel.value === 'email') {
        const cleanEmail = email.value.trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
          errorMsg.value = '请输入有效邮箱';
          return;
        }
        if (!/^\d{6}$/.test(emailCode.value.trim())) {
          errorMsg.value = '请输入 6 位邮箱验证码';
          return;
        }
        await api.resetPasswordByEmail({
          email: cleanEmail,
          code: emailCode.value.trim(),
          newPassword: password.value,
        });
      } else {
        if (!/^1[3-9]\d{9}$/.test(phone.value.trim())) {
          errorMsg.value = '请输入有效的 11 位手机号';
          return;
        }
        if (!/^\d{6}$/.test(smsCode.value.trim())) {
          errorMsg.value = '请输入 6 位短信验证码';
          return;
        }
        await auth.resetPassword({
          phone: phone.value.trim(),
          code: smsCode.value.trim(),
          newPassword: password.value,
        });
      }
      site.notify('密码已重置，请登录', 'success');
      smsCode.value = '';
      emailCode.value = '';
      password.value = '';
      showPassword.value = false;
      auth.authModalTab = 'login';
      return;
    } else {
      if (!nickname.value.trim() || password.value.length < 8 || password.value.length > 128) {
        errorMsg.value = '请填写昵称与 8–128 位密码';
        return;
      }
      if ((inviteRequired.value && !inviteCode.value.trim()) || inviteStatus.value === 'invalid') {
        errorMsg.value = '请输入有效邀请码';
        inviteInput.value?.focus();
        return;
      }
      if (isSmsRegistration.value) {
        if (!/^1[3-9]\d{9}$/.test(phone.value.trim())) {
          errorMsg.value = '请输入有效的 11 位手机号';
          return;
        }
        if (!/^\d{6}$/.test(smsCode.value.trim())) {
          errorMsg.value = '请输入 6 位短信验证码';
          return;
        }
      } else if (isEmailRegistration.value) {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value.trim().toLowerCase())) {
          errorMsg.value = '请输入有效邮箱';
          return;
        }
        if (!/^\d{6}$/.test(emailCode.value.trim())) {
          errorMsg.value = '请输入 6 位邮箱验证码';
          return;
        }
      }
      if (!agreed.value) {
        errorMsg.value = '请先阅读并同意隐私政策与社区规则';
        return;
      }
      const created = await auth.register({
        name: nickname.value,
        ...(isSmsRegistration.value
          ? { phone: phone.value.trim(), smsCode: smsCode.value.trim() }
          : isEmailRegistration.value
            ? { email: email.value.trim().toLowerCase(), emailCode: emailCode.value.trim() }
            : {}),
        password: password.value,
        ...(invitesEnabled.value && inviteCode.value.trim() ? { inviteCode: inviteCode.value.trim() } : {}),
      });
      site.notify(
        !isSmsRegistration.value && created.username
          ? `注册成功，用户名：${created.username}`
          : '注册成功',
        'success'
      );
    }
    clearSensitiveFields(!auth.sessionExpired);
    const target = auth.pendingAdminPath;
    auth.pendingAdminPath = '';
    await site.loadBootstrap();
    // Enter through the normal guard again so this account's capabilities are enforced.
    if (target && auth.isLoggedIn && router.resolve(target).meta.adminCap) {
      await router.replace(target);
    }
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
    <Transition name="ds-modal" appear>
      <div
        v-if="auth.authModalOpen"
        class="ds-modal-backdrop"
        role="dialog"
        aria-modal="true"
        aria-label="用户认证"
        @click.self="auth.closeAuthModal()"
      >
      <div ref="dialogRef" tabindex="-1" class="ds-modal outline-none">
        <div class="flex items-center justify-between gap-3 mb-4">
          <div class="flex items-center gap-2.5">
            <img src="/logo.svg" alt="" width="28" height="28" class="rounded-[6px]" />
            <h2 class="text-[1rem] font-semibold text-[var(--ds-color-text)] leading-tight">
              {{ auth.authModalTab === 'reset' ? '重置密码' : site.config.siteName }}
            </h2>
          </div>
          <button
            type="button"
            class="ds-btn ds-btn--ghost !rounded-full !w-11 !h-11 md:!w-9 md:!h-9 !p-0"
            aria-label="关闭弹窗"
            @click="auth.closeAuthModal()"
          >
            <IconSvg name="x" :size="18" />
          </button>
        </div>

        <Transition name="ds-expand">
          <div
            v-if="auth.sessionExpired || auth.sessionExpiredNotice"
            role="status"
            class="mb-4 px-3 py-2.5 rounded-[var(--ds-radius-md)] text-[0.8125rem] leading-relaxed"
            style="background: var(--ds-color-warning-soft); color: var(--ds-color-warning)"
          >
            {{ auth.sessionExpiredNotice || '登录已过期，请重新登录' }}
          </div>
        </Transition>

        <div
          v-if="auth.authModalTab !== 'reset'"
          role="tablist"
          aria-label="登录或注册"
          class="relative grid grid-cols-2 gap-1 p-1 rounded-[var(--ds-radius-md)] mb-4"
          style="background: var(--ds-color-surface-sink)"
          @keydown="onAuthTabKeydown"
        >
          <div
            aria-hidden="true"
            class="auth-tab-indicator"
            :style="{
              transform: auth.authModalTab === 'register' ? 'translate3d(calc(100% + 4px), 0, 0)' : 'translate3d(0, 0, 0)',
            }"
          />
          <button
            type="button"
            role="tab"
            :aria-selected="auth.authModalTab === 'login'"
            :tabindex="auth.authModalTab === 'login' ? 0 : -1"
            class="relative z-10 h-11 md:h-10 rounded-[6px] text-[0.9375rem] font-medium border-0 bg-transparent cursor-pointer transition-colors"
            :style="{
              color: auth.authModalTab === 'login' ? 'var(--ds-color-text)' : 'var(--ds-color-text-3)',
            }"
            @click="auth.authModalTab = 'login'; errorMsg = ''"
          >
            登录
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="auth.authModalTab === 'register'"
            :tabindex="auth.authModalTab === 'register' ? 0 : -1"
            class="relative z-10 h-11 md:h-10 rounded-[6px] text-[0.9375rem] font-medium border-0 bg-transparent cursor-pointer transition-colors"
            :style="{
              color: auth.authModalTab === 'register' ? 'var(--ds-color-text)' : 'var(--ds-color-text-3)',
            }"
            @click="auth.authModalTab = 'register'; errorMsg = ''"
          >
            注册
          </button>
        </div>

        <form class="flex flex-col gap-3.5" @submit.prevent="submit">
          <div v-if="auth.authModalTab === 'reset'" class="grid grid-cols-2 gap-1 p-1 rounded-[var(--ds-radius-md)]" style="background: var(--ds-color-surface-sink)">
            <button
              type="button"
              class="h-9 rounded-[6px] text-sm font-medium border-0 cursor-pointer"
              :style="{ background: resetChannel === 'phone' ? 'var(--ds-color-surface)' : 'transparent', color: resetChannel === 'phone' ? 'var(--ds-color-text)' : 'var(--ds-color-text-3)' }"
              @click="resetChannel = 'phone'; errorMsg = ''"
            >
              手机验证
            </button>
            <button
              type="button"
              class="h-9 rounded-[6px] text-sm font-medium border-0 cursor-pointer"
              :style="{ background: resetChannel === 'email' ? 'var(--ds-color-surface)' : 'transparent', color: resetChannel === 'email' ? 'var(--ds-color-text)' : 'var(--ds-color-text-3)' }"
              @click="resetChannel = 'email'; errorMsg = ''"
            >
              邮箱验证
            </button>
          </div>

          <Transition name="ds-expand">
            <div v-if="auth.authModalTab === 'register'" class="flex flex-col gap-1.5">
              <label class="text-sm font-medium text-[var(--ds-color-text-2)]" for="auth-nickname">昵称</label>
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
          </Transition>

          <Transition name="ds-expand">
            <div v-if="auth.authModalTab === 'login'" class="flex flex-col gap-1.5">
              <label class="text-sm font-medium text-[var(--ds-color-text-2)]" for="auth-account">
                {{ loginAccountLabel }}
              </label>
              <input
                id="auth-account"
                ref="accountInputEl"
                v-model="account"
                type="text"
                maxlength="255"
                autocomplete="username"
                class="ds-input"
                :placeholder="loginAccountLabel"
                required
              />
            </div>
          </Transition>

          <Transition name="ds-expand">
            <div v-if="showPhoneFields" class="flex flex-col gap-1.5">
              <label class="text-sm font-medium text-[var(--ds-color-text-2)]" for="auth-phone">手机号</label>
              <input
                id="auth-phone" ref="phoneInputEl"
                v-model="phone"
                type="tel"
                inputmode="numeric"
                maxlength="11"
                autocomplete="tel"
                class="ds-input"
                placeholder="手机号"
                required
              />
            </div>
          </Transition>

          <Transition name="ds-expand">
            <div v-if="showPhoneFields" class="flex flex-col gap-1.5">
              <label class="text-sm font-medium text-[var(--ds-color-text-2)]" for="auth-sms-code">短信验证码</label>
              <div class="flex items-center gap-2">
                <input
                  id="auth-sms-code"
                  v-model="smsCode"
                  type="text"
                  inputmode="numeric"
                  maxlength="6"
                  autocomplete="one-time-code"
                  class="ds-input min-w-0 flex-1"
                  placeholder="6 位验证码"
                  required
                />
                <button
                  type="button"
                  class="ds-btn ds-btn--sm shrink-0"
                  :disabled="smsSending || smsCooldown > 0"
                  @click="sendSmsCode"
                >
                  {{ smsCooldown > 0 ? `${smsCooldown}s 后重发` : smsSending ? '发送中…' : '获取验证码' }}
                </button>
              </div>
            </div>
          </Transition>

          <Transition name="ds-expand">
            <div v-if="showEmailFields" class="flex flex-col gap-1.5">
              <label class="text-sm font-medium text-[var(--ds-color-text-2)]" for="auth-email">邮箱</label>
              <input
                id="auth-email"
                v-model="email"
                type="email"
                maxlength="255"
                autocomplete="email"
                class="ds-input"
                placeholder="邮箱地址"
                required
              />
            </div>
          </Transition>

          <Transition name="ds-expand">
            <div v-if="showEmailFields" class="flex flex-col gap-1.5">
              <label class="text-sm font-medium text-[var(--ds-color-text-2)]" for="auth-email-code">邮箱验证码</label>
              <div class="flex items-center gap-2">
                <input
                  id="auth-email-code"
                  v-model="emailCode"
                  type="text"
                  inputmode="numeric"
                  maxlength="6"
                  autocomplete="one-time-code"
                  class="ds-input min-w-0 flex-1"
                  placeholder="6 位验证码"
                  required
                />
                <button
                  type="button"
                  class="ds-btn ds-btn--sm shrink-0"
                  :disabled="emailSending || emailCooldown > 0"
                  @click="sendEmailCode"
                >
                  {{ emailCooldown > 0 ? `${emailCooldown}s 后重发` : emailSending ? '发送中…' : '获取验证码' }}
                </button>
              </div>
            </div>
          </Transition>

          <div class="flex flex-col gap-1.5">
            <label class="text-sm font-medium text-[var(--ds-color-text-2)]" for="auth-password">
              {{ auth.authModalTab === 'reset' ? '新密码' : '密码' }}
            </label>
            <div class="relative flex items-center">
              <input
                id="auth-password"
                v-model="password"
                :type="showPassword ? 'text' : 'password'"
                :maxlength="128"
                :autocomplete="auth.authModalTab === 'login' ? 'current-password' : 'new-password'"
                class="ds-input !pr-10"
                :placeholder="auth.authModalTab === 'login' ? '登录密码' : '8–128 位密码'"
                required
              />
              <button
                type="button"
                class="absolute right-1.5 w-8 h-8 rounded-full inline-flex items-center justify-center border-0 bg-transparent text-[var(--ds-color-text-3)] hover:text-[var(--ds-color-text)] cursor-pointer transition-colors"
                :aria-label="showPassword ? '隐藏密码' : '显示密码'"
                @click="showPassword = !showPassword"
              >
                <Transition name="ds-icon-swap" mode="out-in">
                  <IconSvg :key="showPassword ? 'eye-off' : 'eye'" :name="showPassword ? 'eye-off' : 'eye'" :size="16" />
                </Transition>
              </button>
            </div>
          </div>

          <div v-if="auth.authModalTab === 'register' && invitesEnabled" class="flex flex-col gap-1.5">
            <button
              v-if="!showInviteField" type="button" class="legal-link self-start text-sm min-h-8"
              @click="expandInvite"
            >填写邀请码</button>
            <template v-else>
              <label class="text-sm font-medium text-[var(--ds-color-text-2)]" for="auth-invite">
                邀请码 <span v-if="inviteRequired" class="font-normal text-[var(--ds-color-danger)]">*</span>
                <span v-else class="font-normal text-[var(--ds-color-text-3)]">选填</span>
              </label>
              <input
                id="auth-invite"
                ref="inviteInput"
                v-model="inviteCode"
                type="text"
                maxlength="128"
                class="ds-input"
                placeholder="邀请码"
                autocomplete="off"
                autocapitalize="characters"
                :spellcheck="false"
                :aria-invalid="inviteStatus === 'invalid'"
                aria-describedby="invite-status"
                :required="inviteRequired"
                @input="errorMsg = ''"
              />
              <span id="invite-status" role="status" class="text-sm empty:hidden"
                :class="inviteStatus === 'invalid' ? 'text-[var(--ds-color-danger)]' : 'text-[var(--ds-color-text-2)]'">
                <template v-if="inviteStatus === 'valid'">邀请码可用</template>
                <template v-else-if="inviteStatus === 'invalid'">邀请码已失效或名额已满</template>
                <template v-else-if="inviteStatus === 'checking'">正在验证邀请码…</template>
                <template v-else-if="inviteStatus === 'unknown'">暂时无法验证，注册时再试</template>
              </span>
            </template>
          </div>

          <Transition name="ds-fade">
            <div v-if="auth.authModalTab === 'login'" class="flex items-center justify-between gap-2">
              <label class="inline-flex items-center gap-2 text-[0.8125rem] text-[var(--ds-color-text-3)] cursor-pointer select-none">
                <input v-model="remember" type="checkbox" class="accent-[var(--ds-color-brand)]" />
                保持登录
              </label>
              <button
                type="button"
                class="legal-link text-[0.8125rem]"
                @click="auth.authModalTab = 'reset'; errorMsg = ''; password = ''; smsCode = ''; emailCode = ''"
              >
                忘记密码
              </button>
            </div>
          </Transition>

          <Transition name="ds-expand">
            <div v-if="auth.authModalTab === 'register'" class="flex items-start gap-2 text-[0.8125rem] text-[var(--ds-color-text-3)]">
              <input
                id="auth-agree"
                aria-labelledby="auth-agree-label"
                v-model="agreed"
                type="checkbox"
                class="mt-0.5 size-4 shrink-0 accent-[var(--ds-color-brand)] cursor-pointer"
              />
              <div id="auth-agree-label" class="leading-relaxed">
                <label for="auth-agree" class="cursor-pointer select-none">我已阅读并同意</label>
                <button type="button" class="legal-link" aria-haspopup="dialog" @click="openLegal('privacy')">《隐私政策》</button>
                与
                <button type="button" class="legal-link" aria-haspopup="dialog" @click="openLegal('guidelines')">《社区规则》</button>
              </div>
            </div>
          </Transition>

          <Transition name="ds-fade">
            <p v-if="auth.authModalTab === 'login'" class="text-[0.75rem] leading-relaxed text-[var(--ds-color-text-3)]">
              登录即表示你已阅读
              <button type="button" class="legal-link" aria-haspopup="dialog" @click="openLegal('privacy')">《隐私政策》</button>
              与
              <button type="button" class="legal-link" aria-haspopup="dialog" @click="openLegal('guidelines')">《社区规则》</button>
            </p>
          </Transition>

          <Transition name="ds-expand">
            <p
              v-if="errorMsg"
              role="alert"
              class="px-3 py-2 rounded-[var(--ds-radius-sm)] text-[0.8125rem]"
              style="background: var(--ds-color-danger-soft); color: var(--ds-color-danger)"
            >
              {{ errorMsg }}
            </p>
          </Transition>

          <button type="submit" class="ds-btn ds-btn--primary ds-btn--lg w-full mt-1" :disabled="auth.loading">
            {{ auth.loading ? '提交中…' : auth.authModalTab === 'login' ? '登录' : auth.authModalTab === 'reset' ? '重置密码' : '注册' }}
          </button>

          <button
            v-if="auth.authModalTab === 'reset'"
            type="button"
            class="ds-btn ds-btn--ghost ds-btn--sm w-full"
            @click="auth.authModalTab = 'login'; errorMsg = ''; password = ''"
          >
            返回登录
          </button>

          <div v-if="auth.authModalTab !== 'reset' && oauthProviders.length" class="pt-3 border-t border-[var(--ds-color-border)] flex flex-col gap-2">
            <div class="flex flex-wrap gap-2">
              <button
                v-for="p in oauthProviders"
                :key="p.id"
                type="button"
                class="ds-btn ds-btn--sm flex-1"
                @click="startOAuthLogin(p.id)"
              >
                {{ p.label }}
              </button>
            </div>
          </div>
        </form>
      </div>
      </div>
    </Transition>
  </Teleport>

  <LegalDocModal v-if="legalOpen" :open="legalOpen" :doc="legalDoc" @close="legalOpen = false" />
</template>

<style scoped>
.legal-link {
  white-space: nowrap;
  padding: 0;
  border: 0;
  background: transparent;
  font: inherit;
  color: var(--ds-color-brand-text);
  cursor: pointer;
}

.legal-link:hover {
  text-decoration: underline;
}

.auth-tab-indicator {
  position: absolute;
  top: 4px;
  bottom: 4px;
  left: 4px;
  width: calc(50% - 6px);
  border-radius: 8px;
  background: var(--ds-color-surface);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
  pointer-events: none;
  transition: transform 240ms var(--ds-ease);
  will-change: transform;
}
</style>
