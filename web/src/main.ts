import { createApp } from 'vue';
import { createPinia } from 'pinia';
import '@web/styles/base.css';
import App from '@web/App.vue';
import router from '@web/router';
import { useSiteStore } from '@web/stores/site';
import { installPageMetadata } from '@web/utils/seo';

const app = createApp(App);
const pinia = createPinia();

// Text inputs match :focus-visible even when a tap opened the form.
// Keep their keyboard outline for navigation and use the fill for pointer focus.
document.addEventListener('pointerdown', () => {
  document.documentElement.toggleAttribute('data-pointer-focus', true);
}, true);
document.addEventListener('keydown', (event) => {
  if (event.key === 'Tab' || event.key === 'Enter' || event.ctrlKey || event.metaKey || event.altKey) {
    document.documentElement.removeAttribute('data-pointer-focus');
  }
}, true);

app.use(pinia);
installPageMetadata(router);
// Start /api/bootstrap immediately in parallel with route resolution & view chunk loading
void useSiteStore(pinia).loadBootstrap();
app.use(router);
app.mount('#app');
