/* UPS Expéditions — interface */
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const PLAT = { ebay: 'eBay', etsy: 'Etsy', shopify: 'Shopify', manual: 'Manuel' };
const ZONE = { FR: 'France', EU: 'Europe', INTL: 'International' };

const state = {
  status: null,
  orders: [],
  sel: new Set(),
  rates: {},        // key -> { rates, code, rule, warning, error }
  errors: {},       // key -> message (expédition)
  sessionShipped: [],
  openAddr: new Set(),
};

const fmt = (n, cur = 'EUR') => {
  if (!Number.isFinite(Number(n))) return '—';
  try {
    return new Intl.NumberFormat('fr-FR', { style: 'currency', currency: cur }).format(n);
  } catch {
    return `${Number(n).toFixed(2)} ${cur}`;
  }
};
const fdate = (d) => (d ? new Date(d).toLocaleDateString('fr-FR', { day: '2-digit', month: 'short' }) : '');

async function api(url, opts = {}) {
  const r = await fetch(url, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Erreur ${r.status}`);
  return j;
}

function alertMsg(html, kind = 'err', ttl = 0) {
  const div = document.createElement('div');
  div.className = kind;
  div.innerHTML = html;
  $('#alerts').appendChild(div);
  if (ttl) setTimeout(() => div.remove(), ttl);
  return div;
}

// ---------------- Statut et connexions ----------------

async function loadStatus() {
  const s = (state.status = await api('/api/status'));
  if ($('#proRecipients')) {
    $('#proRecipients').checked = s.proRecipients !== false;
    const q = document.querySelector('#quoteForm [name=pro]');
    if (q && !state.quoteProInit) { q.checked = s.proRecipients !== false; state.quoteProInit = true; }
  }
  $('#quitBtn').hidden = s.hosted;
  $('#logoutBtn').hidden = !s.authEnabled;
  const badge = $('#envBadge');
  badge.textContent = s.mock ? 'DÉMO' : s.upsEnv === 'production' ? 'UPS PRODUCTION' : 'UPS TEST';
  badge.className = `badge${!s.mock && s.upsEnv === 'production' ? ' prod' : ''}`;

  $('#platforms').innerHTML = Object.entries(s.platforms)
    .map(([k, p]) => {
      const on = p.connected;
      const action = !p.configured
        ? '<span class="muted">non configuré</span>'
        : p.reconnect ? `<a href="/auth/${k}/start" title="Nécessaire pour envoyer les numéros de suivi">Reconnecter</a>`
        : on || !p.connectable ? '' : `<a href="/auth/${k}/start" ${p.paste ? 'target="_blank"' : ''}>Connecter</a>`;
      return `<span class="pchip ${on ? 'on' : ''}"><span class="dot"></span>${PLAT[k]} ${action}</span>`;
    })
    .join('');

  const tips = [];
  if (!s.mock) {
    const where = esc(s.configWhere || 'le fichier .env');
    if (!s.upsConfigured) tips.push(`Renseignez <code>UPS_CLIENT_ID</code>, <code>UPS_CLIENT_SECRET</code> et <code>UPS_ACCOUNT_NUMBER</code> dans ${where}.`);
    if (!s.shipperOk) tips.push(`Adresse ou téléphone expéditeur manquant (<code>SHIPPER_*</code> dans ${where}). UPS exige un téléphone pour l'international.`);
    for (const [k, p] of Object.entries(s.platforms)) {
      if (!p.configured) {
        const miss = (p.missing || []).map((n) => `<code>${esc(n)}</code>`).join(', ');
        tips.push(`${PLAT[k]} : ${miss ? `à renseigner dans ${where} : ${miss}` : `configuration incomplète dans ${where}`}.`);
      }
    }
  }
  for (const w of s.warnings || []) tips.push(esc(w));

  // eBay et Etsy : on accepte l'accès sur leur site, puis on colle ici l'adresse de la page d'arrivée
  const PASTE = {
    ebay: "eBay : cliquez sur « Connecter » en haut, acceptez, puis collez ici l'adresse de la page sur laquelle eBay vous renvoie (même si elle affiche une erreur).",
    etsy: "Etsy : cliquez sur « Connecter » en haut, autorisez, puis collez ici l'adresse complète de la page sur laquelle Etsy vous renvoie (même si elle affiche une erreur ou une page de l'outil SEO).",
  };
  const pastes = Object.keys(PASTE).filter((k) => s.platforms[k]?.paste && s.platforms[k]?.configured && !s.platforms[k]?.connected);
  const setup = $('#setup');
  if (tips.length || pastes.length) {
    setup.hidden = false;
    setup.innerHTML = `<h2>Configuration</h2>${tips.length ? `<ul>${tips.map((t) => `<li>${t}</li>`).join('')}</ul>` : ''}
      ${pastes.map((k) => `<div style="margin-top:10px">${esc(PASTE[k])}
        <div class="row"><input id="code-${k}" placeholder="https://…?code=…"><button class="btn" data-paste="${k}">Valider</button></div></div>`).join('')}`;
    setup.querySelectorAll('[data-paste]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        const k = btn.dataset.paste;
        try {
          await api(`/auth/${k}/code`, { method: 'POST', body: { value: $(`#code-${k}`).value } });
          alertMsg(`${PLAT[k]} connecté.`, 'ok', 4000);
          await loadStatus();
          await loadOrders();
        } catch (e) {
          alertMsg(esc(e.message));
        }
      }),
    );
  } else {
    setup.hidden = true;
  }
}

// ---------------- Commandes ----------------

// brouillons anciens : un code SH invalide (ex. 4 chiffres) est vidé plutôt que de bloquer l'envoi
function cleanHs(p) {
  const hs = String(p.hsCode || '').replace(/[\s.]/g, '');
  return { ...p, hsCode: /^[0-9A-Za-z]{6,15}$/.test(hs) ? p.hsCode : '' };
}

function defaultParcel(o) {
  return {
    preset: '',
    length: '', width: '', height: '', weight: '',
    contents: o.items.map((i) => (i.qty > 1 ? `${i.qty}x ` : '') + i.title).join('; ').slice(0, 100),
    value: o.goodsValue || '',
    currency: o.currency || 'EUR',
    hsCode: '', // aucun code SH par défaut
  };
}

// Colis supplémentaire d'une commande : une « commande virtuelle » (clé K~N) qui partage adresse, articles et montants du parent
function makeSub(main, n, parcel) {
  return {
    ...main,
    key: `${main.key}~${n}`, ref: `${main.ref}-${n}`, n, parent: main.key,
    address: main.address, // même objet : une correction d'adresse vaut pour tous les colis
    parcel: parcel || { preset: '', length: '', width: '', height: '', weight: '', contents: '', value: '', currency: main.parcel.currency, hsCode: main.parcel.hsCode, insure: main.parcel.insure },
    shipment: null, insurance: null, handled: null, draft: null, subs: {}, manual: false,
  };
}
const subsOf = (key) => state.orders.filter((o) => o.parent === key);

function addSub(key) {
  const main = byKey(key);
  if (!main || isDone(main) && !main.archived && false) return;
  const n = Math.max(1, ...subsOf(key).map((s) => s.n)) + 1;
  state.orders.splice(state.orders.indexOf(subsOf(key).pop() || main) + 1, 0, makeSub(main, n));
  state.sel.add(key);
  saveDraft(key);
  render();
}

