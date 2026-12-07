/**
 * POST /api/wholesale-apply — open a wholesale account.
 *
 * This is the only server-side code in the project. Everything else is a static
 * file, which is why this exists at all: creating a Shopify customer needs the
 * Admin API, the Admin token must never reach a browser, and a resale permit
 * has to land somewhere a static host cannot provide.
 *
 * What it does, in order:
 *   1. validates the application (server-side — the client checks are a
 *      courtesy, not a control)
 *   2. rejects an email that already has an account — that is a sign-in
 *   3. uploads the resale permit into Shopify Files
 *   4. creates the Shopify customer in ONE Admin call, tagged `wholesale`,
 *      with the address and the permit on the record from birth
 *   5. builds a Storefront cart carrying their email and shipping address, with
 *      the minimum order already in it (optional — skipped without a
 *      Storefront token)
 *   6. returns the cart URL for the browser to follow
 *
 * THERE IS NO PASSWORD HERE, deliberately. Shopify's current customer accounts
 * sign people in with an emailed code, so there is no credential for this form
 * to collect, for this function to carry, or for us to get wrong. It also means
 * the account is created with the Admin API alone: the older Classic flow had
 * to create it through the Storefront API purely because Admin's CustomerInput
 * has no password field, then find it again and decorate it — three calls and
 * two APIs to do what one now does. If you are tempted to reintroduce a
 * password, read docs/WHOLESALE-ACCOUNTS.md first; it is a larger change than
 * adding a field.
 *
 * ZERO DEPENDENCIES, like the rest of the repo. Netlify Functions v2 hands us a
 * standard Request, so `await request.formData()` parses the multipart upload
 * with no library, and `fetch` is built in. Do not add a package here.
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS DOES NOT DO, and you should know before relying on it
 *
 * It does not gate PRICES. Wholesale prices are attached in Shopify, by an
 * automatic discount targeted at the `wholesale` customer segment this function
 * tags people into. That is what makes the wholesale link safe to leak: without
 * a tagged, logged-in account, the discount does not apply and the visitor pays
 * the listed price. A "secret URL" is not a gate and is not used as one here.
 *
 * It approves everybody, immediately, because that is what was asked for. The
 * resale permit is collected and stored but NOT checked. A resale certificate
 * is a sales-tax document: auto-approving means anyone who uploads any file
 * gets wholesale pricing, and potentially a tax-exempt sale, before a human has
 * looked. REVIEW_ONLY=1 switches this to tagging `wholesale-pending` instead,
 * which the discount does not match, so applications queue for approval without
 * any code change. See docs/WHOLESALE-ACCOUNTS.md.
 * ---------------------------------------------------------------------------
 */

import { isValidRegion, isValidPostal, POSTAL } from '../../data/regions.mjs';

/* Netlify enforces this at its edge, so a flood never reaches this function:
   no Shopify customer, no company, no file on the CDN, no email. Code-based
   rules work on every plan (2 per project on the free tier — this function and
   contact.mjs are exactly those two).
   Three a minute is generous for a form a shop fills in once, and leaves room
   for somebody who mistypes their ZIP and resubmits. Netlify can take up to
   ten seconds to start blocking, so this stops a flood, not the first few. */
export const config = {
  path: '/api/wholesale-apply',
  rateLimit: { windowLimit: 3, windowSize: 60, aggregateBy: ['ip', 'domain'] },
};

/* Shopify versions its API quarterly and supports each release for about a
   year. 2025-10 was the pin here until 2026-10-06, by which point it was twelve
   months old and at the edge of retirement — moved forward after seeing
   Shopify's own app form default to 2026-10.

   Pinned rather than floating on purpose: an unpinned version means Shopify
   changing a field breaks signup without a commit on our side. Check it against
   their release notes roughly once a year, or override SHOPIFY_API_VERSION in
   the environment to test a newer one before changing this line. */
const API_VERSION = process.env.SHOPIFY_API_VERSION || '2026-10';

const MAX_BYTES = 10 * 1024 * 1024;          /* 10MB — a photo of a permit */
/* The six types we accept, identified by what the FILE SAYS IT IS in its own
   first bytes — not by the Content-Type the browser attached to the upload.
   That header is supplied by whoever is posting: curl will cheerfully label a
   shell script `image/jpeg`, and believing it put arbitrary bytes on a public
   Shopify CDN URL under a .jpg name. Shopify stores permits as FILE and never
   decodes them, so nothing downstream would have noticed.

   Sniffing is safe for real applicants because the only time the client
   relabels a file is when it has genuinely re-encoded it to JPEG — see
   shrinkPermit() in src/js/wholesale.js, which returns the original file
   untouched on every path where the re-encode did not happen. A PDF, or a HEIC
   in a browser that cannot decode it, arrives exactly as the camera wrote it.

   Twelve bytes is enough for all six: the longest check is WebP, which needs
   "RIFF" at 0 and "WEBP" at 8. */
