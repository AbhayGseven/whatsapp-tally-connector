<script setup>
import { computed, reactive, watch } from 'vue';
import { useStatusStore } from '../stores/status.js';

const api = () => window.connector.settings;
const status = useStatusStore();
const companies = computed(() => status.companies);

// Per company: saved status from the main process + what is typed on screen.
const rows = reactive({});

function row(id) {
  rows[id] ??= { info: null, typed: '', show: false, model: '', busy: null, message: null };
  return rows[id];
}

function apply(r, info) {
  r.info = info;
  r.model = info?.model?.name ?? '';
}

async function load(id) {
  const r = row(id);
  try {
    apply(r, await api().get(id));
  } catch (error) {
    r.message = { tone: 'bad', text: error.message };
  }
}

watch(companies, (list) => list.forEach((c) => !rows[c.id]?.info && load(c.id)), { immediate: true });

async function run(company, kind, action, success) {
  const r = row(company.id);
  r.busy = kind;
  r.message = null;
  try {
    const result = await action();
    if (result?.apiKey) {
      const keepModel = kind !== 'model' && kind !== 'default' && modelChanged(company) ? r.model : null;
      apply(r, result);
      if (keepModel !== null) r.model = keepModel; // do not lose a model name that is typed but not saved
      if (kind === 'save' || kind === 'remove') {
        r.typed = '';
        r.show = false;
      }
    }
    r.message = { tone: 'ok', text: typeof success === 'function' ? success(result) : success };
  } catch (error) {
    r.message = { tone: 'bad', text: error.message };
  } finally {
    r.busy = null;
  }
}

const modelOf = (c) => row(c.id).model.trim();
const modelChanged = (c) => !!row(c.id).info && modelOf(c) !== row(c.id).info.model.name;
const defaultModel = (c) => row(c.id).info?.model.defaultName ?? 'gpt-6';

const save = (c) => run(c, 'save', () => api().setApiKey(c.id, row(c.id).typed), 'API key saved (encrypted on this computer).');
const test = (c) => run(c, 'test', () => api().testApiKey(c.id, row(c.id).typed), 'The key works with OpenAI.');
const remove = (c) => {
  if (!window.confirm(`Remove the OpenAI API key of ${c.name}? AI features of this company will stop working.`)) return;
  run(c, 'remove', () => api().clearApiKey(c.id), 'API key removed.');
};
const saveModel = (c) =>
  run(c, 'model', () => api().setModel(c.id, modelOf(c)), (r) =>
    r.model.isDefault ? `AI model set to the default (${r.model.name}).` : `AI model "${r.model.name}" saved.`,
  );
const useDefault = (c) => run(c, 'default', () => api().setModel(c.id, ''), (r) => `AI model set to the default (${r.model.name}).`);
const testModel = (c) =>
  run(c, 'test-model', () => api().testModel(c.id, modelOf(c), row(c.id).typed), (r) => `OpenAI has the model "${r.model}" for this key.`);

const savedOn = (ms) => (ms ? new Date(ms).toLocaleDateString(undefined, { dateStyle: 'medium' }) : '');
const hasKey = (c) => !!row(c.id).typed || !!row(c.id).info?.apiKey.saved;
const initials = (name) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('');
const ready = (c) => !!row(c.id).info?.apiKey.saved;
const readyCount = computed(() => companies.value.filter((c) => ready(c)).length);
const isDefaultTyped = (c) => !modelOf(c) || modelOf(c) === defaultModel(c);
</script>

