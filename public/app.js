// ------------------------------------------------------------------ state
const state = {
  settings: { model: null, models: [], ai: { providers: [], defaultProviderId: null, defaultModel: null } },
  vacancies: [],
  counts: {},
  docs: [],
  filter: { q: '', status: 'new', source: '', starred: false, sort: 'value', minfit: '', hideFlagged: false },
  docFilter: '',
  modalDoc: null,
  modalDocs: [],
  modalIndex: 0,
};

const $ = (sel) => document.querySelector(sel);
const api = async (path, opts = {}) => {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  if (res.status === 401 && path.startsWith('/api/')) {
    // Session gone (or never established) — Zeal Account owns sign-in.
    window.location.assign('/auth/login');
    throw new Error('Sign-in required');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
};

// ------------------------------------------------------------------ utils
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined && v !== false) node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return node;
}

function toast(msg, type = 'info') {
  const t = el('div', { class: `toast ${type}` }, msg);
  $('#toasts').append(t);
  setTimeout(() => t.remove(), 5000);
}

function busy(show, text = 'Working…') {
  $('#busyText').textContent = text;
  $('#busy').hidden = !show;
}

function relativeTime(ms) {
  if (!ms) return 'unknown date';
  const diff = Date.now() - ms;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(ms).toLocaleDateString();
}

function setBusyBtn(btn, on) {
  btn.classList.toggle('busy', on);
  btn.disabled = on;
}

// tiny markdown renderer (escaped, then pattern-matched — safe for local docs)
function renderMarkdown(src) {
  const esc = (s) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const inline = (s) =>
    esc(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|\W)\*([^*]+)\*/g, '$1<em>$2</em>')
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');

  const lines = String(src || '').split('\n');
  let html = '';
  let list = null;
  const closeList = () => {
    if (list) {
      html += `</${list}>`;
      list = null;
    }
  };

  for (const raw of lines) {
    const line = raw.trimEnd();
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    const li = line.match(/^\s*[-*+]\s+(.*)$/);
    const oli = line.match(/^\s*\d+[.)]\s+(.*)$/);

    if (h) {
      closeList();
      const lvl = Math.min(h[1].length + 1, 4);
      html += `<h${lvl}>${inline(h[2])}</h${lvl}>`;
    } else if (/^\s*(---|\*\*\*|___)\s*$/.test(line)) {
      closeList();
      html += '<hr/>';
    } else if (/^\s*>\s?/.test(line)) {
      closeList();
      html += `<blockquote>${inline(line.replace(/^\s*>\s?/, ''))}</blockquote>`;
    } else if (li) {
      if (list !== 'ul') {
        closeList();
        html += '<ul>';
        list = 'ul';
      }
      html += `<li>${inline(li[1])}</li>`;
    } else if (oli) {
      if (list !== 'ol') {
        closeList();
        html += '<ol>';
        list = 'ol';
      }
      html += `<li>${inline(oli[1])}</li>`;
    } else if (!line.trim()) {
      closeList();
    } else {
      closeList();
      html += `<p>${inline(line)}</p>`;
    }
  }
  closeList();
  return html;
}

// ------------------------------------------------------------- account
/**
 * Show who is signed in (Zeal Account persona) and the sign-out control.
 * `/auth/me` reads the BFF session server-side; the display name comes from the
 * ID-token claims mirrored at login. Failures are non-fatal — the first /api
 * call will hand an anonymous visitor to Account anyway.
 */
async function loadAuth() {
  try {
    const me = await api('/auth/me');
    const name = (me.name || '').trim();
    const label = name || 'Signed in';
    $('#userName').textContent = label;
    const initials = (name.match(/[A-Za-z0-9]+/g) || [])
      .slice(0, 2)
      .map((w) => w[0])
      .join('')
      .toUpperCase();
    $('#userAvatar').textContent = initials || '◈';
    $('#accountBtn').title = name ? `Signed in as ${name}` : 'Signed in';
    $('#logoutBtn').hidden = false;
  } catch {
    /* 401 → boot()’s first API call sends the browser to /auth/login. */
  }
}

// ------------------------------------------------------------- settings
async function loadSettings() {
  const s = await api('/api/settings');
  state.settings = s;
  state.settings.ai = {
    providers: s.providers || [],
    defaultProviderId: s.defaultProviderId ?? null,
    defaultModel: s.defaultModel ?? s.model ?? null,
  };
  $('#locationInput').value = s.location || '';
  $('#onsiteInput').value = s.onsiteCities || '';
  $('#fetchFitInput').value = s.fetchMinFit ?? 40;
  renderAiProviders();
  renderModelPill();
  if (s.staleModel) {
    toast(`Saved model "${s.staleModel}" is no longer offered by that provider — switched to ${s.model}. Pick another via the model pill or Settings.`, 'error');
  }
}

function applyAiPayload(res) {
  if (!res || !Array.isArray(res.providers)) return;
  state.settings.ai = {
    providers: res.providers,
    defaultProviderId: res.defaultProviderId ?? null,
    defaultModel: res.defaultModel ?? res.model ?? null,
  };
  state.settings.model = res.model ?? state.settings.model;
  state.settings.models = res.models ?? state.settings.models;
  state.settings.staleModel = res.staleModel ?? null;
  renderAiProviders();
  renderModelPill();
}

function renderModelPill() {
  const ai = state.settings.ai || {};
  const def = (ai.providers || []).find((p) => p.isDefault);
  const model = state.settings.model || def?.model;
  $('#modelPillLabel').textContent = def && model
    ? `${def.label} · ${model}`
    : (model || 'no provider');
}

function providerHost(p) {
  if (!p.baseUrl) return 'opencode auth';
  try { return new URL(p.baseUrl).host; } catch { return p.baseUrl; }
}

function renderAiProviders() {
  const list = $('#aiProviderList');
  if (!list) return;
  const providers = state.settings.ai?.providers || [];
  list.innerHTML = '';
  $('#aiProviderEmpty').hidden = providers.length > 0;
  for (const p of providers) {
    list.append(el(
      'div',
      { class: `ai-provider-row${p.isDefault ? ' default' : ''}` },
      el('div', { class: 'ai-provider-main' },
        el('div', { class: 'ai-provider-title' },
          el('strong', { text: p.label }),
          p.isDefault ? el('span', { class: 'ai-badge', text: 'Default' }) : null
        ),
        el('div', { class: 'ai-provider-meta', text: `${p.kind === 'api-key' ? 'API key' : 'OpenCode account'} · ${p.provider} · ${providerHost(p)} · ${p.keyHint || '—'}` }),
        el('div', { class: 'ai-provider-model', text: p.model || '—' })
      ),
      el('div', { class: 'ai-provider-actions' },
        !p.isDefault ? el('button', { type: 'button', class: 'btn small', onclick: () => makeDefault(p) }, 'Make default') : null,
        el('button', { type: 'button', class: 'btn small ghost', onclick: () => openProviderForm(p) }, 'Edit'),
        el('button', { type: 'button', class: 'btn small ghost', onclick: () => removeProvider(p) }, 'Delete')
      )
    ));
  }
  const missing = $('#aiProviderEmpty');
  if (missing) missing.hidden = providers.length > 0;
  // First-run onboarding: show until a provider exists or the user dismisses.
  const onboarding = $('#aiOnboarding');
  if (onboarding) {
    const dismissed = localStorage.getItem('jobhunt-ai-onboarding-dismissed') === '1';
    onboarding.hidden = providers.length > 0 || dismissed;
  }
}

// ---------------------------------------------------- provider form/actions
let aiEditingId = null;
let aiVerifiedModels = [];

function fillModelSelect(models, selected) {
  const sel = $('#aiModelSelect');
  sel.innerHTML = '';
  for (const m of models || []) {
    sel.append(el('option', { value: m, text: m, selected: m === selected }));
  }
  sel.disabled = !(models || []).length;
  if (!(models || []).length) sel.append(el('option', { value: '', text: 'Verify first…' }));
}

function toggleProviderKind() {
  const kind = $('#aiKind').value;
  $('#aiApiFields').hidden = kind !== 'api-key';
  $('#aiAuthFields').hidden = kind !== 'opencode-auth';
}

function openProviderForm(p = null) {
  aiEditingId = p?.id ?? null;
  aiVerifiedModels = p?.models || (p?.model ? [p.model] : []);
  $('#aiFormTitle').textContent = p ? 'Edit provider' : 'Add provider';
  $('#aiLabel').value = p?.label || '';
  $('#aiKind').value = p?.kind || 'api-key';
  $('#aiProtocol').value = p?.provider === 'anthropic' ? 'anthropic' : 'openai';
  $('#aiBaseUrl').value = p?.baseUrl || '';
  $('#aiApiKey').value = '';
  $('#aiApiKey').placeholder = p?.hasKey ? `saved ${p.keyHint || ''} — leave blank to keep` : 'API key';
  $('#aiAuthBundle').value = '';
  $('#aiAuthBundle').placeholder = p?.hasAuth
    ? `saved (${p.keyHint || 'credentials'}) — leave blank to keep`
    : '[{"integrationID":"opencode-go",...}]';
  fillModelSelect(aiVerifiedModels, p?.model);
  $('#aiFormStatus').textContent = aiVerifiedModels.length ? `${aiVerifiedModels.length} models available` : '';
  $('#aiFormError').hidden = true;
  $('#aiSaveBtn').disabled = !aiVerifiedModels.length;
  toggleProviderKind();
  $('#aiProviderForm').hidden = false;
  $('#aiLabel').focus();
}

function closeProviderForm() {
  $('#aiProviderForm').hidden = true;
  aiEditingId = null;
  aiVerifiedModels = [];
  $('#aiFormError').hidden = true;
}

function providerFormBody() {
  const kind = $('#aiKind').value;
  const body = {
    kind,
    label: $('#aiLabel').value.trim(),
    model: $('#aiModelSelect').value || undefined,
  };
  if (aiEditingId) body.id = aiEditingId;
  if (kind === 'api-key') {
    body.provider = $('#aiProtocol').value;
    body.baseUrl = $('#aiBaseUrl').value.trim();
    const key = $('#aiApiKey').value.trim();
    if (key) body.apiKey = key;
  } else {
    const bundle = $('#aiAuthBundle').value.trim();
    if (bundle) body.authBundle = bundle;
  }
  return body;
}

async function verifyProvider() {
  const btn = $('#aiVerifyBtn');
  const status = $('#aiFormStatus');
  const errBox = $('#aiFormError');
  errBox.hidden = true;
  setBusyBtn(btn, true);
  status.textContent = 'Verifying…';
  try {
    const res = await api('/api/ai/providers/verify', {
      method: 'POST',
      body: JSON.stringify(providerFormBody()),
    });
    aiVerifiedModels = res.models || [];
    fillModelSelect(aiVerifiedModels, res.model);
    $('#aiSaveBtn').disabled = !aiVerifiedModels.length;
    status.textContent = `Verified — ${aiVerifiedModels.length} models`;
  } catch (e) {
    aiVerifiedModels = [];
    fillModelSelect([]);
    $('#aiSaveBtn').disabled = true;
    status.textContent = '';
    errBox.textContent = e.message;
    errBox.hidden = false;
  } finally {
    setBusyBtn(btn, false);
  }
}

async function saveProvider(e) {
  e.preventDefault();
  const btn = $('#aiSaveBtn');
  const errBox = $('#aiFormError');
  errBox.hidden = true;
  const body = providerFormBody();
  if (!body.model) {
    errBox.textContent = 'Verify the provider and pick a model first';
    errBox.hidden = false;
    return;
  }
  setBusyBtn(btn, true);
  try {
    const res = aiEditingId
      ? await api(`/api/ai/providers/${aiEditingId}`, { method: 'PUT', body: JSON.stringify(body) })
      : await api('/api/ai/providers', { method: 'POST', body: JSON.stringify(body) });
    applyAiPayload(res);
    closeProviderForm();
    toast(`Saved provider ${res.provider?.label || ''}`.trim(), 'success');
  } catch (e) {
    errBox.textContent = e.message;
    errBox.hidden = false;
  } finally {
    setBusyBtn(btn, false);
  }
}

async function makeDefault(p) {
  try {
    const res = await api(`/api/ai/providers/${p.id}/default`, {
      method: 'POST',
      body: JSON.stringify({ model: p.model }),
    });
    applyAiPayload(res);
    toast(`Default provider: ${p.label}`, 'success');
  } catch (e) {
    toast(`Could not set default: ${e.message}`, 'error');
  }
}

async function removeProvider(p) {
  if (!window.confirm(`Delete AI provider "${p.label}"?`)) return;
  try {
    const res = await api(`/api/ai/providers/${p.id}`, { method: 'DELETE' });
    applyAiPayload(res);
    toast(`Deleted provider ${p.label}`, 'success');
  } catch (e) {
    toast(`Could not delete provider: ${e.message}`, 'error');
  }
}

// ---------------------------------------------------------- model picker
/** Persist the active provider + model and sync the top-bar pill/Settings. */
async function setModel(providerId, model) {
  const ai = state.settings.ai || {};
  if (!providerId || !model) return closeModelMenu();
  if (providerId === ai.defaultProviderId && model === state.settings.model) return closeModelMenu();
  try {
    const res = await api(`/api/ai/providers/${providerId}/default`, {
      method: 'POST',
      body: JSON.stringify({ model }),
    });
    applyAiPayload(res);
    closeModelMenu();
    const p = (res.providers || []).find((x) => x.id === providerId);
    toast(`Model set to ${p?.label ? `${p.label} · ` : ''}${model}`, 'success');
  } catch (e) {
    toast(`Could not set model: ${e.message}`, 'error');
  }
}

let modelMenu = null;

function closeModelMenu() {
  if (!modelMenu) return;
  modelMenu.remove();
  modelMenu = null;
  $('#modelPill').setAttribute('aria-expanded', 'false');
}