const SNIFF_BYTES = 16;

/* ISO base media brands that mean HEIC or HEIF. An iPhone writes `heic`;
   `mif1`/`msf1` are the generic HEIF brands Apple also emits. `avif` is a
   different format and is deliberately absent — it is not in our list. */
const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs']);
const HEIF_BRANDS = new Set(['mif1', 'msf1']);

function sniffPermit(bytes) {
  const ascii = (from, to) => String.fromCharCode(...bytes.slice(from, to));
  const starts = (...sig) => sig.every((b, i) => bytes[i] === b);

  if (ascii(0, 4) === '%PDF') return { ext: 'pdf', mime: 'application/pdf' };
  if (starts(0xff, 0xd8, 0xff)) return { ext: 'jpg', mime: 'image/jpeg' };
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return { ext: 'png', mime: 'image/png' };
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return { ext: 'webp', mime: 'image/webp' };
  if (ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12);
    if (HEIC_BRANDS.has(brand)) return { ext: 'heic', mime: 'image/heic' };
    if (HEIF_BRANDS.has(brand)) return { ext: 'heif', mime: 'image/heif' };
  }
  return null;
}

/* Fields the applicant must give us. Anything not in here is ignored entirely,
   so a crafted POST cannot smuggle extra properties onto the customer: these
   two lists are the whole input surface, and everything in them lands in
   `data`, which is what gets written to metafields and put in error payloads.
   Nothing secret belongs in here — and since the accounts are passwordless,
   nothing secret is collected at all. */
const REQUIRED = ['business', 'firstName', 'lastName', 'email', 'phone', 'address1', 'city', 'region', 'postal'];
const OPTIONAL = ['address2', 'country', 'website', 'notes'];

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

/* One place that talks to Shopify, so the token handling and the error shape
   cannot drift between call sites. */
async function shopify(endpoint, token, headerName, query, variables) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [headerName]: token },
    body: JSON.stringify({ query, variables }),
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { throw new Error(`Shopify returned non-JSON (${res.status})`); }
  if (!res.ok) throw new Error(`Shopify ${res.status}: ${text.slice(0, 300)}`);
  if (body.errors?.length) throw new Error(`Shopify GraphQL: ${JSON.stringify(body.errors).slice(0, 300)}`);
  return body.data;
}

/* userErrors are Shopify's "your request was valid JSON but wrong" channel and
   do not raise an HTTP error, so every mutation has to be checked by hand. */
/* ------------------------------------------------------- admin token -- */
/* Shopify stopped issuing permanent `shpat_` tokens: legacy custom apps could
   not be created from 1 January 2026, and apps made in the Dev Dashboard hand
   you a client id and secret instead. Those are exchanged here for a token
   that lives 24 hours, using the client credentials grant — which works only
   because the app and the store belong to the same organisation, which is the
   normal case for a shop running its own signup form.

   SHOPIFY_ADMIN_TOKEN still wins if it is set, so a store that already has a
   legacy app keeps working untouched. Nothing else in this file knows which
   kind it got.

   Cached at module scope deliberately: a warm serverless invocation reuses it,
   so a busy minute costs one exchange rather than one per applicant. Refreshed
   a minute early so a token cannot expire mid-request. */
let cachedToken = null;
const TOKEN_MARGIN_MS = 60 * 1000;

