// Console du moteur d'automatisation : JavaScript sans dépendance, rendu par le DOM
// (jamais d'innerHTML avec des données, pour éviter toute injection).

const app = document.getElementById('app');
const store = {
  get key() { return sessionStorage.getItem('moteur.key') || ''; },
  get actor() { return sessionStorage.getItem('moteur.actor') || ''; },
  save(key, actor) { sessionStorage.setItem('moteur.key', key); sessionStorage.setItem('moteur.actor', actor); },
  clear() { sessionStorage.removeItem('moteur.key'); sessionStorage.removeItem('moteur.actor'); },
};

// ------------------------------------------------------------------ Outils

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === undefined || c === null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

class ApiError extends Error {
  constructor(message, status, problems) { super(message); this.status = status; this.problems = problems || []; }
}

async function api(path, { method = 'GET', body } = {}) {
  const headers = { 'x-api-key': store.key, 'x-actor': store.actor };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (res.status === 401) {
    store.clear();
    render();
    throw new ApiError('Votre session a expiré : reconnectez-vous.', 401);
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data.error || `Erreur ${res.status}`, res.status, data.problems);
  return data;
}

const fmtDate = (d) => d ? new Date(d).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' }) : '';
const fmtTime = (d) => new Date(d).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
const fmtDay = (d) => new Date(d).toLocaleDateString('fr-FR', { day: '2-digit', month: 'short' });

function relative(d) {
  const diff = (new Date(d) - Date.now()) / 3_600_000;
  const abs = Math.abs(diff);
  const text = abs < 1 ? `${Math.round(abs * 60)} min` : abs < 48 ? `${Math.round(abs)} h` : `${Math.round(abs / 24)} j`;
  return diff < 0 ? `dépassé de ${text}` : `dans ${text}`;
}

const STATUS = {
  draft: 'Brouillon', validated: 'Validé', deployed: 'Déployé',
  running: 'En cours', waiting: 'En attente', completed: 'Terminé', failed: 'En échec', cancelled: 'Annulé',
  open: 'À traiter', expired: 'Délai dépassé',
};
const status = (s) => h('span', { class: `status ${s}` }, STATUS[s] || s);

function errorBox(err) {
  return h('div', { class: 'notice error', role: 'alert' },
    err.message,
    err.problems?.length ? h('ul', {}, err.problems.map((p) => h('li', {}, p))) : null);
}

function loading(text = 'Chargement') {
  return h('p', { class: 'loading' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), ' ', text);
}

/** Exécute une action en désactivant le bouton et en affichant l'erreur éventuelle dans `slot`. */
async function act(button, slot, fn, busyText) {
  const label = button.textContent;
  button.disabled = true;
  if (busyText) { button.textContent = ''; button.append(h('span', { class: 'spinner', 'aria-hidden': 'true' }), ' ', busyText); }
  slot.replaceChildren();
  try {
    await fn();
  } catch (err) {
    if (err.status !== 401) slot.replaceChildren(errorBox(err));
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

// ------------------------------------------------------------------ Tracé d'un processus

const KIND = {
  action: 'Action automatique', human: 'Décision humaine', decision: 'Aiguillage automatique', wait: 'Attente', end: 'Fin',
};
const OPS = { eq: '=', neq: '≠', gt: '>', gte: '≥', lt: '<', lte: '≤', in: 'parmi', contains: 'contient', exists: 'renseigné', notExists: 'non renseigné' };

function conditionText(c) {
  if (!c) return '';
  if (c.all) return c.all.map(conditionText).join(' et ');
  if (c.any) return c.any.map(conditionText).join(' ou ');
  if (c.not) return `non (${conditionText(c.not)})`;
  const value = c.value === undefined ? '' : ` ${Array.isArray(c.value) ? c.value.join(', ') : typeof c.value === 'number' ? c.value.toLocaleString('fr-FR') : c.value}`;
  return `${c.var} ${OPS[c.op] || c.op}${value}`;
}

/** Remplace les {{ chemin }} : par la valeur du dossier si on la connaît, sinon par [nom du champ]. */
function fill(text, ctx) {
  return String(text ?? '').replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_m, path) => {
    if (ctx) {
      let v = ctx;
      for (const part of path.split('.')) v = v == null ? undefined : v[part];
      if (v !== undefined && v !== null && typeof v !== 'object') return typeof v === 'number' ? v.toLocaleString('fr-FR') : String(v);
    }
    return `[${path.split('.').pop()}]`;
  });
}

const END_LABEL = { approuve: 'Fin : approuvé', rejete: 'Fin : rejeté', completed: 'Fin', paye: 'Fin : payé' };

