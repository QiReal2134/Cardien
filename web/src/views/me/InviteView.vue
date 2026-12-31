<script setup lang="ts">
import qrcode from 'qrcode-generator';
import { RouterLink } from 'vue-router';
import { InviteCodesPanel } from '@web/installed';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import IconSvg from '@web/components/IconSvg.vue';

defineProps<{ embedded?: boolean }>();
const auth = useAuthStore();
const site = useSiteStore();

function inviteLink(code: string) {
  // The fragment stays in the browser and never enters the site's access logs.
  return `${window.location.origin}/#invite=${encodeURIComponent(code)}`;
}

function qrSource(link: string) {
  const qr = qrcode(0, 'M');
  qr.addData(new URL(link).href);
  qr.make();
  return qr.createDataURL(6);
}
</script>

<template>
  <div :class="embedded ? '' : 'max-w-[760px] mx-auto'">
    <RouterLink v-if="!embedded" to="/me" class="inline-flex items-center gap-1 mb-3 text-sm text-[var(--ds-color-text-2)]">
      <IconSvg name="chevron-left" :size="16" /> 我的
    </RouterLink>
    <p v-if="!site.bootstrapped" role="status">加载中…</p>
    <p v-else-if="!site.isPluginEnabled('invites')" role="status">邀请已关闭</p>
    <div v-else-if="!auth.isLoggedIn" class="ds-card p-6 flex items-center justify-between gap-3">
      <h1 class="text-base font-semibold">邀请同学</h1>
      <button type="button" class="ds-btn ds-btn--primary" @click="auth.openAuthModal('login')">登录</button>
    </div>
    <InviteCodesPanel
      v-else
      :key="`${auth.currentUid}:${site.isPluginEnabled('levels')}`"
      :embedded="embedded"
      :make-link="inviteLink"
      :qr-source="qrSource"
      class="ds-mobile-flat"
    />
  </div>
</template>
