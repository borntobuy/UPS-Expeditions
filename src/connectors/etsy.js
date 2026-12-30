// Etsy — Open API v3 (OAuth 2.0 + PKCE, en-tête x-api-key "keystring:secret")
import { createHash, randomBytes } from 'node:crypto';
import { config } from '../config.js';
import { load, update, cachedThumb, thumbError, eachLimit } from '../store.js';

const API = 'https://api.etsy.com/v3';
// transactions_w : nécessaire pour envoyer le numéro de suivi (createReceiptShipment)
const SCOPES = 'transactions_r transactions_w email_r shops_r';
const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export const configured = () =>
  Boolean(config.etsy.keystring && config.etsy.sharedSecret && config.etsy.redirectUri);
// Si la callback est celle de cette application, Etsy nous renvoie directement ; sinon copier-coller
export const pasteFlow = () => !config.etsy.redirectUri.startsWith(`${config.baseUrl}/`);
export const connected = () => Boolean(load('tokens', {}).etsy?.refresh);
/** Connexion faite avant l'ajout du droit d'écriture : il faut se reconnecter une fois */
export const needsReconnect = () => connected() && !String(load('tokens', {}).etsy?.scopes || '').includes('transactions_w');

// state -> verifier, conservé sur disque pour survivre à un redémarrage
const PENDING = 'etsy-oauth-pending';
const TTL = 30 * 60_000;

export function authUrl() {
  const verifier = b64url(randomBytes(32));
  const state = b64url(randomBytes(16));
  update(PENDING, {}, (p) => {
    for (const [k, v] of Object.entries(p)) if (v.t < Date.now() - TTL) delete p[k];
    p[state] = { verifier, t: Date.now() };
  });
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: config.etsy.keystring,
    redirect_uri: config.etsy.redirectUri,
    scope: SCOPES,
    state,
    code_challenge: b64url(createHash('sha256').update(verifier).digest()),
    code_challenge_method: 'S256',
  });
  return `https://www.etsy.com/oauth/connect?${q.toString().replace(/\+/g, "%20")}`;
}

async function tokenRequest(params) {
  const r = await fetch(`${API}/public/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: config.etsy.keystring, ...params }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Etsy OAuth : ${j.error_description || j.error || r.status}`);
  return j;
}

function saveTokens(j) {
  update('tokens', {}, (t) => {
    t.etsy = {
      ...t.etsy,
      access: j.access_token,
      accessExp: Date.now() + j.expires_in * 1000,
      refresh: j.refresh_token,
      userId: String(j.access_token).split('.')[0],
    };
  });
}

/** Accepte l'URL complète sur laquelle Etsy a redirigé (contient code et state) */
export async function exchangePasted(input) {
  const raw = String(input || '').trim();
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("Collez l'adresse complète de la page d'arrivée (elle commence par https://)");
  }
  const q = u.searchParams;
  if (q.get('error')) throw new Error(`Etsy : ${q.get('error_description') || q.get('error')}`);
  if (!q.get('code') || !q.get('state')) throw new Error("Code Etsy introuvable dans l'adresse collée");
  await handleCallback(q.get('code'), q.get('state'));
}

export async function handleCallback(code, state) {
  const entry = load(PENDING, {})[state];
  if (!entry) throw new Error('Session Etsy expirée ou inconnue : cliquez de nouveau sur « Connecter »');
  update(PENDING, {}, (p) => {
    delete p[state];
  });
  const { verifier } = entry;
  saveTokens(
    await tokenRequest({
      grant_type: 'authorization_code',
      redirect_uri: config.etsy.redirectUri,
      code,
      code_verifier: verifier,
    }),
  );
  update('tokens', {}, (t) => {
    t.etsy.scopes = SCOPES;
  });
}

async function accessToken() {
  const t = load('tokens', {}).etsy;
  if (!t?.refresh) throw new Error('Etsy non connecté');
  if (t.access && t.accessExp > Date.now() + 60_000) return t.access;
  const j = await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh });
  saveTokens(j);
  return j.access_token;
}

