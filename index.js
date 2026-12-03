const crypto = require('crypto');
const express = require('express');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const PORT = process.env.PORT || 3000;

const FB_VERIFY_TOKEN = process.env.FB_VERIFY_TOKEN || '';
const FB_APP_SECRET = process.env.FB_APP_SECRET || '';
const IG_APP_ID = process.env.IG_APP_ID || '';
const IG_APP_SECRET = process.env.IG_APP_SECRET || '';
const IG_REDIRECT_URI =
  process.env.IG_REDIRECT_URI ||
  'https://liveloom-facebook-server.onrender.com/auth/instagram/callback';
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

const supabase =
  SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY
    ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
    : null;

// Capture raw body for Meta X-Hub-Signature-256 verification
app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

function verifyMetaSignature(req, secrets = [FB_APP_SECRET]) {
  const activeSecrets = secrets.filter(Boolean);
  if (activeSecrets.length === 0) return true; // Skip only if no secret is configured yet
  const signatureHeader = req.get('x-hub-signature-256');
  if (!signatureHeader || !req.rawBody) return false;

  const sigBuf = Buffer.from(signatureHeader);
  return activeSecrets.some((secret) => {
    const expectedHash =
      'sha256=' + crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex');
    const expBuf = Buffer.from(expectedHash);
    return sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
  });
}

// Health check for Render
app.get('/', (_req, res) => {
  res.status(200).json({ status: 'ok', service: 'liveloom-webhook' });
});

// Instagram OAuth Callback: exchanges code for token and redirects back to the LiveLoom app
app.get('/auth/instagram/callback', async (req, res) => {
  const { code, error, error_description } = req.query;

  if (error || !code) {
    const msg = encodeURIComponent(String(error_description || error || 'Instagram login cancelled'));
    return res.redirect(`liveloom://instagram-auth?error=${msg}`);
  }

  if (!IG_APP_ID || !IG_APP_SECRET) {
    const msg = encodeURIComponent('Server missing IG_APP_ID or IG_APP_SECRET');
    return res.redirect(`liveloom://instagram-auth?error=${msg}`);
  }

  try {
    // 1. Exchange code for short-lived Instagram User Access Token
    const form = new URLSearchParams({
      client_id: IG_APP_ID,
      client_secret: IG_APP_SECRET,
      grant_type: 'authorization_code',
      redirect_uri: IG_REDIRECT_URI,
      code: String(code),
    });

    const tokenRes = await fetch('https://api.instagram.com/oauth/access_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    const tokenJson = await tokenRes.json();

    if (!tokenRes.ok || !tokenJson.access_token) {
      const errMsg = encodeURIComponent(
        tokenJson?.error_message || tokenJson?.error?.message || 'Failed to exchange Instagram code'
      );
      return res.redirect(`liveloom://instagram-auth?error=${errMsg}`);
    }

    let finalToken = tokenJson.access_token;
    let igUserId = String(tokenJson.user_id || '');

    // 2. Upgrade to 60-day long-lived token (best-effort)
    try {
      const longUrl = `https://graph.instagram.com/access_token?grant_type=ig_exchange_token&client_secret=${encodeURIComponent(
        IG_APP_SECRET
      )}&access_token=${encodeURIComponent(finalToken)}`;
      const longRes = await fetch(longUrl);
      const longJson = await longRes.json();
      if (longRes.ok && longJson.access_token) {
        finalToken = longJson.access_token;
      }
    } catch {
      // Keep short-lived token if upgrade fails
    }

    // 3. Fetch Instagram username & user_id
    let username = '';
    try {
      const meRes = await fetch(
        `https://graph.instagram.com/me?fields=user_id,username&access_token=${encodeURIComponent(
          finalToken
        )}`
      );
      const meJson = await meRes.json();
      if (meRes.ok) {
        username = meJson.username || '';
        if (meJson.user_id) igUserId = String(meJson.user_id);
      }
    } catch {
      // Non-fatal
    }

    const params = new URLSearchParams({
      access_token: finalToken,
      user_id: igUserId,
      username,
    });
    return res.redirect(`liveloom://instagram-auth?${params.toString()}`);
  } catch (err) {
    const msg = encodeURIComponent(err?.message || 'Instagram auth error');
    return res.redirect(`liveloom://instagram-auth?error=${msg}`);
  }
});

// Facebook Webhook Verification (GET)
app.get('/webhook/facebook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token && token === FB_VERIFY_TOKEN) {
    console.log('[FB Webhook] Verified successfully');
    return res.status(200).send(challenge);
  }

  console.warn('[FB Webhook] Verification failed');
  return res.sendStatus(403);
});