<template>
  <header class="page-header">
    <div>
      <h1>Settings</h1>
      <p class="muted sub">AI configuration for each company: the model and the OpenAI API key used by AI features.</p>
    </div>
  </header>

  <section v-if="companies.length === 0" class="card empty">
    <p>Connect a Tally company first.</p>
    <router-link to="/companies" class="btn btn--primary">Connect Company</router-link>
  </section>

  <template v-else>
    <div class="overview">
      <div class="ov">
        <span class="ov__label">Companies</span>
        <span class="ov__value">{{ companies.length }}</span>
      </div>
      <div class="ov">
        <span class="ov__label">Ready for AI</span>
        <span class="ov__value" :class="readyCount === companies.length ? 'ok' : 'warn'">{{ readyCount }} / {{ companies.length }}</span>
      </div>
      <div class="ov">
        <span class="ov__label">Default model</span>
        <span class="ov__value mono">{{ defaultModel(companies[0]) }}</span>
      </div>
    </div>

    <section v-for="c in companies" :key="c.id" class="card company">
      <header class="company__head">
        <div class="avatar">{{ initials(c.name) }}</div>
        <div class="company__title">
          <h2>{{ c.name }}</h2>
          <span class="muted small">
            Uses <span class="mono">{{ row(c.id).info?.model.name ?? '…' }}</span>
            <template v-if="row(c.id).info?.model.isDefault"> (default)</template>
          </span>
        </div>
        <span v-if="!row(c.id).info" class="pill">Loading…</span>
        <span v-else-if="ready(c)" class="pill pill--ok"><i class="dot" />Ready</span>
        <span v-else-if="row(c.id).info.apiKey.unreadable" class="pill pill--warn"><i class="dot" />Key unreadable</span>
        <span v-else class="pill pill--warn"><i class="dot" />API key needed</span>
      </header>

      <p v-if="row(c.id).message" class="alert msg" :class="`alert--${row(c.id).message.tone}`">
        {{ row(c.id).message.text }}
        <button type="button" class="msg__close" aria-label="Close" @click="row(c.id).message = null">×</button>
      </p>

      <!-- AI model -->
      <div class="setting">
        <div class="setting__info">
          <label :for="`model-${c.id}`" class="setting__label">
            AI model
            <span v-if="modelChanged(c)" class="unsaved">● Unsaved</span>
          </label>
          <p class="setting__help">
            The OpenAI model this company's AI features use. Leave empty for the default
            (<span class="mono">{{ defaultModel(c) }}</span>).
          </p>
        </div>
        <div class="setting__control">
          <div class="input-wrap">
            <input
              :id="`model-${c.id}`"
              v-model="row(c.id).model"
              type="text"
              class="mono"
              :placeholder="defaultModel(c)"
              autocomplete="off"
              spellcheck="false"
              @keyup.enter="modelChanged(c) && saveModel(c)"
            />
            <span v-if="isDefaultTyped(c)" class="tag">Default</span>
          </div>
          <div class="actions">
            <button
              type="button"
              class="btn btn--sm"
              :disabled="!!row(c.id).busy || !hasKey(c)"
              :title="hasKey(c) ? 'Check with OpenAI that the key can use this model (no cost)' : 'Save an API key first'"
              @click="testModel(c)"
            >
              {{ row(c.id).busy === 'test-model' ? 'Testing…' : 'Test' }}
            </button>
            <button type="button" class="btn btn--sm btn--primary" :disabled="!!row(c.id).busy || !modelChanged(c)" @click="saveModel(c)">
              {{ row(c.id).busy === 'model' ? 'Saving…' : 'Save' }}
            </button>
            <button
              v-if="row(c.id).info && !row(c.id).info.model.isDefault"
              type="button"
              class="btn btn--sm btn--link"
              :disabled="!!row(c.id).busy"
              @click="useDefault(c)"
            >
              Reset to default
            </button>
          </div>
        </div>
      </div>

      <!-- API key -->
      <div class="setting">
        <div class="setting__info">
          <label :for="`key-${c.id}`" class="setting__label">OpenAI API key</label>
          <p class="setting__help">
            From platform.openai.com → API keys. Encrypted by Windows, used only for {{ c.name }}, never shown again.
          </p>
        </div>
        <div class="setting__control">
          <div v-if="row(c.id).info?.apiKey.saved && !row(c.id).typed" class="saved-key">
            <span class="saved-key__icon">🔒</span>
            <span class="mono">{{ row(c.id).info.apiKey.hint }}</span>
            <span class="muted small">saved {{ savedOn(row(c.id).info.apiKey.savedAt) }}</span>
          </div>
          <div class="input-wrap">
            <input
              :id="`key-${c.id}`"
              v-model="row(c.id).typed"
              :type="row(c.id).show ? 'text' : 'password'"
              class="mono"
              :placeholder="row(c.id).info?.apiKey.saved ? 'Paste a new key to replace the saved one' : 'sk-...'"
              autocomplete="off"
              spellcheck="false"
              @keyup.enter="row(c.id).typed && save(c)"
            />
            <button v-if="row(c.id).typed" type="button" class="inline-btn" @click="row(c.id).show = !row(c.id).show">
              {{ row(c.id).show ? 'Hide' : 'Show' }}
            </button>
          </div>
          <div class="actions">
            <button type="button" class="btn btn--sm" :disabled="!!row(c.id).busy || !hasKey(c)" @click="test(c)">
              {{ row(c.id).busy === 'test' ? 'Testing…' : 'Test' }}
            </button>
            <button type="button" class="btn btn--sm btn--primary" :disabled="!!row(c.id).busy || !row(c.id).typed" @click="save(c)">
              {{ row(c.id).busy === 'save' ? 'Saving…' : 'Save' }}
            </button>
            <button
              v-if="row(c.id).info?.apiKey.saved"
              type="button"
              class="btn btn--sm btn--link btn--danger"
              :disabled="!!row(c.id).busy"
              @click="remove(c)"
            >
              Remove key
            </button>
          </div>
        </div>
      </div>
    </section>
  </template>