// Quota Etsy : appels comptés depuis le démarrage, limite/restant lus dans les en-têtes de réponse
const quota = { calls: 0, limit: null, remaining: null, blockedUntil: 0 };
const BLOCK_MS = 30 * 60_000; // quota atteint : on ne sollicite plus Etsy pendant 30 min (un appel de test ensuite)
export const quotaInfo = () => ({ ...quota });

async function get(pathname, retried = false) {
  if (quota.blockedUntil > Date.now()) {
    const hm = new Date(quota.blockedUntil).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' });
    throw new Error(`limite quotidienne Etsy atteinte (${quota.calls} appels depuis le démarrage) : nouvel essai vers ${hm}`);
  }
  if (!retried) quota.calls++;
  const r = await fetch(`${API}${pathname}`, {
    headers: {
      'x-api-key': `${config.etsy.keystring}:${config.etsy.sharedSecret}`,
      Authorization: `Bearer ${await accessToken()}`,
    },
  });
  const lim = r.headers.get('x-limit-per-day');
  const rem = r.headers.get('x-remaining-today');
  if (lim) quota.limit = Number(lim);
  if (rem) quota.remaining = Number(rem);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = String(j.error || `HTTP ${r.status}`);
    if (r.status === 429 || /rate limit/i.test(msg)) {
      // quota du jour réellement épuisé (restant = 0 ou message « daily ») : pause longue ; sinon simple limite par seconde
      const daily = quota.remaining === 0 || /daily/i.test(msg);
      if (daily) quota.blockedUntil = Date.now() + BLOCK_MS;
      else if (!retried) {
        await new Promise((res) => setTimeout(res, 1500));
        return get(pathname, true);
      }
      const err = new Error(msg);
      err.transient = true; // ne pas mémoriser comme « pas de photo »
      throw err;
    }
    throw new Error(msg);
  }
  return j;
}

async function shopId() {
  const t = load('tokens', {}).etsy;
  if (t?.shopId) return t.shopId;
  const me = await get('/application/users/me');
  if (!me.shop_id) throw new Error('Aucune boutique Etsy liée à ce compte');
  update('tokens', {}, (all) => {
    all.etsy.shopId = me.shop_id;
  });
  return me.shop_id;
}

const money = (m) => (m ? Number(m.amount) / Number(m.divisor || 100) : 0);

let cache = { t: 0, orders: null };
const CACHE_MS = 2 * 60_000; // évite de réinterroger Etsy à chaque action dans l'application

export async function fetchOrders() {
  if (cache.orders && Date.now() - cache.t < CACHE_MS) return structuredClone(cache.orders);
  try {
    const orders = await fetchFresh();
    cache = { t: Date.now(), orders: structuredClone(orders) };
    return orders;
  } catch (e) {
    // quota atteint : on garde la dernière liste connue plutôt que d'afficher une liste vide
    if (cache.orders && quota.blockedUntil > Date.now()) return structuredClone(cache.orders);
    throw e;
  }
}

function mapReceipt(r) {
  return {
  key: `etsy:${r.receipt_id}`,
  platform: 'etsy',
  ref: String(r.receipt_id),
  date: new Date(r.create_timestamp * 1000).toISOString(),
  buyer: r.name || '',
  address: {
    name: r.name || '',
    company: '',
    line1: r.first_line || '',
    line2: r.second_line || '',
    city: r.city || '',
    state: r.state || '',
    postalCode: r.zip || '',
    country: r.country_iso || '',
    phone: '',
    email: r.buyer_email || '',
  },
  items: (r.transactions || []).map((t) => ({
    title: String(t.title || '').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'),
    sku: t.sku || '',
    listingId: t.listing_id,
    imageId: t.listing_image_id,
    qty: t.quantity,
    price: money(t.price) * (t.quantity || 1),
  })),
  // TVA / taxe encaissée par Etsy auprès de l'acheteur (total_vat_cost, sinon total_tax_cost)
  vat: money(r.total_vat_cost) || money(r.total_tax_cost) || 0,
  goodsValue: money(r.subtotal) || money(r.grandtotal),
  // port payé : total_shipping_cost ; à défaut, déduit du total (grandtotal − articles − taxes), jamais négatif
  shippingPaid: money(r.total_shipping_cost) || Math.max(0, money(r.grandtotal) - money(r.subtotal) - money(r.total_tax_cost) - money(r.total_vat_cost)),
  currency: (r.subtotal || r.grandtotal)?.currency_code || 'EUR',
  };
}

