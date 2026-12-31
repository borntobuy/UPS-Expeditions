import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { config, ROOT } from './config.js';
import { load, save, update, LABELS_DIR, purgeThumbs } from './store.js';
import * as ups from './ups.js';
import * as figural from './figural.js';
import * as ebay from './connectors/ebay.js';
import * as etsy from './connectors/etsy.js';
import * as shopify from './connectors/shopify.js';
import { installAuth } from './auth.js';
import { buildHappyPostXlsx } from './happypost.js';
import { mockOrders, mockRates, mockShipment } from './mock.js';
import { needsCustoms, pickService, serviceName, zoneOf } from './zones.js';

const app = express();
app.use(express.json({ limit: '2mb' }));
installAuth(app);
app.use(express.static(path.join(ROOT, 'public')));
app.use('/labels', express.static(LABELS_DIR));

const PLATFORMS = { ebay, etsy, shopify };
const DEFAULT_PRESETS = [
  { name: 'Petit', length: 25, width: 20, height: 10, weight: 1 },
  { name: 'Moyen', length: 40, width: 30, height: 20, weight: 3 },
  { name: 'Grand', length: 60, width: 40, height: 40, weight: 8 },
];
if (!load('presets', null)) save('presets', DEFAULT_PRESETS);

const wrap = (fn) => (req, res) =>
  Promise.resolve(fn(req, res)).catch((e) => res.status(500).json({ error: e.message }));

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

// ---------- Statut / réglages ----------

const WHERE = () => (config.hosted ? 'les variables Render (Environment)' : 'le fichier .env');
const MISSING = {
  ebay: () => [['EBAY_CLIENT_ID', config.ebay.clientId], ['EBAY_CLIENT_SECRET', config.ebay.clientSecret], ['EBAY_RUNAME', config.ebay.ruName]],
  etsy: () => [['ETSY_KEYSTRING', config.etsy.keystring], ['ETSY_SHARED_SECRET', config.etsy.sharedSecret], ['ETSY_REDIRECT_URI', config.etsy.redirectUri]],
  shopify: () =>
    config.shopify.adminToken
      ? [['SHOPIFY_SHOP', config.shopify.shop]]
      : [['SHOPIFY_SHOP', config.shopify.shop], ['SHOPIFY_CLIENT_ID', config.shopify.clientId], ['SHOPIFY_CLIENT_SECRET', config.shopify.clientSecret]],
};
const missingVars = (k) => MISSING[k]().filter(([, v]) => !v).map(([n]) => n);

function etsyWarnings() {
  const { keystring, redirectUri } = config.etsy;
  if (!keystring) return [];
  if (!redirectUri)
    return [`Etsy : renseignez ETSY_REDIRECT_URI dans ${WHERE()} avec une des « Callback URLs » déclarées dans l'app Etsy (copie exacte).`];
  if (!redirectUri.startsWith('https://'))
    return ['Etsy : ETSY_REDIRECT_URI doit commencer par https:// (exigence Etsy).'];
  return [];
}

app.post('/api/settings', (req, res) => {
  update('settings', {}, (s) => {
    if (typeof req.body?.proRecipients === 'boolean') s.proRecipients = req.body.proRecipients;
  });
  res.json({ proRecipients: ups.proRecipients() });
});

app.get('/api/status', (req, res) => {
  const platforms = Object.fromEntries(
    Object.entries(PLATFORMS).map(([k, m]) => [
      k,
      {
        configured: config.mock || m.configured(),
        connected: config.mock || m.connected(),
        // bouton « Connecter » (Shopify seulement en mode oauth)
        connectable: k !== 'shopify' || m.needsConnect(),
        reconnect: !config.mock && k === 'etsy' && m.needsReconnect(),
        // connexion par copier-coller de l'adresse d'arrivée (sinon retour automatique)
        paste: !config.mock && (k === 'ebay' ? !config.hosted : k === 'etsy' ? m.pasteFlow() : false),
        missing: config.mock ? [] : missingVars(k),
      },
    ]),
  );
  res.json({
    mock: config.mock,
    hosted: config.hosted,
    authEnabled: Boolean(config.auth.password),
    configWhere: WHERE(),
    upsEnv: config.mock ? 'démo' : config.ups.env,
    upsConfigured: config.mock || ups.upsConfigured(),
    shipperOk: Boolean(config.shipper.line1 && config.shipper.phone),
    labelFormat: config.ups.labelFormat,
    platforms,
    proRecipients: ups.proRecipients(),
    figural: figural.configured(),
    etsyQuota: config.mock ? null : etsy.quotaInfo(),
    warnings: config.mock ? [] : [...(ebay.configured() ? ebay.diagnose() : []), ...etsyWarnings()],
    presets: load('presets', DEFAULT_PRESETS),
  });
});

app.put('/api/presets', (req, res) => {
  const list = (Array.isArray(req.body) ? req.body : [])
    .filter((p) => p && p.name)
    .map((p) => ({
      name: String(p.name).slice(0, 30),
      length: Number(p.length) || 0,
      width: Number(p.width) || 0,
      height: Number(p.height) || 0,
      weight: Number(p.weight) || 0,
    }));
  save('presets', list);
  res.json(list);
});

// ---------- Commandes ----------

// Colis supplémentaires d'une commande : clés « <commande>~2 », « ~3 »… (une expédition UPS et une assurance chacun)
function subsOf(key, shipments) {
  const ins = load('insurances', {});
  const out = {};
  for (const [k, rec] of Object.entries(shipments)) {
    if (k.startsWith(`${key}~`) && !rec.voided) out[k] = { shipment: rec, insurance: ins[k] || null };
  }
  for (const [k, v] of Object.entries(ins)) if (k.startsWith(`${key}~`) && !out[k]) out[k] = { shipment: null, insurance: v };
  return out;
}