// Facebook Webhook Events: Comments & Messenger Messages (POST)
app.post('/webhook/facebook', async (req, res) => {
  console.log('[FB Webhook] Incoming POST:', JSON.stringify(req.body));

  if (!verifyMetaSignature(req)) {
    console.warn('[FB Webhook] Invalid X-Hub-Signature-256');
    return res.sendStatus(403);
  }

  const body = req.body;
  if (body?.object !== 'page') {
    console.warn('[FB Webhook] Ignored non-page object:', body?.object);
    return res.sendStatus(404);
  }

  // Acknowledge immediately so Meta does not retry
  res.status(200).send('EVENT_RECEIVED');

  const eventsToInsert = [];

  for (const entry of body.entry || []) {
    const pageId = entry.id || null;

    // 1. Page feed / Live video comments
    for (const change of entry.changes || []) {
      const val = change.value || {};
      if (change.field === 'feed' && val.item === 'comment' && val.verb === 'add') {
        eventsToInsert.push({
          platform: 'facebook',
          event_type: 'comment',
          page_id: pageId,
          external_id: val.comment_id || null,
          sender_id: val.from?.id || null,
          sender_name: val.from?.name || 'Facebook User',
          message: val.message || '',
          raw_payload: change,
        });
      }
    }

    // 2. Page Messenger messages
    for (const messagingEvent of entry.messaging || []) {
      if (messagingEvent.message && !messagingEvent.message.is_echo) {
        eventsToInsert.push({
          platform: 'facebook',
          event_type: 'message',
          page_id: pageId,
          external_id: messagingEvent.message.mid || null,
          sender_id: messagingEvent.sender?.id || null,
          sender_name: 'Messenger User',
          message: messagingEvent.message.text || '',
          raw_payload: messagingEvent,
        });
      }
    }
  }

  if (eventsToInsert.length === 0) return;

  console.log(`[FB Webhook] Received ${eventsToInsert.length} event(s):`, eventsToInsert);

  if (supabase) {
    const { error } = await supabase.from('facebook_comments').insert(eventsToInsert);
    if (error) {
      console.error('[FB Webhook] Supabase insert error:', error.message);
    }
  }
});

// Instagram Webhook Verification (GET)
app.get('/webhook/instagram', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  const expectedToken = process.env.IG_VERIFY_TOKEN || FB_VERIFY_TOKEN;

  if (mode === 'subscribe' && token && token === expectedToken) {
    console.log('[IG Webhook] Verified successfully');
    return res.status(200).send(challenge);
  }

  console.warn('[IG Webhook] Verification failed');
  return res.sendStatus(403);
});

// Instagram Webhook Events: Comments, Live Comments & DMs (POST)
app.post('/webhook/instagram', async (req, res) => {
  console.log('[IG Webhook] Incoming POST:', JSON.stringify(req.body));

  if (!verifyMetaSignature(req, [IG_APP_SECRET, FB_APP_SECRET])) {
    console.warn('[IG Webhook] Invalid X-Hub-Signature-256');
    return res.sendStatus(403);
  }

  const body = req.body;
  if (body?.object !== 'instagram') {
    console.warn('[IG Webhook] Ignored non-instagram object:', body?.object);
    return res.sendStatus(404);
  }

  // Acknowledge immediately so Meta does not retry
  res.status(200).send('EVENT_RECEIVED');

  const eventsToInsert = [];

  for (const entry of body.entry || []) {
    const igAccountId = entry.id || null;

    // 1. Instagram post comments & live_comments
    for (const change of entry.changes || []) {
      const val = change.value || {};
      if (change.field === 'comments' || change.field === 'live_comments') {
        eventsToInsert.push({
          platform: 'instagram',
          event_type: change.field === 'live_comments' ? 'live_comment' : 'comment',
          ig_account_id: igAccountId,
          external_id: val.id || null,
          sender_id: val.from?.id || null,
          sender_name: val.from?.username || val.from?.name || 'Instagram User',
          message: val.text || '',
          raw_payload: change,
        });
      }
    }

    // 2. Instagram DMs
    for (const messagingEvent of entry.messaging || []) {
      if (messagingEvent.message && !messagingEvent.message.is_echo) {
        eventsToInsert.push({
          platform: 'instagram',
          event_type: 'message',
          ig_account_id: igAccountId,
          external_id: messagingEvent.message.mid || null,
          sender_id: messagingEvent.sender?.id || null,
          sender_name: 'Instagram DM',
          message: messagingEvent.message.text || '',
          raw_payload: messagingEvent,
        });
      }
    }
  }

  if (eventsToInsert.length === 0) return;

  console.log(`[IG Webhook] Received ${eventsToInsert.length} event(s):`, eventsToInsert);

  if (supabase) {
    const { error } = await supabase.from('instagram_comments').insert(eventsToInsert);
    if (error) {
      console.error('[IG Webhook] Supabase insert error:', error.message);
    }
  }
});

app.listen(PORT, () => {
  console.log(`LiveLoom webhook server listening on port ${PORT}`);
});