async function loadOrders() {
  $('#refreshBtn').disabled = true;
  $('#orders').innerHTML = '<p class="muted pad">Récupération des commandes…</p>';
  try {
    const { orders, errors } = await api('/api/orders');
    for (const e of errors) alertMsg(`<strong>${esc(PLAT[e.platform])}</strong> : ${esc(e.message)}`);
    const prev = new Map(state.orders.map((o) => [o.key, o]));
    state.orders = orders.flatMap((o) => {
      const old = prev.get(o.key);
      const main = {
        ...o,
        address: old?.address || { ...o.address, ...(o.draft?.address || {}) },
        parcel: old?.parcel || cleanHs({ ...defaultParcel(o), ...(o.draft?.parcel || {}) }),
      };
      // colis supplémentaires : brouillon + expéditions déjà créées (une expédition UPS par colis)
      const nums = new Set([...(o.draft?.subs || []).map((x) => x.n), ...Object.keys(o.subs || {}).map((k) => Number(k.split('~')[1]))]);
      const subs = [...nums].filter((n) => n >= 2).sort((a, b) => a - b).map((n) => {
        const key = `${o.key}~${n}`;
        const d = (o.draft?.subs || []).find((x) => x.n === n);
        const rec = o.subs?.[key];
        const sub = makeSub(main, n, prev.get(key)?.parcel || d?.parcel || rec?.shipment?.parcel);
        sub.shipment = rec?.shipment || null;
        sub.insurance = rec?.insurance || null;
        return sub;
      });
      return [main, ...subs];
    });
    // expédiées chargées depuis les plateformes : conservées après une actualisation
    for (const x of state.ext || []) {
      const i = state.orders.findIndex((o) => o.key === x.key);
      if (i < 0) state.orders.push(x);
      else if (!state.orders[i].shipment && !state.orders[i].handled) state.orders[i] = { ...state.orders[i], archived: true };
    }
    const keys = new Set(state.orders.map((o) => o.key));
    state.sel = new Set([...state.sel].filter((k) => keys.has(k)));
    render();
  } catch (e) {
    $('#orders').innerHTML = `<p class="error pad">${esc(e.message)}</p>`;
  } finally {
    $('#refreshBtn').disabled = false;
  }
}

const byKey = (k) => state.orders.find((o) => o.key === k);
const isDone = (o) => Boolean(o.shipment || o.handled || o.archived);
const visible = () => state.orders.filter((o) => !o.parent).filter((o) => !($('#hideShipped').checked && isDone(o) && !state.sessionShipped.includes(o.key)));

// poids volumétrique UPS : L×l×H / 5000, sur les dimensions arrondies au cm supérieur (comme envoyées à UPS)
const volKg = (l, w, h) => {
  const up = (n) => Math.max(1, Math.ceil(Number(String(n).replace(',', '.'))));
  l = Number(String(l).replace(',', '.')); w = Number(String(w).replace(',', '.')); h = Number(String(h).replace(',', '.'));
  return l > 0 && w > 0 && h > 0 ? (up(l) * up(w) * up(h)) / 5000 : null;
};
const fmt2 = (n) => n.toFixed(2).replace('.', ',');

function field(key, name, label, value, attrs = '', cls = '') {
  return `<label class="f ${cls}"><span>${label}</span><input data-k="${esc(key)}" data-p="${name}" value="${esc(value)}" ${attrs}></label>`;
}

function cardHtml(o) {
  const p = o.parcel;
  const a = o.address;
  const presets = state.status?.presets || [];
  const done = isDone(o);
  const items = o.items.map((i) => `${i.qty > 1 ? `${i.qty}× ` : ''}${esc(i.title)}`).join(' · ');
  const addrLine = [a.name, a.line1, a.line2, `${a.postalCode} ${a.city}`, a.state, a.country].filter((x) => String(x).trim()).map(esc).join(', ');
  const addrOpen = state.openAddr.has(o.key);
  const af = (n, l, cls = '') => `<label class="f ${cls}"><span>${l}</span><input data-k="${esc(o.key)}" data-a="${n}" value="${esc(a[n])}"></label>`;

  return `<article class="card ${state.sel.has(o.key) ? 'sel' : ''} ${done ? 'done' : ''}" data-card="${esc(o.key)}">
    <div class="c-head">
      <input type="checkbox" class="sel" data-k="${esc(o.key)}" ${state.sel.has(o.key) ? 'checked' : ''} ${done ? 'disabled' : ''} aria-label="Sélectionner">
      <span class="plat ${o.platform}">${PLAT[o.platform]}</span>
      <span class="ref">${esc(o.ref)}</span>
      <span class="muted">${fdate(o.date)} · ${esc(o.buyer)}</span>
      <span class="zone ${o.customs ? 'customs' : ''}">${esc(a.country)} · ${ZONE[o.zone]}${o.customs ? ' · douane' : ''}</span>
      ${o.vatNote ? `<span class="vatpaid" title="TVA déjà encaissée par ${esc(PLAT[o.platform])} : mention ajoutée à la facture commerciale et à l'étiquette">TVA payée : ${fmt(o.vat, o.currency)}</span>` : ''}
      <span class="val">${fmt(o.goodsValue, o.currency)}</span>
      ${o.manual && !done ? `<button class="linkbtn" data-del-manual="${esc(o.key)}" title="Supprimer cet envoi manuel">supprimer</button>` : ''}
    </div>
    <div class="items">${o.items.filter((i) => i.image).slice(0, 4).map((i) => `<a href="${esc(i.image)}" target="_blank" rel="noopener" class="thumb" title="${esc(i.title)}"><img src="${esc(i.image)}" alt="" loading="lazy"></a>`).join('')}<span>${items}</span></div>
    <div class="addr"><span>${addrLine}</span>${a.phone ? `<span class="muted">☎ ${esc(a.phone)}</span>` : ''}
      ${done ? '' : `<button class="linkbtn" data-toggle-addr="${esc(o.key)}">${addrOpen ? 'fermer' : 'modifier l\'adresse'}</button>`}</div>
    ${addrOpen && !done ? `<div class="grid addr-edit">
      ${af('name', 'Nom')}${af('company', 'Société')}${af('line1', 'Adresse 1')}${af('line2', 'Adresse 2')}
      ${af('postalCode', 'Code postal')}${af('city', 'Ville')}${af('state', 'État / région')}${af('country', 'Pays (ISO)')}
      ${af('phone', 'Téléphone')}${af('email', 'E-mail')}</div>` : ''}
    ${done ? '' : `<div class="grid">
      <label class="f mid"><span>Format</span><select data-k="${esc(o.key)}" data-preset>
        <option value="">— sur mesure —</option>
        ${presets.map((pr, i) => `<option value="${i}" ${p.preset === String(i) ? 'selected' : ''}>${esc(pr.name)} (${pr.length}×${pr.width}×${pr.height}, ${pr.weight} kg)</option>`).join('')}
      </select></label>
      ${field(o.key, 'length', 'L (cm)', p.length, 'inputmode="decimal"')}
      ${field(o.key, 'width', 'l (cm)', p.width, 'inputmode="decimal"')}
      ${field(o.key, 'height', 'H (cm)', p.height, 'inputmode="decimal"')}
      ${field(o.key, 'weight', 'Poids (kg)', p.weight, 'inputmode="decimal"')}
      ${field(o.key, 'contents', o.customs ? 'Contenu (en anglais pour la douane)' : 'Contenu', p.contents, 'maxlength="100"', 'wide')}
      ${field(o.key, 'value', 'Valeur déclarée', p.value, 'inputmode="decimal"')}
      <label class="f"><span>Devise</span><select data-k="${esc(o.key)}" data-p="currency">
        ${['EUR', 'USD', 'GBP', 'CAD', 'CHF', 'AUD'].map((c) => `<option ${p.currency === c ? 'selected' : ''}>${c}</option>`).join('')}
      </select></label>
      <label class="f"><span>Assurer</span><input type="checkbox" data-k="${esc(o.key)}" data-p="insure" ${p.insure === true || p.insure === 'true' ? 'checked' : ''} title="Assure le colis à la valeur déclarée via Figural (frais séparés, déclarés après création de l'étiquette)"></label>
      ${field(o.key, 'insuredValue', 'Valeur assurée (€)', p.insuredValue || '', 'inputmode="decimal" placeholder="auto" title="Vide = calcul automatique (marchandises + port de la commande, converti en euros), indépendant de la valeur douane. Saisissez un montant en euros pour le remplacer."')}
      ${o.customs ? field(o.key, 'hsCode', 'Code SH (6 chiffres min.)', p.hsCode, 'inputmode="numeric" placeholder="ex. 970690" title="6 à 15 chiffres, points acceptés (9706.90)"') : ''}
      <button class="btn small plus" data-add-sub="${esc(o.key)}" title="Ajouter un colis à cette commande (expédition UPS et assurance séparées)">+ colis</button>
    </div>`}
    <div class="result" data-result="${esc(o.key)}">${resultHtml(o)}</div>
    ${subsOf(o.key).map(subHtml).join('')}
  </article>`;
}