/** Étapes dans l'ordre de parcours depuis le départ (fins en dernier), puis celles jamais atteintes. */
function orderedSteps(def) {
  const steps = def?.steps || {};
  const next = (s) => {
    if (!s) return [];
    if (s.type === 'action') return [s.next, s.onError];
    if (s.type === 'human') return [...Object.values(s.outcomes || {}), s.onTimeout];
    if (s.type === 'decision') return [...(s.branches || []).map((b) => b.next), s.default];
    if (s.type === 'wait') return [s.next];
    return [];
  };
  const seen = [];
  const queue = [def?.start];
  while (queue.length) {
    const id = queue.shift();
    if (!id || seen.includes(id) || !steps[id]) continue;
    seen.push(id);
    queue.push(...next(steps[id]));
  }
  for (const id of Object.keys(steps)) if (!seen.includes(id)) seen.push(id);
  const ends = seen.filter((id) => steps[id].type === 'end');
  return [...seen.filter((id) => steps[id].type !== 'end'), ...ends].map((id) => [id, steps[id]]);
}

function stepLabel(def, id, ctx) {
  const s = def?.steps?.[id];
  if (!s) return id;
  if (s.name) return fill(s.name, ctx);
  if (s.type === 'human') return fill(s.title, ctx);
  if (s.type === 'end') return END_LABEL[s.result] || `Fin : ${s.result || id}`;
  return id;
}

