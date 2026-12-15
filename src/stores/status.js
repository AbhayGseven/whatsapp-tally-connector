import { acceptHMRUpdate, defineStore } from 'pinia';
import { computed, ref } from 'vue';

export const useStatusStore = defineStore('status', () => {
  const snapshot = ref(null);
  const appInfo = ref(null);
  const loadError = ref(null);
  let ready = null;

  // Safe to call many times (App.vue and the router guard both wait for it).
  function init() {
    ready ??= (async () => {
      window.connector.status.onChange((next) => {
        snapshot.value = next;
      });
      try {
        const [info, current] = await Promise.all([
          window.connector.app.getInfo(),
          window.connector.status.get(),
        ]);
        appInfo.value = info;
        snapshot.value = current;
      } catch (error) {
        loadError.value = error.message;
      }
    })();
    return ready;
  }

  async function clearErrors() {
    snapshot.value = await window.connector.status.clearErrors();
  }

  const whatsapp = computed(() => snapshot.value?.whatsapp ?? { status: 'disconnected', accounts: [] });
  const tally = computed(() => snapshot.value?.tally ?? { status: 'not_configured', companies: [] });
  const companies = computed(() => tally.value.companies ?? []);
  const connectedNumbers = computed(() =>
    whatsapp.value.accounts.filter((a) => a.status === 'connected' && a.phoneNumber).map((a) => a.phoneNumber),
  );

  const license = computed(() => snapshot.value?.license ?? { state: 'checking', usable: false });

  return { snapshot, appInfo, loadError, whatsapp, tally, companies, connectedNumbers, license, init, clearErrors };
});

// Dev only: an edited store replaces the running one instead of keeping old code.
if (import.meta.hot) import.meta.hot.accept(acceptHMRUpdate(useStatusStore, import.meta.hot));
