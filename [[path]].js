// AFRAS live backend (Cloudflare Pages Functions + KV).
// Secrets are read from environment variables only and are never sent to the browser.
const J = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const eq = (a, b) => { if (!a || !b || a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; };
const clip = (s, n) => String(s == null ? '' : s).slice(0, n);
const DATAURL = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/;

async function limit(env, ip, key, max, ttl = 3600) {
  const k = `rl:${key}:${ip}`, n = parseInt((await env.STORE.get(k)) || '0', 10);
  if (n >= max) return false;
  await env.STORE.put(k, String(n + 1), { expirationTtl: Math.max(60, ttl) });
  return true;
}
function inIndiaCallingHours(env) { if (env.TEST_IGNORE_CALL_HOURS === '1') return true; /* testing only, never set in production */ const h = new Date(Date.now() + 5.5 * 3600e3).getUTCHours(); return h >= 9 && h < 21; }
const catalogueOf = (c) => (Array.isArray(c) ? c.slice(0, 40).map((p) => ({ name: clip(p.name, 80), col: clip(p.col, 40), colors: (p.colors || []).slice(0, 6).map((x) => clip(x, 30)), desc: clip(p.desc, 200) })) : []);
const jsonOf = (t) => { const a = t.indexOf('{'), b = t.lastIndexOf('}'); if (a < 0 || b < a) throw new Error('no json'); return JSON.parse(t.slice(a, b + 1)); };

async function claude(env, system, userText, photo, max = 700) {
  const content = [];
  if (photo) { const m = DATAURL.exec(photo); if (!m || photo.length > 2_000_000) throw new Error('bad photo'); content.push({ type: 'image', source: { type: 'base64', media_type: 'image/' + m[1], data: m[2] } }); }
  content.push({ type: 'text', text: userText });
  const r = await fetch((env.ANTHROPIC_BASE || 'https://api.anthropic.com') + '/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: env.AI_MODEL || 'claude-sonnet-4-6', max_tokens: max, system, messages: [{ role: 'user', content }] })
  });
  if (!r.ok) throw new Error('ai ' + r.status);
  const j = await r.json();
  return (j.content || []).map((x) => x.text || '').join('');
}

const STYLIST_SYS = 'You are the personal stylist for AFRAS, an Indian ethnic-wear boutique in Visakhapatnam. Recommend ONLY pieces from the catalogue you are given, using their exact names. Never invent products, prices, fabrics or sizes. If a photo is provided, use only visible styling cues (colours, overall look); never guess age, weight or body size, and never identify the person. Reply with JSON only: {"picks":[{"name":string,"why":string (max 25 words)}] (max 3),"tips":[3 short styling tips about dupatta, jewellery and footwear]}.';
const SEARCH_SYS = 'You help customers of AFRAS find outfits. The photo shows an outfit the customer likes. Compare its colours, pattern and mood with the catalogue and rank the closest pieces using their exact names. Never invent products. Reply with JSON only: {"style":string (one sentence describing the photo\'s colours and style),"picks":[{"name":string,"why":string (max 20 words)}] (max 4)}.';

async function ownerEmail(request, env) {
  const t = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!t || !env.SUPABASE_URL) return null;
  const r = await fetch(env.SUPABASE_URL.replace(/\/+$/, '') + '/auth/v1/user', { headers: { apikey: env.SUPABASE_KEY || '', authorization: 'Bearer ' + t } });
  if (!r.ok) return null;
  const u = await r.json(), email = String(u.email || '').toLowerCase();
  const allow = String(env.OWNER_EMAILS || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
  return email && allow.includes(email) ? email : null;
}