function track(def, { done = [], current, ctx } = {}) {
  if (!def?.steps) return h('p', { class: 'hint' }, 'Aucune définition.');
  const label = (id) => stepLabel(def, id, ctx);
  return h('div', {},
    h('ol', { class: 'track' }, orderedSteps(def).map(([id, s]) => {
      const state = id === current ? 'current' : done.includes(id) ? 'done' : '';
      const detail = [];
      if (s.type === 'human') {
        detail.push(h('span', { class: 'route' }, `Par : ${s.assignee}${s.deadlineHours ? ` · délai ${s.deadlineHours} h` : ' · sans délai'}`));
        for (const [outcome, to] of Object.entries(s.outcomes || {})) detail.push(h('span', { class: 'route' }, `Si « ${outcome} » : ${label(to)}`));
        if (s.onTimeout) detail.push(h('span', { class: 'route' }, `Délai dépassé : ${label(s.onTimeout)}`));
      } else if (s.type === 'decision') {
        for (const b of s.branches || []) detail.push(h('span', { class: 'route' }, 'Si ', h('code', {}, conditionText(b.when)), ` : ${label(b.next)}`));
        detail.push(h('span', { class: 'route' }, `Sinon : ${label(s.default)}`));
      } else if (s.type === 'action') {
        const target = s.config?.url ? `${s.config.method || 'GET'} ${fill(s.config.url, ctx)}` : s.config?.to ? `à ${fill(s.config.to, ctx)}` : '';
        detail.push(h('span', { class: 'route' }, `Connecteur ${s.connector}`, target ? [' : ', h('code', {}, target)] : null));
        detail.push(h('span', { class: 'route' }, `Ensuite : ${label(s.next)}${s.onError ? ` · en cas d'échec : ${label(s.onError)}` : ''}`));
      } else if (s.type === 'wait') {
        detail.push(h('span', { class: 'route' }, s.seconds !== undefined ? `${s.seconds} s` : `jusqu'à ${s.until}`, ` puis ${label(s.next)}`));
      }
      const title = label(id);
      return h('li', { class: state },
        h('span', { class: `node ${s.type}`, 'aria-hidden': 'true' }),
        h('div', { class: 'step-title' }, title),
        h('div', { class: 'step-kind' }, KIND[s.type] || s.type),
        h('div', { class: 'step-detail' }, detail));
    })),
    h('div', { class: 'legend', 'aria-hidden': 'true' },
      ['human', 'action', 'decision', 'wait', 'end'].map((t) => h('span', {}, h('span', { class: `node ${t}` }), KIND[t]))));
}

// ------------------------------------------------------------------ Connexion

function loginView() {
  const slot = h('div');
  const key = h('input', { type: 'password', id: 'key', autocomplete: 'current-password', required: true });
  const actor = h('input', { type: 'text', id: 'actor', autocomplete: 'name', required: true, value: store.actor });
  const submit = h('button', { class: 'btn', type: 'submit' }, 'Se connecter');
  const form = h('form', {
    onsubmit: (e) => {
      e.preventDefault();
      act(submit, slot, async () => {
        store.save(key.value.trim(), actor.value.trim());
        const res = await fetch('/connectors', { headers: { 'x-api-key': store.key } });
        if (!res.ok) { store.clear(); throw new ApiError('Clé d\'accès refusée. Vérifiez la valeur API_KEY du service.', res.status); }
        if (!location.hash || location.hash === '#/') location.hash = '#/conception';
        render();
      });
    },
  },
    h('h2', {}, 'Connexion'),
    slot,
    h('div', { class: 'field' }, h('label', { for: 'key' }, 'Clé d\'accès'), key),
    h('div', { class: 'field' },
      h('label', { for: 'actor' }, 'Votre nom ', h('span', { class: 'hint' }, '(inscrit au journal d\'audit pour chaque décision)')),
      actor),
    submit);

  const demo = { start: 'a', steps: {
    a: { type: 'action', name: 'Procédure importée', connector: 'log', next: 'b' },
    b: { type: 'decision', name: 'Montant au-delà du seuil ?', branches: [], default: 'c' },
    c: { type: 'human', title: 'Validation du chef d\'agence', assignee: 'chef-agence', outcomes: {} },
    d: { type: 'end', name: 'Dossier traité' },
  } };
  return h('div', { class: 'login' },
    h('section', { class: 'login-art' },
      h('div', {},
        h('h1', {}, 'Vos procédures, exécutées et tracées'),
        h('p', {}, 'Importez une procédure, répondez aux questions de l\'analyse, faites valider par le responsable : le processus tourne ensuite seul, avec un journal de chaque décision.'),
        h('ol', { class: 'track' }, Object.values(demo.steps).map((s) =>
          h('li', {}, h('span', { class: `node ${s.type}` }), h('div', { class: 'step-title' }, s.name || s.title), h('div', { class: 'step-kind' }, KIND[s.type]))))),
      h('p', { class: 'hint' }, 'Moteur d\'automatisation des processus')),
    h('section', { class: 'login-form' }, form));
}

// ------------------------------------------------------------------ Mise en page

const NAV = [
  ['#/taches', 'Tâches à traiter', 'tasks'],
  ['#/dossiers', 'Dossiers'],
  ['#/processus', 'Processus en service'],
  ['#/conception', 'Conception'],
];

async function shell(content, active) {
  const taskCount = h('span', { class: 'count', hidden: true });
  api('/tasks').then((t) => { if (t.length) { taskCount.textContent = t.length; taskCount.hidden = false; } }).catch(() => {});
  const nav = h('nav', { class: 'nav', 'aria-label': 'Navigation principale' },
    NAV.map(([href, label, extra]) => h('a', { href, 'aria-current': active === href ? 'page' : null }, label, extra === 'tasks' ? taskCount : null)));
  const mark = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  mark.setAttribute('viewBox', '0 0 32 32');
  mark.setAttribute('class', 'brand-mark');
  mark.setAttribute('aria-hidden', 'true');
  mark.innerHTML = '<rect width="32" height="32" rx="7" fill="#33416a"/><circle cx="10" cy="16" r="4" fill="#E3A33B"/><rect x="18" y="12" width="8" height="8" fill="#F5F7FB"/>';
  app.replaceChildren(h('div', { class: 'shell' },
    h('aside', { class: 'side' },
      h('div', { class: 'brand' }, mark, h('div', { class: 'brand-name' }, 'Moteur', h('br'), 'd\'automatisation')),
      nav,
      h('div', { class: 'who' }, 'Connecté en tant que', h('strong', {}, store.actor),
        h('button', { type: 'button', onclick: () => { store.clear(); location.hash = ''; render(); } }, 'Se déconnecter'))),
    h('main', { class: 'main', id: 'main', tabindex: '-1' }, h('div', { class: 'page' }, content))));
}

// ------------------------------------------------------------------ Conception

async function designsView() {
  const list = await api('/designs');
  const head = h('div', { class: 'page-head' },
    h('div', {}, h('h1', {}, 'Conception'),
      h('p', {}, 'Chaque procédure importée devient un brouillon de processus. Rien n\'est mis en service sans la validation du responsable.')),
    h('a', { class: 'btn', href: '#/conception/nouvelle' }, 'Importer une procédure'));
  if (!list.length) {
    return [head, h('div', { class: 'panel empty' },
      h('h2', {}, 'Aucune procédure importée'),
      h('p', {}, 'Déposez une procédure Word ou PDF : l\'analyse propose un processus et liste ce qu\'il reste à préciser.'),
      h('a', { class: 'btn', href: '#/conception/nouvelle' }, 'Importer une procédure'))];
  }
  return [head, h('table', {},
    h('thead', {}, h('tr', {}, ['Procédure', 'État', 'Questions ouvertes', 'Mise à jour'].map((t) => h('th', {}, t)))),
    h('tbody', {}, list.map((d) => {
      const open = (d.questions || []).filter((q) => !q.answer).length;
      return h('tr', { class: 'link', onclick: () => { location.hash = `#/conception/${d.id}`; } },
        h('td', {}, h('a', { href: `#/conception/${d.id}` }, d.title), h('div', { class: 'sub' }, d.source_name || 'Texte saisi')),
        h('td', {}, status(d.status), d.problems?.length ? h('div', { class: 'sub' }, 'Définition à corriger') : null),
        h('td', {}, d.status === 'deployed' ? '—' : open ? `${open}` : 'Aucune'),
        h('td', {}, fmtDate(d.updated_at), h('div', { class: 'sub' }, `Révision ${d.revision}`)));
    })))];
}

function newDesignView() {
  const slot = h('div');
  const title = h('input', { type: 'text', id: 'title', required: true, placeholder: 'Ex. : Ouverture de compte particulier' });
  const file = h('input', { type: 'file', id: 'file', accept: '.docx,.pdf,.txt,.md' });
  const text = h('textarea', { id: 'text', placeholder: 'Ou collez ici le texte de la procédure.' });
  const anon = h('input', { type: 'checkbox', id: 'anon', checked: true });
  const submit = h('button', { class: 'btn', type: 'submit' }, 'Analyser la procédure');
  file.addEventListener('change', () => {
    if (file.files[0] && !title.value) title.value = file.files[0].name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ');
  });
  const form = h('form', {
    class: 'panel',
    onsubmit: (e) => {
      e.preventDefault();
      act(submit, slot, async () => {
        const body = { title: title.value.trim(), anonymize: anon.checked };
        if (file.files[0]) {
          const f = file.files[0];
          if (f.size > 12 * 1024 * 1024) throw new ApiError('Fichier trop lourd : 12 Mo au maximum.');
          const bytes = new Uint8Array(await f.arrayBuffer());
          let bin = '';
          for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          body.filename = f.name;
          body.contentBase64 = btoa(bin);
        } else if (text.value.trim()) {
          body.text = text.value;
        } else {
          throw new ApiError('Déposez un fichier ou collez le texte de la procédure.');
        }
        const design = await api('/designs', { method: 'POST', body });
        location.hash = `#/conception/${design.id}`;
      }, 'Analyse en cours, 20 à 60 secondes');
    },
  },
    slot,
    h('div', { class: 'field' }, h('label', { for: 'title' }, 'Nom de la procédure'), title),
    h('div', { class: 'field' }, h('label', { for: 'file' }, 'Fichier ', h('span', { class: 'hint' }, '(Word .docx, PDF texte, .txt ou .md)')), file),
    h('div', { class: 'field' }, h('label', { for: 'text' }, 'Texte de la procédure'), text),
    h('div', { class: 'field' }, h('label', { class: 'check', for: 'anon' }, anon,
      h('span', {}, 'Masquer les données personnelles avant l\'analyse',
        h('br'), h('span', { class: 'hint' }, 'Courriels, téléphones, IBAN, numéros de carte et de compte sont remplacés avant l\'envoi au modèle d\'IA.')))),
    submit);
  return [h('a', { class: 'back', href: '#/conception' }, 'Conception'),
    h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'Importer une procédure'),
      h('p', {}, 'L\'analyse propose un processus exécutable et pose les questions auxquelles la procédure ne répond pas.'))),
    form];
}

