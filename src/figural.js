// Assurance Figural (ex-Secursus) — API v2, authentification HTTP Basic (api_id + api_secret_key de l'application)
// Doc : https://docs.figural.com — le mode test/production se règle dans l'application Figural (mêmes identifiants).
import { config } from './config.js';

const BASE = 'https://api.figural.com';

export const configured = () => config.mock || Boolean(config.figural.apiId && config.figural.apiSecret);
export const wanted = (p) => p?.insure === true || p?.insure === 'true';

const cents = (v) => Math.round(Number(v) * 100);

// Taux de change du jour (BCE via frankfurter.dev), mis en cache 12 h
const fx = {};
async function toEur(amount, currency) {
  const cur = String(currency || 'EUR').toUpperCase();
  if (cur === 'EUR') return amount;
  if (config.mock) return amount * 0.92;
  const c = fx[cur];
  if (!c || c.exp < Date.now()) {
    const r = await fetch(`https://api.frankfurter.dev/v1/latest?base=${cur}&symbols=EUR`);
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.rates?.EUR) throw new Error(`taux de change ${cur}→EUR indisponible`);
    fx[cur] = { rate: j.rates.EUR, exp: Date.now() + 12 * 3600e3 };
  }
  return amount * fx[cur].rate;
}

/** Valeur assurée en euros = prix des marchandises + port payé par l'acheteur (indépendante de la valeur douane) */
export async function insuredEur(o) {
  const forced = Number(String(o.parcel?.insuredValue ?? '').replace(',', '.')); // valeur saisie à la main (en euros) : prioritaire sur le calcul
  if (forced > 0) return Math.round(forced * 100) / 100;
  const b = o.insureBase;
  const eur = b && b.amount > 0 ? await toEur(Number(b.amount), b.currency) : await toEur(Number(o.parcel.value), o.parcel.currency);
  return Math.round(eur * 100) / 100;
}

async function call(method, path, body) {
  const r = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${config.figural.apiId}:${config.figural.apiSecret}`).toString('base64')}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.response?.success === false) {
    const retry = r.status === 429 ? ` (limite atteinte, réessayez dans ${r.headers.get('retry-after') || '?'} s)` : '';
    throw new Error(`Figural : ${j.response?.detail || `HTTP ${r.status}`}${retry}`);
  }
  return j.data;
}

/** Prix de l'assurance pour une valeur donnée (sans rien créer) → { price, currency } en unités (pas en centimes) */
export async function getPrice(value, currency = 'EUR') {
  if (config.mock) return { price: Math.round(Number(value) * 1.2) / 100, currency: String(currency).toUpperCase() }; // démo : ~1,2 %
  const d = await call('POST', '/v2/parcel/get_price', { parcel_value: cents(value), currency: String(currency).toLowerCase() });
  return { price: d.value / 100, currency: String(d.currency).toUpperCase() };
}

/** Assure un colis dont l'étiquette UPS existe déjà → { id, price, currency } */
export async function insureParcel(o, tracking, carrier = 'UPS') {
  if (config.mock) return { id: `demo-${tracking}`, value: await insuredEur(o), ...(await getPrice(await insuredEur(o))) };
  const a = o.address;
  const [first, ...rest] = String(a.name || '').trim().split(/\s+/);
  const full = [a.line1, a.line2, `${a.postalCode} ${a.city}`, a.state, a.country].filter((x) => String(x || '').trim()).join(', ');
  const value = await insuredEur(o);
  const d = await call('POST', '/v2/parcel/create', {
    parcel_value: cents(value),
    currency: 'eur',
    first_name: first || 'Client',
    last_name: rest.join(' ') || first || 'Client',
    email: a.email || config.shipper.email,
    full_address: full,
    cart_data: { order: String(o.ref), contents: String(o.parcel.contents || '').slice(0, 100) },
    internal_reference: String(o.ref).replace(/^#/, ''),
    ...(tracking ? { carrier_name: carrier || 'UPS', tracking_number: tracking } : {}),
    country_origin: config.shipper.country,
    country_destination: a.country,
    lang: 'en',
    send_email: false, // pas d'e-mail automatique envoyé à l'acheteur
  });
  const at = d.attributes || {};
  const forced = Number(String(o.parcel?.insuredValue ?? '').replace(',', '.')) > 0;
  const parts = forced ? null : { goods: o.goodsValue != null ? Number(o.goodsValue) : null, shipping: Number(o.shippingPaid) || 0, currency: String(o.insureBase?.currency || o.currency || 'EUR').toUpperCase() };
  return { id: d.id, value, parts, price: (at.price ?? 0) / 100, currency: String(at.currency || 'EUR').toUpperCase() };
}

/** Annule l'assurance (possible dans les 12 h suivant la création) */
export async function cancelParcel(id) {
  if (config.mock) return;
  await call('DELETE', `/v2/parcel/${encodeURIComponent(id)}/delete`);
}