function subHtml(s) {
  const p = s.parcel;
  const done = isDone(s);
  return `<div class="sub" data-sub="${esc(s.key)}">
    <div class="sub-title"><strong>Colis ${s.n}</strong> <span class="muted">${esc(s.ref)}</span>
      ${done || s.insurance ? '' : `<button class="linkbtn" data-del-sub="${esc(s.key)}" title="Retirer ce colis">retirer</button>`}</div>
    ${done ? '' : `<div class="grid">
      ${field(s.key, 'length', 'L (cm)', p.length, 'inputmode="decimal"')}
      ${field(s.key, 'width', 'l (cm)', p.width, 'inputmode="decimal"')}
      ${field(s.key, 'height', 'H (cm)', p.height, 'inputmode="decimal"')}
      ${field(s.key, 'weight', 'Poids (kg)', p.weight, 'inputmode="decimal"')}
      ${field(s.key, 'contents', s.customs ? 'Contenu (en anglais pour la douane)' : 'Contenu', p.contents, 'maxlength="100"', 'wide')}
      ${field(s.key, 'value', 'Valeur déclarée', p.value, 'inputmode="decimal"')}
      <label class="f"><span>Assurer</span><input type="checkbox" data-k="${esc(s.key)}" data-p="insure" ${p.insure === true || p.insure === 'true' ? 'checked' : ''} title="Assure ce colis via Figural (marchandises + port, ou la valeur assurée saisie)"></label>
      ${field(s.key, 'insuredValue', 'Valeur assurée (€)', p.insuredValue || '', 'inputmode="decimal" placeholder="auto" title="Vide = calcul automatique (marchandises + port de la commande, converti en euros), indépendant de la valeur douane. Saisissez un montant en euros pour le remplacer."')}
    </div>`}
    <div class="result" data-result="${esc(s.key)}">${resultHtml(s)}</div>
  </div>`;
}

function syncHtml(o) {
  if (!['ebay', 'etsy', 'shopify'].includes(o.platform)) return '';
  if (o.parent) return `<span class="muted" title="La plateforme n'accepte qu'un suivi par commande : celui du colis principal est envoyé">Suivi non envoyé à ${esc(PLAT[o.platform])} (colis supplémentaire)</span>`;
  const P = PLAT[o.platform];
  const ps = o.shipment?.platformSync;
  if (ps?.ok) return `<span class="tag">Suivi envoyé à ${P}</span>`;
  return `${ps?.error ? `<span class="error" title="${esc(ps.error)}">Suivi non envoyé à ${P} : ${esc(ps.error)}</span>` : ''}
    <button class="btn small" data-sync="${esc(o.key)}">Envoyer le suivi à ${P}</button>`;
}

const partsTxt = (i) => i?.parts?.goods != null ? ` — marchandises ${fmt(i.parts.goods, i.parts.currency)} + port ${fmt(i.parts.shipping, i.parts.currency)}` : '';
const insTag = (i) => !i ? '' : i.error
  ? `<span class="tag warn" title="${esc(i.error)}">Assurance : ${esc(i.error)}</span>`
  : `<span class="tag ins" title="Frais Figural, facturés séparément d'UPS">+ assurance Figural ${fmt(i.price, i.currency)} (valeur assurée ${fmt(i.value, 'EUR')}${partsTxt(i)})</span>`;

const extrasHtml = (o) => {
  const ex = o.insurance?.extras || [];
  return `${ex.map((x) => `<div class="shipped"><span class="tag ins">Colis assuré en plus (Figural) · valeur ${fmt(x.value, 'EUR')}${partsTxt(x)} · frais ${fmt(x.price, x.currency)}${x.tracking ? ` · ${esc(x.carrier || '')} ${esc(x.tracking)}` : ''}</span>
    <button class="btn small danger" data-extra-cancel="${esc(o.key)}" data-extra-id="${esc(x.id)}" title="Annule cette assurance chez Figural (possible dans les 12 h)">Annuler</button></div>`).join('')}
    ${o.shipment?.insurance?.id || o.insurance?.id || o.insurance?.extras?.length ? `<button class="btn small" data-insure-extra="${esc(o.key)}" title="Assure un autre colis de cette commande, avec les mêmes informations">Assurer un autre colis</button>` : ''}`;
};

function resultHtml(o) {
  return resultHtml0(o) + extrasHtml(o);
}

function resultHtml0(o) {
  if (o.handled && !o.shipment) {
    return `<div class="shipped"><span class="tag">Traitée ailleurs</span>
      <span class="muted">${esc(o.handled.note || '')} · ${fdate(o.handled.at)}</span>
      <button class="btn small" data-unhandle="${esc(o.key)}">Rétablir</button></div>`;
  }
  if (o.shipment) {
    const s = o.shipment;
    return `<div class="shipped">
      <span class="tag">Bordereau créé</span>
      <span>${esc(s.serviceName)} · ${fmt(s.total, s.currency)}</span>
      ${insTag(s.insurance)}
      <span class="trk">${s.tracking.map(esc).join(', ')}</span>
      ${s.labels.map((l) => `<a href="${esc(l.url)}" target="_blank">Étiquette</a>`).join(' ')}
      ${s.invoiceUrl ? `<a href="${esc(s.invoiceUrl)}" target="_blank">Facture commerciale</a>` : ''}
      ${syncHtml(o)}
      ${s.insurance?.id ? `<button class="btn small" data-ship-insure-cancel="${esc(o.key)}" title="Annule seulement l'assurance Figural (possible dans les 12 h) ; l'étiquette UPS est conservée">Annuler l'assurance</button>` : `<button class="btn small" data-insure="${esc(o.key)}" title="Assure le colis chez Figural (marchandises + port, en EUR)">Assurer</button>`}
      <button class="btn small danger" data-void="${esc(o.key)}">Annuler l'étiquette</button>
    </div>`;
  }
  const err = state.errors[o.key];
  const r = state.rates[o.key];
  if (o.archived && !o.insurance?.id) {
    return `<div class="shipped"><span class="tag">Expédiée (lue sur la plateforme)</span> ${ratesPart(o, r, err)}</div>`;
  }
  if (o.insurance?.id) {
    return `<div class="shipped"><span class="tag ins">Assurée seule (Figural) · valeur ${fmt(o.insurance.value, 'EUR')}${partsTxt(o.insurance)} · frais ${fmt(o.insurance.price, o.insurance.currency)}${o.insurance.tracking ? ` · ${esc(o.insurance.carrier || '')} ${esc(o.insurance.tracking)}` : ''}</span>
      ${o.insurance.platformSync ? (o.insurance.platformSync.ok ? `<span class="tag">Suivi envoyé à ${PLAT[o.platform]}</span>` : `<span class="error" title="${esc(o.insurance.platformSync.error)}">Suivi non envoyé à ${PLAT[o.platform]} : ${esc(o.insurance.platformSync.error)}</span>`) : ''}
      <button class="btn small danger" data-insure-cancel="${esc(o.key)}">Annuler l'assurance</button></div>${ratesPart(o, r, err)}`;
  }
  return ratesPart(o, r, err);
}

