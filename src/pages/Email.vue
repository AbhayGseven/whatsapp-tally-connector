<script setup>
import { confirmBox } from '../utils/confirmBox.js';
// Email: the one sender account of the app (sending by the features comes later).
// The password is typed here, saved encrypted, and never shown or read back.
import { computed, onMounted, reactive, ref } from 'vue';

const api = () => window.connector.email;

const data = ref(null);
const loadError = ref(null);
const busy = ref(null); // 'save' | 'password' | 'test' | 'send' | 'clear'
const msg = ref(null); // { tone, text }
const form = reactive({ provider: 'gmail', fromName: '', fromEmail: '', replyTo: '', host: '', port: 587, security: 'starttls' });
const password = ref('');
const showPassword = ref(false);
const changingPassword = ref(false);
const testTo = ref('');

const providers = computed(() => data.value?.providers ?? []);
const preset = computed(() => providers.value.find((p) => p.id === form.provider) ?? null);
const isOther = computed(() => form.provider === 'other');
const saved = computed(() => data.value?.settings ?? null);
const unsaved = computed(() => {
  const s = saved.value;
  if (!s) return false;
  return ['provider', 'fromName', 'fromEmail', 'replyTo'].some((k) => (form[k] ?? '') !== (s[k] ?? '')) ||
    (isOther.value && (form.host !== s.host || Number(form.port) !== s.port || form.security !== s.security));
});
const passwordBox = computed(() => !data.value?.passwordSaved || data.value?.passwordUnreadable || changingPassword.value);
const status = computed(() => {
  const d = data.value;
  if (!d) return { tone: 'idle', text: 'Loading…' };
  if (d.passwordUnreadable) return { tone: 'bad', text: 'Password must be entered again' };
  if (!d.ready) return { tone: 'warn', text: 'Not set up' };
  const t = d.settings.lastTest;
  if (t?.ok) return { tone: 'ok', text: 'Ready' };
  if (t && !t.ok) return { tone: 'bad', text: 'Last test failed' };
  return { tone: 'warn', text: 'Saved, not tested' };
});

function fill(d) {
  data.value = d;
  const s = d.settings;
  Object.assign(form, { provider: s.provider, fromName: s.fromName, fromEmail: s.fromEmail, replyTo: s.replyTo, host: s.host, port: s.port, security: s.security });
}

async function load() {
  try {
    fill(await api().get());
    loadError.value = null;
  } catch (error) {
    loadError.value = error.message;
  }
}
onMounted(load);

async function act(kind, action, success) {
  busy.value = kind;
  msg.value = null;
  try {
    const result = await action();
    msg.value = { tone: 'ok', text: typeof success === 'function' ? success(result) : success };
    return result;
  } catch (error) {
    msg.value = { tone: 'bad', text: error.message };
    return null;
  } finally {
    busy.value = null;
    await load();
  }
}

function chooseProvider() {
  const p = preset.value;
  if (p && p.id !== 'other') Object.assign(form, { host: p.host, port: p.port, security: p.security });
}

const saveSettings = () =>
  act('save', async () => {
    const patch = { provider: form.provider, fromName: form.fromName, fromEmail: form.fromEmail, replyTo: form.replyTo };
    if (isOther.value) Object.assign(patch, { host: form.host, port: Number(form.port), security: form.security });
    return fill(await api().save(patch));
  }, 'Saved.');

const savePassword = () =>
  act('password', async () => {
    await api().setPassword(password.value);
    password.value = '';
    showPassword.value = false;
    changingPassword.value = false;
  }, 'Password saved (encrypted on this computer). Press "Test connection".');

// Uses a typed (not yet saved) password when there is one, else the saved password.
const testConnection = () => act('test', () => api().test(password.value), 'Logged in to the mail server. The account works.');
const sendTest = () => act('send', () => api().sendTest(testTo.value, password.value), (r) => r.message);

