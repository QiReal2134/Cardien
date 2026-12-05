import { createApp } from 'vue';
import { createPinia } from 'pinia';
import '@web/styles/base.css';
import App from '@web/App.vue';
import router from '@web/router';

const app = createApp(App);
app.use(createPinia());
app.use(router);
app.mount('#app');