app.get(
  '/api/orders',
  wrap(async (req, res) => {
    const errors = [];
    let orders = [];
    if (config.mock) {
      orders = mockOrders();
    } else {
      const checked = [];
      const results = await Promise.all(
        Object.entries(PLATFORMS).map(async ([name, m]) => {
          if (!m.configured() || !m.connected()) return [];
          try {
            const list = await m.fetchOrders();
            checked.push(name);
            return list;
          } catch (e) {
            errors.push({ platform: name, message: e.message });
            return [];
          }
        }),
      );
      orders = results.flat();
      // miniatures des commandes traitées (ici ou ailleurs) : supprimées
      try {
        purgeThumbs(new Set(orders.map((o) => o.key)), checked);
      } catch (e) {
        console.error(`Nettoyage des miniatures : ${e.message}`);
      }
    }
    const drafts = load('drafts', {});
    const shipments = load('shipments', {});
    orders = [...orders, ...Object.values(load('manual', {}))];  // + envois créés à la main (hors plateformes)
    // commandes expédiées avec l'outil mais que la plateforme ne renvoie plus (plus « à expédier ») :
    // reconstituées depuis l'enregistrement ; pour les anciens envois, relues une fois sur la plateforme (par numéro de commande)
    const have = new Set(orders.map((o) => o.key));
    const orphans = Object.values(shipments).filter((s) => !s.voided && !have.has(s.key) && !s.key.includes('~'));
    let budget = 4; // limite d'appels aux plateformes par chargement
    for (const s of orphans) {
      if (!s.snapshot && budget > 0 && PLATFORMS[s.platform]?.fetchOne && PLATFORMS[s.platform].configured() && PLATFORMS[s.platform].connected()
          && !(s.snapshotTry && Date.now() - s.snapshotTry < 3600e3)) {
        budget--;
        let snap = null;
        try {
          const f = await PLATFORMS[s.platform].fetchOne(s.platform === 'shopify' ? s.key.split(':')[1] : s.ref);
          snap = {
            date: f.date, buyer: f.buyer, address: f.address, currency: f.currency,
            goodsValue: f.goodsValue || 0, shippingPaid: f.shippingPaid || 0,
            items: f.items.map((i) => ({ title: i.title, qty: i.qty, image: i.image || '' })),
          };
        } catch (e) {
          console.error(`Relecture ${s.key} : ${e.message}`);
        }
        update('shipments', {}, (all) => {
          if (all[s.key]) {
            if (snap) all[s.key].snapshot = snap;
            else all[s.key].snapshotTry = Date.now();
          }
        });
        if (snap) s.snapshot = snap;
      }
      const n = s.snapshot;
      orders.push({
        key: s.key, platform: s.platform, ref: s.ref, date: n?.date || s.createdAt, buyer: n?.buyer || s.name || '',
        address: { name: s.name || '', company: '', line1: '', line2: '', city: '', state: '', postalCode: '', country: s.country || '', phone: '', email: '', ...(n?.address || s.address || {}) },
        items: n?.items?.length ? n.items : [{ title: s.contents || 'Colis expédié', qty: 1, image: s.image || '' }],
        goodsValue: n?.goodsValue || s.declared?.value || 0, shippingPaid: n?.shippingPaid || 0,
        currency: n?.currency || s.declared?.currency || s.currency || 'EUR', archived: true,
      });
    }
    // commandes « traitées ailleurs » ou assurées seules (sans étiquette UPS) que la plateforme ne renvoie plus :
    // relues sur la plateforme (au plus 'budget' par chargement), puis conservées dans 'snapshots'
    const snaps = load('snapshots', {});
    const known = new Set(orders.map((o) => o.key));
    const extraKeys = [...Object.keys(load('handled', {})), ...Object.keys(load('insurances', {}))]
      .filter((k) => !k.startsWith('free:') && !k.includes('~') && !known.has(k));
    for (const key of [...new Set(extraKeys)]) {
      const [platform, ref] = [key.split(':')[0], key.slice(key.indexOf(':') + 1)];
      const m = PLATFORMS[platform];
      let n = snaps[key]?.snapshot;
      if (!n && budget > 0 && m?.fetchOne && m.configured() && m.connected() && !(snaps[key]?.tryAt && Date.now() - snaps[key].tryAt < 3600e3)) {
        budget--;
        try {
          const f = await m.fetchOne(ref);
          n = {
            date: f.date, buyer: f.buyer, address: f.address, currency: f.currency,
            goodsValue: f.goodsValue || 0, shippingPaid: f.shippingPaid || 0,
            items: f.items.map((i) => ({ title: i.title, qty: i.qty, image: i.image || '' })),
          };
          update('snapshots', {}, (all) => { all[key] = { snapshot: n }; });
        } catch (e) {
          console.error(`Relecture ${key} : ${e.message}`);
          update('snapshots', {}, (all) => { all[key] = { tryAt: Date.now() }; });
        }
      }
      if (!m) continue;
      orders.push({
        key, platform, ref, date: n?.date || load('handled', {})[key]?.at || load('insurances', {})[key]?.at || null, buyer: n?.buyer || '',
        address: { name: '', company: '', line1: '', line2: '', city: '', state: '', postalCode: '', country: '', phone: '', email: '', ...(n?.address || {}) },
        items: n?.items?.length ? n.items : [{ title: 'Commande expédiée (détails indisponibles)', qty: 1, image: '' }],
        goodsValue: n?.goodsValue || 0, shippingPaid: n?.shippingPaid || 0, currency: n?.currency || 'EUR', archived: true,
      });
    }
    orders = orders
      .map((o) => ({
        ...o,
        zone: zoneOf(o.address.country),
        customs: needsCustoms(o.address.country, o.address.postalCode),
        vatNote: ups.vatNote(o),
        draft: drafts[o.key] || o.draft || null,
        shipment: shipments[o.key] && !shipments[o.key].voided ? shipments[o.key] : null,
        handled: load('handled', {})[o.key] || null,
        insurance: load('insurances', {})[o.key] || null,
        subs: subsOf(o.key, shipments),
      }))
      .sort((a, b) => String(b.date).localeCompare(String(a.date)));
    res.json({ orders, errors });
  }),
);