function openModelMenu() {
  if (modelMenu) return closeModelMenu();
  setAccountMenuOpen(false);
  const providers = state.settings.ai?.providers || [];
  if (!providers.length) {
    toast('No AI provider configured — add one in Settings', 'error');
    showTab('settings');
    return;
  }

  const head = el('div', { class: 'model-menu-head', text: 'AI model — click to switch' });
  const search = el('input', {
    class: 'model-menu-search-input',
    type: 'search',
    placeholder: 'Search models or providers…',
    'aria-label': 'Search AI models',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const list = el('div', { class: 'model-menu-list', role: 'listbox', 'aria-label': 'AI models' });

  // Rebuild only the option list on every keystroke so the caret and focus
  // stay in the search field. All terms must match somewhere in the
  // "provider model" text, e.g. "anthropic sonnet" or "gpt".
  function renderModelOptions() {
    const terms = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    let shown = 0;
    list.replaceChildren();
    list.scrollTop = 0;
    for (const p of providers) {
      const models = (p.models?.length ? p.models : [p.model]).filter(Boolean);
      const visible = models.filter((m) => {
        const hay = `${p.label || ''} ${m}`.toLowerCase();
        return terms.every((t) => hay.includes(t));
      });
      if (!visible.length) continue;
      shown += visible.length;
      list.append(el('div', { class: 'model-menu-group' },
        el('div', { class: 'model-menu-group-head', text: `${p.label}${p.isDefault ? ' · default' : ''}` }),
        visible.map((m) => {
          const active = p.isDefault && m === state.settings.model;
          return el('button',
            {
              class: `model-menu-item ${active ? 'active' : ''}`,
              role: 'option',
              'aria-selected': active ? 'true' : 'false',
              title: m,
              onclick: () => setModel(p.id, m),
            },
            el('span', { text: m }),
            active ? el('span', { class: 'model-menu-check', text: '✓' }) : null
          );
        })
      ));
    }
    if (!shown) {
      list.append(el('div', { class: 'model-menu-empty', text: 'No models match your search' }));
    }
    head.textContent = terms.length ? `${shown} model${shown === 1 ? '' : 's'} found` : 'AI model — click to switch';
  }

  search.addEventListener('input', renderModelOptions);
  search.addEventListener('keydown', (e) => {
    const items = [...list.querySelectorAll('.model-menu-item')];
    if (e.key === 'Enter' && items.length) {
      e.preventDefault();
      items[0].click();
    } else if (e.key === 'ArrowDown' && items.length) {
      e.preventDefault();
      items[0].focus();
    }
  });
  list.addEventListener('keydown', (e) => {
    const items = [...list.querySelectorAll('.model-menu-item')];
    const i = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      items[Math.min(i + 1, items.length - 1)]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (i <= 0) search.focus();
      else items[i - 1].focus();
    }
  });
  renderModelOptions();

  modelMenu = el(
    'div',
    { class: 'model-menu', role: 'dialog', 'aria-label': 'Choose AI model' },
    head,
    el('div', { class: 'model-menu-search' }, search),
    list,
    el('button', {
      class: 'model-menu-manage',
      type: 'button',
      onclick: () => { closeModelMenu(); showTab('settings'); },
    }, 'Manage providers…')
  );
  $('#modelPicker').append(modelMenu);
  $('#modelPill').setAttribute('aria-expanded', 'true');
  search.focus();
}

function bindModelPicker() {
  $('#modelPill').addEventListener('click', (e) => {
    e.stopPropagation();
    openModelMenu();
  });
  // Click outside (or Escape) closes the menu.
  document.addEventListener('click', (e) => {
    if (modelMenu && !modelMenu.contains(e.target)) closeModelMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeModelMenu();
  });
}

// ------------------------------------------------------------- vacancies
async function loadVacancies() {
  const params = new URLSearchParams();
  if (state.filter.q) params.set('q', state.filter.q);
  if (state.filter.status) params.set('status', state.filter.status);
  if (state.filter.source) params.set('source', state.filter.source);
  if (state.filter.starred) params.set('starred', '1');
  if (state.filter.sort) params.set('sort', state.filter.sort);
  if (state.filter.minfit) params.set('minfit', state.filter.minfit);
  if (state.filter.hideFlagged) params.set('hideFlagged', '1');
  const { items, counts } = await api(`/api/vacancies?${params}`);
  state.vacancies = items;
  state.counts = counts;
  try { await loadDocs(); } catch {}
  renderStatusPills();
  renderVacancies();
}

const STATUS_LABELS = {
  new: 'New',
  applied: 'Applied',
  interview: 'Interview',
  offer: 'Offer',
  rejected: 'Rejected',
};

function renderStatusPills() {
  const box = $('#statusPills');
  box.innerHTML = '';
  const keys = ['all', 'new', 'applied', 'interview', 'offer', 'rejected'];
  for (const k of keys) {
    box.append(
      el(
        'button',
        {
          class: `pill ${state.filter.status === k ? 'active' : ''}`,
          onclick: () => {
            state.filter.status = k;
            loadVacancies();
          },
        },
        `${k === 'all' ? 'All' : STATUS_LABELS[k]} `,
        el('b', { text: String(state.counts[k] ?? 0) })
      )
    );
  }
  $('#tabCountAll').textContent = state.counts.all ?? '';
  $('#flaggedCount').textContent = state.counts.flagged
    ? String(state.counts.flagged)
    : '';
}

const SOURCE_LABELS = {

  linkedin: { label: 'LinkedIn', href: 'https://www.linkedin.com' },
  linkedinpost: { label: 'LinkedIn Post', href: 'https://www.linkedin.com' },
  workingnomads: { label: 'Working Nomads', href: 'https://www.workingnomads.com' },
  arc: { label: 'Arc', href: 'https://arc.dev' },
  remotive: { label: 'Remotive', href: 'https://remotive.com' },
  jobicy: { label: 'Jobicy', href: 'https://jobicy.com' },
  arbeitnow: { label: 'Arbeitnow', href: 'https://www.arbeitnow.com' },
  hn: { label: 'HN', href: 'https://news.ycombinator.com' },
  satriocs: { label: 'KerjaBoard', href: 'https://apply.satriocs.com' },
  dealls: { label: 'Dealls', href: 'https://dealls.com' },
  dxc: { label: 'DXC', href: 'https://careers.dxc.com' },
  aramco: { label: 'Aramco', href: 'https://careers.aramco.com' },
};

function scoreBadge(v) {
  if (v.value === undefined || v.value === null) return null;
  const lvl = v.value >= 70 ? 'high' : v.value >= 45 ? 'mid' : 'low';
  const s = v.score || {};
  const tip = `Value ${v.value}/100 = (fit ${s.fit ?? '–'}×0.6 + salary ${s.salary ?? '–'}×0.25 + remote ${s.remote ?? '–'}×0.15) × freshness ${s.freshness ?? 1}${s.level && s.level !== 1 ? ` · seniority ×${s.level}` : ''}${s.location !== undefined && s.location !== 1 ? ` · location ×${s.location} (restricted)` : ''}${s.flagged ? ` · ⚠ not suitable: ${s.flagged} (fit ×0.15)` : ''}`;
  return el('span', { class: `score ${lvl}`, title: tip, text: String(v.value) });
}

/** Prompt for a reason, then set/clear the "not suitable" flag on a job. */
async function toggleFlag(v) {
  try {
    if (v.unsuitable) {
      const reason = prompt(
        'Why is this job not suitable?\n(leave empty to remove the flag)',
        v.unfit_reason || ''
      );
      if (reason === null) return;
      if (!reason.trim()) {
        await api(`/api/vacancies/${v.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ unsuitable: false, unfitReason: '' }),
        });
        toast('Flag removed', 'success');
      } else {
        await api(`/api/vacancies/${v.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ unsuitable: true, unfitReason: reason.trim() }),
        });
        toast('Reason updated — it now filters similar jobs', 'success');
      }
    } else {
      const reason = prompt(
        'Flag as NOT suitable — why?\n(e.g. "salary too low", "US only", "on-site only")',
        ''
      );
      if (reason === null) return;
      if (!reason.trim()) {
        toast('A reason is required — it becomes a rejection criterion on the next Update vacancies', 'error');
        return;
      }
      await api(`/api/vacancies/${v.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ unsuitable: true, unfitReason: reason.trim() }),
      });
      toast('Flagged — similar jobs will be rejected on the next Update vacancies', 'success');
    }
    await loadVacancies();
  } catch (e) {
    toast(`Flag failed: ${e.message}`, 'error');
  }
}

function renderVacancies() {
  const list = $('#vacancyList');
  list.innerHTML = '';
  $('#vacancyEmpty').hidden = state.vacancies.length > 0;

  for (const v of state.vacancies) {
    const applyHref = v.url || '#';
    const descId = `desc-${v.id}`;
    let descShown = false;

    const card = el('div', { class: 'vacancy' });

    card.append(
      el(
        'div',
        { class: 'vacancy-head' },
        el('button', {
          class: `star ${v.starred ? 'on' : ''}`,
          title: 'Star',
          text: v.starred ? '★' : '☆',
          onclick: async (e) => {
            await api(`/api/vacancies/${v.id}`, {
              method: 'PATCH',
              body: JSON.stringify({ starred: !v.starred }),
            });
            loadVacancies();
          },
        }),
        el(
          'h3',
          { class: 'vacancy-title' },
          el(
            'a',
            { href: applyHref, target: '_blank', rel: 'noopener', text: v.title },
            el('span', { class: 'ext', text: '↗' })
          )
        ),
        el('a', { class: 'btn apply-btn', href: applyHref, target: '_blank', rel: 'noopener' }, 'Apply ↗')
      )
    );

    card.append(
      el(
        'div',
        { class: 'vacancy-meta' },
        el('strong', { text: v.company }),
        el('span', { class: 'dot', text: '·' }),
        el('span', { text: v.location || 'Remote' }),
        v.salary ? el('span', { class: 'dot', text: '·' }) : null,
        v.salary ? el('span', { class: 'salary', text: v.salary }) : null,
        el('span', { class: 'dot', text: '·' }),
        el('span', { text: relativeTime(v.posted_at || v.fetched_at) }),
        scoreBadge(v),
        (() => {
          const src = SOURCE_LABELS[v.source] || { label: v.source, href: null };
          return src.href
            ? el('a', { class: 'badge', href: src.href, target: '_blank', rel: 'noopener', text: src.label })
            : el('span', { class: 'badge', text: src.label });
        })(),
        v.remote_kind === 'onsite' ? el('span', { class: 'badge onsite', text: 'On-site' }) : null
      )
    );

    if (v.tags?.length) {
      card.append(el('div', { class: 'tags' }, v.tags.map((t) => el('span', { class: 'tag', text: t }))));
    }

    if (v.unsuitable) {
      card.append(
        el('div', {
          class: 'unfit-banner',
          title: 'Click to edit the reason',
          text: `🚫 Not suitable: ${v.unfit_reason}`,
          onclick: () => toggleFlag(v),
        })
      );
    }

    const statusSel = el(
      'select',
      {
        class: 'status-select',
        onchange: async (e) => {
          await api(`/api/vacancies/${v.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ status: e.target.value }),
          });
          loadVacancies();
        },
      },
      Object.entries(STATUS_LABELS).map(([val, label]) =>
        el('option', { value: val, text: label, selected: v.status === val })
      )
    );

    const vacancyDocs = state.docs.filter((d) => d.vacancy_id === v.id);

    const genBtn = el(
      'button',
      { class: 'btn' },
      el('span', { class: 'btn-label', text: '📄 CV + letter' })
    );
    genBtn.addEventListener('click', () => generate(v, genBtn));

    const applyBtn = el(
      'button',
      { class: 'btn primary' },
      el('span', { class: 'btn-label', text: '✅ 1-click apply' })
    );
    applyBtn.addEventListener('click', () => applyOneClick(v, applyBtn));

    const docsChip = vacancyDocs.length
      ? el('button', {
          class: 'btn ghost',
          text: `📎 ${vacancyDocs.length} doc${vacancyDocs.length > 1 ? 's' : ''}`,
          title: 'View generated CV / cover letter for this job',
          onclick: () => viewVacancyDocs(v),
        })
      : null;

    const toggleBtn = el('button', {
      class: 'desc-toggle',
      text: '▸ Show description',
      onclick: () => {
        descShown = !descShown;
        descEl.hidden = !descShown;
        toggleBtn.textContent = descShown ? '▾ Hide description' : '▸ Show description';
      },
    });

    const descEl = el('div', {
      class: 'desc',
      id: descId,
      hidden: true,
      text: v.description || 'No description.',
    });

    const notes = el(
      'textarea',
      {
        class: 'notes',
        rows: 1,
        placeholder: 'Notes…',
        onchange: (e) =>
          api(`/api/vacancies/${v.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ notes: e.target.value }),
          }),
      },
      v.notes || ''
    );

    const flagBtn = el('button', {
      class: `btn ghost danger flag-btn${v.unsuitable ? ' on' : ''}`,
      text: v.unsuitable ? '🚫 Flagged' : '🚫 Not suitable',
      title: v.unsuitable
        ? `Reason: ${v.unfit_reason} — click to edit or remove`
        : 'Flag this job as not fitting your profile — the reason rejects similar jobs on the next Update vacancies',
      onclick: () => toggleFlag(v),
    });

    card.append(el('div', { class: 'vacancy-actions' }, statusSel, genBtn, applyBtn, docsChip, flagBtn));
    card.append(notes, toggleBtn, descEl);
    list.append(card);
  }
}

async function generate(vacancy, btn) {
  const original = btn.querySelector('.btn-label').textContent;
  setBusyBtn(btn, true);
  btn.querySelector('.btn-label').textContent = '⏳ Generating…';
  try {
    const { docs, errors } = await api('/api/generate', {
      method: 'POST',
      body: JSON.stringify({ kind: 'both', vacancyId: vacancy.id }),
    });
    if (errors?.length) toast(`Generated ${docs.length === 2 ? 'CV + letter' : 'partial'} — ${errors[0]}`, 'error');
    else toast('CV (PDF) + cover letter generated — see 📎 docs on the card', 'success');
    await Promise.all([loadDocs(), loadVacancies()]);
  } catch (e) {
    toast(`Generation failed: ${e.message}`, 'error');
  } finally {
    setBusyBtn(btn, false);
    btn.querySelector('.btn-label').textContent = original;
  }
}

/** Load and view the docs generated for one vacancy. */
async function viewVacancyDocs(v) {
  const ds = state.docs.filter((d) => d.vacancy_id === v.id);
  if (!ds.length) return toast('No generated docs for this job yet', 'info');
  busy(true, 'Loading…');
  try {
    const loaded = await Promise.all(
      ds.map(async (d) => {
        const { doc, content } = await api(`/api/docs/${d.id}`);
        return { doc, content };
      })
    );
    openModal(loaded);
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    busy(false);
  }
}

/** One-click apply: generate docs if missing, mark applied, launch browser, download docs. */
async function applyOneClick(v, btn) {
  const original = btn.querySelector('.btn-label').textContent;
  setBusyBtn(btn, true);
  btn.querySelector('.btn-label').textContent = '⏳ Applying…';
  try {
    let docs = state.docs.filter((d) => d.vacancy_id === v.id);
    if (!docs.length) {
      const { docs: genDocs, errors } = await api('/api/generate', {
        method: 'POST',
        body: JSON.stringify({ kind: 'both', vacancyId: v.id }),
      });
      if (errors?.length) toast(`Generated partial — ${errors[0]}`, 'error');
      else toast('CV (PDF) + cover letter generated', 'success');
      docs = (genDocs || []).map((x) => x.doc);
      await loadDocs();
    }
    const { launched, applyUrl } = await api(`/api/vacancies/${v.id}/apply`, { method: 'POST' });
    if (!launched && applyUrl) {
      try { window.open(applyUrl, '_blank', 'noopener'); } catch {}
    }
    // trigger downloads of the generated deliverables so they're ready to attach
    for (const d of docs) {
      const a = document.createElement('a');
      a.href = `/api/docs/${d.id}/download`;
      a.download = '';
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
    if (!launched) toast('Could not auto-launch browser — opened apply link manually', 'info');
    toast(`Applied — ${docs.length} doc(s) downloaded. Attach CV PDF + cover letter on the site.`, 'success');
    await loadDocs();
  } catch (e) {
    toast(`Apply failed: ${e.message}`, 'error');
  } finally {
    setBusyBtn(btn, false);
    btn.querySelector('.btn-label').textContent = original;
  }
}

// ------------------------------------------------------------------ docs
async function loadDocs() {
  const { items } = await api('/api/docs');
  state.docs = items;
  $('#tabCountDocs').textContent = items.length || '';
  renderDocs();
}

function renderDocs() {
  const list = $('#docList');
  list.innerHTML = '';
  const docs = state.docs.filter((d) => !state.docFilter || d.kind === state.docFilter);
  $('#docEmpty').hidden = docs.length > 0;

  for (const d of docs) {
    const format = d.kind === 'cv' ? (d.pdf_file ? 'PDF' : 'MD') : 'TXT';
    list.append(
      el(
        'div',
        { class: 'doc' },
        el('div', { class: 'doc-info' },
          el('p', { class: 'doc-title' },
            el('span', { class: `badge doc-kind ${d.kind === 'cv' ? 'kind-cv' : 'kind-letter'}`, text: format }),
            el('span', { class: 'doc-name', text: d.title })
          ),
          el('div', { class: 'doc-meta', text: `${d.kind === 'cv' ? 'CV variant' : 'Cover letter'} · ${relativeTime(d.created_at)} · ${d.model || ''}` })
        ),
        el('div', { class: 'doc-actions' },
          el('button', { class: 'btn', text: 'View', onclick: () => viewDoc(d) }),
          el('button', { class: 'btn', text: 'Copy', onclick: (e) => copyDoc(d, e.target) }),
          el('button', { class: 'btn ghost', text: 'Download', onclick: () => downloadDoc(d) }),
          (() => {
            const v = d.vacancy_id ? state.vacancies.find((x) => x.id === d.vacancy_id) : null;
            return v && v.url
              ? el('a', { class: 'btn ghost', href: v.url, target: '_blank', rel: 'noopener', text: 'Apply ↗' })
              : null;
          })(),
          el('button', { class: 'btn ghost danger', text: 'Delete', onclick: async () => {
            if (!(await askConfirm('Delete document', 'Delete this document?', { confirmText: 'Delete', cancelText: 'Cancel', danger: true }))) return;
            await api(`/api/docs/${d.id}`, { method: 'DELETE' });
            loadDocs();
          } })
        )
      )
    );
  }
}

function downloadDoc(d) {
  const a = el('a', { href: `/api/docs/${d.id}/download`, download: '' });
  a.click();
}

async function viewDoc(d) {
  busy(true, 'Loading…');
  try {
    const { doc, content } = await api(`/api/docs/${d.id}`);
    openModal([{ doc, content }]);
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    busy(false);
  }
}

async function copyDoc(d, btn) {
  const { content } = await api(`/api/docs/${d.id}`);
  await navigator.clipboard.writeText(content);
  if (btn) {
    const old = btn.textContent;
    btn.textContent = 'Copied ✓';
    setTimeout(() => (btn.textContent = old), 1500);
  }
}

/** Open the modal with one or more generated docs; switcher appears for 2+. */
function openModal(docs) {
  state.modalDocs = docs;
  state.modalIndex = 0;
  renderModalTabs();
  renderModalDoc();
  $('#modal').hidden = false;
}

function renderModalTabs() {
  const box = $('#modalTabs');
  box.innerHTML = '';
  box.hidden = state.modalDocs.length < 2;
  state.modalDocs.forEach((d, i) => {
    box.append(
      el('button', {
        class: `modal-tab ${i === state.modalIndex ? 'active' : ''}`,
        text: d.doc.kind === 'cv' ? '📄 CV' : '✉ Cover letter',
        onclick: () => {
          state.modalIndex = i;
          renderModalTabs();
          renderModalDoc();
        },
      })
    );
  });
}

function renderModalDoc() {
  const { doc, content } = state.modalDocs[state.modalIndex];
  state.modalDoc = { ...doc, content };
  $('#modalTitle').textContent = doc.title || 'Document';
  const fmt = doc.kind === 'cv' ? (doc.pdf_file ? 'CV variant · PDF' : 'CV variant · Markdown') : 'Cover letter · .txt';
  $('#modalMeta').textContent = `${fmt} · ${doc.model || ''} · ${doc.created_at ? new Date(doc.created_at).toLocaleString() : ''}`;
  $('#modalBody').innerHTML = renderMarkdown(content);
  $('#modalBody').scrollTop = 0;
  $('#modalDownload').textContent = doc.kind === 'cv' && doc.pdf_file ? 'Download PDF' : doc.kind === 'cv' ? 'Download .md' : 'Download .txt';
}

// -------------------------------------------------------------- standby
async function standaloneGenerate(btn) {
  const jobText = $('#cvJobText').value.trim();
  if (!jobText) return toast('Paste a job description first', 'error');
  setBusyBtn(btn, true);
  btn.querySelector('.btn-label').textContent = 'Generating…';
  try {
    const { docs, errors } = await api('/api/generate', {
      method: 'POST',
      body: JSON.stringify({ kind: 'both', jobText, jobTitle: $('#cvJobTitle').value.trim() || undefined }),
    });
    if (errors?.length) toast(`Generated partial — ${errors[0]}`, 'error');
    else toast('CV (PDF) + cover letter generated', 'success');
    $('#cvJobText').value = '';
    $('#cvJobTitle').value = '';
    openModal(docs);
    loadDocs();
  } catch (e) {
    toast(`Generation failed: ${e.message}`, 'error');
  } finally {
    setBusyBtn(btn, false);
    btn.querySelector('.btn-label').textContent = 'Generate CV + cover letter';
  }
}

// ------------------------------------------------------------------ theme
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const icon = $('#themeIcon');
  const label = $('#themeLabel');
  const btn = $('#themeBtn');
  if (icon) icon.textContent = theme === 'light' ? '☀️' : '🌙';
  if (label) label.textContent = theme === 'light' ? 'Light theme' : 'Dark theme';
  if (btn) btn.title = theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme';
}

function bindTheme() {
  $('#themeBtn').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    localStorage.setItem('jobhunt-theme', next);
    applyTheme(next);
  });
}

// ---------------------------------------------------------- account menu
// Sign-out, theme and "Update vacancies" live in the avatar dropdown so the
// top bar stays a single control. All items share the same font sizing.
function setAccountMenuOpen(open) {
  const menu = $('#accountMenu');
  const btn = $('#accountBtn');
  if (!menu || !btn) return;
  menu.hidden = !open;
  btn.setAttribute('aria-expanded', String(open));
}

function bindAccountMenu() {
  const btn = $('#accountBtn');
  const menu = $('#accountMenu');
  if (!btn || !menu) return;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    setAccountMenuOpen(menu.hidden);
  });
  // Actions close the menu once they fire; theme stays open so you can flip
  // back and forth, and the fetch click is handled elsewhere.
  menu.addEventListener('click', (e) => {
    const item = e.target.closest('.menu-item');
    if (item && item.id !== 'themeBtn') setAccountMenuOpen(false);
  });
  document.addEventListener('click', (e) => {
    if (!menu.hidden && !menu.contains(e.target) && e.target !== btn) setAccountMenuOpen(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') setAccountMenuOpen(false);
  });
}

// Keep --app-top-h in sync with the sticky header + tab strip so sticky
// children (CV notes drawer) stop just below it.
function trackTopbarHeight() {
  const top = $('#appTop');
  if (!top) return;
  const update = () => {
    const h = Math.ceil(top.getBoundingClientRect().height);
    document.documentElement.style.setProperty('--app-top-h', `${h}px`);
  };
  update();
  if ('ResizeObserver' in window) new ResizeObserver(update).observe(top);
  window.addEventListener('resize', update);
}


// ------------------------------------------------------------------- CV tab
// Structured master-CV editor (see docs/knowledges/cv-editor-design.md). The
// timeline and the Markdown render are stored per account in Postgres
// (cv_structure / cv_master), which is what scoring, generation and PDF read.

const CV_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const cvState = {
  loaded: false,
  structure: null,
  markdown: '',
  stale: false,
  dirty: false,
  view: 'edit',
  selected: null, // { kind: 'company' | 'role', id }
  noteKey: null,
  expanded: new Set(), // company ids with earlier titles shown
};

let cvSeq = 0;
const cvUid = (prefix) => `${prefix}${Date.now().toString(36).slice(-4)}${(++cvSeq).toString(36)}`;

function cvKey(value) {
  const s = String(value || '').trim();
  let m = s.match(/^(\d{4})-(\d{2})$/);
  if (m) return Number(m[1]) * 12 + Number(m[2]);
  m = s.match(/^(\d{4})$/);
  if (m) return Number(m[1]) * 12;
  m = s.match(/^([A-Za-z]{3,9})\.?\s+(\d{4})$/);
  if (m) {
    const i = CV_MONTHS.findIndex((x) => x.toLowerCase() === m[1].toLowerCase().slice(0, 3));
    if (i >= 0) return Number(m[2]) * 12 + i + 1;
  }
  return -1;
}

function cvMonthLabel(value) {
  const s = String(value || '').trim();
  const m = s.match(/^(\d{4})-(\d{2})$/);
  if (m) return `${CV_MONTHS[Number(m[2]) - 1] || m[2]} ${m[1]}`;
  return s;
}

function cvTenure(months) {
  if (!Number.isFinite(months) || months <= 0) return '';
  const years = Math.floor(months / 12);
  const rest = months % 12;
  if (years && rest) return `${years} yr ${rest} mos`;
  if (years) return `${years} ${years > 1 ? 'yrs' : 'yr'}`;
  return `${rest} ${rest > 1 ? 'mos' : 'mo'}`;
}

function cvInitials(name) {
  const words = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '··';
  return (words.length === 1 ? words[0].slice(0, 2) : words[0][0] + words[1][0]).toUpperCase();
}

function cvSortRoles(company) {
  return [...(company.roles || [])].sort((a, b) => cvKey(b.start) - cvKey(a.start));
}

function cvSortCompanies(structure) {
  const now = new Date();
  const nowKey = now.getFullYear() * 12 + (now.getMonth() + 1);
  const recency = (co) => {
    let k = -1;
    for (const r of co.roles || []) {
      k = Math.max(k, cvKey(r.start), r.end ? cvKey(r.end) : nowKey);
    }
    return k;
  };
  return [...(structure.companies || [])]
    .filter((co) => (co.roles || []).length)
    .sort((a, b) => recency(b) - recency(a));
}

function cvCompanySpan(company) {
  const roles = cvSortRoles(company);
  let start = null;
  let end = null; // null = present
  for (const r of roles) {
    const k = cvKey(r.start);
    if (k > 0 && (start === null || k < start.k)) start = { k, value: r.start };
    if (!r.end) end = { k: Infinity, value: null };
    else if (!end || end.k !== Infinity) {
      const ek = cvKey(r.end);
      if (ek > 0 && (end === null || ek > end.k)) end = { k: ek, value: r.end };
    }
  }
  return { start, end };
}

function cvOverlaps(structure) {
  const now = new Date();
  const nowKey = now.getFullYear() * 12 + (now.getMonth() + 1);
  const spans = cvSortCompanies(structure).map((co) => {
    const span = cvCompanySpan(co);
    return {
      co,
      start: span.start ? span.start.k : null,
      end: span.end ? (span.end.k === Infinity ? nowKey : span.end.k) : null,
    };
  });
  const out = new Map();
  for (const a of spans) {
    if (a.start === null) continue;
    for (const b of spans) {
      if (a === b || b.start === null || b.end === null) continue;
      const diff = Math.min(a.end ?? nowKey, b.end) - Math.max(a.start, b.start);
      if (diff > 0 && a.start >= b.start) {
        const months = diff + 1;
        const existing = out.get(a.co.id);
        if (!existing || months > existing.months) out.set(a.co.id, { months, other: b.co.name });
      }
    }
  }
  return out;
}

function cvNormalize(s) {
  const notes = (n) =>
    Array.isArray(n)
      ? n.filter((x) => x && typeof x === 'object' && typeof x.text === 'string')
          .map((x) => ({ date: String(x.date || ''), text: String(x.text) }))
      : [];
  s.profile = s.profile && typeof s.profile === 'object' ? s.profile : {};
  s.profile.name = String(s.profile.name || '');
  s.profile.contact = String(s.profile.contact || '');
  s.profile.summary = String(s.profile.summary || '');
  s.profile.targetRoles = Array.isArray(s.profile.targetRoles) ? s.profile.targetRoles.map(String) : [];
  const parseComp = (text) => {
    const colon = String(text).match(/^\*\*(.+?):\*\*\s*(.*)$/);
    if (colon) return { label: colon[1].trim(), detail: colon[2].trim() };
    const bold = String(text).match(/^\*\*(.+?)\*\*\s*(.*)$/);
    if (bold) return { label: bold[1].trim(), detail: bold[2].trim() };
    return { label: String(text).trim(), detail: '' };
  };
  s.profile.competencies = Array.isArray(s.profile.competencies)
    ? s.profile.competencies.map((c) => {
        if (c && typeof c === 'object') {
          const label = String(c.label || '');
          const detail = String(c.detail || '');
          // Older saves kept raw markdown in the label — re-parse those.
          if (label.startsWith('**')) return parseComp(`${label} ${detail}`.trim());
          return { label, detail };
        }
        return parseComp(c || '');
      })
    : [];
  s.profile.notes = notes(s.profile.notes);
  for (const key of ['companies', 'skills', 'projects', 'education', 'languages', 'earlyCareer', 'extraSections']) {
    if (!Array.isArray(s[key])) s[key] = [];
  }
  s.notes = notes(s.notes);
  for (const co of s.companies) {
    co.notes = notes(co.notes);
    co.roles = Array.isArray(co.roles) ? co.roles : [];
    for (const r of co.roles) {
      r.notes = notes(r.notes);
      r.skillNotes = notes(r.skillNotes);
      r.bullets = Array.isArray(r.bullets) ? r.bullets : [];
      r.skills = Array.isArray(r.skills) ? r.skills : [];
      r.projects = Array.isArray(r.projects) ? r.projects : [];
      for (const b of r.bullets) b.notes = notes(b.notes);
    }
  }
  for (const pj of s.projects) pj.notes = notes(pj.notes);
  for (const e of s.education) e.notes = notes(e.notes);
  for (const l of s.languages) l.notes = notes(l.notes);
  for (const e of s.earlyCareer) e.notes = notes(e.notes);
  return s;
}

const cvProfile = () => cvState.structure && cvState.structure.profile;
const cvSkillById = (id) => (cvState.structure?.skills || []).find((s) => s.id === id) || null;
const cvProjectById = (id) => (cvState.structure?.projects || []).find((p) => p.id === id) || null;

// find a node by kind/id (used by inline editors and notes)
function cvFind(kind, id) {
  if (!cvState.structure) return null;
  if (kind === 'company') {
    const co = cvState.structure.companies.find((c) => c.id === id);
    return co ? { node: co, company: co } : null;
  }
  if (kind === 'skill') {
    const sk = cvSkillById(id);
    return sk ? { node: sk } : null;
  }
  if (kind === 'project') {
    const pj = cvProjectById(id);
    return pj ? { node: pj } : null;
  }
  if (kind === 'education') {
    const e = cvState.structure.education.find((x) => x.id === id);
    return e ? { node: e } : null;
  }
  if (kind === 'language') {
    const l = cvState.structure.languages.find((x) => x.id === id);
    return l ? { node: l } : null;
  }
  if (kind === 'early') {
    const e = cvState.structure.earlyCareer.find((x) => x.id === id);
    return e ? { node: e } : null;
  }
  for (const co of cvState.structure.companies) {
    for (const r of co.roles) {
      if (kind === 'role' && r.id === id) return { node: r, company: co, role: r };
      if (kind === 'bullet') {
        const b = r.bullets.find((x) => x.id === id);
        if (b) return { node: b, company: co, role: r };
      }
    }
  }
  return null;
}

// --------------------------------------------------------------- rendering --

function cvNoteBtn(key, notes) {
  const n = (notes || []).length;
  return el('button', {
    class: `note-btn${n ? ' has' : ''}${cvState.noteKey === key ? ' active' : ''}`,
    'data-note': key,
    type: 'button',
    title: n ? `${n} private note${n > 1 ? 's' : ''} — never exported` : 'Add a private note',
  }, n ? `✏️ ${n}` : '✏️');
}

function cvDateInput(value, act, id, title) {
  const canonical = !value || /^\d{4}-\d{2}$/.test(value);
  return el('input', {
    type: canonical ? 'month' : 'text',
    class: 'date-in',
    value: value || '',
    'data-act': act,
    'data-id': id,
    title,
    placeholder: canonical ? '' : 'Jun 2026',
  });
}

function cvEmptyState() {
  return el('div', { class: 'cv-empty' },
    el('p', {}, 'Nothing to show yet.'),
    el('p', { class: 'hint' }, 'Your master CV is empty, or could not be parsed. Import it here, or add your timeline entries.'),
    el('button', { class: 'btn primary', 'data-act': 'import' }, 'Import from Markdown…'),
    el('p', { class: 'hint' }, 'You can also build the timeline from scratch with ＋ Add → Company.')
  );
}

function cvProfileCard() {
  const p = cvProfile();
  return el('div', { class: 'card profile-card', 'data-node': 'profile' },
    el('div', { style: 'display:flex;gap:8px;align-items:flex-start' },
      el('div', { style: 'flex:1' },
        el('h2', {
          class: 'profile-name', contenteditable: 'true', spellcheck: 'false',
          'data-field': 'profile.name', 'data-ph': 'Your name',
        }, p.name),
        el('p', {
          class: 'profile-contact', contenteditable: 'true', spellcheck: 'false',
          'data-field': 'profile.contact', 'data-ph': 'City · phone · email · linkedin · github',
        }, p.contact)
      ),
      cvNoteBtn('profile', p.notes)
    ),
    el('div', { class: 'target-roles' },
      el('span', { class: 'embed-label', style: 'min-width:auto' }, 'Target roles'),
      ...p.targetRoles.map((t, i) =>
        el('span', { class: 'chip-wrap' },
          el('span', { class: 'chip', contenteditable: 'true', 'data-field': `profile.targetRoles.${i}` }, t),
          el('button', { class: 'chip-x', 'data-act': 'del-target-role', 'data-id': i, type: 'button', title: 'Remove' }, '✕')
        )
      ),
      el('button', { class: 'chip add', 'data-act': 'add-target-role', type: 'button' }, '＋')
    ),
    el('p', {
      class: 'summary', contenteditable: 'true', 'data-field': 'profile.summary',
      'data-ph': 'Professional summary…',
    }, p.summary),
    el('div', { class: 'cv-comps' },
      el('span', { class: 'embed-label' }, 'Core competencies'),
      ...p.competencies.map((c, i) =>
        el('div', { class: 'cv-comp' },
          el('b', {
            contenteditable: 'true', 'data-field': `profile.competencies.${i}.label`,
            'data-ph': 'Competency',
          }, c.label),
          el('span', {
            class: 'txt', contenteditable: 'true', 'data-field': `profile.competencies.${i}.detail`,
            'data-ph': 'details…',
          }, c.detail),
          el('button', { class: 'chip-x', 'data-act': 'del-competency', 'data-id': i, type: 'button', title: 'Remove' }, '✕')
        )
      ),
      el('button', { class: 'chip add', 'data-act': 'add-competency', type: 'button' }, '＋ competency')
    )
  );
}

function cvRoleDates(role) {
  return el('span', { class: 'role-dates' },
    cvDateInput(role.start, 'role-start', role.id, 'Start month'),
    el('span', {}, '–'),
    role.end
      ? cvDateInput(role.end, 'role-end', role.id, 'End month')
      : el('button', { class: 'present-btn', 'data-act': 'role-end-set', 'data-id': role.id, type: 'button', title: 'Set an end month' }, 'Present')
  );
}

function cvRoleBlock(co, role, index, total) {
  const bullets = el('ul', { class: 'bullets' },
    ...role.bullets.map((b) =>
      el('li', {
        contenteditable: 'true', 'data-kind': 'bullet', 'data-id': b.id, 'data-prop': 'text',
        'data-role-id': role.id, 'data-bullet-id': b.id,
      },
        el('span', {
          class: 'drag-handle', draggable: 'true', contenteditable: 'false',
          title: 'Drag to reorder — or Alt+↑ / Alt+↓',
        }, '⠿'),
        b.text,
        cvNoteBtn(`bullet:${b.id}`, b.notes),
        el('button', { class: 'bullet-x', 'data-act': 'del-bullet', 'data-id': b.id, type: 'button', title: 'Delete bullet' }, '✕')
      )
    )
  );

  const skills = el('div', { class: 'embed' },
    el('span', { class: 'embed-label' }, 'Skills'),
    ...role.skills.map((sid) => {
      const sk = cvSkillById(sid);
      if (!sk) return null;
      return el('span', { class: 'chip-wrap' },
        el('span', { class: 'chip', contenteditable: 'true', 'data-kind': 'skill', 'data-id': sid, 'data-prop': 'label' }, sk.label),
        el('button', {
          class: 'chip-x', 'data-act': 'detach-skill', 'data-role': role.id, 'data-id': sid, type: 'button',
          title: 'Remove from this role (keeps it in the shared skill pool)',
        }, '✕')
      );
    }),
    el('button', { class: 'chip add', 'data-act': 'add-skill', 'data-id': role.id, type: 'button' }, '＋ skill'),
    cvNoteBtn(`skills:${role.id}`, role.skillNotes)
  );

  const projects = role.projects.length
    ? el('div', { class: 'embed', style: 'flex-direction:column;align-items:stretch' },
        el('div', { style: 'display:flex;gap:8px;align-items:baseline' }, el('span', { class: 'embed-label' }, 'Projects')),
        ...role.projects.map((pid) => {
          const pj = cvProjectById(pid);
          if (!pj) return null;
          return el('div', { class: 'proj' },
            el('span', { class: 'proj-name', contenteditable: 'true', 'data-kind': 'project', 'data-id': pid, 'data-prop': 'name' }, pj.name),
            el('span', { class: 'proj-stack', contenteditable: 'true', 'data-kind': 'project', 'data-id': pid, 'data-prop': 'stack' }, pj.stack || ''),
            el('span', { class: 'proj-desc', contenteditable: 'true', 'data-kind': 'project', 'data-id': pid, 'data-prop': 'desc' }, pj.desc || ''),
            el('button', {
              class: `pin${pj.pinned ? ' on' : ''}`, 'data-act': 'toggle-pin', 'data-id': pid, type: 'button',
              title: pj.pinned ? 'Pinned — appears in Selected projects' : 'Pin to Selected projects',
            }, '★'),
            cvNoteBtn(`project:${pid}`, pj.notes),
            el('button', { class: 'proj-x', 'data-act': 'detach-project', 'data-role': role.id, 'data-id': pid, type: 'button', title: 'Detach from this role' }, '✕')
          );
        }),
        el('button', { class: 'add-inline', 'data-act': 'add-project', 'data-id': role.id, type: 'button' }, '＋ project')
      )
    : el('div', { class: 'embed' },
        el('span', { class: 'embed-label' }, 'Projects'),
        el('button', { class: 'add-inline', style: 'margin-top:0', 'data-act': 'add-project', 'data-id': role.id, type: 'button' }, '＋ project')
      );

  return el('div', { class: 'role', 'data-role-id': role.id },
    el('div', { class: 'role-head' },
      el('span', { class: 'role-title', contenteditable: 'true', 'data-kind': 'role', 'data-id': role.id, 'data-prop': 'title' }, role.title),
      cvRoleDates(role),
      !role.end ? el('span', { class: 'badge now' }, 'Current') : null,
      role.promoted
        ? el('span', { class: 'badge promoted', 'data-act': 'toggle-promoted', 'data-id': role.id, title: 'Promotion — click to toggle' }, 'Promoted')
        : null,
      el('span', { class: 'role-actions' },
        cvNoteBtn(`role:${role.id}`, role.notes),
        el('button', { class: 'bullet-x', 'data-act': 'del-role', 'data-id': role.id, type: 'button', title: 'Delete this title' }, '✕')
      )
    ),
    bullets,
    el('button', { class: 'add-inline', 'data-act': 'add-bullet', 'data-id': role.id, type: 'button' }, '＋ bullet'),
    skills,
    projects
  );
}

function cvCompanyNode(co, overlap) {
  const roles = cvSortRoles(co);
  const current = roles.some((r) => !r.end);
  const span = cvCompanySpan(co);
  const nowKey = new Date().getFullYear() * 12 + new Date().getMonth() + 1;
  const months = span.start ? (span.end ? (span.end.k === Infinity ? nowKey : span.end.k) : nowKey) - span.start.k : 0;
  const dateText = span.start
    ? `${cvMonthLabel(span.start.value)} – ${span.end ? (span.end.k === Infinity ? 'Present' : cvMonthLabel(span.end.value)) : 'Present'}`
    : '';
  const selected = cvState.selected && (cvState.selected.kind === 'company' ? cvState.selected.id === co.id : cvState.selected.kind === 'role' && roles.some((r) => r.id === cvState.selected.id));

  const expanded = cvState.expanded.has(co.id);
  const hiddenCount = roles.length > 2 && !expanded ? roles.length - 2 : 0;

  return el('div', { class: `node${current ? ' current' : ''}${selected ? ' selected' : ''}`, 'data-co-id': co.id },
    el('span', { class: 'dot' }),
    el('div', { class: 'company' },
      el('div', { class: 'co-head' },
        el('div', { class: 'co-logo' }, cvInitials(co.name)),
        el('div', { class: 'co-title' },
          el('h3', { contenteditable: 'true', 'data-kind': 'company', 'data-id': co.id, 'data-prop': 'name' },
            co.name,
            el('span', {
              class: 'co-sub', contenteditable: 'true', 'data-kind': 'company', 'data-id': co.id,
              'data-prop': 'location', 'data-ph': 'add location',
            }, co.location || '')
          ),
          el('div', { class: 'co-dates' },
            dateText ? el('span', {}, dateText) : null,
            months > 0 ? el('span', {}, `· ${cvTenure(months)}`) : null,
            roles.length > 1 ? el('span', {}, `· ${roles.length} titles`) : null,
            overlap ? el('span', {
              class: 'badge warn',
              title: `${co.name} overlaps ${overlap.other} by ~${overlap.months} months`,
            }, `⚠ ${overlap.months}-mo overlap`) : null,
            cvNoteBtn(`company:${co.id}`, co.notes)
          )
        ),
        el('div', { class: 'co-actions' },
          el('button', { class: 'btn ghost', style: 'font-size:12.5px;padding:4px 9px', 'data-act': 'add-role', 'data-id': co.id, type: 'button' }, '＋ Role'),
          el('button', { class: 'bullet-x', 'data-act': 'del-company', 'data-id': co.id, type: 'button', title: 'Delete company' }, '✕')
        )
      ),
      el('p', {
        class: 'co-desc', contenteditable: 'true', 'data-kind': 'company', 'data-id': co.id,
        'data-prop': 'blurb', 'data-ph': 'One-line company description…',
      }, co.blurb || ''),
      ...roles.map((r, i) => (hiddenCount && i >= 2 ? null : cvRoleBlock(co, r, i, roles.length))),
      hiddenCount && roles.length > 2
        ? el('button', { class: 'earlier', 'data-act': 'toggle-earlier', 'data-id': co.id, type: 'button' }, `▸ Show ${hiddenCount} earlier title${hiddenCount > 1 ? 's' : ''} at ${co.name}`)
        : (roles.length > 2
          ? el('button', { class: 'earlier', 'data-act': 'toggle-earlier', 'data-id': co.id, type: 'button' }, `▸ Hide earlier titles at ${co.name}`)
          : null),
      el('button', { class: 'add-inline', 'data-act': 'add-role', 'data-id': co.id, type: 'button' }, `＋ add title at ${co.name}`)
    )
  );
}

function cvSkillsCard() {
  const s = cvState.structure;
  const pool = s.skills || [];
  if (!pool.length) return null;
  const counts = new Map();
  for (const co of s.companies) {
    for (const r of co.roles) {
      for (const sid of r.skills) counts.set(sid, (counts.get(sid) || 0) + 1);
    }
  }
  const groups = new Map();
  for (const sk of pool) {
    const cat = (sk.category || '').trim() || 'General';
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat).push(sk);
  }
  return el('details', { class: 'agg', open: true },
    el('summary', {}, 'Skills — aggregated from your roles ', el('span', { class: 'hint', style: 'font-weight:400' }, '(counts = roles using it)')),
    ...[...groups].map(([cat, items]) =>
      el('div', { class: 'agg-group' },
        el('div', { class: 'embed' },
          el('span', { class: 'embed-label' }, cat),
          ...items.map((sk) =>
            el('span', { class: 'chip-wrap' },
              el('span', { class: 'chip' }, sk.label, counts.get(sk.id) ? el('span', { class: 'n' }, `×${counts.get(sk.id)}`) : null),
              el('button', {
                class: 'chip-x', 'data-act': 'del-skill', 'data-id': sk.id, type: 'button',
                title: 'Remove from Technical skills (and every role)',
              }, '✕')
            )
          )
        )
      )
    ),
    el('p', { class: 'hint', style: 'margin:12px 0 0' }, 'Read-only rollup — chips are edited where they’re embedded (inside each role), so the CV always shows where a skill was used.')
  );
}

function cvEducationCard() {
  const s = cvState.structure;
  const card = el('div', { class: 'card', 'data-node': 'edu' },
    el('div', { class: 'mini-head' },
      el('h3', { style: 'margin:0;font-size:16px' }, 'Education, Languages & Early career'),
      el('span', { class: 'spacer' }),
      el('button', { class: 'add-inline', style: 'margin-top:0', 'data-act': 'add-education', type: 'button' }, '＋ Education')
    )
  );

  for (const e of s.education) {
    card.append(el('div', { class: 'mini-row' },
      el('div', { class: 'mini-main' },
        el('b', { contenteditable: 'true', 'data-kind': 'education', 'data-id': e.id, 'data-prop': 'degree', 'data-ph': 'Degree' }, e.degree),
        el('div', { class: 'what' },
          el('span', { contenteditable: 'true', 'data-kind': 'education', 'data-id': e.id, 'data-prop': 'school', 'data-ph': 'School' }, e.school),
          el('span', {
            contenteditable: 'true', 'data-kind': 'education', 'data-id': e.id, 'data-prop': 'location',
            'data-ph': 'City, Country', 'data-sep': ', ',
          }, e.location)
        )
      ),
      el('span', { class: 'when', contenteditable: 'true', 'data-kind': 'education', 'data-id': e.id, 'data-prop': 'date', 'data-ph': 'Graduated YYYY' }, e.date)
      ,
      el('span', { class: 'row-actions' },
        cvNoteBtn(`education:${e.id}`, e.notes),
        el('button', { class: 'x-btn', 'data-act': 'del-education', 'data-id': e.id, type: 'button', title: 'Delete education' }, '✕')
      )
    ));
  }

  card.append(el('div', { class: 'mini-sub' }, 'Languages'));
  for (const l of s.languages) {
    card.append(el('div', { class: 'mini-row' },
      el('div', { class: 'mini-main' }, el('b', { contenteditable: 'true', 'data-kind': 'language', 'data-id': l.id, 'data-prop': 'text' }, l.text)),
      el('span', { class: 'row-actions' },
        cvNoteBtn(`language:${l.id}`, l.notes),
        el('button', { class: 'x-btn', 'data-act': 'del-language', 'data-id': l.id, type: 'button', title: 'Delete language' }, '✕')
      )
    ));
  }
  card.append(el('button', { class: 'add-inline', 'data-act': 'add-language', type: 'button' }, '＋ language'));

  card.append(el('div', { class: 'mini-sub' }, 'Early career'));
  for (const e of s.earlyCareer) {
    card.append(el('div', { class: 'mini-row' },
      el('div', { class: 'mini-main' },
        el('b', { contenteditable: 'true', 'data-kind': 'early', 'data-id': e.id, 'data-prop': 'title', 'data-ph': 'Title' }, e.title),
        el('div', { class: 'what' },
          el('span', { contenteditable: 'true', 'data-kind': 'early', 'data-id': e.id, 'data-prop': 'org', 'data-ph': 'Organisation' }, e.org),
          el('span', { contenteditable: 'true', 'data-kind': 'early', 'data-id': e.id, 'data-prop': 'location', 'data-ph': 'City', 'data-sep': ', ' }, e.location),
          el('span', { contenteditable: 'true', 'data-kind': 'early', 'data-id': e.id, 'data-prop': 'start', 'data-ph': 'start', 'data-sep': ' · ' }, e.start ? cvMonthLabel(e.start) : ''),
          el('span', { contenteditable: 'true', 'data-kind': 'early', 'data-id': e.id, 'data-prop': 'end', 'data-ph': 'end', 'data-sep': ' – ' }, e.end ? cvMonthLabel(e.end) : '')
        ),
        el('div', { class: 'what', contenteditable: 'true', 'data-kind': 'early', 'data-id': e.id, 'data-prop': 'desc', 'data-ph': 'What you did…' }, e.desc)
      ),
      el('span', { class: 'row-actions' },
        cvNoteBtn(`early:${e.id}`, e.notes),
        el('button', { class: 'x-btn', 'data-act': 'del-early', 'data-id': e.id, type: 'button', title: 'Delete entry' }, '✕')
      )
    ));
  }
  card.append(el('button', { class: 'add-inline', 'data-act': 'add-early', type: 'button' }, '＋ early-career entry'));
  return card;
}

function cvProjectsCard() {
  const s = cvState.structure;
  if (!s.projects.length) return null;
  return el('div', { class: 'card' },
    el('div', { class: 'mini-head' },
      el('h3', { style: 'margin:0;font-size:16px' }, 'Projects'),
      el('span', { class: 'spacer' }),
      el('button', { class: 'add-inline', style: 'margin-top:0', 'data-act': 'add-project-global', type: 'button' }, '＋ Project')
    ),
    el('p', { class: 'hint' }, 'Pinned projects (★) appear in the CV’s “Selected projects” section. Attach projects to a role to show where you built them.'),
    ...s.projects.map((pj) =>
      el('div', { class: 'proj' },
        el('span', { class: 'proj-name', contenteditable: 'true', 'data-kind': 'project', 'data-id': pj.id, 'data-prop': 'name' }, pj.name),
        el('span', { class: 'proj-stack', contenteditable: 'true', 'data-kind': 'project', 'data-id': pj.id, 'data-prop': 'stack' }, pj.stack || ''),
        el('span', { class: 'proj-desc', contenteditable: 'true', 'data-kind': 'project', 'data-id': pj.id, 'data-prop': 'desc' }, pj.desc || ''),
        el('button', {
          class: `pin${pj.pinned ? ' on' : ''}`, 'data-act': 'toggle-pin', 'data-id': pj.id, type: 'button',
          title: pj.pinned ? 'Pinned — appears in Selected projects' : 'Pin to Selected projects',
        }, '★'),
        cvNoteBtn(`project:${pj.id}`, pj.notes),
        el('button', { class: 'proj-x', 'data-act': 'del-project', 'data-id': pj.id, type: 'button', title: 'Delete project' }, '✕')
      )
    )
  );
}

function cvRenderEdit() {
  const host = $('#cvTimeline');
  host.replaceChildren();
  $('#cvStale').hidden = !cvState.stale;
  $('#cvSaveBar').hidden = !cvState.structure;
  if (!cvState.structure) {
    host.append(cvEmptyState());
    cvRenderNotes();
    return;
  }
  const s = cvState.structure;
  host.append(cvProfileCard());

  const tl = el('div', { class: 'tl' });
  const overlaps = cvOverlaps(s);
  let lastYear = null;
  for (const co of cvSortCompanies(s)) {
    const span = cvCompanySpan(co);
    const year = span.start ? String(span.start.value).slice(0, 4) : '';
    if (year && year !== lastYear) {
      tl.append(el('div', { class: 'tl-year' }, el('span', {}, year)));
      lastYear = year;
    }
    tl.append(cvCompanyNode(co, overlaps.get(co.id)));
  }
  if (!tl.childElementCount) {
    tl.append(el('p', { class: 'hint' }, 'No companies yet — use ＋ Add → Company (or Import from Markdown).'));
  }
  host.append(tl);

  const skills = cvSkillsCard();
  if (skills) host.append(skills);
  host.append(cvEducationCard());
  const projects = cvProjectsCard();
  if (projects) host.append(projects);

  const datalist = el('datalist', { id: 'cvSkillList' },
    ...(s.skills || []).map((sk) => el('option', { value: sk.label }))
  );
  host.append(datalist);

  cvRenderNotes();
}


// ---- notes drawer ----------------------------------------------------------

function cvNoteTarget(key) {
  const s = cvState.structure;
  if (!s || !key) return null;
  if (key === 'profile') return { node: s.profile, notes: s.profile.notes, title: 'Profile', path: 'Profile › summary' };
  for (const co of s.companies) {
    if (key === `company:${co.id}`) return { node: co, notes: co.notes, title: co.name, path: `Company › ${co.name}` };
    for (const r of co.roles) {
      if (key === `role:${r.id}`) return { node: r, notes: r.notes, title: r.title, path: `${co.name} › role › ${r.title}` };
      if (key === `skills:${r.id}`) return { node: r, notes: r.skillNotes, title: `Skills — ${r.title}`, path: `${co.name} › ${r.title} › skills` };
      const bi = r.bullets.findIndex((b) => b.id === key.slice(7));
      if (key.startsWith('bullet:') && bi > -1) {
        const b = r.bullets[bi];
        const short = b.text.length > 42 ? `${b.text.slice(0, 42)}…` : b.text;
        return { node: b, notes: b.notes, title: `Bullet — ${short || '(empty)'}`, path: `${co.name} › ${r.title} › bullet ${bi + 1}` };
      }
    }
  }
  const pj = s.projects.find((x) => key === `project:${x.id}`);
  if (pj) return { node: pj, notes: pj.notes, title: `Project — ${pj.name}`, path: `Projects › ${pj.name}` };
  const ed = s.education.find((x) => key === `education:${x.id}`);
  if (ed) return { node: ed, notes: ed.notes, title: ed.degree || 'Education', path: `Education › ${ed.degree || 'entry'}` };
  const lg = s.languages.find((x) => key === `language:${x.id}`);
  if (lg) return { node: lg, notes: lg.notes, title: lg.text || 'Language', path: `Languages › ${lg.text || 'entry'}` };
  const ec = s.earlyCareer.find((x) => key === `early:${x.id}`);
  if (ec) return { node: ec, notes: ec.notes, title: ec.title || 'Early career', path: `Early career › ${ec.title || 'entry'}` };
  return null;
}

function cvNoteDate(value) {
  const d = new Date(`${value}T00:00:00`);
  if (Number.isNaN(d.getTime())) return value || 'undated';
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
}

function cvRefreshNoteBtn(key) {
  const btn = document.querySelector(`#cvTimeline [data-note="${key}"]`);
  if (!btn) return;
  const target = cvNoteTarget(key);
  const n = target ? (target.notes || []).length : 0;
  btn.classList.toggle('has', n > 0);
  btn.textContent = n ? `✏️ ${n}` : '✏️';
}

function cvRenderNotes() {
  const drawer = $('#cvNotes');
  const layout = $('#cvLayout');
  const target = cvNoteTarget(cvState.noteKey);
  if (!target) {
    drawer.hidden = true;
    layout.classList.add('no-drawer');
    return;
  }
  drawer.hidden = false;
  layout.classList.remove('no-drawer');
  $('#cvNoteTitle').textContent = target.title || 'Notes';
  $('#cvNotePath').textContent = target.path || '';
  const items = [...(target.notes || [])].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  $('#cvNoteCount').textContent = `${items.length} note${items.length === 1 ? '' : 's'}`;
  const list = $('#cvNoteList');
  list.replaceChildren();
  if (!items.length) {
    list.append(el('div', { class: 'cv-notes-empty' }, 'No notes yet — add the first one. Notes accumulate over time and stay attached to this component.'));
  }
  for (const note of items) {
    const p = el('p', { contenteditable: 'true', spellcheck: 'false' }, note.text);
    p.addEventListener('input', () => {
      note.text = p.textContent;
      cvMarkDirty();
    });
    const del = el('button', { class: 'btn ghost', style: 'font-size:11.5px;padding:2px 8px', type: 'button' }, 'Delete');
    del.addEventListener('click', async () => {
      if (!(await askConfirm('Delete note', 'Remove this note permanently?', { confirmText: 'Delete', danger: true }))) return;
      const arr = target.notes;
      const idx = arr.indexOf(note);
      if (idx > -1) arr.splice(idx, 1);
      cvMarkDirty();
      cvRenderNotes();
      cvRefreshNoteBtn(cvState.noteKey);
      toast('Note deleted');
    });
    list.append(el('div', { class: 'cv-note' },
      el('time', {}, cvNoteDate(note.date)),
      p,
      el('div', { class: 'note-tools' }, del)
    ));
  }
}

function cvOpenNotes(key) {
  cvState.noteKey = key;
  cvRenderNotes();
  document.querySelectorAll('#cvTimeline .note-btn.active').forEach((b) => b.classList.remove('active'));
  const btn = document.querySelector(`#cvTimeline [data-note="${key}"]`);
  if (btn) {
    btn.classList.add('active');
    const role = btn.closest('.role');
    const node = btn.closest('.node');
    if (node) cvSelect('company', node.dataset.coId);
    if (role) cvSelect('role', role.dataset.roleId);
  }
}

function cvAddNote() {
  const target = cvNoteTarget(cvState.noteKey);
  if (!target) return;
  const input = $('#cvNoteInput');
  const text = input.value.trim();
  if (!text) return;
  if (!Array.isArray(target.notes)) target.notes = [];
  target.notes.push({ date: new Date().toISOString().slice(0, 10), text });
  input.value = '';
  cvMarkDirty();
  cvRenderNotes();
  cvRefreshNoteBtn(cvState.noteKey);
  toast('Note added', 'success');
}

// ---- dirty state / save / import ------------------------------------------

function cvUpdateDirtyUi() {
  const revert = $('#cvRevertBtn');
  if (revert) revert.disabled = !cvState.dirty;
}

function cvMarkDirty() {
  cvState.dirty = true;
  $('#cvDirty').classList.add('unsaved');
  $('#cvDirtyText').textContent = 'Unsaved changes';
  cvUpdateDirtyUi();
}

function cvSetClean(text = 'All changes saved') {
  cvState.dirty = false;
  $('#cvDirty').classList.remove('unsaved');
  $('#cvDirtyText').textContent = text;
  cvUpdateDirtyUi();
}

// Discard unsaved edits: reload the last saved structure (see data/cv-structure.json).
async function cvRevert() {
  if (!cvState.dirty) return;
  const ok = await askConfirm(
    'Discard unsaved changes?',
    'The timeline goes back to the last saved version. Unsaved edits — including new notes — are lost.',
    { confirmText: 'Discard changes', cancelText: 'Keep editing', danger: true }
  );
  if (!ok) return;
  await loadCv();
  toast('Reverted to the last saved version');
}

async function cvSave() {
  if (!cvState.structure) return toast('Nothing to save yet — import your master CV first', 'error');
  const btn = $('#cvSaveBtn');
  setBusyBtn(btn, true);
  try {
    const res = await api('/api/cv/structure', {
      method: 'PUT',
      body: JSON.stringify({ structure: cvState.structure }),
    });
    if (res.markdown) {
      cvState.markdown = res.markdown;
      cvState.stale = false;
    }
    cvSetClean();
    cvRenderEdit();
    toast('Saved — your master CV was regenerated from the timeline', 'success');
  } catch (e) {
    toast(`Save failed: ${e.message}`, 'error');
  } finally {
    setBusyBtn(btn, false);
  }
}

async function cvImport() {
  if (
    cvState.structure &&
    !(await askConfirm(
      'Re-import from your master CV?',
      'This replaces the timeline with a fresh parse of your saved master CV. Notes stored in the timeline are lost.',
      { confirmText: 'Re-import', danger: true }
    ))
  ) return;
  try {
    const data = await api('/api/cv/structure/import', { method: 'POST' });
    cvState.structure = cvNormalize(data.structure);
    cvState.markdown = data.markdown || '';
    cvState.stale = false;
    cvState.loaded = true;
    cvState.expanded.clear();
    cvState.selected = null;
    cvSetClean();
    cvRenderEdit();
    toast('Imported from your master CV — edit, then Save to regenerate', 'success');
  } catch (e) {
    toast(`Import failed: ${e.message}`, 'error');
  }
}

async function loadCv() {
  if (cvState.loading) return;
  cvState.loading = true;
  try {
    let data = await api('/api/cv/structure');
    // First visit (no timeline yet) — adopt the existing Markdown instead of
    // making the Edit view look empty. Nothing is overwritten: the structure is
    // derived from the file and the file stays byte-identical until Save.
    if (!data.structure && String(data.markdown || '').trim()) {
      try {
        // Silent: the first-run toast already tells the user the CV is a
        // placeholder. Two toasts saying opposite things confused first users.
        data = await api('/api/cv/structure/import', { method: 'POST' });
      } catch {
        /* keep the empty state below */
      }
    }
    cvState.structure = data.structure ? cvNormalize(data.structure) : null;
    cvState.markdown = data.markdown || '';
    cvState.stale = !!data.stale;
    cvState.loaded = true;
    cvSetClean(cvState.structure ? 'All changes saved' : 'No timeline yet');
    cvRenderView();
  } catch (e) {
    toast(`CV load failed: ${e.message}`, 'error');
  } finally {
    cvState.loading = false;
  }
}

// ---- views ----------------------------------------------------------------

async function cvRenderView() {
  $('#cvViewEdit').hidden = cvState.view !== 'edit';
  $('#cvViewPreview').hidden = cvState.view !== 'preview';
  $('#cvViewRaw').hidden = cvState.view !== 'raw';
  document.querySelectorAll('#cvViewSeg button').forEach((b) =>
    b.classList.toggle('active', b.dataset.cvView === cvState.view)
  );
  const saveBar = $('#cvSaveBar');
  if (saveBar) saveBar.hidden = !cvState.structure;
  if (cvState.view === 'edit') {
    cvRenderEdit();
    return;
  }
  let markdown = cvState.markdown || '';
  if (cvState.structure) {
    try {
      const res = await api('/api/cv/render', {
        method: 'POST',
        body: JSON.stringify({ structure: cvState.structure }),
      });
      if (res.markdown !== undefined) markdown = res.markdown;
    } catch {
      /* fall back to the saved file */
    }
  }
  if (cvState.view === 'preview') {
    // The app's markdown renderer offsets headings (h2 for "#"); the CV preview
    // wants the real hierarchy, so shift them back up one level.
    $('#cvPreviewBody').innerHTML = renderMarkdown(markdown).replace(
      /<(\/?)h([234])>/g,
      (m, close, n) => `<${close}h${Number(n) - 1}>`
    );
    $('#cvPreviewHint').textContent = cvState.structure
      ? `What Save writes as your master CV${cvState.dirty ? ' — including unsaved changes' : ''}. Notes are absent by design.`
      : 'Your saved master CV — import on the Edit view to manage this as a timeline.';
  } else {
    $('#cvRawArea').value = markdown;
  }
}

// ---- selection & lookup ---------------------------------------------------

// Move a bullet within its role. `after` = insert after the target bullet.
function cvMoveBullet(roleId, bulletId, targetId, after) {
  const role = cvFind('role', roleId)?.node;
  if (!role || targetId === bulletId) return false;
  const from = role.bullets.findIndex((b) => b.id === bulletId);
  if (from < 0) return false;
  const [bullet] = role.bullets.splice(from, 1);
  let to;
  if (!targetId) {
    to = role.bullets.length;
  } else {
    const target = role.bullets.findIndex((b) => b.id === targetId);
    to = target < 0 ? role.bullets.length : target + (after ? 1 : 0);
  }
  role.bullets.splice(Math.max(0, to), 0, bullet);
  cvMarkDirty();
  cvRenderEdit();
  return true;
}

function cvSelect(kind, id) {
  cvState.selected = id ? { kind, id } : null;
  document.querySelectorAll('#cvTimeline .node.selected, #cvTimeline .role.selected').forEach((x) => x.classList.remove('selected'));
  if (!id) return;
  if (kind === 'company') {
    document.querySelector(`#cvTimeline .node[data-co-id="${id}"]`)?.classList.add('selected');
  } else if (kind === 'role') {
    const roleEl = document.querySelector(`#cvTimeline .role[data-role-id="${id}"]`);
    roleEl?.classList.add('selected');
    roleEl?.closest('.node')?.classList.add('selected');
  }
}

function cvSelectedCompany() {
  const sel = cvState.selected;
  if (!sel || !cvState.structure) return null;
  if (sel.kind === 'company') return cvState.structure.companies.find((c) => c.id === sel.id) || null;
  if (sel.kind === 'role') return cvState.structure.companies.find((c) => c.roles.some((r) => r.id === sel.id)) || null;
  return null;
}

function cvSelectedRole() {
  const sel = cvState.selected;
  if (!sel || !cvState.structure) return null;
  if (sel.kind === 'role') return cvFind('role', sel.id)?.node || null;
  return null;
}

function cvFocusField(kind, id) {
  const node = document.querySelector(`#cvTimeline [data-kind="${kind}"][data-id="${id}"]`);
  if (!node) return;
  node.focus();
  try {
    const range = document.createRange();
    range.selectNodeContents(node);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  } catch {
    /* focus only */
  }
}

function cvNewRole(title = 'New role') {
  return {
    id: cvUid('ro'),
    title,
    start: new Date().toISOString().slice(0, 7),
    end: null,
    promoted: false,
    bullets: [],
    skills: [],
    projects: [],
    notes: [],
    skillNotes: [],
  };
}

function cvNewProject(name = 'New project') {
  return { id: cvUid('pj'), name, stack: '', desc: '', link: '', pinned: false, notes: [] };
}

// ---- add menu / actions ---------------------------------------------------

function cvAdd(kind) {
  const s = cvState.structure;
  if (!s) {
    if (kind === 'import') return cvImport();
    return toast('Import your master CV first', 'error');
  }
  switch (kind) {
    case 'company': {
      const co = { id: cvUid('co'), name: 'New company', location: '', blurb: '', notes: [], roles: [cvNewRole()] };
      s.companies.push(co);
      cvMarkDirty();
      cvRenderEdit();
      cvSelect('company', co.id);
      cvFocusField('company', co.id);
      toast('Company added — edit the name');
      break;
    }
    case 'role': {
      const co = cvSelectedCompany();
      if (!co) return toast('Select a company first — click its card', 'error');
      const role = cvNewRole();
      co.roles.push(role);
      cvMarkDirty();
      cvRenderEdit();
      cvSelect('role', role.id);
      cvFocusField('role', role.id);
      toast(`Role added to ${co.name}`);
      break;
    }
    case 'bullet': {
      const role = cvSelectedRole();
      if (!role) return toast('Select a role first — click inside it', 'error');
      const b = { id: cvUid('bu'), text: 'New achievement', notes: [] };
      role.bullets.push(b);
      cvMarkDirty();
      cvRenderEdit();
      cvSelect('role', role.id);
      cvFocusField('bullet', b.id);
      toast('Bullet added');
      break;
    }
    case 'skill': {
      const role = cvSelectedRole();
      if (!role) return toast('Select a role first — click inside it', 'error');
      document.querySelector(`#cvTimeline [data-act="add-skill"][data-id="${role.id}"]`)?.click();
      break;
    }
    case 'project': {
      const role = cvSelectedRole();
      const pj = cvNewProject();
      s.projects.push(pj);
      if (role) role.projects.push(pj.id);
      cvMarkDirty();
      cvRenderEdit();
      if (role) cvSelect('role', role.id);
      cvFocusField('project', pj.id);
      toast(role ? 'Project added under the selected role' : 'Project added — attach it to a role to show where it was built');
      break;
    }
    case 'education': {
      const e = { id: cvUid('ed'), degree: 'New degree', school: '', location: '', date: '', notes: [] };
      s.education.push(e);
      cvMarkDirty();
      cvRenderEdit();
      cvFocusField('education', e.id);
      toast('Education entry added');
      break;
    }
    case 'import':
      cvImport();
      break;
    default:
      break;
  }
}

async function cvHandleAct(act, node) {
  if (act === 'import') return cvImport();
  const s = cvState.structure;
  if (!s) return;
  const id = node.dataset.id;
  switch (act) {
    case 'toggle-earlier': {
      if (cvState.expanded.has(id)) cvState.expanded.delete(id);
      else cvState.expanded.add(id);
      cvRenderEdit();
      return;
    }
    case 'add-role': {
      const co = s.companies.find((c) => c.id === id);
      if (!co) return;
      const role = cvNewRole();
      co.roles.push(role);
      cvMarkDirty();
      cvRenderEdit();
      cvSelect('role', role.id);
      cvFocusField('role', role.id);
      toast(`Role added to ${co.name}`);
      return;
    }
    case 'del-company': {
      const co = s.companies.find((c) => c.id === id);
      if (!co) return;
      if (!(await askConfirm(`Delete “${co.name}”?`, `Removes the company card and its ${co.roles.length} title(s) from the timeline.`, { confirmText: 'Delete', danger: true }))) return;
      s.companies = s.companies.filter((c) => c.id !== id);
      cvMarkDirty();
      cvRenderEdit();
      toast('Company removed');
      return;
    }
    case 'del-role': {
      const role = cvFind('role', id);
      if (!role) return;
      if (!(await askConfirm(`Delete “${role.node.title}”?`, 'Removes this title, its bullets and embedded skills/projects from the timeline.', { confirmText: 'Delete', danger: true }))) return;
      role.company.roles = role.company.roles.filter((r) => r.id !== id);
      cvMarkDirty();
      cvRenderEdit();
      toast('Title removed');
      return;
    }
    case 'toggle-promoted': {
      const role = cvFind('role', id)?.node;
      if (!role) return;
      role.promoted = !role.promoted;
      cvMarkDirty();
      cvRenderEdit();
      return;
    }
    case 'role-end-set': {
      const role = cvFind('role', id)?.node;
      if (!role) return;
      const input = el('input', { type: 'month', class: 'date-in' });
      let done = false;
      node.replaceWith(input);
      input.focus();
      input.addEventListener('change', () => {
        done = true;
        role.end = input.value || null;
        cvMarkDirty();
        cvRenderEdit();
      });
      input.addEventListener('blur', () => {
        if (!done) cvRenderEdit();
      });
      return;
    }
    case 'del-bullet': {
      const loc = cvFind('bullet', id);
      if (!loc) return;
      loc.role.bullets = loc.role.bullets.filter((b) => b.id !== id);
      cvMarkDirty();
      cvRenderEdit();
      return;
    }
    case 'add-bullet': {
      const role = cvFind('role', id)?.node;
      if (!role) return;
      const b = { id: cvUid('bu'), text: 'New achievement', notes: [] };
      role.bullets.push(b);
      cvMarkDirty();
      cvRenderEdit();
      cvSelect('role', role.id);
      cvFocusField('bullet', b.id);
      return;
    }
    case 'add-skill': {
      const role = cvFind('role', id)?.node;
      if (!role) return;
      const next = node.nextElementSibling;
      if (next && next.classList.contains('chip-input')) return;
      const input = el('input', { class: 'chip-input', placeholder: 'skill name…', list: 'cvSkillList' });
      let done = false;
      node.after(input);
      input.focus();
      const finish = (commit) => {
        if (done) return;
        done = true;
        const label = input.value.trim();
        if (!commit || !label) {
          input.remove();
          return;
        }
        let sk = (cvState.structure.skills || []).find((x) => x.label.toLowerCase() === label.toLowerCase());
        if (!sk) {
          sk = { id: cvUid('sk'), label, category: 'General' };
          cvState.structure.skills.push(sk);
        }
        if (!role.skills.includes(sk.id)) role.skills.push(sk.id);
        cvMarkDirty();
        cvRenderEdit();
        toast(`Added “${sk.label}”${sk.category === 'General' ? ' (pool category: General)' : ''}`);
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          finish(true);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          finish(false);
        }
      });
      input.addEventListener('blur', () => finish(true));
      return;
    }
    case 'detach-skill': {
      const role = cvFind('role', node.dataset.role)?.node;
      if (!role) return;
      role.skills = role.skills.filter((x) => x !== id);
      cvMarkDirty();
      cvRenderEdit();
      return;
    }
    case 'del-skill': {
      const sk = cvSkillById(id);
      if (!sk) return;
      if (!(await askConfirm(`Remove “${sk.label}”?`, 'Removes it from Technical skills and every role that uses it.', { confirmText: 'Remove', danger: true }))) return;
      s.skills = s.skills.filter((x) => x.id !== id);
      for (const co of s.companies) for (const r of co.roles) r.skills = r.skills.filter((x) => x !== id);
      cvMarkDirty();
      cvRenderEdit();
      toast(`Removed “${sk.label}”`);
      return;
    }
    case 'toggle-pin': {
      const pj = cvProjectById(id);
      if (!pj) return;
      pj.pinned = !pj.pinned;
      cvMarkDirty();
      cvRenderEdit();
      toast(pj.pinned ? `Pinned “${pj.name}” to Selected projects` : `Unpinned “${pj.name}”`);
      return;
    }
    case 'add-project': {
      const role = cvFind('role', id)?.node;
      if (!role) return;
      const pj = cvNewProject();
      s.projects.push(pj);
      role.projects.push(pj.id);
      cvMarkDirty();
      cvRenderEdit();
      cvSelect('role', role.id);
      cvFocusField('project', pj.id);
      toast('Project added under this role');
      return;
    }
    case 'add-project-global': {
      const pj = cvNewProject();
      s.projects.push(pj);
      cvMarkDirty();
      cvRenderEdit();
      cvFocusField('project', pj.id);
      toast('Project added — pin it (★) to include it in the CV');
      return;
    }
    case 'detach-project': {
      const role = cvFind('role', node.dataset.role)?.node;
      if (!role) return;
      role.projects = role.projects.filter((x) => x !== id);
      cvMarkDirty();
      cvRenderEdit();
      return;
    }
    case 'del-project': {
      const pj = cvProjectById(id);
      if (!pj) return;
      if (!(await askConfirm(`Delete “${pj.name}”?`, 'Removes it from the project list and every role.', { confirmText: 'Delete', danger: true }))) return;
      s.projects = s.projects.filter((x) => x.id !== id);
      for (const co of s.companies) for (const r of co.roles) r.projects = r.projects.filter((x) => x !== id);
      cvMarkDirty();
      cvRenderEdit();
      toast('Project deleted');
      return;
    }
    case 'add-target-role': {
      cvState.structure.profile.targetRoles.push('New target role');
      cvMarkDirty();
      cvRenderEdit();
      cvFocusLastField('profile.targetRoles');
      return;
    }
    case 'del-target-role': {
      cvState.structure.profile.targetRoles.splice(Number(id), 1);
      cvMarkDirty();
      cvRenderEdit();
      return;
    }
    case 'add-competency': {
      cvState.structure.profile.competencies.push({ label: 'New competency', detail: '' });
      cvMarkDirty();
      cvRenderEdit();
      cvFocusLastField('profile.competencies', '.label');
      return;
    }
    case 'del-competency': {
      cvState.structure.profile.competencies.splice(Number(id), 1);
      cvMarkDirty();
      cvRenderEdit();
      return;
    }
    case 'add-education': {
      const e = { id: cvUid('ed'), degree: 'New degree', school: '', location: '', date: '', notes: [] };
      s.education.push(e);
      cvMarkDirty();
      cvRenderEdit();
      cvFocusField('education', e.id);
      return;
    }
    case 'del-education': {
      const ed = s.education.find((x) => x.id === id);
      if (!ed) return;
      if (!(await askConfirm(`Delete “${ed.degree || 'education entry'}”?`, 'Removes it from the Education section of the CV.', { confirmText: 'Delete', danger: true }))) return;
      s.education = s.education.filter((x) => x.id !== id);
      cvMarkDirty();
      cvRenderEdit();
      toast('Education entry removed');
      return;
    }
    case 'add-language': {
      const l = { id: cvUid('lg'), text: 'New language', notes: [] };
      s.languages.push(l);
      cvMarkDirty();
      cvRenderEdit();
      cvFocusField('language', l.id);
      return;
    }
    case 'del-language': {
      s.languages = s.languages.filter((x) => x.id !== id);
      cvMarkDirty();
      cvRenderEdit();
      return;
    }
    case 'add-early': {
      const e = { id: cvUid('ec'), title: 'New role', org: '', location: '', start: '', end: '', desc: '', notes: [] };
      s.earlyCareer.push(e);
      cvMarkDirty();
      cvRenderEdit();
      cvFocusField('early', e.id);
      return;
    }
    case 'del-early': {
      s.earlyCareer = s.earlyCareer.filter((x) => x.id !== id);
      cvMarkDirty();
      cvRenderEdit();
      return;
    }
    default:
      return;
  }
}

