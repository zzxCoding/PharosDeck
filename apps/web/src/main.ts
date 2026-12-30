import { createApp } from 'vue';
import App from './App.vue';
import { initI18n } from './i18n';
import { router } from './router';
import './styles/harness.css';

createApp(App).use(router).mount('#app');
initI18n();