// Commandes déjà expédiées lues directement sur les plateformes (même celles que l'outil n'a pas traitées)
app.get(
  '/api/shipped',
  wrap(async (req, res) => {
    const days = Math.min(60, Math.max(1, Number(req.query.days) || 15));
    const errors = [];
    let orders = [];
    if (config.mock) {
      orders = [];
    } else {
      const results = await Promise.all(
        Object.entries(PLATFORMS).map(async ([name, m]) => {
          if (!m.fetchShipped || !m.configured() || !m.connected()) return [];
          try {
            return await m.fetchShipped(days);
          } catch (e) {
            errors.push({ platform: name, message: e.message });
            return [];
          }
        }),
      );
      orders = results.flat();
    }
    const drafts = load('drafts', {});
    const shipments = load('shipments', {});
    const handled = load('handled', {});
    const insurances = load('insurances', {});
    orders = orders
      .map((o) => ({
        ...o,
        zone: zoneOf(o.address.country),
        customs: needsCustoms(o.address.country, o.address.postalCode),
        vatNote: ups.vatNote(o),
        draft: drafts[o.key] || null,
        shipment: shipments[o.key] && !shipments[o.key].voided ? shipments[o.key] : null,
        handled: handled[o.key] || null,
        insurance: insurances[o.key] || null,
        subs: subsOf(o.key, shipments),
        archived: true,
      }))
      .sort((a, b) => String(b.date).localeCompare(String(a.date)));
    res.json({ orders, errors, days });
  }),
);

app.put('/api/drafts/:key', (req, res) => {
  update('drafts', {}, (d) => {
    d[req.params.key] = { ...req.body, savedAt: new Date().toISOString() };
  });
  res.json({ ok: true });
});

// ---------- Commandes traitées ailleurs (expédiées avec une autre plateforme) ----------

app.post('/api/handled', (req, res) => {
  const keys = (Array.isArray(req.body?.keys) ? req.body.keys : []).map(String).filter(Boolean);
  const note = String(req.body?.note || 'Expédiée avec une autre plateforme').slice(0, 100);
  update('handled', {}, (h) => {
    for (const k of keys) h[k] = { at: new Date().toISOString(), note };
  });
  try {
    purgeThumbs(null, []);
  } catch {}
  res.json({ ok: true, count: keys.length });
});

app.delete('/api/handled/:key', (req, res) => {
  update('handled', {}, (h) => {
    delete h[req.params.key];
  });
  res.json({ ok: true });
});

// ---------- Contrôle des données avant appel UPS ----------

function checkOrder(o) {
  const p = o?.parcel || {};
  const a = o?.address || {};
  const miss = [];
  for (const k of ['length', 'width', 'height', 'weight']) if (!(Number(p[k]) > 0)) miss.push(k);
  if (!String(p.contents || '').trim()) miss.push('contenu');
  if (!(Number(p.value) > 0)) miss.push('valeur');
  if (!p.currency) miss.push('devise');
  if (!a.name || !a.line1 || !a.city || !a.country) miss.push('adresse');
  if (a.country === 'US' && !a.state) miss.push('État (US)');
  // UPS : code SH de 6 à 15 caractères (erreur 128048 sinon) ; vide = pas de code
  const hs = String(p.hsCode || '').replace(/[\s.]/g, '');
  if (hs && !/^[0-9A-Za-z]{6,15}$/.test(hs)) miss.push('code SH (6 à 15 chiffres, ex. 970690)');
  const labels = { length: 'longueur', width: 'largeur', height: 'hauteur', weight: 'poids' };
  return miss.map((m) => labels[m] || m);
}

// ---------- Tarifs ----------

// Frais d'assurance Figural (estimation, sans rien créer) — n'empêche jamais d'afficher les tarifs UPS
// Valeur assurée calculée automatiquement (euros), sans la valeur saisie à la main : affichée dans la case « Valeur assurée »
async function autoInsured(o) {
  try {
    return await figural.insuredEur({ ...o, parcel: { ...o.parcel, insuredValue: '' } });
  } catch {
    return null;
  }
}

async function insuranceFor(o) {
  if (!figural.wanted(o.parcel)) return null;
  if (!figural.configured()) return { error: 'Figural non configuré (FIGURAL_API_ID / FIGURAL_API_SECRET)' };
  try {
    const value = await figural.insuredEur(o);
    return { value, ...(await figural.getPrice(value)) };
  } catch (e) {
    return { error: e.message };
  }
}

// Assurance Figural après coup d'un colis UPS déjà expédié (n° de suivi connu).
// POST { dryRun: true|false (défaut true = simulation, rien n'est créé chez Figural), items: [{ ref, tracking, name, line1, line2, postalCode, city, state, country, email, amount, currency, contents }] }
// amount/currency = prix des marchandises + port payé par l'acheteur (converti en euros comme à la création d'étiquette)
app.post(
  '/api/insure-existing',
  wrap(async (req, res) => {
    if (!figural.configured()) throw new Error('Figural non configuré (FIGURAL_API_ID / FIGURAL_API_SECRET)');
    const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 20) : [];
    const dry = req.body?.dryRun !== false;
    const out = [];
    for (const it of items) {
      try {
        if (!it.tracking || !it.ref || !(Number(it.amount) > 0)) throw new Error('ref, tracking et amount requis');
        const o = {
          ref: String(it.ref),
          address: { name: it.name, line1: it.line1, line2: it.line2, postalCode: it.postalCode, city: it.city, state: it.state, country: it.country, email: it.email },
          parcel: { value: Number(it.amount), currency: it.currency || 'EUR', contents: it.contents || '' },
          insureBase: { amount: Number(it.amount), currency: it.currency || 'EUR' },
        };
        const value = await figural.insuredEur(o);
        if (dry) {
          out.push({ ref: it.ref, tracking: it.tracking, value, ...(await figural.getPrice(value)) });
        } else {
          out.push({ ref: it.ref, tracking: it.tracking, ...(await figural.insureParcel(o, it.tracking)) });
        }
      } catch (e) {
        out.push({ ref: it.ref, tracking: it.tracking, error: e.message });
      }
    }
    res.json({ dryRun: dry, results: out });
  }),
);