function cvFocusLastField(pathPrefix, suffix = '') {
  const extra = suffix ? `[data-field$="${suffix}"]` : '';
  const nodes = document.querySelectorAll(`#cvTimeline [data-field^="${pathPrefix}."]${extra}`);
  const last = nodes[nodes.length - 1];
  if (!last) return;
  last.focus();
  try {
    const range = document.createRange();
    range.selectNodeContents(last);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  } catch {
    /* noop */
  }
}

function cvSetPath(obj, path, value) {
  const parts = String(path).split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = /^\d+$/.test(parts[i]) ? Number(parts[i]) : parts[i];
    cur = cur?.[key];
    if (cur === undefined || cur === null) return;
  }
  const last = parts[parts.length - 1];
  cur[/^\d+$/.test(last) ? Number(last) : last] = value;
}

// ---- bindings -------------------------------------------------------------

function bindCv() {
  const panel = $('#tab-cv');
  if (!panel) return;

  // Add dropdown
  const addBtn = $('#cvAddBtn');
  const addMenu = $('#cvAddMenu');
  addBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = addMenu.hidden;
    addMenu.hidden = !open;
    addBtn.setAttribute('aria-expanded', String(open));
  });
  document.addEventListener('click', (e) => {
    if (!addMenu.hidden && !addMenu.contains(e.target) && e.target !== addBtn) {
      addMenu.hidden = true;
      addBtn.setAttribute('aria-expanded', 'false');
    }
  });
  addMenu.addEventListener('click', (e) => {
    const item = e.target.closest('[data-cv-add]');
    if (!item) return;
    addMenu.hidden = true;
    addBtn.setAttribute('aria-expanded', 'false');
    cvAdd(item.dataset.cvAdd);
  });

  // View switch
  $('#cvViewSeg').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cv-view]');
    if (!btn) return;
    cvState.view = btn.dataset.cvView;
    cvRenderView();
  });

  $('#cvSaveBtn').addEventListener('click', cvSave);
  $('#cvRevertBtn').addEventListener('click', cvRevert);
  $('#cvReimportBtn').addEventListener('click', cvImport);
  $('#cvNotesClose').addEventListener('click', () => {
    cvState.noteKey = null;
    cvRenderNotes();
  });
  $('#cvNoteAdd').addEventListener('click', cvAddNote);
  $('#cvNoteInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      cvAddNote();
    }
  });

  // Inline editing (contenteditable)
  panel.addEventListener('input', (e) => {
    const t = e.target;
    if (!t.isContentEditable) return;
    if (t.dataset.field) {
      cvSetPath(cvState.structure, t.dataset.field, t.textContent);
      cvMarkDirty();
      return;
    }
    const { kind, id, prop } = t.dataset;
    if (!kind || !id || !prop) return;
    const loc = cvFind(kind, id);
    if (!loc) return;
    loc.node[prop] = t.textContent;
    if (kind === 'company' && prop === 'name') {
      const logo = t.closest('.co-head')?.querySelector('.co-logo');
      if (logo) logo.textContent = cvInitials(t.textContent);
    }
    cvMarkDirty();
  });

  // Month pickers
  panel.addEventListener('change', (e) => {
    const t = e.target;
    const act = t.dataset.act;
    if (act !== 'role-start' && act !== 'role-end') return;
    const role = cvFind('role', t.dataset.id)?.node;
    if (!role) return;
    if (act === 'role-start') role.start = t.value;
    else role.end = t.value || null;
    cvMarkDirty();
    cvRenderEdit();
  });

  // Clicks: notes, actions, selection
  panel.addEventListener('click', async (e) => {
    const noteBtn = e.target.closest('[data-note]');
    if (noteBtn && panel.contains(noteBtn)) {
      e.preventDefault();
      cvOpenNotes(noteBtn.dataset.note);
      return;
    }
    const actEl = e.target.closest('[data-act]');
    if (actEl && panel.contains(actEl)) {
      e.preventDefault();
      await cvHandleAct(actEl.dataset.act, actEl);
      return;
    }
    const roleEl = e.target.closest('.role[data-role-id]');
    if (roleEl) {
      cvSelect('role', roleEl.dataset.roleId);
      return;
    }
    const nodeEl = e.target.closest('.node[data-co-id]');
    if (nodeEl) cvSelect('company', nodeEl.dataset.coId);
  });

  // ---- bullet drag & drop (same role only) ----
  let dragging = null; // { roleId, bulletId }
  const clearDropHints = () => {
    panel.querySelectorAll('#cvTimeline li.drop-before, #cvTimeline li.drop-after')
      .forEach((li) => li.classList.remove('drop-before', 'drop-after'));
  };

  panel.addEventListener('dragstart', (e) => {
    const handle = e.target.closest?.('.drag-handle');
    if (!handle) return;
    const li = handle.closest('li[data-bullet-id]');
    if (!li) return;
    dragging = { roleId: li.dataset.roleId, bulletId: li.dataset.bulletId };
    li.classList.add('dragging');
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', dragging.bulletId); } catch {}
      try { e.dataTransfer.setDragImage(li, 24, 12); } catch {}
    }
  });

  panel.addEventListener('dragover', (e) => {
    if (!dragging) return;
    const li = e.target.closest?.('li[data-bullet-id]');
    if (!li || li.dataset.roleId !== dragging.roleId) return;
    if (li.dataset.bulletId === dragging.bulletId) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    const r = li.getBoundingClientRect();
    const after = e.clientY > r.top + r.height / 2;
    clearDropHints();
    li.classList.add(after ? 'drop-after' : 'drop-before');
  });

  panel.addEventListener('drop', (e) => {
    if (!dragging) return;
    const li = e.target.closest?.('li[data-bullet-id]');
    e.preventDefault();
    if (li && li.dataset.roleId === dragging.roleId && li.dataset.bulletId !== dragging.bulletId) {
      const r = li.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      cvMoveBullet(dragging.roleId, dragging.bulletId, li.dataset.bulletId, after);
    }
    dragging = null;
    clearDropHints();
  });

  panel.addEventListener('dragend', () => {
    dragging = null;
    clearDropHints();
    panel.querySelectorAll('#cvTimeline li.dragging').forEach((li) => li.classList.remove('dragging'));
  });

  // Keyboard reorder: Alt+↑ / Alt+↓ while a bullet is focused.
  panel.addEventListener('keydown', (e) => {
    if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    const li = e.target.closest?.('li[data-bullet-id]');
    if (!li) return;
    e.preventDefault();
    const role = cvFind('role', li.dataset.roleId)?.node;
    if (!role) return;
    const idx = role.bullets.findIndex((b) => b.id === li.dataset.bulletId);
    const next = e.key === 'ArrowUp' ? idx - 1 : idx + 1;
    if (idx < 0 || next < 0 || next >= role.bullets.length) return;
    const [b] = role.bullets.splice(idx, 1);
    role.bullets.splice(next, 0, b);
    cvMarkDirty();
    cvRenderEdit();
    cvFocusField('bullet', b.id);
  });

  // Ctrl/Cmd+S saves while the CV tab is open.
  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 's') return;
    const tab = $('#tab-cv');
    if (!tab || !tab.classList.contains('active')) return;
    e.preventDefault();
    cvSave();
  });

  window.addEventListener('beforeunload', (e) => {
    if (!cvState.dirty) return;
    e.preventDefault();
    e.returnValue = '';
  });
}

