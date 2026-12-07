// Local-only vault of user-added API keys (Gemini, Anthropic, OpenAI).
// A key is verified before it is saved: it must authenticate, list models,
// and at least one listed model must answer a tiny test prompt.
// Keys never leave this machine and are encrypted with the OS keystore
// (Electron safeStorage) when it is available.
const fs = require('fs');
const path = require('path');

const PROVIDERS = ['gemini', 'anthropic', 'openai'];
const MAX_TESTS = 12;
const TEST_PROMPT = 'Reply with the single word: ok';

function maskKey(k) {
  return k.length <= 10 ? '••••' : `${k.slice(0, 6)}…${k.slice(-4)}`;
}

// ── per-provider: list candidate models, and test one ──
const adapters = {
  async gemini(fetchFn, key) {
    const res = await fetchFn(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&key=${encodeURIComponent(key)}`);
    if (!res.ok) throw new Error(authMessage(res.status, 'Gemini'));
    const json = await res.json();
    const ids = (json.models || [])
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => m.name.replace(/^models\//, ''))
      .filter(id => /^(gemini|gemma)/.test(id) && !/embed|tts|image|live|audio|robotics|aqa|vision/.test(id));
    return {
      ids,
      test: async (id) => {
        const r = await fetchFn(`https://generativelanguage.googleapis.com/v1beta/models/${id}:generateContent?key=${encodeURIComponent(key)}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: TEST_PROMPT }] }], generationConfig: { maxOutputTokens: 32 } }),
        });
        return r.ok ? null : await errorText(r);
      },
    };
  },
  async anthropic(fetchFn, key) {
    const headers = { 'x-api-key': key, 'anthropic-version': '2023-06-01' };
    const res = await fetchFn('https://api.anthropic.com/v1/models?limit=1000', { headers });
    if (!res.ok) throw new Error(authMessage(res.status, 'Anthropic'));
    const json = await res.json();
    return {
      ids: (json.data || []).map(m => m.id),
      test: async (id) => {
        const r = await fetchFn('https://api.anthropic.com/v1/messages', {
          method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: id, max_tokens: 16, messages: [{ role: 'user', content: TEST_PROMPT }] }),
        });
        return r.ok ? null : await errorText(r);
      },
    };
  },
  async openai(fetchFn, key) {
    const headers = { Authorization: `Bearer ${key}` };
    const res = await fetchFn('https://api.openai.com/v1/models', { headers });
    if (!res.ok) throw new Error(authMessage(res.status, 'OpenAI'));
    const json = await res.json();
    const ids = (json.data || []).map(m => m.id)
      .filter(id => /^(gpt-|o\d|chatgpt-)/.test(id)
        && !/audio|realtime|image|tts|transcribe|embedding|moderation|instruct|search|codex|dall|whisper|\d{4}-\d{2}-\d{2}$/.test(id))
      .sort();
    return {
      ids,
      test: async (id) => {
        const r = await fetchFn('https://api.openai.com/v1/chat/completions', {
          method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: id, max_completion_tokens: 64, messages: [{ role: 'user', content: TEST_PROMPT }] }),
        });
        return r.ok ? null : await errorText(r);
      },
    };
  },
};

function authMessage(status, name) {
  if (status === 401 || status === 403 || status === 400) return `${name} rejected this key (HTTP ${status}). Check that it is copied in full and is active.`;
  if (status === 429) return `${name} rate-limited the request (HTTP 429). Try again shortly.`;
  return `${name} request failed (HTTP ${status}).`;
}

async function errorText(res) {
  try {
    const j = await res.json();
    return (j.error && (j.error.message || j.error)) ? String(j.error.message || j.error).slice(0, 160) : `HTTP ${res.status}`;
  } catch (_) { return `HTTP ${res.status}`; }
}

// Verify a key. Returns { success, models, failed, error }.
async function verifyKey({ provider, key, fetchFn, onProgress = () => {} }) {
  if (!PROVIDERS.includes(provider)) return { success: false, error: 'Unknown provider.' };
  if (!key) return { success: false, error: 'Paste a key first.' };
  let adapter;
  try {
    onProgress('Checking key and listing models…');
    adapter = await adapters[provider](fetchFn, key);
  } catch (e) {
    return { success: false, error: e.message };
  }
  if (!adapter.ids.length) return { success: false, error: 'Key is valid but no chat models are available to it.' };

  const candidates = adapter.ids.slice(0, MAX_TESTS);
  onProgress(`Found ${adapter.ids.length} models. Testing ${candidates.length}…`);
  const working = [];
  const failed = [];
  let next = 0, done = 0;
  async function worker() {
    while (next < candidates.length) {
      const id = candidates[next++];
      let err;
      try { err = await adapter.test(id); } catch (e) { err = e.message; }
      (err ? failed : working).push(err ? { id, error: err } : id);
      onProgress(`Tested ${++done}/${candidates.length}…`);
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  working.sort();
  if (!working.length) {
    return { success: false, error: `No model passed the test. ${failed[0] ? failed[0].error : ''}`.trim(), failed };
  }
  return { success: true, models: working, failed, totalFound: adapter.ids.length };
}

// ── storage ──
function createStore(filePath, safeStorage) {
  const canEncrypt = () => { try { return !!safeStorage && safeStorage.isEncryptionAvailable(); } catch (_) { return false; } };
  const enc = (s) => canEncrypt() ? { e: 1, v: safeStorage.encryptString(s).toString('base64') } : { e: 0, v: s };
  const dec = (o) => o.e ? safeStorage.decryptString(Buffer.from(o.v, 'base64')) : o.v;

  function readAll() {
    try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (_) { return []; }
  }
  function writeAll(rows) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(rows, null, 2), 'utf8');
  }
  const publicRow = (r) => ({ id: r.id, provider: r.provider, label: r.label, masked: r.masked, models: r.models, verifiedAt: r.verifiedAt });

  return {
    list: () => readAll().map(publicRow),
    add({ provider, label, key, models }) {
      const rows = readAll();
      const rest = rows.filter(r => !(r.provider === provider && dec(r.key) === key)); // re-adding replaces
      const row = {
        id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`,
        provider, label: label || `${provider} key`, masked: maskKey(key),
        key: enc(key), models, verifiedAt: Date.now(),
      };
      rest.push(row);
      writeAll(rest);
      return publicRow(row);
    },
    remove(id) { writeAll(readAll().filter(r => r.id !== id)); },
  };
}

module.exports = { PROVIDERS, verifyKey, createStore, maskKey };