async function designView(id) {
  const d = await api(`/designs/${id}`);
  const slot = h('div');
  const open = d.questions.filter((q) => !q.answer);
  const answered = d.questions.filter((q) => q.answer);
  const editable = d.status !== 'deployed';
  const reload = () => render();

  // Questions
  const inputs = {};
  const questionsPanel = h('section', { class: 'panel' }, h('h2', {}, open.length ? `Questions à trancher (${open.length})` : 'Questions'));
  if (!open.length) questionsPanel.append(h('p', { class: 'hint' }, 'Aucune question ouverte.'));
  for (const q of open) {
    const ta = h('textarea', { id: `q-${q.id}`, rows: 2 });
    inputs[q.id] = ta;
    const reason = h('input', { type: 'text', placeholder: 'Motif pour écarter la question', 'aria-label': `Motif pour écarter : ${q.question}` });
    const dismissBtn = h('button', { class: 'btn quiet small', type: 'button' }, 'Écarter');
    dismissBtn.addEventListener('click', () => act(dismissBtn, slot, async () => {
      if (reason.value.trim().length < 3) throw new ApiError('Indiquez pourquoi la question est écartée.');
      await api(`/designs/${id}/questions/${encodeURIComponent(q.id)}/dismiss`, { method: 'POST', body: { reason: reason.value.trim() } });
      reload();
    }));
    questionsPanel.append(h('div', { class: 'question' },
      h('label', { for: `q-${q.id}` }, q.question),
      h('p', { class: 'why' }, q.why, ' ', h('span', { class: 'origin' }, q.source === 'controle' ? '(contrôle automatique)' : '(analyse)')),
      editable ? [ta, h('div', { class: 'dismiss-row' }, reason, dismissBtn)] : null));
  }
  if (open.length && editable) {
    const instructions = h('textarea', { id: 'instr', rows: 2, placeholder: 'Facultatif : consigne complémentaire pour la révision.' });
    const send = h('button', { class: 'btn kola', type: 'button' }, 'Envoyer les réponses et réviser');
    send.addEventListener('click', () => act(send, slot, async () => {
      const answers = Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.value.trim()]).filter(([, v]) => v));
      if (!Object.keys(answers).length) throw new ApiError('Répondez à au moins une question.');
      await api(`/designs/${id}/answers`, { method: 'POST', body: { answers, instructions: instructions.value.trim() || undefined } });
      reload();
    }, 'Révision en cours'));
    questionsPanel.append(h('div', { class: 'field' }, h('label', { for: 'instr' }, 'Consigne complémentaire'), instructions), send);
  }
  if (answered.length) {
    questionsPanel.append(h('details', {}, h('summary', {}, `Questions traitées (${answered.length})`),
      answered.map((q) => h('div', { class: 'question answered' },
        h('div', { class: 'step-title' }, q.question),
        h('p', { class: 'answer' }, q.answer),
        h('p', { class: 'why' }, `Par ${q.answeredBy || '—'}`)))));
  }

  // Validation et déploiement
  const decision = h('section', { class: 'panel' }, h('h2', {}, 'Validation'));
  if (d.status === 'deployed') {
    decision.append(h('p', {}, `Validé par ${d.validated_by} le ${fmtDate(d.validated_at)}. En service sous la clé `, h('code', {}, d.deployed_key), `, version ${d.deployed_version}.`),
      h('p', { class: 'actions mt' }, h('a', { class: 'btn quiet', href: `#/processus/${d.deployed_key}` }, 'Voir le processus en service')));
  } else if (d.status === 'validated') {
    const deploy = h('button', { class: 'btn', type: 'button' }, 'Mettre en service');
    deploy.addEventListener('click', () => act(deploy, slot, async () => { await api(`/designs/${id}/deploy`, { method: 'POST' }); reload(); }, 'Mise en service'));
    decision.append(h('p', {}, `Validé par ${d.validated_by} le ${fmtDate(d.validated_at)}. Toute modification annulera cette validation.`),
      h('p', { class: 'actions mt' }, deploy));
  } else {
    const blockers = [];
    if (d.problems.length) blockers.push('la définition comporte des erreurs');
    if (open.length) blockers.push(`${open.length} question(s) restent ouvertes`);
    const validate = h('button', { class: 'btn', type: 'button', disabled: blockers.length > 0 }, 'Valider le processus');
    validate.addEventListener('click', () => act(validate, slot, async () => { await api(`/designs/${id}/validate`, { method: 'POST' }); reload(); }));
    decision.append(h('p', {}, blockers.length
      ? `Validation impossible : ${blockers.join(' et ')}.`
      : `En validant, vous (${store.actor}) attestez que ce processus est conforme à la procédure. Votre nom est inscrit au journal.`),
    h('p', { class: 'actions mt' }, validate));
  }

  // Définition JSON (intégrateur)
  const json = h('textarea', { class: 'code', id: 'json', spellcheck: 'false' }, JSON.stringify(d.definition, null, 2));
  const saveJson = h('button', { class: 'btn quiet', type: 'button' }, 'Enregistrer la définition');
  saveJson.addEventListener('click', () => act(saveJson, slot, async () => {
    let def;
    try { def = JSON.parse(json.value); } catch { throw new ApiError('Le JSON est mal formé.'); }
    await api(`/designs/${id}/definition`, { method: 'PUT', body: def });
    reload();
  }));
  const jsonPanel = h('details', { class: 'panel' }, h('summary', {}, 'Définition technique (JSON)'), json, editable ? h('p', { class: 'mt' }, saveJson) : null);

  return [h('a', { class: 'back', href: '#/conception' }, 'Conception'),
    h('div', { class: 'page-head' },
      h('div', {}, h('h1', {}, d.title),
        h('p', {}, status(d.status), ` Révision ${d.revision} · ${d.source_name || 'texte saisi'}${d.anonymized ? ' · données masquées' : ''}`))),
    slot,
    d.problems.length ? h('div', { class: 'notice error' }, 'Le moteur refuse cette définition :', h('ul', {}, d.problems.map((p) => h('li', {}, p)))) : null,
    h('div', { class: 'grid-2' },
      h('div', {},
        h('section', { class: 'panel' }, h('h2', {}, d.definition?.name || 'Processus proposé'),
          d.definition?.description ? h('p', { class: 'hint mb' }, d.definition.description) : null,
          track(d.definition)),
        d.assumptions.length ? h('section', { class: 'panel' }, h('h2', {}, 'Hypothèses retenues'), h('ul', {}, d.assumptions.map((a) => h('li', {}, a)))) : null,
        jsonPanel),
      h('div', {}, decision, questionsPanel))];
}

