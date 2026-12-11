import { acceptHMRUpdate, defineStore } from 'pinia';
import { ref, watch } from 'vue';

// The company chosen in the Company dropdown, shared by the feature pages
// (Voucher Approval, Outstanding Reminders). It stays the same when the user
// switches pages, and is remembered on this computer for the next start.
const KEY = 'wtc.selectedCompanyId';

function readSaved() {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null; // storage blocked: just start with the first company
  }
}

export const useSelectionStore = defineStore('selection', () => {
  const companyId = ref(readSaved());
  watch(companyId, (id) => {
    try {
      if (id) localStorage.setItem(KEY, id);
      else localStorage.removeItem(KEY);
    } catch {
      // not remembered across restarts; still shared while the app runs
    }
  });
  return { companyId };
});

// Dev only: an edited store replaces the running one instead of keeping old code.
if (import.meta.hot) import.meta.hot.accept(acceptHMRUpdate(useSelectionStore, import.meta.hot));
