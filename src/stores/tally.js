import { acceptHMRUpdate, defineStore } from 'pinia';
import { ref } from 'vue';

export const useTallyStore = defineStore('tally', () => {
  const config = ref(null); // { host, port } once saved
  const openCompanies = ref([]); // open in Tally right now, each with connectedId
  const loadedOpen = ref(false);
  const syncedAt = ref(null); // ISO time of the last successful sync with Tally
  const savedFile = ref(null); // path of tally-open-companies.json
  const fromSaved = ref(false); // true while the list shown is the saved one, not live
  const busy = ref(null); // 'test' | 'save' | 'list' | 'add:<key>' | 'remove:<id>' | null

  async function run(kind, action) {
    busy.value = kind;
    try {
      return await action();
    } finally {
      busy.value = null;
    }
  }

  async function loadConfig() {
    config.value = await window.connector.tally.getConfig();
  }

  const testConnection = (form) => run('test', () => window.connector.tally.testConnection(form));

  const saveConfig = (form) =>
    run('save', async () => {
      const result = await window.connector.tally.saveConfig(form);
      await loadConfig();
      return result;
    });

  // The list saved in JSON at the last sync: shown at once, even if Tally is closed.
  async function loadSaved() {
    const saved = await window.connector.tally.getSavedOpenCompanies();
    savedFile.value = saved.file;
    if (!saved.syncedAt) return;
    openCompanies.value = saved.companies;
    syncedAt.value = saved.syncedAt;
    fromSaved.value = true;
    loadedOpen.value = true;
  }

  // Asks Tally live; the main process then saves the result to the JSON file.
  const refreshOpen = () =>
    run('list', async () => {
      try {
        openCompanies.value = await window.connector.tally.listOpenCompanies();
        syncedAt.value = new Date().toISOString();
        fromSaved.value = false;
      } finally {
        loadedOpen.value = true;
      }
    });

  const companyKey = (company) => company.guid || `name:${company.name}`;

  const addCompany = (company) =>
    run(`add:${companyKey(company)}`, async () => {
      // Plain values only: a Vue reactive object (Proxy) cannot cross the Electron
      // bridge and fails with "An object could not be cloned".
      await window.connector.tally.addCompany({ guid: company.guid ?? null, name: company.name });
      openCompanies.value = await window.connector.tally.listOpenCompanies();
      syncedAt.value = new Date().toISOString();
      fromSaved.value = false;
    });

  // A removed company goes back to the "Open in Tally" list so it can be added
  // again: the list is read again from Tally (or the saved list if Tally does
  // not answer), and the removed company is put back if it is not in it.
  // Plain values only (a Vue reactive object cannot cross the Electron bridge:
  // "An object could not be cloned").
  const removeCompany = ({ id, name, guid, companyNumber, booksFrom }) =>
    run(`remove:${id}`, async () => {
      const company = { id: String(id) };
      const removed = {
        name: String(name ?? ''),
        guid: guid ? String(guid) : null,
        companyNumber: companyNumber ?? null,
        booksFrom: booksFrom ?? null,
      };
      await window.connector.tally.removeCompany(company.id);
      let list;
      try {
        list = await window.connector.tally.listOpenCompanies();
        syncedAt.value = new Date().toISOString();
        fromSaved.value = false;
      } catch {
        try {
          list = (await window.connector.tally.getSavedOpenCompanies()).companies;
        } catch {
          list = openCompanies.value;
        }
      }
      list = list.map((c) => (c.connectedId === company.id ? { ...c, connectedId: null } : c));
      const same = (c) => (removed.guid && c.guid ? c.guid === removed.guid : c.name.toLowerCase() === removed.name.toLowerCase());
      if (!list.some(same)) list = [...list, { ...removed, connectedId: null }];
      openCompanies.value = list;
      loadedOpen.value = true;
    });

  return {
    config,
    openCompanies,
    loadedOpen,
    syncedAt,
    savedFile,
    fromSaved,
    busy,
    loadConfig,
    loadSaved,
    testConnection,
    saveConfig,
    refreshOpen,
    addCompany,
    removeCompany,
    companyKey,
  };
});

// Dev only: an edited store replaces the running one instead of keeping old code.
if (import.meta.hot) import.meta.hot.accept(acceptHMRUpdate(useTallyStore, import.meta.hot));