// ------------------------------------------------------------------ Tâches

function fieldInput(f, id) {
  const common = { id, name: f.name, required: f.required || null };
  if (f.type === 'number') return h('input', { ...common, type: 'number', step: 'any' });
  if (f.type === 'date') return h('input', { ...common, type: 'date' });
  if (f.type === 'boolean') return h('select', common, h('option', { value: '' }, '—'), h('option', { value: 'true' }, 'Oui'), h('option', { value: 'false' }, 'Non'));
  if (f.type === 'select') return h('select', common, h('option', { value: '' }, '—'), (f.options || []).map((o) => h('option', { value: o }, o)));
  return h('textarea', { ...common, rows: 2 });
}

function readField(f, el) {
  const v = el.value.trim();
  if (v === '') return undefined;
  if (f.type === 'number') return Number(v);
  if (f.type === 'boolean') return v === 'true';
  return v;
}

async function tasksView() {
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  const role = params.get('role') || '';
  const all = await api('/tasks');
  const roles = [...new Set(all.map((t) => t.assignee))].sort();
  const tasks = role ? all.filter((t) => t.assignee === role) : all;

  const select = h('select', { id: 'role', onchange: (e) => { location.hash = e.target.value ? `#/taches?role=${encodeURIComponent(e.target.value)}` : '#/taches'; } },
    h('option', { value: '' }, `Tous les rôles (${all.length})`),
    roles.map((r) => h('option', { value: r, selected: r === role }, `${r} (${all.filter((t) => t.assignee === r).length})`)));

  const head = h('div', { class: 'page-head' },
    h('div', {}, h('h1', {}, 'Tâches à traiter'), h('p', {}, 'Les décisions que les processus attendent. Chaque choix est inscrit au journal avec votre nom.')),
    roles.length ? h('div', {}, h('label', { for: 'role' }, 'Rôle'), select) : null);
  if (!tasks.length) return [head, h('div', { class: 'panel empty' }, h('h2', {}, 'Rien à traiter'), h('p', {}, 'Les nouvelles tâches apparaîtront ici dès qu\'un dossier en aura besoin.'))];

  return [head, h('div', { class: 'tasks' }, tasks.map((t) => {
    const slot = h('div');
    const fields = (t.form || []).map((f, i) => ({ f, el: fieldInput(f, `t-${t.id}-${i}`), id: `t-${t.id}-${i}` }));
    const late = t.due_at && new Date(t.due_at) < Date.now();
    const buttons = t.outcomes.map((o, i) => {
      const b = h('button', { class: i === 0 ? 'btn' : 'btn quiet', type: 'button' }, o.charAt(0).toUpperCase() + o.slice(1));
      b.addEventListener('click', () => act(b, slot, async () => {
        const data = {};
        for (const { f, el } of fields) {
          const v = readField(f, el);
          if (v !== undefined) data[f.name] = v;
        }
        await api(`/tasks/${t.id}/complete`, { method: 'POST', body: { outcome: o, data } });
        render();
      }));
      return b;
    });
    return h('article', { class: 'task' },
      h('div', { class: 'task-head' },
        h('div', {}, h('h3', {}, t.title),
          h('div', { class: 'meta' }, `${t.process_key} · ${t.assignee} · créée le ${fmtDate(t.created_at)} · `,
            h('a', { href: `#/dossiers/${t.instance_id}` }, 'voir le dossier'))),
        t.due_at ? h('div', { class: `due ${late ? 'late' : ''}` }, `Échéance ${relative(t.due_at)}`) : null),
      t.description ? h('p', { class: 'mt-s' }, t.description) : null,
      h('form', { onsubmit: (e) => e.preventDefault() },
        slot,
        fields.map(({ f, el, id }) => h('div', { class: 'field' }, h('label', { for: id }, f.label, f.required ? ' *' : ''), el)),
        h('div', { class: 'outcomes' }, buttons)));
  }))];
}

