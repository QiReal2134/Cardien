<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { USERNAME_PATTERN, type SiteMode } from '@shared/constants';
import { api, ApiError } from '@web/api/client';
import { useSiteStore } from '@web/stores/site';

const router = useRouter();
const site = useSiteStore();

const loading = ref(true);
const statusError = ref('');
const initialized = ref(false);
const setupTokenConfigured = ref(true);
const setupTokenRequired = ref(true);
const allowLocalSetup = ref(false);
const guidance = ref('');

const setupToken = ref('');
const siteName = ref('Cardien');
const siteMode = ref<SiteMode>('forum');
const siteIntro = ref('');
const adminUsername = ref('admin');
const adminPassword = ref('');
const preset = ref<'forum' | 'legacy'>('forum');
const loginWall = ref<'none' | 'soft' | 'hard'>('none');
const loginWallTouched = ref(false);
const submitting = ref(false);
const errorMsg = ref('');

function onPresetChange() {
  if (!loginWallTouched.value) {
    loginWall.value = preset.value === 'legacy' ? 'hard' : 'none';
  }
}

type SetupStatusResponse = Awaited<ReturnType<typeof api.setupStatus>> & {
  setupTokenRequired?: boolean;
};

async function loadSetupStatus() {
  loading.value = true;
  statusError.value = '';
  try {
    const status = (await api.setupStatus()) as SetupStatusResponse;
    initialized.value = status.initialized;
    setupTokenConfigured.value = status.setupTokenConfigured;
    allowLocalSetup.value = Boolean(status.allowLocalSetup);
    setupTokenRequired.value =
      typeof status.setupTokenRequired === 'boolean'
        ? status.setupTokenRequired
        : status.setupTokenConfigured || !allowLocalSetup.value;
    guidance.value = status.guidance || '';
    if (status.initialized) {
      router.replace('/');
    }
  } catch (err) {
    statusError.value = err instanceof ApiError ? err.message : '无法获取初始化状态';
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void loadSetupStatus();
});