async function removeAccount() {
  if (!await confirmBox('Remove the e-mail account (sender and password) from this computer?')) return;
  act('clear', () => api().clear(), 'E-mail account removed.');
}

const when = (ms) => (ms ? new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');
</script>

<template>
  <header class="page-header">
    <h1>Email</h1>
    <span class="pill" :class="`pill--${status.tone}`">{{ status.text }}</span>
  </header>

  <p v-if="loadError" class="alert alert--bad">{{ loadError }}</p>
  <p v-if="msg" class="alert" :class="`alert--${msg.tone}`">
    {{ msg.text }}
    <button type="button" class="close" aria-label="Close" @click="msg = null">×</button>
  </p>

  <template v-if="data">
    <!-- sender -->
    <section class="card">
      <h2>Sender account <span v-if="unsaved" class="unsaved">● Unsaved</span></h2>
      <p class="muted small">
        One e-mail account sends for the whole app. The features will use it to send e-mails (coming next).
      </p>
      <div class="form">
        <label class="field">
          <span>Provider</span>
          <select v-model="form.provider" @change="chooseProvider">
            <option v-for="p in providers" :key="p.id" :value="p.id">{{ p.label }}</option>
          </select>
        </label>
        <div class="row">
          <label class="field grow">
            <span>Sender name</span>
            <input v-model="form.fromName" type="text" maxlength="100" placeholder="e.g. Gseven Accounts" />
          </label>
          <label class="field grow">
            <span>Sender e-mail</span>
            <input v-model="form.fromEmail" type="email" maxlength="254" placeholder="accounts@your-company.com" autocomplete="off" spellcheck="false" />
          </label>
        </div>
        <label class="field">
          <span>Reply-to (optional): where replies go, if not to the sender</span>
          <input v-model="form.replyTo" type="email" maxlength="254" placeholder="sales@your-company.com" autocomplete="off" spellcheck="false" />
        </label>
        <div class="row">
          <label class="field grow">
            <span>SMTP server</span>
            <input v-model="form.host" type="text" :disabled="!isOther" placeholder="smtp.your-company.com" spellcheck="false" />
          </label>
          <label class="field small-field">
            <span>Port</span>
            <input v-model="form.port" type="number" min="1" max="65535" :disabled="!isOther" />
          </label>
          <label class="field small-field">
            <span>Security</span>
            <select v-model="form.security" :disabled="!isOther">
              <option value="ssl">SSL/TLS (465)</option>
              <option value="starttls">STARTTLS (587)</option>
            </select>
          </label>
        </div>
        <p v-if="!isOther" class="muted small">Server, port and security are set by the provider. Choose "Other" to enter your own.</p>
        <div class="row">
          <button type="button" class="btn btn--primary" :disabled="!!busy || !unsaved" @click="saveSettings">
            {{ busy === 'save' ? 'Saving…' : 'Save' }}
          </button>
        </div>
      </div>
    </section>

    <!-- password -->
    <section class="card">
      <h2>Password</h2>
      <p class="muted small">
        <template v-if="preset?.appPassword">
          Use an <b>app password</b>, not your normal password.
          <template v-if="form.provider === 'gmail'">
            Gmail: Google account → Security → turn on 2-Step Verification → <b>App passwords</b> → create one (16 letters).
          </template>
        </template>
        Saved encrypted on this computer and never shown again.
      </p>
      <div v-if="!passwordBox" class="saved">
        <span>🔒 Password saved</span>
        <button type="button" class="btn btn--sm" :disabled="!!busy" @click="changingPassword = true">Change</button>
      </div>
      <div v-else class="row">
        <p v-if="data.passwordUnreadable" class="alert alert--warn wide">The saved password cannot be read on this computer. Enter it again.</p>
        <input
          v-model="password"
          :type="showPassword ? 'text' : 'password'"
          class="mono"
          placeholder="abcd efgh ijkl mnop"
          autocomplete="new-password"
          spellcheck="false"
          @keyup.enter="password && savePassword()"
        />
        <button type="button" class="btn btn--sm" @click="showPassword = !showPassword">{{ showPassword ? 'Hide' : 'Show' }}</button>
        <button type="button" class="btn btn--primary" :disabled="!!busy || !password || !saved?.fromEmail" :title="saved?.fromEmail ? '' : 'Save the sender e-mail first'" @click="savePassword">
          {{ busy === 'password' ? 'Saving…' : 'Save password' }}
        </button>
        <button v-if="changingPassword" type="button" class="btn btn--sm btn--link" @click="(changingPassword = false), (password = '')">Cancel</button>
      </div>
    </section>

    <!-- test -->
    <section class="card">
      <h2>Test</h2>
      <p v-if="saved?.lastTest" class="small" :class="saved.lastTest.ok ? 'ok' : 'bad'">
        Last test ({{ when(saved.lastTest.at) }}): {{ saved.lastTest.message }}
      </p>
      <div class="row">
        <button
          type="button"
          class="btn"
          :disabled="!!busy || !saved?.fromEmail || (!data.passwordSaved && !password) || unsaved"
          :title="unsaved ? 'Save the changes first' : 'Logs in to the mail server, sends nothing'"
          @click="testConnection"
        >
          {{ busy === 'test' ? 'Testing…' : 'Test connection' }}
        </button>
      </div>
      <div class="row send">
        <input v-model="testTo" type="email" placeholder="send a test e-mail to…" autocomplete="off" spellcheck="false" />
        <button
          type="button"
          class="btn"
          :disabled="!!busy || !testTo || !saved?.fromEmail || (!data.passwordSaved && !password) || unsaved"
          @click="sendTest"
        >
          {{ busy === 'send' ? 'Sending…' : 'Send test e-mail' }}
        </button>
      </div>
    </section>

    <section v-if="data.passwordSaved || saved?.fromEmail" class="card danger">
      <div class="row between">
        <span class="muted small">Remove the sender and password from this computer.</span>
        <button type="button" class="btn btn--sm bad-btn" :disabled="!!busy" @click="removeAccount">
          {{ busy === 'clear' ? 'Removing…' : 'Remove account' }}
        </button>
      </div>
    </section>
  </template>
</template>

<style scoped>
h2 { margin: 0 0 6px; font-size: 16px; }
.form { display: flex; flex-direction: column; gap: 12px; max-width: 760px; margin-top: 10px; }
.row { display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-end; }
.row.between { justify-content: space-between; align-items: center; }
.row.send { margin-top: 12px; }
.field { display: flex; flex-direction: column; gap: 6px; font-size: 13px; color: var(--muted); }
.field.grow { flex: 1 1 260px; }
.small-field { width: 170px; }
.small { font-size: 13px; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
input[type='text'], input[type='email'], input[type='password'], input[type='number'], select {
  font: inherit; padding: 7px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--fg);
}
input[type='email'], input[type='password'], input[type='text'] { min-width: 260px; }
input:disabled, select:disabled { opacity: 0.7; }
.btn--sm { padding: 5px 11px; font-size: 13px; }
.btn--link { border: 0; background: none; color: var(--accent); }
.saved { display: flex; gap: 12px; align-items: center; margin-top: 8px; }
.unsaved { font-size: 12px; color: #8a5a00; font-weight: 600; margin-left: 6px; }
.ok { color: var(--ok); }
.bad { color: #a1251b; }
.bad-btn { color: #a1251b; }
.wide { flex-basis: 100%; }
.close { float: right; border: 0; background: none; font-size: 16px; cursor: pointer; color: inherit; }
.pill { display: inline-block; padding: 2px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; background: #eef1f0; color: #44514c; }
.pill--ok { background: #dff3e6; color: #176b3a; }
.pill--warn { background: #fdf1d7; color: #8a5a00; }
.pill--bad { background: #fbe2e0; color: #a1251b; }
</style>
