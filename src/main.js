import { createApp } from 'vue';
import { createPinia } from 'pinia';
import App from './App.vue';
import router from './router.js';
import './styles.css';

if (!window.connector) {
  // Happens only if the page is opened outside Electron (e.g. in a browser).
  document.body.textContent = 'This interface must be opened from the WhatsApp Tally Connector application.';
} else {
  createApp(App).use(createPinia()).use(router).mount('#app');
}