function ratesPart(o, r, err) {
  const only = `<button class="btn small" data-insure-only="${esc(o.key)}" title="Assure le colis chez Figural sans créer d'étiquette UPS (expédié autrement)">Assurer seul (sans UPS)</button>`;
  if (!r) return `${err ? `<span class="error">${esc(err)}</span>` : ''}${only}`;
  return ratesHtml(o, r, err) + only;
}

function ratesHtml(o, r, err) {
  if (!r) return err ? `<span class="error">${esc(err)}</span>` : '';
  if (r.error) return `<span class="error">${esc(r.error)}</span>`;
  const opts = r.rates
    .map((x) => `<option value="${esc(x.code)}" ${x.code === r.code ? 'selected' : ''}>${esc(x.name)} — ${fmt(x.total, x.currency)}${x.negotiated ? ' (négocié)' : ''}${x.days ? ` · ${x.days} j` : ''}</option>`)
    .join('');
  const cur = r.rates.find((x) => x.code === r.code);
  const realW = Number(o.parcel.weight);
  const volW = volKg(o.parcel.length, o.parcel.width, o.parcel.height) ?? 0;
  const bw = cur?.billingWeight;
  const weightInfo = bw
    ? `<span class="tag ${bw > realW * 1.2 ? 'warn' : ''}" title="Poids réel ${realW} kg · volumétrique ${fmt2(volW)} kg (L×l×H/5000)">Facturé sur ${bw} ${esc(cur.billingUnit === 'KGS' ? 'kg' : cur.billingUnit)}</span>`
    : '';
  const pubInfo = cur?.negotiated && cur.publishedTotal && cur.publishedTotal !== cur.total
    ? `<span class="muted">public : ${fmt(cur.publishedTotal, cur.currency)}</span>` : '';
  const volInfo = volW ? `<span class="tag" title="L×l×H / 5000, dimensions arrondies au cm supérieur">Poids volumétrique : ${fmt2(volW)} kg</span>` : '';
  return `<select data-service="${esc(o.key)}" aria-label="Service UPS">${opts}</select>${volInfo}${weightInfo}${pubInfo}${insTag(r.insurance)}
    <span class="tag ${r.code !== r.defaultCode ? 'warn' : ''}">${r.code !== r.defaultCode ? 'Choix manuel' : esc(r.rule)}</span>
    ${r.warning ? `<span class="tag warn">${esc(r.warning)}</span>` : ''}
    ${err ? `<span class="error">${esc(err)}</span>` : ''}`;
}

function render() {
  const list = visible();
  $('#orders').innerHTML = list.length
    ? list.map(cardHtml).join('')
    : `<p class="muted pad">${state.orders.length ? 'Toutes les commandes affichées sont expédiées.' : 'Aucune commande à expédier.'}</p>`;
  const mains = state.orders.filter((o) => !o.parent);
  const pending = mains.filter((o) => !isDone(o)).length;
  $('#count').textContent = `${pending} à expédier · ${mains.length - pending} déjà expédiée(s)`;
  updateBar();
}

function renderResult(key) {
  const el = document.querySelector(`[data-result="${CSS.escape(key)}"]`);
  if (el) el.innerHTML = resultHtml(byKey(key));
  const iv = state.rates[key]?.insuredAuto;
  const inp = document.querySelector(`input[data-k="${CSS.escape(key)}"][data-p="insuredValue"]`);
  if (inp) inp.placeholder = iv > 0 && !(Number(inp.value) > 0) ? fmt2(iv).replace(',', '.') : 'auto';
}

function selectedPending() {
  return state.orders.filter((o) => (state.sel.has(o.key) || (o.parent && state.sel.has(o.parent))) && !isDone(o));
}

function updateBar() {
  const sel = selectedPending();
  $('#selInfo').textContent = `${sel.length} sélectionnée${sel.length > 1 ? 's' : ''}`;
  const ready = sel.filter((o) => state.rates[o.key] && !state.rates[o.key].error);
  const sums = {};
  for (const o of ready) {
    const r = state.rates[o.key];
    const x = r.rates.find((y) => y.code === r.code);
    if (x) sums[x.currency] = (sums[x.currency] || 0) + x.total;
  }
  $('#totalInfo').textContent = ready.length
    ? `Estimation : ${Object.entries(sums).map(([c, v]) => fmt(v, c)).join(' + ')} (${ready.length} tarifée${ready.length > 1 ? 's' : ''})`
    : '';
  $('#ratesBtn').disabled = sel.length === 0;
  $('#hpBtn').disabled = sel.length === 0;
  $('#doneBtn').disabled = sel.length === 0;
  $('#shipBtn').disabled = ready.length === 0;
  $('#shipBtn').textContent = ready.length ? `Valider et générer (${ready.length})` : 'Valider et générer';
  const printable = printKeys();
  $('#printBtn').disabled = printable.length === 0;
  $('#printBtn').textContent = printable.length ? `Imprimer (${printable.length})` : 'Imprimer';
  const mainsP = state.orders.filter((o) => !o.parent && !isDone(o));
  $('#selectAll').checked = mainsP.length > 0 && mainsP.every((o) => state.sel.has(o.key));
}

function printKeys() {
  const selShipped = state.orders.filter((o) => (state.sel.has(o.key) || (o.parent && state.sel.has(o.parent))) && o.shipment).map((o) => o.key);
  return selShipped.length ? selShipped : state.sessionShipped.filter((k) => byKey(k)?.shipment);
}

// ---------------- Saisie ----------------

const draftTimers = {};
function saveDraft(key) {
  clearTimeout(draftTimers[key]);
  draftTimers[key] = setTimeout(() => {
    const o = byKey(key);
    if (o) api(`/api/drafts/${encodeURIComponent(key)}`, { method: 'PUT', body: { parcel: o.parcel, address: o.address, subs: subsOf(key).map((s) => ({ n: s.n, parcel: s.parcel })) } }).catch(() => {});
  }, 600);
}

function touched(key0) {
  const key = byKey(key0)?.parent || key0; // un colis supplémentaire se sauvegarde et se sélectionne avec sa commande
  if (key0 !== key && state.rates[key0]) {
    delete state.rates[key0];
    renderResult(key0);
  }
  delete state.errors[key0];
  if (!state.sel.has(key)) {
    state.sel.add(key);
    const card = document.querySelector(`[data-card="${CSS.escape(key)}"]`);
    card?.classList.add('sel');
    const cb = card?.querySelector('input.sel');
    if (cb) cb.checked = true;
  }
  if (key0 === key) {
    for (const k of [key, ...subsOf(key).map((x) => x.key)]) {
      if (state.rates[k]) {
        delete state.rates[k]; // les données ont changé : le tarif n'est plus valable
        renderResult(k);
      }
    }
  }
  delete state.errors[key];
  saveDraft(key);
  updateBar();
}

const NUM = new Set(['length', 'width', 'height', 'weight', 'value', 'insuredValue']);

