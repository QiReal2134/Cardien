import { createApp } from 'vue';
import { createPinia } from 'pinia';
import '@web/styles/base.css';
import App from '@web/App.vue';
import router from '@web/router';
import { useSiteStore } from '@web/stores/site';
import { installPageMetadata } from '@web/utils/seo';

const app = createApp(App);
const pinia = createPinia();
app.use(pinia);
installPageMetadata(router);
// Start /api/bootstrap immediately in parallel with route resolution & view chunk loading
void useSiteStore(pinia).loadBootstrap();
app.use(router);
app.mount('#app');