app.post(
  '/api/rates',
  wrap(async (req, res) => {
    if (!config.mock && !ups.upsConfigured()) throw new Error(`Identifiants UPS manquants dans ${WHERE()}`);
    const list = Array.isArray(req.body?.orders) ? req.body.orders : [];
    const results = await mapLimit(list, 3, async (o) => {
      const missing = checkOrder(o);
      if (missing.length) return { key: o.key, error: `Champs manquants : ${missing.join(', ')}` };
      try {
        const rates = config.mock ? mockRates(o) : await ups.shopRates(o);
        rates.sort((a, b) => a.total - b.total);
        const pick = pickService(rates, o.address.country);
        if (!pick) return { key: o.key, error: 'Aucun tarif UPS renvoyé', rates };
        return { key: o.key, rates, ...pick, insurance: await insuranceFor(o), insuredAuto: await autoInsured(o) };
      } catch (e) {
        return { key: o.key, error: e.message };
      }
    });
    res.json({ results });
  }),
);

// ---------- Estimation libre (aucune étiquette créée) ----------

app.post(
  '/api/quote',
  wrap(async (req, res) => {
    const b = req.body || {};
    const country = String(b.country || '').trim().toUpperCase();
    const postalCode = String(b.postalCode || '').trim();
    const parcel = {
      length: Number(String(b.length).replace(',', '.')),
      width: Number(String(b.width).replace(',', '.')),
      height: Number(String(b.height).replace(',', '.')),
      weight: Number(String(b.weight).replace(',', '.')),
      value: Number(String(b.value).replace(',', '.')) || 20,
      currency: 'EUR',
      contents: 'Estimation',
      insure: b.insure === 'on' || b.insure === true,
    };
    const miss = [];
    for (const [k, l] of [['length', 'longueur'], ['width', 'largeur'], ['height', 'hauteur'], ['weight', 'poids']]) {
      if (!(parcel[k] > 0)) miss.push(l);
    }
    if (!/^[A-Z]{2}$/.test(country)) miss.push('pays (code à 2 lettres, ex. FR, US)');
    if (!postalCode) miss.push('code postal');
    if (miss.length) throw new Error(`Champs manquants : ${miss.join(', ')}`);
    if (!config.mock && !ups.upsConfigured()) throw new Error(`Identifiants UPS manquants dans ${WHERE()}`);
    const o = {
      key: 'estimation',
      ref: 'estimation',
      parcel,
      address: {
        name: 'Estimation',
        line1: 'Estimation',
        city: String(b.city || '').trim() || 'Estimation',
        state: String(b.state || '').trim(),
        postalCode,
        country,
        residential: !(b.pro === 'on' || b.pro === true),
      },
    };
    const rates = config.mock ? mockRates(o) : await ups.shopRates(o);
    rates.sort((a, c) => a.total - c.total);
    res.json({ rates, ...(pickService(rates, country) || {}), insurance: await insuranceFor(o) });
  }),
);

// ---------- Envoi manuel (hors plateformes), créé depuis l'estimation ----------

app.post(
  '/api/manual',
  wrap(async (req, res) => {
    const b = req.body || {};
    const a = b.address || {};
    const p = b.parcel || {};
    const n = (v) => Number(String(v ?? '').replace(',', '.')) || '';
    const stamp = Date.now();
    const key = `manual:${stamp}`;
    const order = {
      key,
      platform: 'manual',
      ref: `MAN-${new Date().toISOString().slice(2, 10).replace(/-/g, '')}-${String(stamp).slice(-4)}`,
      date: new Date().toISOString(),
      buyer: '',
      address: {
        name: '', company: '', line1: '', line2: '', phone: '', email: '',
        city: String(a.city || '').trim(), state: String(a.state || '').trim(),
        postalCode: String(a.postalCode || '').trim(), country: String(a.country || '').trim().toUpperCase(),
      },
      items: [],
      goodsValue: n(p.value),
      currency: 'EUR',
      manual: true,
      draft: { parcel: { length: n(p.length), width: n(p.width), height: n(p.height), weight: n(p.weight), value: n(p.value), currency: 'EUR' } },
    };
    update('manual', {}, (m) => {
      m[key] = order;
    });
    res.json({ key });
  }),
);

app.delete('/api/manual/:key', (req, res) => {
  const key = req.params.key;
  if (load('shipments', {})[key] && !load('shipments', {})[key].voided) {
    return res.status(400).json({ error: 'Un bordereau existe : annulez-le avant de supprimer' });
  }
  update('manual', {}, (m) => {
    delete m[key];
  });
  update('drafts', {}, (d) => {
    delete d[key];
  });
  res.json({ ok: true });
});

// ---------- Export Happy Post (fichier d'import de colis, aucun appel à un transporteur) ----------