$('#orders').addEventListener('input', (e) => {
  const t = e.target;
  const key = t.dataset.k;
  const o = key && byKey(key);
  if (!o) return;
  if (t.dataset.p) {
    let v = t.type === 'checkbox' ? t.checked : t.value;
    if (NUM.has(t.dataset.p)) v = v.replace(',', '.');
    o.parcel[t.dataset.p] = v;
    if (t.dataset.p === 'insuredValue' && Number(v) > 0 && !(o.parcel.insure === true || o.parcel.insure === 'true')) {
      o.parcel.insure = true;
      const cb = t.closest('.card, .sub')?.querySelector(`input[data-k="${CSS.escape(o.key)}"][data-p="insure"]`);
      if (cb) cb.checked = true;
    }
    if (['length', 'width', 'height', 'weight'].includes(t.dataset.p)) {
      o.parcel.preset = '';
      const sel = !o.parent && t.closest('.card').querySelector('[data-preset]');
      if (sel) sel.value = '';
    }
    t.classList.remove('bad');
    touched(key);
  } else if (t.dataset.a) {
    o.address[t.dataset.a] = t.dataset.a === 'country' ? t.value.toUpperCase() : t.value;
    touched(key);
  }
});

$('#orders').addEventListener('change', (e) => {
  const t = e.target;
  if (t.classList.contains('sel')) {
    t.checked ? state.sel.add(t.dataset.k) : state.sel.delete(t.dataset.k);
    t.closest('.card').classList.toggle('sel', t.checked);
    updateBar();
  } else if (t.dataset.preset !== undefined && t.dataset.k) {
    const o = byKey(t.dataset.k);
    const pr = state.status.presets[Number(t.value)];
    o.parcel.preset = t.value;
    if (pr) {
      Object.assign(o.parcel, { length: pr.length, width: pr.width, height: pr.height, weight: pr.weight });
      const card = t.closest('.card');
      for (const k of ['length', 'width', 'height', 'weight']) card.querySelector(`[data-p="${k}"]`).value = pr[k];
    }
    touched(o.key);
  } else if (t.dataset.service) {
    state.rates[t.dataset.service].code = t.value;
    renderResult(t.dataset.service);
    updateBar();
  }
});

$('#orders').addEventListener('click', async (e) => {
  const t = e.target;
  if (t.dataset.toggleAddr) {
    const k = t.dataset.toggleAddr;
    state.openAddr.has(k) ? state.openAddr.delete(k) : state.openAddr.add(k);
    render();
  } else if (t.dataset.sync) {
    const k = t.dataset.sync;
    t.disabled = true;
    try {
      const r = await api(`/api/sync/${encodeURIComponent(k)}`, { method: 'POST' });
      const o = byKey(k);
      o.shipment = { ...o.shipment, platformSync: r };
      alertMsg(r.ok ? `Suivi envoyé à ${PLAT[o.platform]} pour ${esc(o.ref)}.` : esc(r.error), r.ok ? 'ok' : 'err', 5000);
      renderResult(k);
    } catch (err) {
      t.disabled = false;
      alertMsg(esc(err.message));
    }
  } else if (t.dataset.insureOnly) {
    const k = t.dataset.insureOnly;
    const o = byKey(k);
    const info = await askCarrier(o);
    if (!info) return;
    const { carrier, tracking } = info;
    t.disabled = true;
    try {
      const r = await api(`/api/insure-only/${encodeURIComponent(k)}`, { method: 'POST', body: { order: payload(o), carrier, tracking } });
      o.insurance = r.insurance;
      alertMsg(`Commande ${esc(o.ref)} assurée (${fmt(r.insurance.value, 'EUR')}, frais ${fmt(r.insurance.price, r.insurance.currency)}).`, 'ok', 5000);
      renderResult(k);
    } catch (err) {
      t.disabled = false;
      alertMsg(esc(err.message));
    }
  } else if (t.dataset.insureExtra) {
    const k = t.dataset.insureExtra;
    const o = byKey(k);
    const info = await askCarrier(o);
    if (!info) return;
    t.disabled = true;
    try {
      const r = await api(`/api/insure-extra/${encodeURIComponent(k)}`, { method: 'POST', body: { order: payload(o), carrier: info.carrier, tracking: info.tracking } });
      o.insurance = { ...(o.insurance || {}), extras: [...(o.insurance?.extras || []), r.extra] };
      alertMsg(`Colis supplémentaire de ${esc(o.ref)} assuré (${fmt(r.extra.value, 'EUR')}, frais ${fmt(r.extra.price, r.extra.currency)}).`, 'ok', 5000);
      renderResult(k);
    } catch (err) {
      t.disabled = false;
      alertMsg(esc(err.message));
    }
  } else if (t.dataset.extraCancel) {
    const k = t.dataset.extraCancel;
    if (!confirm('Annuler cette assurance Figural ? (possible dans les 12 h suivant la création)')) return;
    t.disabled = true;
    try {
      await api(`/api/insure-extra/${encodeURIComponent(k)}/${encodeURIComponent(t.dataset.extraId)}`, { method: 'DELETE' });
      const o = byKey(k);
      o.insurance.extras = (o.insurance.extras || []).filter((x) => x.id !== t.dataset.extraId);
      renderResult(k);
    } catch (err) {
      t.disabled = false;
      alertMsg(esc(err.message));
    }
  } else if (t.dataset.insureCancel) {
    const k = t.dataset.insureCancel;
    if (!confirm('Annuler l\'assurance Figural de cette commande ? (possible dans les 12 h suivant la création)')) return;
    t.disabled = true;
    try {
      await api(`/api/insure-only/${encodeURIComponent(k)}`, { method: 'DELETE' });
      byKey(k).insurance = null;
      renderResult(k);
    } catch (err) {
      t.disabled = false;
      alertMsg(esc(err.message));
    }
  } else if (t.dataset.insure) {
    const k = t.dataset.insure;
    const o = byKey(k);
    t.disabled = true;
    try {
      const r = await api(`/api/insure/${encodeURIComponent(k)}`, { method: 'POST', body: { order: payload(o) } });
      o.shipment = { ...o.shipment, insurance: r.insurance };
      alertMsg(`Commande ${esc(o.ref)} assurée (${fmt(r.insurance.value, 'EUR')}, frais ${fmt(r.insurance.price, r.insurance.currency)}).`, 'ok', 5000);
      render();
    } catch (err) {
      t.disabled = false;
      alertMsg(esc(err.message));
    }
  } else if (t.dataset.void) {
    const k = t.dataset.void;
    const synced = byKey(k)?.shipment?.platformSync?.ok;
    if (!confirm(`Annuler cette étiquette auprès d'UPS ?${synced ? '\n\nLe numéro de suivi déjà envoyé à la plateforme n\'est pas retiré : corrigez-le sur la plateforme.' : ''}`)) return;
    t.disabled = true;
    try {
      await api(`/api/void/${encodeURIComponent(k)}`, { method: 'POST' });
      const o = byKey(k);
      o.shipment = null;
      delete state.rates[k];
      state.sessionShipped = state.sessionShipped.filter((x) => x !== k);
      alertMsg(`Étiquette ${esc(o.ref)} annulée.`, 'ok', 4000);
      render();
    } catch (err) {
      t.disabled = false;
      alertMsg(esc(err.message));
    }
  }
});

$('#selectAll').addEventListener('change', (e) => {
  for (const o of state.orders) if (!o.parent && !isDone(o)) e.target.checked ? state.sel.add(o.key) : state.sel.delete(o.key);
  render();
});
$('#hideShipped').addEventListener('change', render);
$('#proRecipients').addEventListener('change', async (e) => {
  try {
    await api('/api/settings', { method: 'POST', body: { proRecipients: e.target.checked } });
    state.rates = {}; // les tarifs changent (surtaxe résidentielle) : à recalculer
    render();
  } catch (err) {
    e.target.checked = !e.target.checked;
    alert(err.message);
  }
});
$('#refreshBtn').addEventListener('click', loadOrders);

// ---------------- Tarifs ----------------