// ------------------------------------------------------------------ boot
// Tab routes: /vacancies, /documents (alias /docs), /cv, /settings. The server
// serves index.html for these; we sync the visible tab to the URL.
const TAB_ROUTES = { vacancies: '/vacancies', docs: '/documents', cv: '/cv', settings: '/settings' };
const ROUTE_ALIASES = { '/': 'vacancies', '/vacancies': 'vacancies', '/documents': 'docs', '/docs': 'docs', '/cv': 'cv', '/settings': 'settings' };

function showTab(name, { push = true } = {}) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${name}`));
  if (push) {
    const route = TAB_ROUTES[name] || '/vacancies';
    if (location.pathname !== route) history.pushState({ tab: name }, '', route);
  }
  // The CV timeline loads lazily on first visit.
  if (name === 'cv' && !cvState.loaded) loadCv();
}

function bindTabs() {
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => showTab(tab.dataset.tab));
  });
  // Back/forward buttons follow the tab history.
  window.addEventListener('popstate', () => {
    showTab(ROUTE_ALIASES[location.pathname] || 'vacancies', { push: false });
  });
  // Initial tab from the URL (deep-link support).
  showTab(ROUTE_ALIASES[location.pathname] || 'vacancies', { push: false });
}

function bindToolbar() {
  let t;
  $('#searchInput').addEventListener('input', (e) => {
    clearTimeout(t);
    t = setTimeout(() => {
      state.filter.q = e.target.value.trim();
      loadVacancies();
    }, 250);
  });
  $('#sourceFilter').addEventListener('change', (e) => {
    state.filter.source = e.target.value;
    loadVacancies();
  });
  $('#starredOnly').addEventListener('change', (e) => {
    state.filter.starred = e.target.checked;
    loadVacancies();
  });
  $('#hideFlagged').addEventListener('change', (e) => {
    state.filter.hideFlagged = e.target.checked;
    loadVacancies();
  });
  $('#sortSelect').addEventListener('change', (e) => {
    state.filter.sort = e.target.value;
    loadVacancies();
  });
  $('#fitFilter').addEventListener('change', (e) => {
    state.filter.minfit = e.target.value;
    loadVacancies();
  });
  $('#scrapBtn').addEventListener('click', async () => {
    const thr = state.filter.minfit;
    if (!thr) {
      toast('Pick a "Fit ≥" threshold first — jobs below it will be deleted', 'error');
      return;
    }
    if (!(await askConfirm('Scrap vacancies', `Permanently delete ALL vacancies with fit < ${thr}?\n\nThey stay deleted on future fetches only if sources still list them. Generated CVs/letters are kept.`, { confirmText: 'Scrap', cancelText: 'Cancel', danger: true }))) return;
    const btn = $('#scrapBtn');
    btn.disabled = true;
    btn.textContent = '🗑 Scraping…';
    try {
      const { removed, remaining } = await api('/api/vacancies/prune', {
        method: 'POST',
        body: JSON.stringify({ minfit: thr }),
      });
      toast(`Scrapped ${removed} vacancies below fit ${thr} — ${remaining} left`, 'success');
      await loadVacancies();
    } catch (e) {
      toast(`Scrap failed: ${e.message}`, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '🗑 Scrap below';
    }
  });

  $('#fetchBtn').addEventListener('click', runFetchUpdate);

  $('#fetchCancelBtn')?.addEventListener('click', async () => {
    const ok = await askConfirm(
      'Cancel update?',
      'Stop the current vacancy update? Jobs already processed will be kept.',
      { confirmText: 'Yes, cancel', cancelText: 'No, keep running', danger: true }
    );
    if (!ok) return;
    try {
      await api('/api/vacancies/fetch/cancel', { method: 'POST' });
    } catch (e) {
      // Fall back to aborting the client stream if the server call fails.
      if (fetchAbortController) {
        try { fetchAbortController.abort(); } catch {}
      }
    }
  });
}

// ------------------------------------------------------- fetch progress UI
// POST /api/vacancies/fetch streams Server-Sent Events:
//   start → step* (inside a source) → source* (one settled) → review → done
// Everything lands in this panel so the wait is never a black box, and the
// final counts stay on screen afterwards (restored from localStorage too).

const FETCH_KEY = 'jobhunt-last-fetch';
const fetchUi = { names: [], states: new Map(), startedAt: 0, phase: '', checking: 0, timer: null };

const fetchLabel = (name) => SOURCE_LABELS[name]?.label || name;
const fetchState = (name) => fetchUi.states.get(name) || { state: 'wait' };
const fetchSet = (name, s) => fetchUi.states.set(name, s);
const fetchDoneCount = () =>
  fetchUi.names.filter((n) => ['ok', 'err'].includes(fetchState(n).state)).length;

function fetchDetail(s) {
  if (s.state === 'wait') return 'queued';
  if (s.state === 'err') return s.error || 'failed';
  if (s.state === 'ok') return s.detail || '';
  if (s.phase === 'details' && s.total) return `reading details ${s.done}/${s.total}`;
  if (s.phase === 'listing' && s.total) return `listing ${s.done}/${s.total}`;
  if (s.phase === 'listing') return 'listing jobs…';
  return 'working…';
}

function renderFetchSources() {
  const box = $('#fetchSources');
  box.innerHTML = '';
  for (const name of fetchUi.names) {
    const s = fetchState(name);
    box.append(
      el(
        'div',
        { class: `fetch-src ${s.state}` },
        el('span', { class: 'fetch-src-dot' }),
        el('span', { class: 'fetch-src-name', text: fetchLabel(name) }),
        el('span', { class: 'fetch-src-detail', text: fetchDetail(s) })
      )
    );
  }
}

/** Coalesce bursts of step events into one DOM rebuild per event-loop turn. */
let fetchRenderQueued = false;
function scheduleFetchRender() {
  if (fetchRenderQueued) return;
  fetchRenderQueued = true;
  setTimeout(() => {
    fetchRenderQueued = false;
    renderFetchSources();
  }, 0);
}

function fetchTick() {
  if (fetchUi.phase === 'review') {
    $('#fetchMeta').textContent = `Reviewing ${fetchUi.checking} stored "new" jobs…`;
    $('#fetchStatus').textContent = 'Reviewing list…';
    return;
  }
  const secs = Math.max(0, Math.round((Date.now() - fetchUi.startedAt) / 1000));
  const doneN = fetchDoneCount();
  const total = fetchUi.names.length;
  $('#fetchMeta').textContent = `${secs}s · ${doneN}/${total} sources finished`;
  $('#fetchStatus').textContent = `Updating… ${doneN}/${total} · ${secs}s`;
}

function fetchStartTimer() {
  fetchStopTimer();
  fetchTick();
  fetchUi.timer = setInterval(fetchTick, 1000);
}

function fetchStopTimer() {
  if (fetchUi.timer) clearInterval(fetchUi.timer);
  fetchUi.timer = null;
}

function fetchBegin() {
  if (fetchPollTimer) { clearInterval(fetchPollTimer); fetchPollTimer = null; }
  // Progress lives on the Vacancies tab — go there so the wait is visible
  // even when Update is clicked from Settings/Documents.
  showTab('vacancies', { push: false });
  $('#fetchPanel').hidden = false;
  $('#fetchTitle').textContent = 'Updating vacancies…';
  $('#fetchSummary').hidden = true;
  $('#fetchSummary').innerHTML = '';
  fetchUi.names = [];
  fetchUi.states = new Map();
  fetchUi.startedAt = Date.now();
  fetchUi.phase = 'run';
  fetchUi.checking = 0;
  renderFetchSources();
  fetchStartTimer();
  const cancelBtn = $('#fetchCancelBtn');
  if (cancelBtn) cancelBtn.hidden = false;
}

function fetchOnEvent(event, data) {
  if (event === 'start') {
    fetchUi.names = data.sources || [];
    fetchUi.startedAt = data.startedAt || fetchUi.startedAt;
    scheduleFetchRender();
  } else if (event === 'step') {
    const s = fetchState(data.name);
    fetchSet(data.name, {
      ...s,
      state: 'run',
      phase: data.phase,
      done: data.done,
      total: data.total,
    });
    scheduleFetchRender();
  } else if (event === 'source') {
    fetchSet(
      data.name,
      data.error
        ? { state: 'err', error: data.error }
        : { state: 'ok', detail: `${data.fetched} fetched · ${data.added} added` }
    );
    scheduleFetchRender();
  } else if (event === 'review') {
    fetchUi.phase = 'review';
    fetchUi.checking = data.checking || 0;
    fetchTick();
  }
}

/** Render the final result: per-source rows + added/removed/filtered counts. */
function fetchDone(d, { restore = false } = {}) {
  fetchStopTimer();
  fetchUi.phase = 'done';
  const cancelBtn = $('#fetchCancelBtn');
  if (cancelBtn) cancelBtn.hidden = true;
  const results = Array.isArray(d.results) ? d.results : [];
  const errs = results.filter((r) => r.error);
  const at = new Date(d.fetchedAt || Date.now()).toLocaleTimeString();
  const took = Math.round((d.durationMs || 0) / 1000);

  $('#fetchPanel').hidden = false;
  $('#fetchTitle').textContent = restore ? 'Last update' : 'Update complete';
  $('#fetchMeta').textContent = `Last updated ${at}${took ? ` · took ${took}s` : ''}`;
  $('#fetchStatus').textContent = `Last updated ${at}`;

  fetchUi.names = results.map((r) => r.name);
  fetchUi.states = new Map(
    results.map((r) => [
      r.name,
      r.error
        ? { state: 'err', error: r.error }
        : { state: 'ok', detail: `${r.fetched} fetched · ${r.added} added` },
    ])
  );
  renderFetchSources();

  const stats = [
    { n: d.added, label: 'added', cls: 'up' },
    { n: d.reviewed, label: 'removed — no longer fit', cls: 'down' },
    { n: d.skipped, label: `filtered below fit ${d.minFit}`, cls: '' },
    { n: d.flagged, label: 'rejected — sharia screen / your reasons', cls: '' },
  ];
  const row = el('div', { class: 'fetch-stats' });
  for (const s of stats) {
    row.append(
      el('span', { class: `fetch-stat ${s.cls}` }, el('b', { text: String(s.n ?? 0) }), ` ${s.label}`)
    );
  }

  const scanned = results.reduce((n, r) => n + (r.fetched || 0), 0);
  const box = $('#fetchSummary');
  box.hidden = false;
  box.innerHTML = '';
  box.append(row);
  box.append(
    el(
      'div',
      { class: 'hint' },
      `${scanned} postings scanned across ${results.length} sources` +
        (errs.length ? ` · ${errs.length} source(s) failed` : '')
    )
  );
  if (errs.length) {
    box.append(
      el('div', {
        class: 'fetch-errors',
        text: `Failed: ${errs.map((e) => `${fetchLabel(e.name)} (${e.error})`).join(', ')}`,
      })
    );
  }
  if (!restore) {
    try {
      localStorage.setItem(FETCH_KEY, JSON.stringify(d));
    } catch {
      /* private mode — the summary just won't survive a reload */
    }
  }
}

/** Render the cancelled state. */
function fetchCancelled(d) {
  fetchStopTimer();
  fetchUi.phase = 'done';
  const cancelBtn = $('#fetchCancelBtn');
  if (cancelBtn) cancelBtn.hidden = true;
  $('#fetchPanel').hidden = false;
  $('#fetchTitle').textContent = 'Update cancelled';
  const took = d?.durationMs ? Math.round(d.durationMs / 1000) : 0;
  $('#fetchMeta').textContent = took ? `Cancelled after ${took}s` : 'Cancelled';
  $('#fetchStatus').textContent = 'Cancelled';
  if (Array.isArray(d?.results)) {
    fetchUi.names = d.results.map((r) => r.name);
    fetchUi.states = new Map(
      d.results.map((r) => [
        r.name,
        r.error && r.error !== 'cancelled'
          ? { state: 'err', error: r.error }
          : r.error === 'cancelled'
          ? { state: 'err', error: 'cancelled' }
          : { state: 'ok', detail: `${r.fetched} fetched · ${r.added} added` },
      ])
    );
    renderFetchSources();
  }
}

function askConfirm(title, message, opts = {}) {
  const {
    confirmText = 'Confirm',
    cancelText = 'Cancel',
    danger = false,
    confirmClass = null,
  } = opts;
  return new Promise((resolve) => {
    $('#confirmTitle').textContent = title;
    $('#confirmMessage').textContent = message;
    const modal = $('#confirmModal');
    const yes = $('#confirmYesBtn');
    const no = $('#confirmNoBtn');
    yes.textContent = confirmText;
    no.textContent = cancelText;
    yes.className = `btn ${confirmClass || (danger ? 'danger' : 'primary')}`;
    no.className = 'btn ghost';
    modal.classList.toggle('danger', !!danger);
    modal.hidden = false;
    try { (danger ? no : yes).focus(); } catch {}

    let settled = false;
    const cleanup = (val) => {
      if (settled) return;
      settled = true;
      modal.hidden = true;
      yes.removeEventListener('click', onYes);
      no.removeEventListener('click', onNo);
      modal.removeEventListener('click', onBackdrop);
      document.removeEventListener('keydown', onKey);
      resolve(val);
    };
    const onYes = () => cleanup(true);
    const onNo = () => cleanup(false);
    const onBackdrop = (e) => {
      if (e.target === modal) cleanup(false);
    };
    const onKey = (e) => {
      if (modal.hidden) return;
      if (e.key === 'Escape') { e.preventDefault(); cleanup(false); }
    };
    yes.addEventListener('click', onYes);
    no.addEventListener('click', onNo);
    modal.addEventListener('click', onBackdrop);
    document.addEventListener('keydown', onKey);
  });
}

/** Read a text/event-stream body, dispatching each event to onEvent. */
async function readSse(res, onEvent) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) !== -1) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      let event = 'message';
      let data = '';
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data += line.slice(5).trim();
      }
      if (data) onEvent(event, data);
    }
  }
}

let fetchAbortController = null;

async function runFetchUpdate() {
  const btn = $('#fetchBtn');
  setBusyBtn(btn, true);
  btn.querySelector('.btn-label').textContent = 'Fetching…';
  fetchBegin();
  fetchAbortController = new AbortController();
  let streamError = null;
  let result = null;
  let cancelled = false;
  try {
    const res = await fetch('/api/vacancies/fetch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: fetchAbortController.signal,
    });
    if (!res.ok || !res.body) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    await readSse(res, (event, raw) => {
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        return;
      }
      if (event === 'done') result = data;
      else if (event === 'cancelled') {
        cancelled = true;
        fetchCancelled(data);
      } else if (event === 'error') streamError = data.message || 'Update failed';
      else fetchOnEvent(event, data);
    });
    if (cancelled) {
      // already rendered by fetchCancelled
    } else if (streamError) {
      throw new Error(streamError);
    } else if (!result) {
      throw new Error('The update stream ended unexpectedly');
    } else {
      fetchDone(result);
      toast(
        `Added ${result.added} · removed ${result.reviewed}` +
          (result.skipped ? ` · filtered ${result.skipped}` : '') +
          (result.flagged ? ` · flagged ${result.flagged}` : ''),
        'success'
      );
      await loadVacancies();
    }
  } catch (e) {
    const wasCancelled = cancelled || fetchAbortController?.signal.aborted;
    if (wasCancelled) {
      fetchCancelled({ durationMs: Date.now() - fetchUi.startedAt });
    } else {
      fetchStopTimer();
      $('#fetchTitle').textContent = 'Update failed';
      $('#fetchMeta').textContent = '';
      $('#fetchStatus').textContent = '';
      const box = $('#fetchSummary');
      box.hidden = false;
      box.innerHTML = '';
      box.append(el('div', { class: 'fetch-errors', text: e.message }));
      toast(`Update failed: ${e.message}`, 'error');
    }
  } finally {
    const cancelBtn = $('#fetchCancelBtn');
    if (cancelBtn) cancelBtn.hidden = true;
    setBusyBtn(btn, false);
    btn.querySelector('.btn-label').textContent = 'Update vacancies';
    fetchAbortController = null;
  }
}

/** Show the previous run's result after a reload. */
function restoreFetchPanel() {
  let d = null;
  try {
    d = JSON.parse(localStorage.getItem(FETCH_KEY) || 'null');
  } catch {
    return;
  }
  if (!d || !d.fetchedAt || !Array.isArray(d.results) || !d.results.length) return;
  fetchDone(d, { restore: true });
}

let fetchPollTimer = null;

async function reconnectFetchIfNeeded() {
  const st = await api('/api/vacancies/fetch/status');
  if (!st.running) return;
  const btn = $('#fetchBtn');
  setBusyBtn(btn, true);
  btn.querySelector('.btn-label').textContent = 'Fetching…';
  $('#fetchPanel').hidden = false;
  $('#fetchTitle').textContent = 'Updating vacancies…';
  $('#fetchSummary').hidden = true;
  $('#fetchSummary').innerHTML = '';
  fetchUi.names = [];
  fetchUi.states = new Map();
  fetchUi.startedAt = st.startedAt || Date.now();
  fetchUi.phase = 'run';
  fetchUi.checking = 0;
  renderFetchSources();
  fetchStartTimer();
  const cancelBtn = $('#fetchCancelBtn');
  if (cancelBtn) cancelBtn.hidden = false;
  const baseline = Date.now();
  startFetchPolling(baseline);
}

function startFetchPolling(baseline) {
  if (fetchPollTimer) clearInterval(fetchPollTimer);
  fetchPollTimer = setInterval(async () => {
    try {
      const st = await api('/api/vacancies/fetch/status');
      if (st.running) return;
      clearInterval(fetchPollTimer);
      fetchPollTimer = null;
      const btn = $('#fetchBtn');
      setBusyBtn(btn, false);
      btn.querySelector('.btn-label').textContent = 'Update vacancies';
      const cancelBtn = $('#fetchCancelBtn');
      if (cancelBtn) cancelBtn.hidden = true;
      if (st.result && st.result.fetchedAt && st.result.fetchedAt > baseline) {
        if (st.result.cancelled) {
          fetchCancelled(st.result);
          toast('Update cancelled', 'info');
        } else {
          fetchDone(st.result);
          toast(
            `Added ${st.result.added} · removed ${st.result.reviewed}` +
              (st.result.skipped ? ` · filtered ${st.result.skipped}` : '') +
              (st.result.flagged ? ` · flagged ${st.result.flagged}` : ''),
            'success'
          );
        }
        await loadVacancies();
      } else {
        fetchStopTimer();
      }
    } catch (e) {
      /* keep polling */
    }
  }, 2000);
}

function bindSettings() {
  $('#aiOnboardingAdd')?.addEventListener('click', () => {
    showTab('settings');
    openProviderForm();
  });
  $('#aiOnboardingLater')?.addEventListener('click', () => {
    localStorage.setItem('jobhunt-ai-onboarding-dismissed', '1');
    const onboarding = $('#aiOnboarding');
    if (onboarding) onboarding.hidden = true;
  });
  $('#aiAddBtn').addEventListener('click', () => openProviderForm());
  $('#aiKind').addEventListener('change', toggleProviderKind);
  $('#aiVerifyBtn').addEventListener('click', verifyProvider);
  $('#aiProviderForm').addEventListener('submit', saveProvider);
  $('#aiCancelBtn').addEventListener('click', closeProviderForm);

  $('#saveLocBtn').addEventListener('click', async () => {
    const btn = $('#saveLocBtn');
    setBusyBtn(btn, true);
    try {
      const { location, onsiteCities, fetchMinFit } = await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({
          location: $('#locationInput').value,
          onsiteCities: $('#onsiteInput').value,
          fetchMinFit: Number($('#fetchFitInput').value),
        }),
      });
      state.settings.location = location;
      state.settings.onsiteCities = onsiteCities;
      state.settings.fetchMinFit = fetchMinFit;
      toast(`Saved — location: ${location || '(not set)'}, fetch filter: fit ≥ ${fetchMinFit}`, 'success');
      loadVacancies();
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      setBusyBtn(btn, false);
    }
  });

  $('#cvStandaloneBtn').addEventListener('click', (e) =>
    standaloneGenerate(e.currentTarget)
  );
}

function bindDocs() {
  $('#docKindFilter').addEventListener('change', (e) => {
    state.docFilter = e.target.value;
    renderDocs();
  });
}

function bindModal() {
  $('#modalClose').addEventListener('click', () => ($('#modal').hidden = true));
  $('#modal').addEventListener('click', (e) => {
    if (e.target === $('#modal')) $('#modal').hidden = true;
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') $('#modal').hidden = true;
  });
  $('#modalCopy').addEventListener('click', async (e) => {
    if (!state.modalDoc) return;
    await navigator.clipboard.writeText(state.modalDoc.content || '');
    const b = e.target;
    b.textContent = 'Copied ✓';
    setTimeout(() => (b.textContent = 'Copy'), 1500);
  });
  $('#modalDownload').addEventListener('click', () => {
    const d = state.modalDocs[state.modalIndex];
    if (d) downloadDoc(d.doc);
  });
}

const chatHistory = [];

function appendChat(role, text) {
  const box = $('#chatMessages');
  const msg = el('div', { class: `chat-msg ${role}` });
  msg.textContent = text;
  box.append(msg);
  box.scrollTop = box.scrollHeight;
  return msg;
}

function bindChat() {
  const fab = $('#chatFab');
  const panel = $('#chatPanel');
  const closeBtn = $('#chatClose');
  const input = $('#chatInput');
  const sendBtn = $('#chatSend');

  const toggle = () => {
    if (!panel) return;
    panel.hidden = !panel.hidden;
    if (!panel.hidden) input?.focus();
  };
  fab?.addEventListener('click', toggle);
  closeBtn?.addEventListener('click', () => {
    if (panel) panel.hidden = true;
  });

  const send = async () => {
    const text = (input?.value || '').trim();
    if (!text) return;
    if (input) input.value = '';
    appendChat('user', text);
    chatHistory.push({ role: 'user', content: text });
    const typing = appendChat('assistant', '…');
    setBusyBtn(sendBtn, true);
    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: text, history: chatHistory.slice(-10) }),
      });
      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      let acc = '';
      let streamError = null;
      let finalAnswer = null;
      await readSse(res, (event, raw) => {
        let data;
        try { data = JSON.parse(raw); } catch { return; }
        if (event === 'chunk') {
          acc += data.text || '';
          typing.textContent = acc || '…';
        } else if (event === 'done') {
          finalAnswer = data.answer || acc;
          typing.textContent = finalAnswer || '(no response)';
        } else if (event === 'error') {
          streamError = data.message || 'Chat failed';
        }
      });
      if (streamError) throw new Error(streamError);
      const answer = finalAnswer || acc || '(no response)';
      typing.textContent = answer;
      typing.classList.remove('err');
      chatHistory.push({ role: 'assistant', content: answer });
    } catch (e) {
      typing.textContent = `Error: ${e.message}`;
      typing.classList.add('err');
    } finally {
      setBusyBtn(sendBtn, false);
    }
  };
  sendBtn?.addEventListener('click', send);
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });
}

async function boot() {
  applyTheme(document.documentElement.dataset.theme || 'dark');

  // 1) Session + core data FIRST. An expired session must hand off to Zeal
  //    Account even if a UI binding below fails (e.g. a browser holding a
  //    stale cached bundle against a newer HTML shell).
  await loadAuth();
  try {
    await loadSettings();
    const { content } = await api('/api/cv/master');
    if (!String(content || '').trim() || content.includes('[Your Name]')) {
      toast('Your CV is still the placeholder template — open the CV tab and replace it (generation and fit scores read it).');
    }
  } catch (e) {
    // api() already navigated to /auth/login on a 401; don't keep wiring a
    // page that is on its way out.
    if (/sign-in required|unauthorized/i.test(e.message)) return;
    toast(`Setup error: ${e.message}`, 'error');
  }

  // 2) UI wiring, isolated per binder: one missing element must never block
  //    the session gate above.
  for (const bind of [
    bindTheme, bindAccountMenu, trackTopbarHeight, bindTabs, bindToolbar, bindSettings, bindCv,
    bindModelPicker, bindDocs, bindModal, bindChat,
  ]) {
    try { bind(); } catch (e) { console.error(`[boot] ${bind.name} failed:`, e); }
  }
  try { restoreFetchPanel(); } catch (e) { console.error('[boot] restoreFetchPanel failed:', e); }
  try { await reconnectFetchIfNeeded(); } catch {}

  await Promise.all([loadVacancies(), loadDocs()]);
}

boot();