app.post(
  '/api/export/happypost',
  wrap(async (req, res) => {
    const list = Array.isArray(req.body?.orders) ? req.body.orders : [];
    if (!list.length) throw new Error('Aucune commande sélectionnée');
    for (const o of list) {
      const missing = checkOrder(o);
      if (missing.length) throw new Error(`${o?.ref || o?.key} : champs manquants : ${missing.join(', ')}`);
    }
    const { buffer, problems } = await buildHappyPostXlsx(list);
    if (problems.length) throw new Error(problems.join(' | '));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="happypost-${new Date().toISOString().slice(0, 10)}.xlsx"`);
    res.send(buffer);
  }),
);

// ---------- Aperçu avant création (aucun appel UPS) ----------

app.post(
  '/api/preview',
  wrap(async (req, res) => {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    const results = items.map(({ order: o, serviceCode }) => {
      const missing = checkOrder(o);
      if (missing.length || !serviceCode) return { key: o?.key, error: `Champs manquants : ${missing.join(', ') || 'service'}` };
      try {
        return { ...ups.previewShipment(o, serviceCode), serviceName: serviceName(serviceCode) };
      } catch (e) {
        return { key: o.key, error: e.message };
      }
    });
    res.json({ results });
  }),
);

// ---------- Expédition ----------

const safe = (s) => String(s).replace(/[^\w.-]+/g, '_').slice(0, 60);
const EXT = { GIF: 'gif', PNG: 'png', ZPL: 'zpl', EPL: 'epl', SPL: 'spl', SVG: 'svg' };

function writeFile(dir, name, base64) {
  fs.mkdirSync(path.join(LABELS_DIR, dir), { recursive: true });
  fs.writeFileSync(path.join(LABELS_DIR, dir, name), Buffer.from(base64, 'base64'));
  return `/labels/${dir}/${name}`;
}

/** Envoie le numéro de suivi à la plateforme (eBay, Etsy, Shopify) et mémorise le résultat */
async function syncTracking(key) {
  const rec = load('shipments', {})[key];
  if (!rec || rec.voided || key.includes('~') || !['ebay', 'etsy', 'shopify'].includes(rec.platform)) return rec?.platformSync || null;
  let result;
  try {
    if (rec.mock || config.mock) result = { ok: true, at: new Date().toISOString(), demo: true };
    else {
      if (rec.platform === 'ebay') await ebay.markShipped(rec.ref, rec.tracking[0], rec.createdAt);
      else if (rec.platform === 'etsy') await etsy.markShipped(rec.ref, rec.tracking[0]);
      else await shopify.markShipped(key.split(':')[1], rec.tracking[0]);
      result = { ok: true, at: new Date().toISOString() };
    }
  } catch (e) {
    result = { ok: false, at: new Date().toISOString(), error: e.message };
  }
  update('shipments', {}, (s) => {
    if (s[key]) s[key].platformSync = result;
  });
  return result;
}

app.post(
  '/api/sync/:key',
  wrap(async (req, res) => {
    const r = await syncTracking(req.params.key);
    if (!r) throw new Error('Rien à envoyer pour cette commande');
    res.json(r);
  }),
);

app.post(
  '/api/ship',
  wrap(async (req, res) => {
    if (!config.mock && !ups.upsConfigured()) throw new Error(`Identifiants UPS manquants dans ${WHERE()}`);
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    const force = Boolean(req.body?.force);
    const results = [];

    // séquentiel : on ne veut pas de doublon ni d'erreur en rafale sur des étiquettes facturées
    for (const { order: o, serviceCode } of items) {
      const existing = load('shipments', {})[o?.key];
      if (existing && !existing.voided && !force) {
        results.push({ key: o.key, error: 'Bordereau déjà créé pour cette commande', shipment: existing });
        continue;
      }
      const missing = checkOrder(o);
      if (missing.length || !serviceCode) {
        results.push({ key: o?.key, error: `Champs manquants : ${missing.join(', ') || 'service'}` });
        continue;
      }
      try {
        const r = config.mock ? mockShipment(o, serviceCode) : await ups.createShipment(o, serviceCode);
        const dir = new Date().toISOString().slice(0, 10);
        const baseName = `${o.platform}-${safe(o.ref)}`;
        const labelFiles = r.labels
          .filter((l) => l.base64)
          .map((l) => ({
            tracking: l.tracking,
            format: l.format,
            url: writeFile(dir, `${baseName}-${l.tracking}.${EXT[l.format] || 'bin'}`, l.base64),
          }));
        const invoiceUrl = r.invoicePdfBase64
          ? writeFile(dir, `${baseName}-facture.pdf`, r.invoicePdfBase64)
          : null;
        const rec = {
          key: o.key,
          platform: o.platform,
          ref: o.ref,
          name: o.address.name,
          country: o.address.country,
          serviceCode,
          serviceName: serviceName(serviceCode),
          shipmentId: r.shipmentId,
          tracking: labelFiles.map((l) => l.tracking),
          labels: labelFiles,
          invoiceUrl,
          declared: { value: Number(o.parcel?.value) || null, currency: o.parcel?.currency || null },
          share: o.insureShare > 0 && o.insureShare <= 1 ? Number(o.insureShare) : 1,
          address: o.address,
          contents: String(o.parcel?.contents || '').slice(0, 100),
          image: String(o.image || '').slice(0, 500),
          snapshot: {
            date: o.date || null, buyer: o.buyer || '', address: o.address, currency: o.currency,
            goodsValue: Number(o.goodsValue) || 0, shippingPaid: Number(o.shippingPaid) || 0,
            items: (Array.isArray(o.items) ? o.items : []).slice(0, 30).map((i) => ({ title: String(i.title || '').slice(0, 200), qty: i.qty, image: String(i.image || '').slice(0, 500) })),
          },
          total: r.total,
          currency: r.currency,
          createdAt: new Date().toISOString(),
          mock: config.mock,
          voided: false,
        };
        update('shipments', {}, (s) => {
          s[o.key] = rec;
        });
        // assurance Figural : déclarée une fois le n° de suivi connu ; un échec n'annule pas l'étiquette
        if (figural.wanted(o.parcel)) {
          try {
            if (!figural.configured()) throw new Error('Figural non configuré');
            const ins = await figural.insureParcel(o, rec.tracking[0]);
            rec.insurance = { provider: 'figural', ...ins };
          } catch (e) {
            rec.insurance = { provider: 'figural', error: e.message };
          }
          update('shipments', {}, (s) => {
            s[o.key].insurance = rec.insurance;
          });
        }
        rec.platformSync = await syncTracking(o.key);
        results.push({ key: o.key, shipment: rec });
      } catch (e) {
        results.push({ key: o.key, error: e.message });
      }
    }
    res.json({ results });
  }),
);

/**
 * Base d'assurance (marchandises + port) fiable pour une commande déjà expédiée dont la plateforme ne renvoie plus la fiche :
 * lue sur l'enregistrement, sinon relue sur la plateforme à l'instant. En cas d'échec on refuse plutôt que d'assurer une valeur fausse.
 */
async function trustedBase(key, o) {
  if (!o.archived) return o;
  const rec = load('shipments', {})[key];
  let snap = rec?.snapshot;
  if (!snap) {
    const m = rec && !config.mock && PLATFORMS[rec.platform];
    if (!m?.fetchOne || !m.configured() || !m.connected()) throw new Error('Commande introuvable sur la plateforme : valeur à assurer non déterminable (utilisez « Assurer un colis » en saisissant la valeur)');
    let f;
    try {
      f = await m.fetchOne(rec.platform === 'shopify' ? key.split(':')[1] : rec.ref);
    } catch (e) {
      throw new Error(`Impossible de relire la commande sur ${rec.platform} pour calculer la valeur à assurer (${e.message}). Rien n'a été assuré.`);
    }
    snap = {
      date: f.date, buyer: f.buyer, address: f.address, currency: f.currency,
      goodsValue: f.goodsValue || 0, shippingPaid: f.shippingPaid || 0,
      items: f.items.map((i) => ({ title: i.title, qty: i.qty, image: i.image || '' })),
    };
    update('shipments', {}, (all) => {
      if (all[key]) all[key].snapshot = snap;
    });
  }
  const amount = ((Number(snap.goodsValue) || 0) + (Number(snap.shippingPaid) || 0)) * (Number(rec?.share) > 0 ? Number(rec.share) : 1);
  if (!(amount > 0)) throw new Error('Valeur de la commande nulle : rien assuré');
  o.goodsValue = snap.goodsValue;
  o.shippingPaid = snap.shippingPaid;
  o.currency = snap.currency;
  o.insureBase = { amount, currency: snap.currency };
  if (o.parcel) o.parcel.insuredValue = ''; // commande déjà expédiée : toujours recalculée côté serveur
  return o;
}