function markMissing(o) {
  const card = document.querySelector(o.parent ? `[data-sub="${CSS.escape(o.key)}"]` : `[data-card="${CSS.escape(o.key)}"]`);
  let bad = false;
  for (const k of ['length', 'width', 'height', 'weight', 'value']) {
    const inp = card?.querySelector(`[data-p="${k}"]`);
    const ok = Number(o.parcel[k]) > 0;
    inp?.classList.toggle('bad', !ok);
    if (!ok) bad = true;
  }
  const c = card?.querySelector('[data-p="contents"]');
  const okC = String(o.parcel.contents || '').trim().length > 0;
  c?.classList.toggle('bad', !okC);
  const hs = String(o.parcel.hsCode || '').replace(/[\s.]/g, '');
  const okH = !o.customs || !hs || /^[0-9A-Za-z]{6,15}$/.test(hs);
  card?.querySelector('[data-p="hsCode"]')?.classList.toggle('bad', !okH);
  return bad || !okC || !okH;
}

const payload = (o) => ({ key: o.key, platform: o.platform, ref: o.ref, address: o.address, parcel: o.parcel, vat: o.vat, currency: o.currency, image: o.items?.find((i) => i.image)?.image || '', goodsValue: o.goodsValue, shippingPaid: o.shippingPaid, items: (o.items || []).map((i) => ({ title: i.title, qty: i.qty, image: i.image || '' })), date: o.date, buyer: o.buyer, archived: Boolean(o.archived), insureBase: { amount: (Number(o.goodsValue) || 0) + (Number(o.shippingPaid) || 0), currency: o.currency } });

$('#ratesBtn').addEventListener('click', async () => {
  const sel = selectedPending();
  const ready = sel.filter((o) => !markMissing(o));
  if (ready.length < sel.length) alertMsg(`${sel.length - ready.length} commande(s) incomplète(s) : champs en rouge.`, 'err', 5000);
  if (!ready.length) return;
  const btn = $('#ratesBtn');
  btn.disabled = true;
  btn.textContent = 'Interrogation UPS…';
  try {
    const { results } = await api('/api/rates', { method: 'POST', body: { orders: ready.map(payload) } });
    for (const r of results) {
      state.rates[r.key] = { ...r, defaultCode: r.code };
      delete state.errors[r.key];
      renderResult(r.key);
    }
  } catch (e) {
    alertMsg(esc(e.message));
  } finally {
    btn.textContent = 'Obtenir les tarifs';
    updateBar();
  }
});

// ---------------- Validation et génération ----------------

$('#shipBtn').addEventListener('click', async () => {
  const ready = selectedPending().filter((o) => state.rates[o.key] && !state.rates[o.key].error);
  if (!ready.length) return;
  const btn = $('#shipBtn');
  btn.disabled = true;
  let previews;
  try {
    ({ results: previews } = await api('/api/preview', {
      method: 'POST',
      body: { items: ready.map((o) => ({ order: payload(o), serviceCode: state.rates[o.key].code })) },
    }));
  } catch (e) {
    alertMsg(esc(e.message));
    return;
  } finally {
    updateBar();
  }
  const sums = {};
  $('#confirmBody').innerHTML = previews.map((pv) => {
    const o = byKey(pv.key);
    const r = state.rates[pv.key];
    const x = r.rates.find((y) => y.code === r.code);
    sums[x.currency] = (sums[x.currency] || 0) + x.total;
    return previewHtml(o, pv, x);
  }).join('');
  $('#confirmTotal').textContent = Object.entries(sums).map(([c, v]) => fmt(v, c)).join(' + ');
  const s = state.status;
  $('#confirmWarn').textContent = s.mock
    ? 'Mode démo : aucune étiquette réelle ne sera créée.'
    : s.upsEnv === 'production'
      ? `${ready.length} étiquette(s) seront créées et facturées sur votre compte UPS.`
      : 'Environnement de test UPS : étiquettes non valables pour l\'envoi.';
  const blocked = previews.filter((p) => p.error).length;
  $('#confirmOk').disabled = blocked > 0;
  const dlg = $('#confirmDlg');
  dlg.returnValue = '';
  dlg.showModal();
  dlg.onclose = async () => {
    if (dlg.returnValue !== 'ok') return;
    await ship(ready);
  };
});

