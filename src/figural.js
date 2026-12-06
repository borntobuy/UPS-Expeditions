// Assurance Figural (ex-Secursus) — API v2, authentification HTTP Basic (api_id + api_secret_key de l'application)
// Doc : https://docs.figural.com — le mode test/production se règle dans l'application Figural (mêmes identifiants).
import { config } from './config.js';

const BASE = 'https://api.figural.com';

export const configured = () => config.mock || Boolean(config.figural.apiId && config.figural.apiSecret);
export const wanted = (p) => p?.insure === true || p?.insure === 'true';

const cents = (v) => Math.round(Number(v) * 100);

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
export async function getPrice(value, currency) {
  if (config.mock) return { price: Math.round(Number(value) * 1.2) / 100, currency: String(currency).toUpperCase() }; // démo : ~1,2 %
  const d = await call('POST', '/v2/parcel/get_price', { parcel_value: cents(value), currency: String(currency).toLowerCase() });
  return { price: d.value / 100, currency: String(d.currency).toUpperCase() };
}

/** Assure un colis dont l'étiquette UPS existe déjà → { id, price, currency } */
export async function insureParcel(o, tracking) {
  if (config.mock) return { id: `demo-${tracking}`, ...(await getPrice(o.parcel.value, o.parcel.currency)) };
  const a = o.address;
  const [first, ...rest] = String(a.name || '').trim().split(/\s+/);
  const full = [a.line1, a.line2, `${a.postalCode} ${a.city}`, a.state, a.country].filter((x) => String(x || '').trim()).join(', ');
  const d = await call('POST', '/v2/parcel/create', {
    parcel_value: cents(o.parcel.value),
    currency: String(o.parcel.currency).toLowerCase(),
    first_name: first || 'Client',
    last_name: rest.join(' ') || first || 'Client',
    email: a.email || config.shipper.email,
    full_address: full,
    cart_data: { order: String(o.ref), platform: o.platform, contents: String(o.parcel.contents || '').slice(0, 100) },
    internal_reference: String(o.ref).replace(/^#/, ''),
    carrier_name: 'UPS',
    tracking_number: tracking,
    country_origin: config.shipper.country,
    country_destination: a.country,
    lang: 'en',
    send_email: false, // pas d'e-mail automatique envoyé à l'acheteur
  });
  const at = d.attributes || {};
  return { id: d.id, price: (at.price ?? 0) / 100, currency: String(at.currency || o.parcel.currency).toUpperCase() };
}

/** Annule l'assurance (possible dans les 12 h suivant la création) */
export async function cancelParcel(id) {
  if (config.mock) return;
  await call('DELETE', `/v2/parcel/${encodeURIComponent(id)}/delete`);
}