async function submit() {
  if (submitting.value) return;
  errorMsg.value = '';
  if (adminPassword.value.length < 8 || adminPassword.value.length > 128) {
    errorMsg.value = '站长密码需为 8–128 位';
    return;
  }
  const normalizedUsername = adminUsername.value.trim().toLowerCase();
  if (!USERNAME_PATTERN.test(normalizedUsername)) {
    errorMsg.value = '站长用户名需为 1–32 位字母、数字、下划线或中文';
    return;
  }
  if (/^1[3-9]\d{9}$/.test(normalizedUsername)) {
    errorMsg.value = '站长用户名不能使用手机号格式';
    return;
  }
  submitting.value = true;
  try {
    const payload: Parameters<typeof api.setupInitialize>[0] & { preset?: 'forum' | 'legacy' } = {
      setupToken: setupTokenRequired.value ? setupToken.value.trim() || undefined : undefined,
      siteName: siteName.value.trim() || 'Cardien',
      siteMode: siteMode.value,
      siteIntro: siteIntro.value.trim() || undefined,
      adminUsername: normalizedUsername,
      adminPassword: adminPassword.value,
      loginWall: loginWall.value,
      preset: preset.value,
    };
    await api.setupInitialize(payload);
    site.notify('站点初始化完成', 'success');
    await site.loadBootstrap();
    router.replace('/');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '初始化失败';
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div class="max-w-[560px] mx-auto my-6">
    <div class="ds-card p-4 sm:p-6 flex flex-col gap-5">
      <div class="flex items-center gap-3">
        <img src="/logo.svg" alt="" width="36" height="36" class="rounded-[10px]" />
        <h1 class="text-[1.25rem] font-semibold">站点初始化</h1>
      </div>

      <Transition name="ds-fade" mode="out-in">
        <div v-if="loading" key="loading" class="py-6 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">
          加载中…
        </div>

        <div v-else-if="statusError" key="status-error" class="py-6 text-center flex flex-col items-center gap-3">
          <p class="text-[0.875rem] text-[var(--ds-color-danger)]">{{ statusError }}</p>
          <button type="button" class="ds-btn ds-btn--soft" @click="loadSetupStatus">重试</button>
        </div>

        <div v-else key="ready" class="flex flex-col gap-4">
          <!-- P0-4 Fail-Fast Production Guidance -->
          <Transition name="ds-expand">
            <div
              v-if="!setupTokenConfigured && !allowLocalSetup"
              class="p-3.5 rounded-[var(--ds-radius-md)] text-[0.8125rem] leading-relaxed"
              style="background: var(--ds-color-danger-soft); color: var(--ds-color-danger)"
            >
              {{ guidance || '缺少环境变量 SETUP_TOKEN' }}
            </div>
          </Transition>

          <form class="flex flex-col gap-5" @submit.prevent="submit">
            <Transition name="ds-expand">
              <div v-if="setupTokenRequired" class="flex flex-col gap-1.5">
                <label for="setup-token">初始化令牌</label>
                <input
                  id="setup-token"
                  v-model="setupToken"
                  type="password"
                  class="ds-input"
                  required
                />
              </div>
            </Transition>

            <fieldset>
              <legend>站点信息</legend>
              <div class="setup-fields">
                <div>
                  <label for="setup-site-name">站点名称</label>
                  <input id="setup-site-name" v-model="siteName" type="text" maxlength="40" class="ds-input" required />
                </div>
                <div>
                  <label for="setup-mode">站点模式</label>
                  <select id="setup-mode" v-model="siteMode" class="ds-select">
                    <option value="forum">社区论坛</option><option value="blog">个人博客</option>
                  </select>
                </div>
                <div class="col-span-full">
                  <label for="setup-intro">站点简介</label>
                  <input id="setup-intro" v-model="siteIntro" type="text" maxlength="160" class="ds-input" />
                </div>
              </div>
            </fieldset>

            <fieldset>
              <legend>站长账号</legend>
              <div class="setup-fields">
                <div>
                  <label for="setup-admin-id">站长用户名</label>
                  <input id="setup-admin-id" v-model="adminUsername" type="text" maxlength="32" class="ds-input" required />
                </div>
                <div>
                  <label for="setup-admin-pwd">站长密码（8–128 位）</label>
                  <input id="setup-admin-pwd" v-model="adminPassword" type="password" minlength="8" maxlength="128" class="ds-input" required />
                </div>
              </div>
            </fieldset>

            <fieldset>
              <legend>访问设置</legend>
              <div class="setup-fields">
                <div>
                  <label for="setup-preset">初始预设</label>
                  <select id="setup-preset" v-model="preset" class="ds-select" @change="onPresetChange">
                    <option value="forum">通用论坛</option>
                    <option value="legacy">兼容旧版</option>
                  </select>
                </div>
                <div>
                  <label for="setup-wall">登录墙</label>
                  <select id="setup-wall" v-model="loginWall" class="ds-select" @change="loginWallTouched = true">
                    <option value="none">开放浏览</option>
                    <option value="soft">软登录墙</option>
                    <option value="hard">硬登录墙</option>
                  </select>
                </div>
              </div>
            </fieldset>

            <Transition name="ds-expand">
              <p
                v-if="errorMsg"
                class="px-3 py-2 rounded-[var(--ds-radius-sm)] text-[0.8125rem]"
                style="background: var(--ds-color-danger-soft); color: var(--ds-color-danger)"
              >
                {{ errorMsg }}
              </p>
            </Transition>

            <button
              type="submit"
              class="ds-btn ds-btn--primary ds-btn--lg w-full mt-1"
              :disabled="submitting || (!setupTokenConfigured && !allowLocalSetup)"
            >
              {{ submitting ? '正在初始化…' : '完成站点初始化' }}
            </button>
          </form>
        </div>
      </Transition>
    </div>
  </div>
</template>

<style scoped>
fieldset { min-width: 0; }
legend {
  width: 100%;
  border-top: 1px solid var(--ds-color-border);
  padding: 16px 0 12px;
  font-size: var(--ds-text-md);
  font-weight: 600;
}
.setup-fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 200px), 1fr));
  gap: 14px 16px;
}
.setup-fields > div {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 6px;
}
label {
  font-size: var(--ds-text-sm);
  font-weight: 500;
  color: var(--ds-color-text-2);
}
</style>