export async function onRequest({ request, env, params }) {
  const p = params.path || [], m = request.method, ip = request.headers.get('cf-connecting-ip') || 'unknown';
  if (!env.STORE) return J({ error: 'KV binding STORE is missing' }, 500);
  try {
    if (p[0] === 'config' && m === 'GET') {
      return J({ ai: !!env.ANTHROPIC_API_KEY, tryon: !!env.FASHN_API_KEY, calls: !!(env.ELEVEN_API_KEY && env.ELEVEN_RECOVERY_AGENT_ID && env.ELEVEN_PHONE_NUMBER_ID) });
    }

    if ((p[0] === 'stylist' || p[0] === 'search') && m === 'POST') {
      if (!env.ANTHROPIC_API_KEY) return J({ error: 'not configured' }, 503);
      if (!(await limit(env, ip, 'ai', 20))) return J({ error: 'too many requests, try later' }, 429);
      const b = await request.json(), cat = catalogueOf(b.catalogue);
      if (!cat.length) return J({ error: 'bad request' }, 400);
      const names = new Set(cat.map((x) => x.name));
      let out;
      if (p[0] === 'stylist') {
        const a = b.answers || {};
        const text = `Catalogue: ${JSON.stringify(cat)}\nCustomer answers: occasion=${clip(a.occ, 40)}, colour mood=${clip(a.mood, 40)}, style=${clip(a.style, 40)}.`;
        out = jsonOf(await claude(env, STYLIST_SYS, text, b.photo));
        return J({ picks: (out.picks || []).filter((x) => names.has(x.name)).slice(0, 3).map((x) => ({ name: x.name, why: clip(x.why, 200) })), tips: (out.tips || []).slice(0, 3).map((t) => clip(t, 160)) });
      }
      if (!b.photo) return J({ error: 'photo required' }, 400);
      out = jsonOf(await claude(env, SEARCH_SYS, `Catalogue: ${JSON.stringify(cat)}`, b.photo));
      return J({ style: clip(out.style, 240), picks: (out.picks || []).filter((x) => names.has(x.name)).slice(0, 4).map((x) => ({ name: x.name, why: clip(x.why, 160) })) });
    }

    // Live model try-on via a try-on provider (default: Fashn). Check the provider's current API docs; names are configurable.
    if (p[0] === 'tryon' && p[1] === 'status' && m === 'GET') {
      if (!env.FASHN_API_KEY) return J({ error: 'not configured' }, 503);
      const id = new URL(request.url).searchParams.get('id') || '';
      if (!/^[\w-]{4,80}$/.test(id)) return J({ error: 'bad id' }, 400);
      const r = await fetch(`${env.FASHN_BASE || 'https://api.fashn.ai'}/v1/status/${id}`, { headers: { authorization: 'Bearer ' + env.FASHN_API_KEY } });
      if (!r.ok) return J({ status: 'failed' });
      const j = await r.json();
      const out = Array.isArray(j.output) ? j.output[0] : j.output;
      return J({ status: j.status === 'completed' ? 'completed' : j.status === 'failed' ? 'failed' : 'processing', output: j.status === 'completed' && /^https:\/\//.test(out || '') ? out : undefined });
    }
    if (p[0] === 'tryon' && m === 'POST') {
      if (!env.FASHN_API_KEY) return J({ error: 'not configured' }, 503);
      if (!(await limit(env, ip, 'tryon', 6))) return J({ error: 'too many requests, try later' }, 429);
      const b = await request.json();
      if (!DATAURL.test(b.person || '') || !DATAURL.test(b.garment || '') || b.person.length > 2_500_000 || b.garment.length > 2_500_000) return J({ error: 'bad images' }, 400);
      const category = ['auto', 'tops', 'bottoms', 'one-pieces'].includes(b.category) ? b.category : 'auto';
      const r = await fetch(`${env.FASHN_BASE || 'https://api.fashn.ai'}/v1/run`, { method: 'POST', headers: { authorization: 'Bearer ' + env.FASHN_API_KEY, 'content-type': 'application/json' }, body: JSON.stringify({ model_name: env.FASHN_MODEL || 'tryon-v1.6', inputs: { model_image: b.person, garment_image: b.garment, category } }) });
      if (!r.ok) return J({ error: 'provider error' }, 502);
      const j = await r.json();
      return j.id ? J({ id: j.id }) : J({ error: 'provider error' }, 502);
    }

    // Customer asks to be called about their bag. Needs explicit consent; AI call only 9am-9pm IST.
    if (p[0] === 'callback' && m === 'POST') {
      const b = await request.json(), phone = String(b.phone || '').replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
      if (b.consent !== true) return J({ error: 'consent required' }, 400);
      if (!/^[6-9]\d{9}$/.test(phone)) return J({ error: 'invalid phone number' }, 400);
      if (await env.STORE.get('cbp:' + phone)) return J({ error: 'we already have your request' }, 409);
      if (!(await limit(env, ip, 'cb', 3))) return J({ error: 'too many requests, try later' }, 429);
      const id = 'cb:' + Date.now() + '-' + crypto.randomUUID().slice(0, 6);
      const rec = { id, phone, cart: (Array.isArray(b.cart) ? b.cart : []).slice(0, 10).map((x) => clip(x, 160)), consent: true, created: Date.now(), status: 'new', called: false };
      if (env.ELEVEN_API_KEY && env.ELEVEN_RECOVERY_AGENT_ID && env.ELEVEN_PHONE_NUMBER_ID && inIndiaCallingHours(env)) {
        try {
          const r = await fetch(`${env.ELEVEN_BASE || 'https://api.elevenlabs.io'}${env.ELEVEN_CALL_PATH || '/v1/convai/twilio/outbound-call'}`, { method: 'POST', headers: { 'xi-api-key': env.ELEVEN_API_KEY, 'content-type': 'application/json' }, body: JSON.stringify({ agent_id: env.ELEVEN_RECOVERY_AGENT_ID, agent_phone_number_id: env.ELEVEN_PHONE_NUMBER_ID, to_number: '+91' + phone, conversation_initiation_client_data: { dynamic_variables: { cart_items: rec.cart.join('; ') || 'items in the bag' } } }) });
          rec.called = r.ok;
        } catch (e) { rec.called = false; }
      }
      await env.STORE.put(id, JSON.stringify(rec), { expirationTtl: 2592000 });
      await env.STORE.put('cbp:' + phone, '1', { expirationTtl: 86400 });
      return J({ ok: true, called: rec.called });
    }

    // Webhook used by the AI order-taking agent (ElevenLabs "server tool"). Protected by a shared secret.
    if (p[0] === 'agent' && p[1] === 'order' && m === 'POST') {
      if (!eq(request.headers.get('x-agent-secret') || '', env.AGENT_SECRET || '')) return J({ error: 'forbidden' }, 403);
      const b = await request.json();
      const phone = String(b.phone || '').replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
      if (!/^[6-9]\d{9}$/.test(phone) || !b.name || !b.address) return J({ error: 'name, valid phone and address are required' }, 400);
      const ref = 'AFP-' + Math.floor(100000 + Math.random() * 900000), id = 'ord:' + Date.now() + '-' + ref;
      await env.STORE.put(id, JSON.stringify({ id, ref, name: clip(b.name, 80), phone, address: clip(b.address, 300), items: (Array.isArray(b.items) ? b.items : [String(b.items || '')]).slice(0, 10).map((x) => clip(x, 160)), notes: clip(b.notes, 300), created: Date.now(), status: 'new' }), { expirationTtl: 7776000 });
      return J({ ok: true, ref });
    }

    if (p[0] === 'owner') {
      const who = await ownerEmail(request, env);
      if (!who) return J({ error: 'forbidden' }, 403);
      if (p[1] === 'inbox' && m === 'GET') {
        const get = async (prefix) => { const l = await env.STORE.list({ prefix, limit: 100 }); const a = await Promise.all(l.keys.map((k) => env.STORE.get(k.name, 'json'))); return a.filter(Boolean).sort((x, y) => y.created - x.created); };
        return J({ callbacks: await get('cb:'), orders: await get('ord:') });
      }
      if (p[1] === 'done' && m === 'POST') {
        const { id } = await request.json();
        if (!/^(cb|ord):[\w-]+$/.test(id || '')) return J({ error: 'bad id' }, 400);
        const rec = await env.STORE.get(id, 'json');
        if (!rec) return J({ error: 'not found' }, 404);
        rec.status = 'done';
        await env.STORE.put(id, JSON.stringify(rec), { expirationTtl: 2592000 });
        return J({ ok: true });
      }
    }
    return J({ error: 'not found' }, 404);
  } catch (e) {
    return J({ error: 'server error' }, 500);
  }
}