function previewHtml(o, pv, rate) {
  const img = o.items.find((i) => i.image)?.image;
  const head = `<div class="pv-head">${img ? `<img class="pv-thumb" src="${esc(img)}" alt="">` : ''}<span class="plat ${o.platform}">${PLAT[o.platform]}</span> <strong>${esc(o.ref)}</strong>
    <span>${esc(rate.name)}</span><span class="pv-price">${fmt(rate.total, rate.currency)}</span></div>`;
  if (pv.error) return `<section class="pv">${head}<p class="error">${esc(pv.error)}</p></section>`;
  const t = pv.shipTo;
  const row = (k, v, cls = '') => `<tr class="${cls}"><th>${k}</th><td>${v || '<span class="muted">—</span>'}</td></tr>`;
  const c = pv.customs;
  const masked = JSON.stringify(pv.request, null, 2).replace(/("(?:ShipperNumber|AccountNumber)":\s*")(\w*)(\w{2})"/g, (m, a, b, d) => `${a}${'•'.repeat(b.length)}${d}"`);
  return `<section class="pv">${head}
    ${c?.vatNote ? `<p class="vatbanner"><strong>TVA déjà payée</strong> — mention ajoutée sur la facture commerciale (Comments) et sur l'étiquette (référence 2) :<br>${esc(c.vatNote)}</p>` : ''}
    ${pv.warnings.length ? `<ul class="pv-warn">${pv.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
    <div class="pv-grid">
      <table><caption>Destinataire</caption>
        ${row('Nom', esc(t.name))}
        ${t.attention !== t.name ? row('À l\'attention de', esc(t.attention)) : ''}
        ${t.lines.map((l, i) => row(`Adresse ${i + 1}`, `<code>${esc(l)}</code>`)).join('')}
        ${row('Code postal / ville', esc(`${t.postalCode} ${t.city}`))}
        ${t.state ? row('État / région', esc(t.state)) : ''}
        ${row('Pays', esc(t.country))}
        ${row('Téléphone', esc(t.phone))}
        ${row('E-mail', esc(t.email))}
        ${row('Type', t.residential ? 'Particulier (adresse résidentielle)' : 'Entreprise')}
      </table>
      <table><caption>Envoi</caption>
        ${row('Expéditeur', `${esc(pv.shipper.name)} — ${pv.shipper.business ? 'entreprise' : 'particulier'}`)}
        ${row('Référence 1 (n° de commande)', `<code>${esc(pv.reference)}</code>`)}
        ${pv.references?.[1] ? row('Référence 2 (imprimée sur l\'étiquette)', `<code>${esc(pv.references[1])}</code>`, 'vatrow') : ''}
        ${row('Assurance Figural', pv.insurance ? (() => { const i = state.rates[pv.key]?.insurance; return i?.value ? `<strong>valeur assurée ${fmt(i.value, 'EUR')}</strong>${i.price != null ? ` · frais ${fmt(i.price, i.currency)}` : ''} (déclarée après création de l'étiquette)` : `${esc(pv.insurance)} (déclarée après création de l'étiquette)`; })() : 'aucune')}
        ${row('Colis', esc(`${pv.package.dims} · ${pv.package.weight}`))}
        ${row('Description colis', esc(pv.package.description))}
      </table>
      ${c ? `<table><caption>Documents douaniers (facture commerciale)</caption>
        ${row('N° de facture', `<code>${esc(c.invoiceNumber)}</code>`)}
        ${row('Motif', c.reason === 'SALE' ? 'Vente (SALE)' : esc(c.reason))}
        ${row('Description marchandise', esc(c.description))}
        ${row('Code SH', c.hsCode ? esc(c.hsCode) : 'aucun')}
        ${row('Unité', c.unit === 'PKG' ? 'Colis (PKG)' : esc(c.unit))}
        ${row('Quantité', esc(c.quantity))}
        ${row('Valeur unitaire', fmt(c.unitValue, c.currency))}
        ${row('Valeur totale en douane', fmt(c.total, c.currency))}
        ${row('Pays d\'origine', esc(c.origin))}
        ${row('Droits et taxes payés par', esc(c.dutiesPaidBy))}
        ${c.vatNote ? row('Mention TVA (facture + étiquette)', `<strong>${esc(c.vatNote)}</strong>`, 'vatrow') : ''}
      </table>` : ''}
    </div>
    <details><summary>Requête exacte envoyée à UPS</summary><pre>${esc(masked)}</pre></details>
  </section>`;
}

async function ship(list) {
  const btn = $('#shipBtn');
  btn.disabled = true;
  btn.textContent = 'Création des bordereaux…';
  try {
    const { results } = await api('/api/ship', {
      method: 'POST',
      body: { items: list.map((o) => ({ order: payload(o), serviceCode: state.rates[o.key].code })) },
    });
    const okKeys = [];
    for (const r of results) {
      const o = byKey(r.key);
      if (!o) continue;
      if (r.shipment && !r.error) {
        o.shipment = r.shipment;
        okKeys.push(r.key);
        state.sel.delete(r.key);
      } else {
        state.errors[r.key] = r.error;
      }
    }
    state.sessionShipped = [...new Set([...state.sessionShipped, ...okKeys])];
    const fails = results.length - okKeys.length;
    if (okKeys.length) {
      alertMsg(`${okKeys.length} bordereau(x) créé(s). <a href="/print?keys=${encodeURIComponent(okKeys.join(','))}" target="_blank">Imprimer maintenant</a>`, 'ok');
    }
    if (fails) alertMsg(`${fails} échec(s) : voir le message sous chaque commande.`);
    render();
  } catch (e) {
    alertMsg(esc(e.message));
  } finally {
    btn.textContent = 'Valider et générer';
    updateBar();
  }
}

$('#printBtn').addEventListener('click', () => {
  const keys = printKeys();
  if (keys.length) window.open(`/print?keys=${encodeURIComponent(keys.join(','))}`, '_blank');
});

$('#quitBtn').addEventListener('click', async () => {
  if (!confirm("Arrêter l'application ?")) return;
  try {
    await api('/api/shutdown', { method: 'POST' });
  } catch {}
  document.body.innerHTML = '<p style="padding:40px;font:16px system-ui">Application arrêtée. Vous pouvez fermer cet onglet.</p>';
});

$('#logoutBtn').addEventListener('click', async () => {
  await api('/logout', { method: 'POST' }).catch(() => {});
  location.href = '/login';
});

// ---------------- Démarrage ----------------

(async () => {
  const c = new URLSearchParams(location.search).get('connected');
  if (c) {
    alertMsg(`${PLAT[c] || c} connecté.`, 'ok', 4000);
    history.replaceState(null, '', '/');
  }
  try {
    await loadStatus();
    await loadOrders();
  } catch (e) {
    alertMsg(esc(e.message));
  }
})();

// ---------------- Estimation rapide (sans étiquette) ----------------

let lastQuote = null;

// « Créer l'envoi » : crée une commande manuelle pré-remplie (dimensions, poids, destination, service choisi)
$('#quoteOut').addEventListener('click', async (ev) => {
  const btn = ev.target.closest('[data-create]');
  if (!btn || !lastQuote) return;
  const { body, r } = lastQuote;
  btn.disabled = true;
  try {
    const { key } = await api('/api/manual', {
      method: 'POST',
      body: {
        address: { postalCode: body.postalCode, country: body.country, city: body.city, state: body.state },
        parcel: { length: body.length, width: body.width, height: body.height, weight: body.weight, value: body.value },
      },
    });
    state.rates[key] = { rates: r.rates, code: btn.dataset.create, defaultCode: r.code, rule: r.rule, warning: r.warning, insurance: r.insurance };
    state.openAddr.add(key);
    state.sel.add(key);
    $('#hideShipped').checked = true;
    await loadOrders();
    document.querySelector(`[data-card="${CSS.escape(key)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    alertMsg('Envoi créé dans la liste : complétez le destinataire, le contenu et la valeur, puis « Valider et générer ».', 'ok', 8000);
  } catch (e) {
    alertMsg(esc(e.message));
    btn.disabled = false;
  }
});

$('#orders').addEventListener('click', async (ev) => {
  const b = ev.target.closest('[data-del-manual]');
  if (!b) return;
  try {
    await api(`/api/manual/${encodeURIComponent(b.dataset.delManual)}`, { method: 'DELETE' });
    state.sel.delete(b.dataset.delManual);
    await loadOrders();
  } catch (e) {
    alertMsg(esc(e.message));
  }
});

$('#quoteForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const out = $('#quoteOut');
  const btn = $('#quoteBtn');
  const body = Object.fromEntries(new FormData(ev.target).entries());
  btn.disabled = true;
  out.innerHTML = '<span class="muted">Interrogation UPS…</span>';
  try {
    const r = await api('/api/quote', { method: 'POST', body });
    lastQuote = { body, r };
    const rows = r.rates.map((x) => {
      const best = x.code === r.code;
      return `<tr class="${best ? 'best' : ''}"><td>${esc(x.name)}${best ? ' ★' : ''}</td>
        <td><strong>${fmt(x.total, x.currency)}</strong>${x.negotiated ? ' <span class="muted">(négocié)</span>' : ''}</td>
        <td class="muted">${x.negotiated && Number.isFinite(x.publishedTotal) ? `public : ${fmt(x.publishedTotal, x.currency)}` : ''}</td>
        <td class="muted">${x.billingWeight ? `facturé sur ${x.billingWeight} ${esc((x.billingUnit || 'KGS').replace('KGS', 'kg'))}` : ''}</td>
        <td class="muted">${x.days ? `${x.days} j` : ''}</td>
        <td><button type="button" class="btn small" data-create="${esc(x.code)}">Créer l'envoi</button></td></tr>`;
    }).join('');
    out.innerHTML = `${r.warning ? `<p class="warn">${esc(r.warning)}</p>` : ''}
      ${volKg(body.length, body.width, body.height) ? `<p class="muted">Poids volumétrique : <strong>${fmt2(volKg(body.length, body.width, body.height))} kg</strong> (poids réel : ${esc(String(body.weight).replace('.', ','))} kg)</p>` : ''}
      ${insTag(r.insurance) ? `<p>${insTag(r.insurance)} <span class="muted">(en plus du tarif UPS)</span></p>` : ''}
      <table class="quote-table">${rows}</table>
      <p class="muted">★ = service retenu automatiquement par l'application pour cette destination. Estimation : aucune étiquette créée.</p>`;
  } catch (e) {
    out.innerHTML = `<p class="error">${esc(e.message)}</p>`;
  } finally {
    btn.disabled = false;
  }
});

// Charge les commandes déjà expédiées (15 derniers jours) directement depuis les plateformes
$('#shippedBtn').addEventListener('click', async () => {
  const btn = $('#shippedBtn');
  btn.disabled = true;
  btn.textContent = 'Chargement…';
  try {
    const { orders, errors } = await api('/api/shipped?days=15');
    for (const e of errors) alertMsg(`<strong>${esc(PLAT[e.platform])}</strong> : ${esc(e.message)}`);
    state.ext = [];
    let added = 0;
    for (const o of orders) {
      const full = {
        ...o,
        address: { ...o.address, ...(o.draft?.address || {}) },
        parcel: cleanHs({ ...defaultParcel(o), ...(o.draft?.parcel || {}) }),
      };
      const i = state.orders.findIndex((x) => x.key === o.key);
      if (i < 0) { state.orders.push(full); state.ext.push(full); added++; }
      else state.orders[i] = { ...state.orders[i], archived: true };
    }
    state.orders.sort((a, b) => String(b.date).localeCompare(String(a.date)));
    $('#hideShipped').checked = false;
    render();
    alertMsg(`${orders.length} commande(s) expédiée(s) lue(s) sur les plateformes (15 derniers jours), ${added} ajoutée(s) à la liste.`, 'ok', 6000);
  } catch (err) {
    alertMsg(esc(err.message));
  } finally {
    btn.disabled = false;
    btn.textContent = 'Charger les expédiées (15 j)';
  }
});

// Assurance d'un colis sans commande de départ (formulaire libre)
$('#freeInsBtn').addEventListener('click', () => {
  const d = document.createElement('div');
  d.className = 'modal-bg';
  const f2 = (n, l, ph = '') => `<label>${l} <input name="${n}" autocomplete="off" placeholder="${ph}"></label>`;
  d.innerHTML = `<form class="modal"><h3>Assurer un colis (Figural)</h3>
    ${f2('ref', 'N° de commande', 'facultatif')}${f2('name', 'Nom du destinataire')}${f2('line1', 'Adresse')}${f2('line2', 'Complément')}
    ${f2('postalCode', 'Code postal')}${f2('city', 'Ville')}${f2('state', 'État / région')}${f2('country', 'Pays (code ISO, ex. US)')}${f2('email', 'E-mail du destinataire', 'facultatif')}
    ${f2('value', 'Valeur à assurer (EUR par défaut)')}
    <label>Devise <select name="currency"><option>EUR</option><option>USD</option><option>GBP</option><option>CAD</option><option>CHF</option><option>AUD</option></select></label>
    <label>Transporteur <input name="carrier" value="Happy Post"></label>${f2('tracking', 'N° de suivi', 'facultatif')}
    <p class="muted">Aucune étiquette ni mise à jour de plateforme : seule l'assurance Figural est créée.</p>
    <div class="row"><button type="button" class="btn" data-x>Annuler</button><button class="btn primary">Assurer</button></div></form>`;
  document.body.appendChild(d);
  const f = d.querySelector('form');
  f.ref.focus();
  d.querySelector('[data-x]').addEventListener('click', () => d.remove());
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(f).entries());
    const btn = f.querySelector('.primary');
    btn.disabled = true;
    try {
      const r = await api('/api/insure-free', { method: 'POST', body });
      d.remove();
      alertMsg(`Colis assuré chez Figural : valeur ${fmt(r.insurance.value, 'EUR')}, frais ${fmt(r.insurance.price, r.insurance.currency)}.`, 'ok', 8000);
    } catch (err) {
      btn.disabled = false;
      alertMsg(esc(err.message));
    }
  });
});