// ------------------------------------------------------------------ Dossiers

const EVENTS = {
  'instance.started': 'Dossier ouvert', 'decision.taken': 'Aiguillage automatique', 'task.created': 'Tâche créée',
  'task.completed': 'Décision prise', 'task.expired': 'Délai dépassé', 'step.succeeded': 'Action réussie',
  'step.retry': 'Nouvelle tentative', 'step.failed': 'Action en échec', 'wait.scheduled': 'Mise en attente',
  'instance.completed': 'Dossier terminé', 'instance.failed': 'Dossier en échec', 'instance.cancelled': 'Dossier annulé',
};

async function instancesView() {
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  const st = params.get('statut') || '';
  const list = await api(`/instances?limit=200${st ? `&status=${st}` : ''}`);
  const filter = h('select', { id: 'statut', onchange: (e) => { location.hash = e.target.value ? `#/dossiers?statut=${e.target.value}` : '#/dossiers'; } },
    h('option', { value: '' }, 'Tous'),
    ['waiting', 'running', 'completed', 'failed', 'cancelled'].map((s) => h('option', { value: s, selected: s === st }, STATUS[s])));
  const head = h('div', { class: 'page-head' },
    h('div', {}, h('h1', {}, 'Dossiers'), h('p', {}, 'Chaque exécution d\'un processus, avec son étape en cours et son journal complet.')),
    h('div', {}, h('label', { for: 'statut' }, 'État'), filter));
  if (!list.length) return [head, h('div', { class: 'panel empty' }, h('h2', {}, 'Aucun dossier'), h('p', {}, 'Démarrez un processus en service pour ouvrir un premier dossier.'), h('a', { class: 'btn', href: '#/processus' }, 'Voir les processus'))];
  return [head, h('table', {},
    h('thead', {}, h('tr', {}, ['Processus', 'État', 'Étape', 'Ouvert par', 'Ouvert le'].map((t) => h('th', {}, t)))),
    h('tbody', {}, list.map((i) => h('tr', { class: 'link', onclick: () => { location.hash = `#/dossiers/${i.id}`; } },
      h('td', {}, h('a', { href: `#/dossiers/${i.id}` }, i.process_key), h('div', { class: 'sub' }, i.id.slice(0, 8))),
      h('td', {}, status(i.status), i.vars?.result ? h('div', { class: 'sub' }, `Résultat : ${i.vars.result}`) : null),
      h('td', {}, i.current_step || '—'),
      h('td', {}, i.started_by),
      h('td', {}, fmtDate(i.created_at))))))];
}