// Assurer après coup une étiquette déjà créée (Figural, valeur = marchandises + port en EUR)
app.post(
  '/api/insure/:key',
  wrap(async (req, res) => {
    const rec = load('shipments', {})[req.params.key];
    if (!rec || rec.voided) throw new Error('Aucun bordereau actif pour cette commande');
    if (rec.insurance?.id) throw new Error('Cette commande est déjà assurée');
    if (!figural.configured()) throw new Error('Figural non configuré (FIGURAL_API_ID / FIGURAL_API_SECRET)');
    const o = req.body?.order;
    if (!o?.address || !o?.parcel) throw new Error('Commande introuvable');
    await trustedBase(req.params.key, o);
    const ins = { provider: 'figural', ...(await figural.insureParcel(o, rec.tracking[0])) };
    update('shipments', {}, (s) => {
      s[req.params.key].insurance = ins;
    });
    res.json({ insurance: ins });
  }),
);

// Annule seulement l'assurance Figural d'un colis expédié (l'étiquette UPS est conservée)
app.delete(
  '/api/insure/:key',
  wrap(async (req, res) => {
    const rec = load('shipments', {})[req.params.key];
    if (!rec || rec.voided) throw new Error('Aucun bordereau actif pour cette commande');
    if (!rec.insurance?.id) throw new Error("Pas d'assurance à annuler");
    if (!config.mock && !String(rec.insurance.id).startsWith('demo-')) await figural.cancelParcel(rec.insurance.id);
    update('shipments', {}, (s) => {
      delete s[req.params.key].insurance;
    });
    res.json({ ok: true });
  }),
);

// Assurer seul (sans étiquette UPS) : colis expédié autrement ; transporteur et suivi facultatifs
app.post(
  '/api/insure-only/:key',
  wrap(async (req, res) => {
    if (load('insurances', {})[req.params.key]?.id) throw new Error('Cette commande est déjà assurée');
    if (!figural.configured()) throw new Error('Figural non configuré (FIGURAL_API_ID / FIGURAL_API_SECRET)');
    const o = req.body?.order;
    if (!o?.address || !o?.insureBase) throw new Error('Commande introuvable');
    o.parcel = o.parcel || { value: o.insureBase.amount, currency: o.insureBase.currency, contents: '' };
    const carrier = String(req.body?.carrier || '').trim().slice(0, 40);
    const tracking = String(req.body?.tracking || '').trim().slice(0, 60);
    const ins = {
      provider: 'figural',
      ...(await figural.insureParcel(o, tracking || undefined, carrier || undefined)),
      carrier: carrier || null,
      tracking: tracking || null,
      at: new Date().toISOString(),
    };
    // suivi saisi : envoyé aussi à la plateforme (l'acheteur est prévenu par la plateforme)
    if (tracking && ['ebay', 'etsy', 'shopify'].includes(o.platform)) {
      const c = carrier || 'Other';
      try {
        if (config.mock) ins.platformSync = { ok: true, demo: true };
        else {
          if (o.platform === 'ebay') await ebay.markShipped(o.ref, tracking, new Date(), c);
          else if (o.platform === 'etsy') await etsy.markShipped(o.ref, tracking, c.toLowerCase());
          else await shopify.markShipped(req.params.key.split(':')[1], tracking, c);
          ins.platformSync = { ok: true };
        }
      } catch (e) {
        ins.platformSync = { ok: false, error: e.message };
      }
      ins.platformSync.at = new Date().toISOString();
    }
    update('insurances', {}, (s) => {
      s[req.params.key] = ins;
    });
    res.json({ insurance: ins });
  }),
);

// 2e colis (ou suivant) assuré pour la même commande : mêmes informations, autre transporteur/suivi
app.delete(
  '/api/insure-extra/:key/:id',
  wrap(async (req, res) => {
    const cur = load('insurances', {})[req.params.key];
    if (!cur?.extras?.some((x) => x.id === req.params.id)) throw new Error('Assurance introuvable');
    await figural.cancelParcel(req.params.id); // possible dans les 12 h suivant la création
    update('insurances', {}, (s) => {
      s[req.params.key].extras = s[req.params.key].extras.filter((x) => x.id !== req.params.id);
    });
    res.json({ ok: true });
  }),
);