</template>

<style scoped>
.sub {
  margin: 2px 0 0;
  font-size: 13px;
}
.small {
  font-size: 12px;
}
.mono {
  font-family: var(--font-mono);
}
.empty {
  text-align: center;
  padding: 32px;
}
.empty .btn {
  display: inline-block;
  margin-top: 10px;
  text-decoration: none;
}

/* overview */
.overview {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
  margin-bottom: 18px;
}
.ov {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 12px 16px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ov__label {
  font-size: 11.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--muted);
}
.ov__value {
  font-size: 20px;
  font-weight: 700;
}
.ov__value.mono {
  font-size: 17px;
}
.ov__value.ok {
  color: var(--ok);
}
.ov__value.warn {
  color: var(--warn);
}

/* company card */
.company {
  padding: 0;
  overflow: hidden;
}
.company__head {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 20px;
  border-bottom: 1px solid var(--line);
}
.avatar {
  width: 36px;
  height: 36px;
  border-radius: 9px;
  display: grid;
  place-items: center;
  font-size: 13px;
  font-weight: 700;
  color: var(--accent);
  background: var(--ok-bg);
  flex: none;
}
.company__title {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.company__title h2 {
  margin: 0;
  font-size: 15px;
}
.pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  padding: 4px 10px;
  border-radius: 999px;
  background: var(--idle-bg);
  color: var(--muted);
  white-space: nowrap;
}
.pill--ok {
  background: var(--ok-bg);
  color: var(--ok);
}
.pill--warn {
  background: var(--warn-bg);
  color: var(--warn);
}
.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
}
.msg {
  margin: 12px 20px 0;
  display: flex;
  align-items: flex-start;
  gap: 10px;
}
.msg__close {
  margin-left: auto;
  border: 0;
  background: none;
  color: inherit;
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
  opacity: 0.7;
}

/* setting rows */
.setting {
  display: grid;
  grid-template-columns: minmax(200px, 34%) 1fr;
  gap: 24px;
  padding: 16px 20px;
}
.setting + .setting {
  border-top: 1px solid var(--line);
}
.setting__label {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13.5px;
  font-weight: 600;
}
.setting__help {
  margin: 4px 0 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--muted);
}
.setting__control {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.unsaved {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--warn);
}
.input-wrap {
  position: relative;
  display: flex;
}
.input-wrap input {
  flex: 1;
  min-width: 0;
  padding-right: 76px;
}
.tag {
  position: absolute;
  right: 8px;
  top: 50%;
  transform: translateY(-50%);
  font-size: 11px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--surface);
  border: 1px solid var(--line);
  color: var(--muted);
  pointer-events: none;
}
.inline-btn {
  position: absolute;
  right: 6px;
  top: 50%;
  transform: translateY(-50%);
  border: 0;
  background: transparent;
  color: var(--accent);
  font: inherit;
  font-size: 12.5px;
  font-weight: 600;
  padding: 4px 8px;
  cursor: pointer;
}
.saved-key {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  padding: 8px 11px;
  border-radius: 8px;
  background: var(--ok-bg);
  color: var(--ok);
}
.saved-key .muted {
  margin-left: auto;
}
.saved-key__icon {
  font-size: 12px;
}
.actions {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
.btn--sm {
  padding: 6px 14px;
  font-size: 13px;
}
/* disabled buttons: neutral grey instead of a washed-out colour */
.btn:disabled,
.btn--primary:disabled {
  opacity: 1;
  background: var(--idle-bg);
  border-color: var(--line);
  color: var(--muted);
}
.btn--link {
  border-color: transparent;
  background: transparent;
  color: var(--muted);
  padding-left: 6px;
  padding-right: 6px;
}
.btn--link:not(:disabled):hover {
  color: var(--fg);
  text-decoration: underline;
}
.btn--danger {
  color: var(--bad);
}
.btn--danger:not(:disabled):hover {
  color: var(--bad);
}
.btn--link:disabled {
  background: transparent;
  border-color: transparent;
}

@media (max-width: 760px) {
  .setting {
    grid-template-columns: 1fr;
    gap: 10px;
  }
  .overview {
    grid-template-columns: 1fr;
  }
}
</style>