async function instanceView(id) {
  const i = await api(`/instances/${id}`);
  const slot = h('div');
  const done = Object.keys(i.vars?.steps || {});
  const ctx = { input: i.input, vars: i.vars, steps: i.vars?.steps || {}, instance: { id: i.id, processKey: i.process_key } };
  const active = ['running', 'waiting'].includes(i.status);
  const events = i.audit.filter((a) => a.event !== 'step.scheduled');
  let lastDay = '';
  const timeline = h('ol', { class: 'timeline' }, events.map((a) => {
    const day = fmtDay(a.at);
    const showDay = day !== lastDay;
    lastDay = day;
    const d = a.data || {};
    const extra = [d.step ? stepLabel(i.definition, d.step, ctx) : null, d.outcome ? `« ${d.outcome} »` : null, d.assignee ? `pour ${d.assignee}` : null,
      d.error ? `: ${d.error}` : null, d.result ? `résultat ${d.result}` : null, d.reason ? `motif : ${d.reason}` : null].filter(Boolean).join(' ');
    const bad = ['step.failed', 'instance.failed', 'task.expired', 'step.retry'].includes(a.event);
    return h('li', {},
      h('time', { datetime: a.at }, showDay ? [day, h('br')] : null, fmtTime(a.at)),
      h('div', {}, h('div', { class: bad ? 'bad' : '' }, h('strong', {}, EVENTS[a.event] || a.event), extra ? ` · ${extra}` : ''),
        h('div', { class: 'who-did' }, a.actor === 'moteur' ? 'Automatique' : a.actor)));
  }));

  const cancel = h('button', { class: 'btn danger small', type: 'button' }, 'Annuler le dossier');
  const reason = h('input', { type: 'text', placeholder: 'Motif de l\'annulation', 'aria-label': 'Motif de l\'annulation' });
  cancel.addEventListener('click', () => act(cancel, slot, async () => {
    if (reason.value.trim().length < 3) throw new ApiError('Indiquez le motif de l\'annulation.');
    await api(`/instances/${id}/cancel`, { method: 'POST', body: { reason: reason.value.trim() } });
    render();
  }));
  const openTasks = i.tasks.filter((t) => t.status === 'open');
  // Le moteur avance seul : tant que le dossier est en cours, on relit son état.
  if (i.status === 'running') {
    const hash = location.hash;
    setTimeout(() => { if (location.hash === hash) render(); }, 2000);
  }

  return [h('a', { class: 'back', href: '#/dossiers' }, 'Dossiers'),
    h('div', { class: 'page-head' },
      h('div', {}, h('h1', {}, i.definition?.name || i.process_key),
        h('p', {}, status(i.status), ` Dossier ${i.id.slice(0, 8)} · version ${i.version} · ouvert par ${i.started_by} le ${fmtDate(i.created_at)}`))),
    slot,
    i.error ? h('div', { class: 'notice error' }, `Échec à l'étape « ${stepLabel(i.definition, i.error.step, ctx)} » : ${i.error.message}`) : null,
    openTasks.length ? h('div', { class: 'notice info' }, `En attente de ${openTasks.map((t) => t.assignee).join(', ')} : `, h('a', { href: '#/taches' }, 'traiter la tâche')) : null,
    h('div', { class: 'grid-2' },
      h('div', {},
        h('section', { class: 'panel' }, h('h2', {}, 'Parcours'), track(i.definition, { done, current: active ? i.current_step : null, ctx })),
        h('section', { class: 'panel' }, h('h2', {}, 'Données du dossier'), h('pre', { class: 'json' }, JSON.stringify(i.input, null, 2))),
        active ? h('section', { class: 'panel' }, h('h2', {}, 'Annulation'), h('div', { class: 'dismiss-row' }, reason, cancel)) : null),
      h('section', { class: 'panel' }, h('h2', {}, 'Journal'), timeline))];
}

// ------------------------------------------------------------------ Processus en service