// Fenêtre « transporteur + suivi » : reste ouverte si on change d'onglet (contrairement à prompt())
function askCarrier(o) {
  return new Promise((resolve) => {
    const last = localStorage.getItem('lastCarrier') || 'Happy Post';
    const d = document.createElement('div');
    d.className = 'modal-bg';
    d.innerHTML = `<form class="modal">
      <h3>Assurer ${esc(o.ref)} (Figural)</h3>
      <label>Transporteur <input name="carrier" list="carriers" value="${esc(last)}" autocomplete="off"></label>
      <datalist id="carriers"><option>Happy Post</option><option>Colissimo</option><option>UPS</option><option>DHL</option><option>Chronopost</option><option>La Poste</option><option>FedEx</option></datalist>
      <label>N° de suivi <input name="tracking" autocomplete="off" placeholder="facultatif"></label>
      <p class="muted">Transmis à Figural et envoyé à la plateforme de vente (l'acheteur est prévenu). Laissez vide si vous ne les avez pas encore.</p>
      <div class="row"><button type="button" class="btn" data-x>Annuler</button><button class="btn primary">Assurer</button></div></form>`;
    document.body.appendChild(d);
    const f = d.querySelector('form');
    f.tracking.focus();
    const close = (v) => { d.remove(); resolve(v); };
    f.addEventListener('submit', (e) => {
      e.preventDefault();
      const carrier = f.carrier.value.trim();
      if (carrier) localStorage.setItem('lastCarrier', carrier);
      close({ carrier, tracking: f.tracking.value.trim() });
    });
    d.querySelector('[data-x]').addEventListener('click', () => close(null));
  });
}

// ---------------- Export Happy Post (Excel d'import de colis) ----------------

$('#hpBtn').addEventListener('click', async () => {
  const sel = selectedPending();
  const ready = sel.filter((o) => !markMissing(o));
  if (ready.length < sel.length) alertMsg(`${sel.length - ready.length} commande(s) incomplète(s) : champs en rouge.`, 'err', 5000);
  if (!ready.length) return;
  const btn = $('#hpBtn');
  btn.disabled = true;
  try {
    const r = await fetch('/api/export/happypost', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orders: ready.map(payload) }),
    });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `Erreur ${r.status}`);
    const url = URL.createObjectURL(await r.blob());
    const a = Object.assign(document.createElement('a'), { href: url, download: `happypost-${new Date().toISOString().slice(0, 10)}.xlsx` });
    a.click();
    URL.revokeObjectURL(url);
    alertMsg(`Fichier Happy Post téléchargé (${ready.length} colis) : à importer dans Happy Post.`, 'ok', 6000);
  } catch (e) {
    alertMsg(esc(e.message));
  } finally {
    updateBar();
  }
});

// ---------------- Marquer comme traitée (expédiée avec une autre plateforme) ----------------

$('#doneBtn').addEventListener('click', async () => {
  const sel = selectedPending();
  if (!sel.length) return;
  if (!confirm(`Marquer ${sel.length} commande(s) comme traitée(s) ailleurs ? Elles seront masquées de la liste (réversible via « Rétablir »).`)) return;
  try {
    await api('/api/handled', { method: 'POST', body: { keys: sel.map((o) => o.key) } });
    for (const o of sel) state.sel.delete(o.key);
    await loadOrders();
  } catch (e) {
    alertMsg(esc(e.message));
  }
});

$('#orders').addEventListener('click', async (ev) => {
  const ic = ev.target.closest('[data-ship-insure-cancel]');
  if (ic) {
    if (!confirm("Annuler l'assurance Figural de ce colis ? L'étiquette UPS est conservée.")) return;
    try {
      await api(`/api/insure/${encodeURIComponent(ic.dataset.shipInsureCancel)}`, { method: 'DELETE' });
      const o = byKey(ic.dataset.shipInsureCancel);
      if (o?.shipment) delete o.shipment.insurance;
      renderResult(o.key);
    } catch (e) {
      alertMsg(esc(e.message));
    }
    return;
  }
  const add = ev.target.closest('[data-add-sub]');
  if (add) return addSub(add.dataset.addSub);
  const del = ev.target.closest('[data-del-sub]');
  if (del) {
    const s = byKey(del.dataset.delSub);
    if (!s || isDone(s)) return;
    state.orders.splice(state.orders.indexOf(s), 1);
    delete state.rates[s.key];
    saveDraft(s.parent);
    render();
  }
});

$('#orders').addEventListener('click', async (ev) => {
  const b = ev.target.closest('[data-unhandle]');
  if (!b) return;
  try {
    await api(`/api/handled/${encodeURIComponent(b.dataset.unhandle)}`, { method: 'DELETE' });
    await loadOrders();
  } catch (e) {
    alertMsg(esc(e.message));
  }
});