app.post(
  '/api/insure-extra/:key',
  wrap(async (req, res) => {
    if (!figural.configured()) throw new Error('Figural non configuré (FIGURAL_API_ID / FIGURAL_API_SECRET)');
    const o = req.body?.order;
    if (!o?.address || !o?.insureBase) throw new Error('Commande introuvable');
    await trustedBase(req.params.key, o);
    o.parcel = o.parcel || { value: o.insureBase.amount, currency: o.insureBase.currency, contents: '' };
    const carrier = String(req.body?.carrier || '').trim().slice(0, 40);
    const tracking = String(req.body?.tracking || '').trim().slice(0, 60);
    // garde-fou : un même n° de suivi ne s'assure qu'une fois (sinon double frais)
    if (tracking) {
      const cur0 = load('insurances', {})[req.params.key];
      const known = [
        ...(load('shipments', {})[req.params.key]?.tracking || []),
        cur0?.tracking,
        ...(cur0?.extras || []).map((x) => x.tracking),
      ].filter(Boolean).map((t) => String(t).replace(/\s/g, '').toUpperCase());
      if (known.includes(tracking.replace(/\s/g, '').toUpperCase())) {
        throw new Error(`Le colis ${tracking} est déjà assuré pour cette commande : indiquez le n° de suivi d'un autre colis`);
      }
    }
    const ins = {
      provider: 'figural',
      ...(await figural.insureParcel(o, tracking || undefined, carrier || undefined)),
      carrier: carrier || null,
      tracking: tracking || null,
      at: new Date().toISOString(),
    };
    update('insurances', {}, (s) => {
      const cur = s[req.params.key] || {};
      cur.extras = [...(cur.extras || []), ins];
      s[req.params.key] = cur;
    });
    res.json({ extra: ins });
  }),
);

// Assurance libre : colis saisi à la main (commande absente de la liste)
app.post(
  '/api/insure-free',
  wrap(async (req, res) => {
    if (!figural.configured()) throw new Error('Figural non configuré (FIGURAL_API_ID / FIGURAL_API_SECRET)');
    const b = req.body || {};
    const t = (k, n = 120) => String(b[k] || '').trim().slice(0, n);
    const value = Number(String(b.value).replace(',', '.'));
    if (!(value > 0)) throw new Error('Valeur à assurer manquante');
    for (const [k, l] of [['name', 'nom'], ['line1', 'adresse'], ['postalCode', 'code postal'], ['city', 'ville'], ['country', 'pays']]) {
      if (!t(k)) throw new Error(`Champ manquant : ${l}`);
    }
    const cur = t('currency', 3).toUpperCase() || 'EUR';
    const o = {
      ref: t('ref') || 'sans-commande',
      address: { name: t('name'), line1: t('line1'), line2: t('line2'), postalCode: t('postalCode', 20), city: t('city'), state: t('state'), country: t('country', 2).toUpperCase(), email: t('email') },
      parcel: { value, currency: cur, contents: t('contents', 100) },
      insureBase: { amount: value, currency: cur },
    };
    const carrier = t('carrier', 40);
    const tracking = t('tracking', 60);
    const ins = {
      provider: 'figural',
      ...(await figural.insureParcel(o, tracking || undefined, carrier || undefined)),
      carrier: carrier || null,
      tracking: tracking || null,
      ref: o.ref,
      name: o.address.name,
      at: new Date().toISOString(),
    };
    update('insurances', {}, (s) => {
      s[`free:${ins.id}`] = ins;
    });
    res.json({ insurance: ins });
  }),
);

app.delete(
  '/api/insure-only/:key',
  wrap(async (req, res) => {
    const ins = load('insurances', {})[req.params.key];
    if (!ins) throw new Error('Aucune assurance pour cette commande');
    if (ins.id) await figural.cancelParcel(ins.id);
    update('insurances', {}, (s) => {
      delete s[req.params.key];
    });
    res.json({ ok: true });
  }),
);

app.post(
  '/api/void/:key',
  wrap(async (req, res) => {
    const rec = load('shipments', {})[req.params.key];
    if (!rec || rec.voided) throw new Error('Aucun bordereau actif pour cette commande');
    const r = rec.mock || config.mock ? { ok: true, message: 'Annulé (démo)' } : await ups.voidShipment(rec.shipmentId);
    if (!r.ok) throw new Error(r.message);
    if (rec.insurance?.id) {
      try {
        await figural.cancelParcel(rec.insurance.id);
        r.message = `${r.message || 'Annulé'} · assurance Figural annulée`;
      } catch (e) {
        r.message = `${r.message || 'Annulé'} · ATTENTION : assurance Figural non annulée (${e.message}) — à annuler sur le tableau de bord Figural (délai 12 h)`;
      }
    }
    update('shipments', {}, (s) => {
      s[req.params.key].voided = true;
      s[req.params.key].voidedAt = new Date().toISOString();
    });
    res.json(r);
  }),
);

