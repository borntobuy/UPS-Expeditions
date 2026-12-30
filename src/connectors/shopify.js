// Shopify — Admin GraphQL API
// Auth : jeton admin statique (ancienne app perso) OU client credentials (app Dev Dashboard, jeton 24 h)
// ou OAuth « authorization code » (SHOPIFY_AUTH_MODE=oauth : bouton Connecter, jeton hors ligne conservé)
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';
import { load, update, shippedInApp } from '../store.js';

const s = () => config.shopify;
const oauth = () => !s().adminToken && s().authMode === 'oauth';
export const configured = () => Boolean(s().shop && (s().adminToken || (s().clientId && s().clientSecret)));
export const connected = () => configured() && (!oauth() || Boolean(load('tokens', {}).shopify?.access));
export const needsConnect = () => configured() && oauth();

let cached = null;
const pendingStates = new Map();

export function authUrl() {
  const state = randomBytes(16).toString('hex');
  pendingStates.set(state, Date.now());
  const q = new URLSearchParams({
    client_id: s().clientId,
    scope: s().scopes,
    redirect_uri: `${config.baseUrl}/auth/shopify/callback`,
    state,
  });
  return `https://${s().shop}/admin/oauth/authorize?${q}`;
}

/** Vérifie la signature HMAC renvoyée par Shopify (clé = secret de l'app) */
function validHmac(query) {
  const { hmac, signature, ...rest } = query;
  if (!hmac) return false;
  const msg = Object.keys(rest)
    .sort()
    .map((k) => `${k}=${Array.isArray(rest[k]) ? rest[k].join(',') : rest[k]}`)
    .join('&');
  const calc = createHmac('sha256', s().clientSecret).update(msg).digest('hex');
  const a = Buffer.from(calc);
  const b = Buffer.from(String(hmac));
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function handleCallback(query) {
  if (query.error) throw new Error(`Shopify : ${query.error_description || query.error}`);
  if (!pendingStates.has(String(query.state))) throw new Error('Session Shopify expirée : cliquez de nouveau sur « Connecter »');
  pendingStates.delete(String(query.state));
  if (!validHmac(query)) throw new Error('Signature Shopify invalide');
  if (String(query.shop) !== s().shop) throw new Error(`Boutique inattendue : ${query.shop}`);
  const r = await fetch(`https://${s().shop}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: s().clientId, client_secret: s().clientSecret, code: String(query.code || '') }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`Shopify OAuth : ${j.error_description || j.error || r.status}`);
  if (!String(j.scope || '').split(',').some((x) => x === 'read_orders' || x === 'write_orders'))
    throw new Error(`Shopify n'a pas accordé read_orders (droits obtenus : ${j.scope || 'aucun'})`);
  update('tokens', {}, (t) => {
    t.shopify = { access: j.access_token, scope: j.scope };
  });
}

async function token() {
  if (s().adminToken) return s().adminToken;
  if (oauth()) {
    const t = load('tokens', {}).shopify?.access;
    if (!t) throw new Error('Shopify non connecté');
    return t;
  }
  if (cached && cached.exp > Date.now() + 60_000) return cached.value;
  const r = await fetch(`https://${s().shop}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: s().clientId,
      client_secret: s().clientSecret,
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`Shopify OAuth : ${j.error_description || j.error || r.status}`);
  cached = { value: j.access_token, exp: Date.now() + Number(j.expires_in || 86399) * 1000 };
  return cached.value;
}

const QUERY = `query UnshippedOrders($q: String!) {
  orders(first: 50, query: $q, sortKey: CREATED_AT, reverse: true) {
    nodes {
      id
      legacyResourceId
      name
      createdAt
      email
      phone
      shippingAddress { name company address1 address2 city provinceCode province zip countryCodeV2 phone }
      currentSubtotalPriceSet { shopMoney { amount currencyCode } }
      currentShippingPriceSet { shopMoney { amount currencyCode } }
      lineItems(first: 30) {
        nodes { title sku quantity image { url(transform: { maxWidth: 200, maxHeight: 200 }) } originalTotalSet { shopMoney { amount currencyCode } } }
      }
    }
  }
}`;

function mapOrder(o, keepThumb = false) {
  const shipments = load('shipments', {});
  const hideThumb = (key) => shippedInApp(key, shipments);
  const a = o.shippingAddress;
  const sub = o.currentSubtotalPriceSet?.shopMoney;
  return {
    key: `shopify:${o.legacyResourceId}`,
    platform: 'shopify',
    ref: o.name,
    date: o.createdAt,
    buyer: a.name || o.email || '',
    address: {
      name: a.name || '',
      company: a.company || '',
      line1: a.address1 || '',
      line2: a.address2 || '',
      city: a.city || '',
      state: a.provinceCode || a.province || '',
      postalCode: a.zip || '',
      country: a.countryCodeV2 || '',
      phone: a.phone || o.phone || '',
      email: o.email || '',
    },
    items: (o.lineItems?.nodes || []).map((li) => ({
      title: li.title,
      sku: li.sku || '',
      image: !keepThumb && hideThumb(`shopify:${o.legacyResourceId}`) ? '' : li.image?.url || '',
      qty: li.quantity,
      price: Number(li.originalTotalSet?.shopMoney?.amount || 0),
    })),
    goodsValue: Number(sub?.amount || 0),
    shippingPaid: Number(o.currentShippingPriceSet?.shopMoney?.amount || 0),
    currency: sub?.currencyCode || 'EUR',
  };
}

const ONE = `query One($id: ID!) {
  order(id: $id) {
    id legacyResourceId name createdAt email phone
    shippingAddress { name company address1 address2 city provinceCode province zip countryCodeV2 phone }
    currentSubtotalPriceSet { shopMoney { amount currencyCode } }
    currentShippingPriceSet { shopMoney { amount currencyCode } }
    lineItems(first: 30) { nodes { title sku quantity image { url(transform: { maxWidth: 200, maxHeight: 200 }) } originalTotalSet { shopMoney { amount currencyCode } } } }
  }
}`;

/** Une commande précise (même déjà expédiée), au même format que fetchOrders */
export async function fetchOne(legacyId) {
  const d = await gql(ONE, { id: `gid://shopify/Order/${legacyId}` });
  if (!d?.order?.shippingAddress) throw new Error('Commande Shopify introuvable');
  const o = mapOrder(d.order, true);
  for (const i of o.items) if (!i.image) i.image = '';
  return o;
}

/** Commandes déjà expédiées créées depuis `days` jours */
export async function fetchShipped(days) {
  const since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
  const r = await fetch(`https://${s().shop}/admin/api/${s().apiVersion}/graphql.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': await token() },
    body: JSON.stringify({ query: QUERY, variables: { q: `financial_status:paid AND fulfillment_status:shipped AND created_at:>=${since}` } }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.errors) throw new Error(Array.isArray(j.errors) ? j.errors.map((e) => e.message).join(' | ') : j.errors || `HTTP ${r.status}`);
  return (j.data?.orders?.nodes || []).filter((o) => o.shippingAddress).map((o) => mapOrder(o, true));
}

export async function fetchOrders(retried = false) {
  const r = await fetch(`https://${s().shop}/admin/api/${s().apiVersion}/graphql.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': await token() },
    body: JSON.stringify({
      query: QUERY,
      variables: { q: 'status:open AND financial_status:paid AND fulfillment_status:unshipped' },
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.errors) {
    const msg = Array.isArray(j.errors) ? j.errors.map((e) => e.message).join(' | ') : j.errors;
    if (/access denied/i.test(String(msg))) {
      // droits modifiés dans l'app depuis l'obtention du jeton : on en redemande un une fois
      if (!retried && !s().adminToken && !oauth()) {
        cached = null;
        return fetchOrders(true);
      }
      throw new Error(
        `${msg} — l'app Shopify doit avoir le droit read_orders (et l'accès aux données client protégées), puis être mise à jour sur la boutique`,
      );
    }
    throw new Error(msg || `HTTP ${r.status}`);
  }

  return (j.data?.orders?.nodes || []).filter((o) => o.shippingAddress).map(mapOrder);
}

// ---------- Envoi du numéro de suivi (fulfillmentCreate) ----------
// Droits nécessaires dans l'app : read_merchant_managed_fulfillment_orders + write_merchant_managed_fulfillment_orders

async function gql(query, variables, retried = false) {
  const r = await fetch(`https://${s().shop}/admin/api/${s().apiVersion}/graphql.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': await token() },
    body: JSON.stringify({ query, variables }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.errors) {
    const msg = Array.isArray(j.errors) ? j.errors.map((e) => e.message).join(' | ') : j.errors || `HTTP ${r.status}`;
    if (/access denied/i.test(String(msg))) {
      if (!retried && !s().adminToken && !oauth()) {
        cached = null;
        return gql(query, variables, true);
      }
      throw new Error(
        `${msg} — ajoutez à l'app Shopify les droits read_merchant_managed_fulfillment_orders et write_merchant_managed_fulfillment_orders`,
      );
    }
    throw new Error(String(msg));
  }
  return j.data;
}

const FULFILLMENT_ORDERS = `query FO($id: ID!) {
  order(id: $id) {
    fulfillmentOrders(first: 10) { nodes { id status lineItems(first: 50) { nodes { remainingQuantity } } } }
  }
}`;

const FULFILL = `mutation Ship($fulfillment: FulfillmentInput!) {
  fulfillmentCreate(fulfillment: $fulfillment) {
    fulfillment { id status }
    userErrors { field message }
  }
}`;

/** Marque la commande expédiée sur Shopify avec le suivi UPS ; Shopify prévient le client. */
export async function markShipped(orderLegacyId, tracking, carrier = 'UPS') {
  const data = await gql(FULFILLMENT_ORDERS, { id: `gid://shopify/Order/${orderLegacyId}` });
  const open = (data?.order?.fulfillmentOrders?.nodes || []).filter(
    (fo) => ['OPEN', 'IN_PROGRESS'].includes(fo.status) && fo.lineItems.nodes.some((li) => li.remainingQuantity > 0),
  );
  if (!open.length) throw new Error('Aucun article restant à expédier sur cette commande Shopify');
  const res = await gql(FULFILL, {
    fulfillment: {
      lineItemsByFulfillmentOrder: open.map((fo) => ({ fulfillmentOrderId: fo.id })), // tout le reste à expédier
      trackingInfo: { company: carrier, number: String(tracking).replace(/\s/g, '') },
      notifyCustomer: true,
    },
  });
  const errs = res?.fulfillmentCreate?.userErrors || [];
  if (errs.length) throw new Error(`Shopify : ${errs.map((e) => e.message).join(' | ')}`);
  return { ok: true };
}