async function processesView() {
  const list = await api('/processes');
  const head = h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'Processus en service'),
    h('p', {}, 'Les processus validés et déployés. Ouvrez-en un pour démarrer un dossier.')));
  if (!list.length) return [head, h('div', { class: 'panel empty' }, h('h2', {}, 'Aucun processus en service'), h('p', {}, 'Un processus est mis en service depuis la conception, après validation.'), h('a', { class: 'btn', href: '#/conception' }, 'Aller à la conception'))];
  return [head, h('table', {},
    h('thead', {}, h('tr', {}, ['Processus', 'Clé', 'Version', 'Mis en service le'].map((t) => h('th', {}, t)))),
    h('tbody', {}, list.map((p) => h('tr', { class: 'link', onclick: () => { location.hash = `#/processus/${p.key}`; } },
      h('td', {}, h('a', { href: `#/processus/${p.key}` }, p.name)), h('td', {}, h('code', {}, p.key)), h('td', {}, String(p.version)), h('td', {}, fmtDate(p.created_at))))))];
}

async function processView(key) {
  const p = await api(`/processes/${encodeURIComponent(key)}`);
  const def = p.definition;
  const slot = h('div');
  // Les champs de départ sont ceux que la définition lit dans input.*
  const names = [...new Set([...JSON.stringify(def).matchAll(/input\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]))];
  const inputs = names.map((n) => ({ n, el: h('input', { type: 'text', id: `in-${n}` }) }));
  const start = h('button', { class: 'btn', type: 'submit' }, 'Ouvrir un dossier');
  const manual = def.triggers?.some((t) => t.type === 'manual');
  const form = h('form', {
    class: 'panel',
    onsubmit: (e) => {
      e.preventDefault();
      act(start, slot, async () => {
        const input = {};
        for (const { n, el } of inputs) {
          const v = el.value.trim();
          if (v === '') continue;
          const num = v.replace(/\s/g, '').replace(',', '.');
          input[n] = /^-?\d+(\.\d+)?$/.test(num) ? Number(num) : v;
        }
        const inst = await api(`/processes/${encodeURIComponent(key)}/start`, { method: 'POST', body: input });
        location.hash = `#/dossiers/${inst.id}`;
      });
    },
  },
    h('h2', {}, 'Ouvrir un dossier'),
    slot,
    inputs.length ? inputs.map(({ n, el }) => h('div', { class: 'field' }, h('label', { for: `in-${n}` }, n), el))
      : h('p', { class: 'hint mb' }, 'Ce processus ne demande aucune donnée de départ.'),
    manual ? start : h('p', { class: 'hint' }, 'Ce processus se déclenche automatiquement (webhook ou planification).'));
  const webhook = def.triggers?.some((t) => t.type === 'webhook');
  return [h('a', { class: 'back', href: '#/processus' }, 'Processus en service'),
    h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, def.name), h('p', {}, `Version ${p.version} · clé `, h('code', {}, key)))),
    h('div', { class: 'grid-2' },
      h('section', { class: 'panel' }, h('h2', {}, 'Parcours'), def.description ? h('p', { class: 'hint mb' }, def.description) : null, track(def)),
      h('div', {}, form,
        webhook ? h('section', { class: 'panel' }, h('h2', {}, 'Déclenchement par un autre système'),
          h('p', {}, 'Envoyer les données en JSON avec la clé d\'accès :'), h('pre', { class: 'json' }, `POST ${location.origin}/webhooks/${key}`)) : null))];
}

// ------------------------------------------------------------------ Routeur

const ROUTES = [
  [/^#\/conception\/nouvelle$/, () => newDesignView(), '#/conception'],
  [/^#\/conception\/([0-9a-f-]{36})$/, (m) => designView(m[1]), '#/conception'],
  [/^#\/conception$/, () => designsView(), '#/conception'],
  [/^#\/taches/, () => tasksView(), '#/taches'],
  [/^#\/dossiers\/([0-9a-f-]{36})$/, (m) => instanceView(m[1]), '#/dossiers'],
  [/^#\/dossiers/, () => instancesView(), '#/dossiers'],
  [/^#\/processus\/([a-z0-9_-]+)$/, (m) => processView(m[1]), '#/processus'],
  [/^#\/processus$/, () => processesView(), '#/processus'],
];

let renderSeq = 0;
async function render() {
  const seq = ++renderSeq;
  if (!store.key) { app.replaceChildren(loginView()); document.title = 'Connexion · Moteur d\'automatisation'; return; }
  const hash = location.hash.split('?')[0] === '' ? '#/taches' : location.hash;
  const route = ROUTES.find(([re]) => re.test(hash.split('?')[0])) || ROUTES[3];
  const match = hash.split('?')[0].match(route[0]) || [];
  await shell(loading(), route[2]);
  let content;
  try {
    content = await route[1](match);
  } catch (err) {
    if (err.status === 401) return;
    content = errorBox(err);
  }
  if (seq !== renderSeq) return;
  const page = document.querySelector('.page');
  page.replaceChildren(...[content].flat().filter(Boolean));
  const h1 = page.querySelector('h1');
  document.title = `${h1 ? h1.textContent : 'Console'} · Moteur d'automatisation`;
  document.getElementById('main')?.focus({ preventScroll: true });
}

window.addEventListener('hashchange', render);
render();