app.get('/api/shipments', (req, res) => {
  const all = Object.values(load('shipments', {}));
  res.json(all.sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
});

// ---------- Page d'impression ----------

app.get('/print', (req, res) => {
  const keys = String(req.query.keys || '').split(',').filter(Boolean);
  const format = req.query.format === 'a4' ? 'a4' : '10x15';
  const all = load('shipments', {});
  const recs = keys.map((k) => all[k]).filter((r) => r && !r.voided);
  const imgs = recs.flatMap((r) =>
    r.labels.filter((l) => ['GIF', 'PNG', 'SVG'].includes(l.format)).map((l) => ({ ...l, rec: r })),
  );
  const raw = recs.flatMap((r) => r.labels.filter((l) => !['GIF', 'PNG', 'SVG'].includes(l.format)));
  const invoices = recs.filter((r) => r.invoiceUrl);
  const esc = (s) => String(s ?? '').replace(/[<>&"]/g, (c) => `&#${c.charCodeAt(0)};`);

  res.type('html').send(`<!doctype html><html lang="fr"><head><meta charset="utf-8">
<title>Bordereaux UPS</title>
<style>
  :root { color-scheme: light; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #eee; }
  .bar { padding: 12px 16px; background: #fff; border-bottom: 1px solid #ccc; display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
  .bar a, .bar button { font: inherit; }
  .sheet { background: #fff; margin: 16px auto; box-shadow: 0 1px 4px rgba(0,0,0,.2); overflow: hidden; position: relative; }
  .f10 .sheet { width: 4in; height: 6in; }
  .a4 .sheet { width: 210mm; height: 297mm; display: flex; flex-direction: column; justify-content: space-around; align-items: center; }
  .f10 img.land { position: absolute; top: 0; left: 0; width: 6in; height: 4in; transform-origin: top left; transform: rotate(90deg) translateY(-4in); }
  .f10 img.port { width: 4in; height: 6in; object-fit: contain; }
  .a4 img.land { width: 190mm; max-height: 140mm; object-fit: contain; }
  .a4 img.port { height: 140mm; object-fit: contain; }
  @media print {
    body { background: #fff; }
    .bar { display: none; }
    .sheet { margin: 0; box-shadow: none; page-break-after: always; break-after: page; }
    .sheet:last-child { page-break-after: auto; break-after: auto; }
  }
  @page { margin: 0; size: ${format === 'a4' ? 'A4 portrait' : '4in 6in'}; }
</style></head>
<body class="${format === 'a4' ? 'a4' : 'f10'}">
<div class="bar">
  <strong>${imgs.length} étiquette(s)</strong>
  <button onclick="window.print()">Imprimer</button>
  <a href="?keys=${esc(keys.join(','))}&format=10x15">Format 10×15</a>
  <a href="?keys=${esc(keys.join(','))}&format=a4">Format A4 (2 par page)</a>
  ${invoices.length ? `<span>Factures commerciales : ${invoices.map((r) => `<a href="${esc(r.invoiceUrl)}" target="_blank">${esc(r.ref)}</a>`).join(', ')}</span>` : ''}
  ${raw.length ? `<span>Fichiers ${esc(raw[0].format)} : ${raw.map((l) => `<a href="${esc(l.url)}" download>${esc(l.tracking)}</a>`).join(', ')}</span>` : ''}
</div>
<div id="sheets"></div>
<script>
  const imgs = ${JSON.stringify(imgs.map((i) => ({ url: i.url, alt: `${i.rec.ref} ${i.tracking}` }))).replace(/</g, '\\u003c')};
  const perSheet = document.body.classList.contains('a4') ? 2 : 1;
  const root = document.getElementById('sheets');
  let sheet;
  imgs.forEach((it, i) => {
    if (i % perSheet === 0) { sheet = document.createElement('div'); sheet.className = 'sheet'; root.appendChild(sheet); }
    const img = new Image();
    img.alt = it.alt;
    img.onload = () => { img.className = img.naturalWidth > img.naturalHeight ? 'land' : 'port'; };
    img.src = it.url;
    sheet.appendChild(img);
  });
</script>
</body></html>`);
});

// ---------- Connexion aux plateformes ----------

app.get('/auth/ebay/start', (req, res) => res.redirect(ebay.authUrl()));
const authError = (res, e) =>
  res.status(400).send(`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css">
<p class="error pad">${String(e.message).replace(/[<>&]/g, '')}</p><p class="pad"><a href="/">Retour</a></p>`);
app.get('/auth/ebay/callback', (req, res) =>
  ebay.handleCallback(req.query).then(() => res.redirect('/?connected=ebay'), (e) => authError(res, e)),
);
app.get('/auth/shopify/start', (req, res) => res.redirect(shopify.authUrl()));
app.get('/auth/shopify/callback', (req, res) =>
  shopify.handleCallback(req.query).then(() => res.redirect('/?connected=shopify'), (e) => authError(res, e)),
);
app.post(
  '/auth/ebay/code',
  wrap(async (req, res) => {
    await ebay.exchangeCode(req.body?.value);
    res.json({ ok: true });
  }),
);
app.get('/auth/etsy/start', (req, res) => res.redirect(etsy.authUrl()));
app.post(
  '/auth/etsy/code',
  wrap(async (req, res) => {
    await etsy.exchangePasted(req.body?.value);
    res.json({ ok: true });
  }),
);
app.get('/auth/etsy/callback', (req, res) =>
  (req.query.error
    ? Promise.reject(new Error(`Etsy : ${req.query.error_description || req.query.error}`))
    : etsy.handleCallback(String(req.query.code || ''), String(req.query.state || ''))
  ).then(() => res.redirect('/?connected=etsy'), (e) => authError(res, e)),
);

// ---------- Arrêt depuis l'interface (l'application tourne sans fenêtre) ----------

app.post('/api/shutdown', (req, res) => {
  if (config.hosted) return res.status(403).json({ error: 'Non disponible sur la version en ligne' });
  res.json({ ok: true });
  console.log('Arrêt demandé depuis l\'interface.');
  setTimeout(() => process.exit(0), 200);
});

// Nettoyage des miniatures des commandes étiquetées : au démarrage puis toutes les heures
const runPurge = () => {
  try {
    const n = purgeThumbs();
    if (n) console.log(`Miniatures supprimées : ${n}`);
  } catch (e) {
    console.error(`Nettoyage des miniatures : ${e.message}`);
  }
};
runPurge();
setInterval(runPurge, 3600_000).unref();

const server = app.listen(config.port, config.host, () => {
  console.log(`\n  UPS Expéditions : ${config.baseUrl}`);
  if (config.hosted && !config.auth.password) console.log('  ATTENTION : APP_PASSWORD manquant, application verrouillée.');
  console.log(
    config.mock
      ? '  Mode DÉMO : aucune donnée réelle, aucune étiquette facturée.\n'
      : `  UPS : environnement ${config.ups.env}${config.ups.env === 'production' ? ' (étiquettes FACTURÉES)' : ' (test)'}\n`,
  );
});
server.on('error', (e) => {
  console.error(
    e.code === 'EADDRINUSE'
      ? `Le port ${config.port} est déjà utilisé (application déjà lancée ?).`
      : `Erreur serveur : ${e.message}`,
  );
  process.exit(1);
});