async function addThumbs(orders) {
  // miniature : image principale de l'annonce (getListingImage → url_170x135) ;
  // à défaut (image non indiquée sur la transaction, annonce retirée…) : 1re image de l'annonce (getListingImages)
  const pairs = orders.flatMap((o) => o.items.map((i) => [o.key, i])).filter(([, i]) => i.listingId);
  await eachLimit(pairs, 2, async ([orderKey, i]) => {
    const key = `etsy:${i.listingId}:${i.imageId || 'first'}`;
    i.image = await cachedThumb(
      key,
      async () => {
        let img;
        if (i.imageId) {
          try {
            img = await get(`/application/listings/${i.listingId}/images/${i.imageId}`);
          } catch {
            /* repli ci-dessous */
          }
        }
        if (!img) img = (await get(`/application/listings/${i.listingId}/images`)).results?.[0];
        return img?.url_170x135 || img?.url_75x75 || '';
      },
      orderKey,
    );
    if (!i.image) i.imageErr = thumbError(key);
  });
  for (const [, i] of pairs) {
    delete i.listingId;
    delete i.imageId;
  }
}

/** Commandes déjà expédiées créées depuis `days` jours */
export async function fetchShipped(days) {
  const id = await shopId();
  const min = Math.floor((Date.now() - days * 864e5) / 1000);
  const j = await get(`/application/shops/${id}/receipts?was_paid=true&was_shipped=true&was_canceled=false&min_created=${min}&sort_on=created&sort_order=desc&limit=100`);
  const orders = (j.results || []).map(mapReceipt);
  await addThumbs(orders);
  return orders;
}

/** Un reçu précis (même déjà expédié), au même format que fetchOrders */
export async function fetchOne(receiptId) {
  const id = await shopId();
  const r = await get(`/application/shops/${id}/receipts/${encodeURIComponent(receiptId)}`);
  const orders = [mapReceipt(r)];
  await addThumbs(orders);
  return orders[0];
}

async function fetchFresh() {
  const id = await shopId();
  const j = await get(
    `/application/shops/${id}/receipts?was_paid=true&was_shipped=false&was_canceled=false&limit=100`,
  );
  const orders = (j.results || []).map(mapReceipt);
  await addThumbs(orders);
  return orders;
}

/**
 * Marque la commande expédiée sur Etsy avec le suivi UPS (createReceiptShipment, droit transactions_w).
 * Etsy prévient l'acheteur par e-mail. Transporteur « ups » ; si Etsy le refuse, « other ».
 */
export async function markShipped(receiptId, tracking, carrier = 'ups') {
  if (needsReconnect()) throw new Error('Reconnectez Etsy (bouton « Reconnecter ») pour autoriser l\'envoi du suivi');
  const id = await shopId();
  const token = await accessToken();
  const send = (carrier) =>
    fetch(`${API}/application/shops/${id}/receipts/${encodeURIComponent(receiptId)}/tracking`, {
      method: 'POST',
      headers: {
        'x-api-key': `${config.etsy.keystring}:${config.etsy.sharedSecret}`,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ tracking_code: String(tracking).replace(/\s/g, ''), carrier_name: carrier }),
    });
  let r = await send(carrier);
  if (!r.ok && r.status === 400) {
    const j = await r.clone().json().catch(() => ({}));
    if (/carrier/i.test(JSON.stringify(j))) r = await send('other');
  }
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    throw new Error(`Etsy : ${j.error || `HTTP ${r.status}`}`);
  }
  return { ok: true };
}