async function adminAccessToken(store) {
  const staticToken = process.env.SHOPIFY_ADMIN_TOKEN;
  if (staticToken) return staticToken;

  const clientId = process.env.SHOPIFY_CLIENT_ID;
  const clientSecret = process.env.SHOPIFY_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;

  if (cachedToken && cachedToken.expiresAt - TOKEN_MARGIN_MS > Date.now()) return cachedToken.value;

  const res = await fetch(`https://${store}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });
  const text = await res.text();
  /* `shop_not_permitted` here means the app and the store are in different
     organisations — the one failure this grant has that reads like a bug. */
  if (!res.ok) throw new Error(`admin token exchange failed (${res.status}): ${text.slice(0, 200)}`);
  let body;
  try { body = JSON.parse(text); } catch { throw new Error('admin token exchange returned non-JSON'); }
  if (!body.access_token) throw new Error('admin token exchange returned no access_token');

  cachedToken = {
    value: body.access_token,
    expiresAt: Date.now() + (Number(body.expires_in) || 86399) * 1000,
  };
  return cachedToken.value;
}

/* ----------------------------------------------------------- welcome -- */
/* Shopify sends NOTHING when a customer is created through the Admin API —
   verified 2026-10-06 by reading the customer's own event timeline, which logs
   every email the store sends and showed only "created this customer". And
   Shopify Flow cannot fill the gap: its only customer-facing action is a
   MARKETING email, which refuses anyone without marketing consent, and these
   applicants have none because the form promises them none.

   So it is sent from here. A welcome message about an account somebody just
   asked for is transactional, not marketing, which is exactly why it may be
   sent without consent — and why it must stay that: no offers, no products,
   nothing that is not about this account.

   Optional on purpose. With RESEND_API_KEY unset nothing is sent and the
   signup is unaffected; the on-screen message already tells them what to do. */
async function sendWelcome(data, { pending, shopUrl }) {
  const key = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM;
  if (!key || !from) return false;

  const base = shopUrl ? shopUrl.replace(/\/$/, '') : null;
  /* NOT a bare /account. That 302s to Shopify's hosted dashboard, which shows
     a trade buyer a "Shop now" card for the RETAIL deck — Shopify's page, not
     our theme, so the card cannot be re-pointed. return_url carries them
     through sign-in and straight onto the trade ordering page instead. */
  const login = base ? `${base}/account/login?return_url=${encodeURIComponent('/pages/wholesale')}` : null;
  /* The trade bundles are deliberately unlisted: not in a collection the store
     browses, not in the menu, and the storefront search is switched off. That
     is right for retail and useless for a shop owner who cannot then find
     them — so this email carries the one link they need, and it is the only
     place they reliably get it. Keep it here even if a menu link is added
     later: a link in the header only helps somebody already on the site. */
  const shopPage = base ? `${base}/pages/wholesale` : null;
  const lines = pending
    ? [
      `Thanks ${data.firstName} — we have your wholesale application for ${data.business}, and your resale certificate.`,
      'We will confirm within one business day. You will not need to do anything until then.',
    ]
    : [
      `You are set up, ${data.firstName} — ${data.business} now has a wholesale account.`,
      login
        ? `Sign in here with this email address: ${login} — we send you a code, there is no password to remember, and it takes you straight to your ordering page.`
        : 'Sign in at our shop with this email address. We send you a code; there is no password to remember.',
      shopPage
        ? `That ordering page is ${shopPage} — worth bookmarking, because it is not linked from the public shop. Trade pricing shows there once you are signed in.`
        : 'Your trade pricing shows once you are signed in.',
      'The smallest order is two bricks, which is 24 decks, and shipping is free on trade orders.',
    ];
  const text = `${lines.join('\n\n')}\n\nAny questions, just reply to this email.\n\n— Ken and Audrey\nThe Reel Deal Deck`;

  /* Both parts, always. A great many people read mail with images off, and a
     fair number of corporate clients strip HTML outright — the text part is
     not a formality, it is what a real share of shops will actually read. It
     is also what keeps this out of spam filters that distrust image-only mail. */
  const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  /* The text part carries bare URLs, which is right for mail read as text.
     In the HTML part a bare URL is a long unclickable string in any client
     that does not auto-link — and the sign-in URL now carries a query string,
     so it is a long one. Turn them into anchors after escaping. */
  const linkify = (escaped) => escaped.replace(/https?:\/\/[^\s<]+/g, (m) => {
    const trail = m.match(/[.,;:]+$/);
    const url = trail ? m.slice(0, -trail[0].length) : m;
    return `<a href="${url}" style="color:#2F6B3A;">${url}</a>` + (trail ? trail[0] : '');
  });
  const logo = process.env.EMAIL_LOGO_URL;
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#FAF9F5;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FAF9F5;">
    <tr><td align="center" style="padding:32px 16px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#FFFFFF;border:1px solid #E6E3DA;border-radius:10px;">
        <tr><td style="padding:28px 28px 8px 28px;">
          ${logo ? `<img src="${esc(logo)}" width="64" alt="The Reel Deal Deck" style="display:block;border:0;height:auto;">` : ''}
        </td></tr>
        <tr><td style="padding:8px 28px 4px 28px;font-family:Georgia,'Times New Roman',serif;font-size:19px;line-height:1.4;color:#1B1A16;">
          <strong>${esc(pending ? 'We have your application' : 'Your wholesale account is open')}</strong>
        </td></tr>
        ${lines.map((l) => `<tr><td style="padding:8px 28px;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#2E2C26;">${linkify(esc(l))}</td></tr>`).join('')}
        <tr><td style="padding:16px 28px 8px 28px;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.6;color:#5C5A52;">
          Any questions, just reply to this email.
        </td></tr>
        <tr><td style="padding:0 28px 28px 28px;font-family:Georgia,'Times New Roman',serif;font-size:15px;color:#1B1A16;">
          &mdash; Ken and Audrey<br><span style="color:#5C5A52;font-size:13px;">The Reel Deal Deck &middot; Eagle, Idaho</span>
        </td></tr>
      </table>
    </td></tr>
  </table>
  </body></html>`;

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({
      from,
      to: [data.email],
      /* So a reply reaches a person, not a no-reply void. */
      reply_to: process.env.SUPPORT_EMAIL || 'reeldealdeck@gmail.com',
      subject: pending ? 'We have your wholesale application' : 'Your wholesale account is open',
      text,
      html,
    }),
  });
  if (!res.ok) {
    /* Body only — never the Authorization header, which carries the key. */
    throw new Error(`resend ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  return true;
}

function assertNoUserErrors(label, payload) {
  const errs = payload?.userErrors || payload?.customerUserErrors || [];
  if (errs.length) throw new Error(`${label}: ${errs.map((e) => e.message).join('; ')}`);
}

/* Undo the permit upload when the signup does not complete.

   The order of this function is deliberate: the permit goes into Shopify Files
   BEFORE the customer is created, so the record can be born with tags, address
   and the certificate all on it in one call, with no moment at which an
   untagged wholesale customer exists. The price is that every failure after
   the upload leaves a file behind that no customer record points at.

   The pre-check on the email covers the likeliest failure — applying twice —
   by returning before anything is uploaded. It cannot cover the rest: Shopify
   refusing a field, the create racing another submission, or Shopify simply
   being down. So the upload is undone instead.

   This matters more than tidiness. A resale certificate carries a business's
   tax ID, and Shopify Files is served from a public CDN with no access check.
   An orphan is somebody's tax paperwork sitting in a reachable place, attached
   to no record and known to nobody.

   Best effort by design: it never throws and never changes what the applicant
   is told. The failure that brought us here is the one worth reporting, and a
   cleanup that could mask it would be worse than the orphan it prevents. */
async function discardPermit(admin, adminToken, permitId) {
  if (!permitId) return;
  try {
    const gone = await shopify(admin, adminToken, 'X-Shopify-Access-Token', `
      mutation discard($fileIds: [ID!]!) {
        fileDelete(fileIds: $fileIds) { deletedFileIds userErrors { field message } }
      }`, { fileIds: [permitId] });
    const errs = gone.fileDelete?.userErrors || [];
    if (errs.length) {
      console.error('wholesale-apply: could not discard the orphaned permit —',
        errs.map((e) => e.message).join('; '));
    }
  } catch (err) {
    console.error('wholesale-apply: could not discard the orphaned permit —', err.message);
  }
}

/* Shopify validates harder than this function and harder than the browser, so
   a detail can pass both and still be refused: an email with no TLD, a phone
   it reads as malformed, a postal code that does not belong to the state. Left
   alone every one of those lands in the catch at the bottom as a 502 — "we
   could not set up the account, email us" — which blames the system for
   something the applicant could fix in five seconds and marks no field.

   This maps Shopify's field paths back onto the form's own names so the page
   can mark the offending input. Shopify's MESSAGE is never passed through: it
   names internal fields, says things like "Enter a valid value", and is not
   written for the person reading it. We say which detail was refused in our
   own words and let them correct it.

   An unrecognised field deliberately returns null and falls through to the
   502. A wrong field marked on the form is worse than an honest "email us":
   it sends someone to re-type something that was never the problem. */
const SHOPIFY_FIELD_MAP = {
  email: 'email', phone: 'phone', firstname: 'firstName', lastname: 'lastName',
  address1: 'address1', address2: 'address2', city: 'city', zip: 'postal',
  province: 'region', provincecode: 'region', country: 'country', countrycode: 'country',
  company: 'business',
};

const FIELD_LABEL = {
  email: 'email address', phone: 'phone number', firstName: 'first name',
  lastName: 'last name', address1: 'street address', address2: 'address line 2',
  city: 'city', postal: 'postal code', region: 'state', country: 'country',
  business: 'business name',
};

function fieldErrorFrom(errs) {
  const fields = [];
  for (const e of errs || []) {
    /* `field` is a path, not a name: ['input','email'] or
       ['input','addresses','0','zip']. The last recognised segment is the one
       that means something to this form. */
    const path = Array.isArray(e.field) ? e.field : [e.field];
    for (let i = path.length - 1; i >= 0; i--) {
      const hit = SHOPIFY_FIELD_MAP[String(path[i] || '').toLowerCase()];
      if (hit) { if (!fields.includes(hit)) fields.push(hit); break; }
    }
  }
  if (!fields.length) return null;

  const labels = fields.map((f) => FIELD_LABEL[f] || f);
  const list = labels.length === 1
    ? labels[0]
    : labels.slice(0, -1).join(', ') + ' and ' + labels[labels.length - 1];
  return {
    error: `Our shop system would not accept the ${list} you entered. Please check it and try again.`,
    fields,
  };
}

export default async (request) => {
  if (request.method !== 'POST') return json(405, { error: 'Use POST.' });

  const store = process.env.SHOPIFY_STORE_DOMAIN;
  const storefrontToken = process.env.SHOPIFY_STOREFRONT_TOKEN;
  const variantId = process.env.SHOPIFY_WHOLESALE_VARIANT_ID;

  /* Admin access is the whole requirement: it creates the account, and the
     account is what earns trade pricing. Either form will do — a Dev Dashboard
     client id and secret, or a legacy SHOPIFY_ADMIN_TOKEN. The Storefront
     token stays optional: without it the signup still succeeds and the
     applicant lands on WHOLESALE_PORTAL_URL instead of a pre-filled cart. */
  const hasAdminCreds = Boolean(
    process.env.SHOPIFY_ADMIN_TOKEN ||
    (process.env.SHOPIFY_CLIENT_ID && process.env.SHOPIFY_CLIENT_SECRET),
  );
  if (!store || !hasAdminCreds) {
    /* Misconfiguration is ours, not the applicant's — say so plainly rather
       than pretending the application failed. */
    console.error('wholesale-apply: need SHOPIFY_STORE_DOMAIN and either SHOPIFY_ADMIN_TOKEN or SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET');
    return json(503, { error: 'Wholesale signup is not switched on yet. Please email us instead.' });
  }

  const admin = `https://${store}/admin/api/${API_VERSION}/graphql.json`;
  const storefront = `https://${store}/api/${API_VERSION}/graphql.json`;

  /* ---------------------------------------------------------------- input -- */

  let form;
  try {
    form = await request.formData();
  } catch {
    return json(400, { error: 'That form could not be read. Please try again.' });
  }

  /* A field no human sees and every naive bot fills in. Answer 200 so the bot
     learns nothing from the response. */
  if (String(form.get('company_website_url') || '').trim()) {
    return json(200, { ok: true, redirect: null });
  }

  const field = (k) => String(form.get(k) ?? '').trim().slice(0, 500);
  const data = {};
  for (const k of [...REQUIRED, ...OPTIONAL]) data[k] = field(k);

  /* Shopify stores and compares emails lowercased, so compare ours the same
     way. Without this, Sam@Shop.com does not match the existing sam@shop.com in
     our own pre-check and the duplicate only surfaces as a Shopify error. */
  data.email = data.email.toLowerCase();

  const missing = REQUIRED.filter((k) => !data[k]);
  if (missing.length) return json(400, { error: 'Some required details are missing.', fields: missing });

  if (!/^[^@\s]+@[^@\s.]+\.[^@\s]+$/.test(data.email)) {
    return json(400, { error: 'That email address does not look right.', fields: ['email'] });
  }

  /* Shopify validates the province and NOTHING else on an address: tested
     2026-10-06, it saved "abc" and "1" as zips and "banana" as a phone without
     complaint, then rejected province "XX" with an error that reached the
     applicant as "something went wrong". So the province check exists to turn
     that into a sentence they can act on, and the other two exist because
     Shopify will not do them at all — and an unreachable phone or an
     undeliverable zip is found out at the packing bench, not here. */
  const country = (data.country || 'US').toUpperCase();
  if (!isValidRegion(country, data.region)) {
    return json(400, { error: 'Please choose your state or province from the list.', fields: ['region'] });
  }
  if (!isValidPostal(country, data.postal)) {
    return json(400, {
      error: `That ${country === 'CA' ? 'postal code' : 'ZIP'} does not look right. ${POSTAL[country]?.hint || ''}`.trim(),
      fields: ['postal'],
    });
  }
  /* Ten digits is the floor for a North American number. Deliberately counts
     digits rather than matching a format: people write (208) 555-0101 and
     208.555.0101 and +1 208 555 0101, and all three are the same phone. */
  if ((data.phone.match(/\d/g) || []).length < 10) {
    return json(400, { error: 'That phone number does not look right. Please include the area code.', fields: ['phone'] });
  }

  const permit = form.get('permit');
  if (!permit || typeof permit === 'string' || !permit.size) {
    return json(400, { error: 'Please attach your resale permit.', fields: ['permit'] });
  }
  if (permit.size > MAX_BYTES) {
    return json(400, { error: 'That file is over 10MB. A photo or a PDF scan is plenty.', fields: ['permit'] });
  }
  /* Read the first bytes and let the file identify itself. */
  let sniffed = null;
  try {
    sniffed = sniffPermit(new Uint8Array(await permit.slice(0, SNIFF_BYTES).arrayBuffer()));
  } catch {
    return json(400, { error: 'That file could not be read. Please try attaching it again.', fields: ['permit'] });
  }
  if (!sniffed) {
    return json(400, { error: 'Please send the permit as a PDF or a photo.', fields: ['permit'] });
  }
  const ext = sniffed.ext;

  const tag = process.env.REVIEW_ONLY === '1' ? 'wholesale-pending' : 'wholesale';

  /* Declared out here so the catch at the bottom can undo the upload too —
     a thrown error orphans a file exactly like a returned one does. */
  let permitId = null;
  let cleanupToken = null;

  try {
    /* Resolved here rather than at module load so a failed exchange is a 502
       with the real reason in the log, not a dead function. */
    const adminToken = await adminAccessToken(store);

    /* ----------------------------------------------------- already here? -- */
    /* Checked BEFORE the permit is uploaded. The other order works, but it
       stages a file into Shopify Files and then abandons it when the email
       turns out to be taken — an orphan nobody will ever look at, holding
       somebody's tax document. Ask the cheap question first.

       An existing account is NOT automatically a refusal. The common path is a
       shop owner who bought one deck retail to look at it — which created an
       account at checkout — and now wants to stock it. Refusing them left no
       way forward at all: the form said "sign in instead", and signing in gave
       them nothing, because an account without the tag is just a retail
       account. They could never become a wholesale customer.

       Refuse only an email that has ALREADY applied. The earlier worry was
       somebody attaching their details to a shop that already has an account,
       and that reasoning held while accounts had passwords. Signing in is now
       an emailed code, so an applicant cannot reach an inbox they do not own:
       the worst case is a nuisance application sitting in the review queue,
       which is what REVIEW_ONLY is for. */
    const found = await shopify(admin, adminToken, 'X-Shopify-Access-Token', `
      query byEmail($q: String!) {
        customers(first: 1, query: $q) { nodes { id tags addresses { id } } }
      }`,
      { q: `email:"${data.email.replace(/"/g, '')}"` });
    const existing = found.customers.nodes[0] || null;
    const alreadyApplied = (existing?.tags || []).some((t) => t === tag || t === 'wholesale' || t === 'wholesale-pending');
    if (alreadyApplied) {
      return json(409, {
        error: 'There is already a wholesale account on that email address. Please sign in instead — Shopify will email you a code.',
        fields: ['email'],
        existing: true,
      });
    }

    /* ------------------------------------------------------- the permit -- */
    /* Staged upload: Shopify hands back a signed URL, we PUT the bytes
       straight at it, then register the result as a File. The permit never
       touches our own storage, which is one less thing holding tax documents. */
    const safeBusiness = data.business.replace(/[^\w .-]+/g, '').slice(0, 60) || 'applicant';
    const filename = `resale-permit-${safeBusiness}-${Date.now()}.${ext}`;

    const staged = await shopify(admin, adminToken, 'X-Shopify-Access-Token', `
      mutation stage($input: [StagedUploadInput!]!) {
        stagedUploadsCreate(input: $input) {
          stagedTargets { url resourceUrl parameters { name value } }
          userErrors { field message }
        }
      }`, {
      input: [{
        filename,
        /* The sniffed type, not the posted header — see sniffPermit(). */
        mimeType: sniffed.mime,
        resource: 'FILE',
        httpMethod: 'POST',
        fileSize: String(permit.size),
      }],
    });
    assertNoUserErrors('stagedUploadsCreate', staged.stagedUploadsCreate);

    const target = staged.stagedUploadsCreate.stagedTargets[0];
    const upload = new FormData();
    for (const p of target.parameters) upload.append(p.name, p.value);
    upload.append('file', permit, filename);
    const put = await fetch(target.url, { method: 'POST', body: upload });
    if (!put.ok) throw new Error(`permit upload failed (${put.status})`);

    const created = await shopify(admin, adminToken, 'X-Shopify-Access-Token', `
      mutation addFile($files: [FileCreateInput!]!) {
        fileCreate(files: $files) { files { id } userErrors { field message } }
      }`, {
      files: [{
        originalSource: target.resourceUrl,
        /* FILE for everything, never IMAGE. Declaring IMAGE makes Shopify try
           to DECODE the upload, and it cannot decode every format a phone
           produces — a HEIC from an iPhone camera lands as a FAILED file, the
           metafield then cannot reference it, and the applicant is told to
           email us instead. We never render this in a gallery; it is a tax
           document on a customer record. Stored as a generic file it is kept
           byte for byte whatever the format. */
        contentType: 'FILE',
        alt: `Resale permit — ${data.business}`,
      }],
    });
    assertNoUserErrors('fileCreate', created.fileCreate);
    permitId = created.fileCreate.files[0]?.id;
    cleanupToken = adminToken;

    /* ------------------------------------------------------ the customer -- */
    /* ONE Admin call, because there is no password to set.
       The old flow could not do this: only the Storefront API can set a
       password, so the account had to be born there and then be found again
       and decorated by Admin — three calls, two APIs, and a window in which a
       customer existed untagged. Passwordless accounts have no such
       constraint, so the record is created complete: tags, address and
       metafields in the same mutation that creates it. There is no moment at
       which an untagged wholesale customer exists. */
    const addresses = [{
      address1: data.address1,
      address2: data.address2 || null,
      city: data.city,
      provinceCode: data.region || null,
      zip: data.postal,
      countryCode: (data.country || 'US').toUpperCase().slice(0, 2),
      company: data.business,
      phone: data.phone,
      firstName: data.firstName,
      lastName: data.lastName,
    }];

    const metafields = [
      { namespace: 'wholesale', key: 'business_name', type: 'single_line_text_field', value: data.business },
      { namespace: 'wholesale', key: 'applied_at', type: 'date_time', value: new Date().toISOString() },
    ];
    if (data.website) metafields.push({ namespace: 'wholesale', key: 'website', type: 'single_line_text_field', value: data.website });
    if (data.notes) metafields.push({ namespace: 'wholesale', key: 'notes', type: 'multi_line_text_field', value: data.notes.slice(0, 2000) });
    if (permitId) metafields.push({ namespace: 'wholesale', key: 'resale_permit', type: 'file_reference', value: permitId });

    if (existing) {
      /* An account that exists but has never applied: a retail buyer stocking
         up. Add to it rather than replace it.

         tagsAdd, NOT customerUpdate(tags:) — on CustomerInput `tags` REPLACES
         the whole list, so updating would quietly strip any other tag the
         record carries. Same reasoning for the address: `addresses` replaces
         the address book, so the business address is only written when there
         is nothing there to lose. A retail buyer's home address is not ours to
         overwrite, and they confirm the shipping address at checkout anyway. */
      const tagged = await shopify(admin, adminToken, 'X-Shopify-Access-Token', `
        mutation addTag($id: ID!, $tags: [String!]!) {
          tagsAdd(id: $id, tags: $tags) { node { id } userErrors { field message } }
        }`, { id: existing.id, tags: [tag] });
      assertNoUserErrors('tagsAdd', tagged.tagsAdd);

      const input = { id: existing.id, metafields };
      if (!(existing.addresses || []).length) input.addresses = addresses;
      const updated = await shopify(admin, adminToken, 'X-Shopify-Access-Token', `
        mutation upd($input: CustomerInput!) {
          customerUpdate(input: $input) { customer { id } userErrors { field message } }
        }`, { input });
      assertNoUserErrors('customerUpdate', updated.customerUpdate);
    } else {
      const signedUp = await shopify(admin, adminToken, 'X-Shopify-Access-Token', `
        mutation newCustomer($input: CustomerInput!) {
          customerCreate(input: $input) { customer { id } userErrors { field message } }
        }`, {
        input: {
          email: data.email,
          firstName: data.firstName,
          lastName: data.lastName,
          /* NO customer-level phone, deliberately. Shopify enforces a UNIQUE
             phone across customers: a second buyer at the same shop, or a shop
             that already exists as a retail customer, fails customerCreate with
             "Phone has already been taken" and the applicant is told something
             went wrong. The number is already on the address below, where no
             such rule applies and where it is actually needed — that is the
             phone a courier calls. */
          tags: [tag],
          addresses,
          metafields,
        },
      });
      /* The pre-check is not enough on its own: Shopify's customer SEARCH index
         lags roughly five seconds behind customerCreate (measured 2026-10-06),
         so an applicant who double-clicks passes a lookup that genuinely cannot
         see the record yet. Shopify always enforces unique emails, so treat its
         refusal as an answer rather than a server fault — and since an existing
         account is no longer a refusal, resolve it the same way the pre-check
         would have: find the record and add to it. */
      const createErrs = signedUp.customerCreate?.userErrors || [];
      if (createErrs.some((e) => /email/i.test(String(e.field)) && /taken/i.test(e.message))) {
        const again = await shopify(admin, adminToken, 'X-Shopify-Access-Token', `
          query byEmail($q: String!) {
            customers(first: 1, query: $q) { nodes { id tags } }
          }`, { q: `email:"${data.email.replace(/"/g, '')}"` });
        const race = again.customers.nodes[0];
        if (!race || (race.tags || []).some((t) => t === 'wholesale' || t === 'wholesale-pending')) {
          /* The pre-check could not see this record yet, so the permit is
             already uploaded. Undo it: the account they will sign in to has
             its own certificate, and this copy belongs to nobody. */
          await discardPermit(admin, adminToken, permitId);
          return json(409, {
            error: 'There is already a wholesale account on that email address. Please sign in instead — Shopify will email you a code.',
            fields: ['email'],
            existing: true,
          });
        }
        const tagged = await shopify(admin, adminToken, 'X-Shopify-Access-Token', `
          mutation addTag($id: ID!, $tags: [String!]!) {
            tagsAdd(id: $id, tags: $tags) { node { id } userErrors { field message } }
          }`, { id: race.id, tags: [tag] });
        assertNoUserErrors('tagsAdd', tagged.tagsAdd);
        const updated = await shopify(admin, adminToken, 'X-Shopify-Access-Token', `
          mutation upd($input: CustomerInput!) {
            customerUpdate(input: $input) { customer { id } userErrors { field message } }
          }`, { input: { id: race.id, metafields } });
        assertNoUserErrors('customerUpdate', updated.customerUpdate);
      } else {
        /* Any detail Shopify refused by name comes back as a field error the
           applicant can act on. "Already taken" is handled above because it is
           a 409 with its own wording — sign in rather than correct a typo. */
        const refused = fieldErrorFrom(createErrs);
        if (refused) {
          console.error('wholesale-apply: Shopify refused a field —',
            createErrs.map((e) => `${JSON.stringify(e.field)}: ${e.message}`).join('; '));
          /* They will correct the field and send the whole form again, permit
             and all, so this upload is already superseded. */
          await discardPermit(admin, adminToken, permitId);
          return json(400, refused);
        }
        assertNoUserErrors('customerCreate', signedUp.customerCreate);
      }
    }

    /* ----------------------------------------------------------- the cart -- */
    /* A cart that already knows who they are and where it ships, with the
       minimum order in it. Storefront API, because the Admin API has no cart —
       and the Storefront token is the public kind, scoped to carts and
       products, so there is nothing secret riding along here. */
    let redirect = process.env.WHOLESALE_PORTAL_URL || null;

    if (storefrontToken && variantId) {
      try {
        const cart = await shopify(storefront, storefrontToken, 'X-Shopify-Storefront-Access-Token', `
          mutation newCart($input: CartInput!) {
            cartCreate(input: $input) { cart { checkoutUrl } userErrors { field message } }
          }`, {
          input: {
            /* TWO, not one, and no longer because of a minimum — there is
               none. Two is where shipping becomes free, so it is the quantity
               a new account should find waiting rather than the one that
               quietly adds $9.95. The trade page defaults to 2 for the same
               reason. */
            lines: [{ quantity: 2, merchandiseId: variantId }],
            buyerIdentity: {
              email: data.email,
              phone: data.phone || null,
              countryCode: (data.country || 'US').toUpperCase().slice(0, 2),
              deliveryAddressPreferences: [{
                deliveryAddress: {
                  address1: data.address1,
                  address2: data.address2 || null,
                  city: data.city,
                  province: data.region || null,
                  zip: data.postal,
                  country: (data.country || 'US').toUpperCase().slice(0, 2),
                  company: data.business,
                  phone: data.phone,
                  firstName: data.firstName,
                  lastName: data.lastName,
                },
              }],
            },
            attributes: [{ key: 'wholesale_application', value: data.business }],
          },
        });
        assertNoUserErrors('cartCreate', cart.cartCreate);
        redirect = cart.cartCreate.cart?.checkoutUrl || redirect;
      } catch (err) {
        /* The account is the thing that matters and it already exists. A cart
           we could not pre-fill is a worse landing page, not a failed signup. */
        console.error('wholesale-apply: cart prefill failed —', err.message);
      }
    }

    /* Last thing before success, so there is no path that emails somebody
       whose account Shopify did not accept: every failure above has already
       returned or thrown. Never allowed to fail the signup either — the
       account exists, and a missing welcome note is not worth telling an
       applicant to email us by hand. */
    const pending = tag === 'wholesale-pending';
    try {
      await sendWelcome(data, { pending, shopUrl: process.env.SHOPIFY_SHOP_URL });
    } catch (err) {
      console.error('wholesale-apply: welcome email failed —', err.message);
    }

    return json(200, { ok: true, redirect, pending });
  } catch (err) {
    /* Shopify's messages can name internal ids and fields. Log them, and give
       the applicant something true and actionable instead. */
    console.error('wholesale-apply failed:', err?.stack || err);
    /* Whatever went wrong, no customer came out of it, so anything already in
       Shopify Files is an orphan. cleanupToken is only set once the upload has
       actually happened, so this is a no-op for every earlier failure. */
    if (permitId && cleanupToken) {
      await discardPermit(admin, cleanupToken, permitId);
    }
    return json(502, { error: 'Something went wrong setting up the account. Please email us and we will do it by hand.' });
  }
};
