const crypto = require('crypto');
const express = require('express');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const PORT = process.env.PORT || 3000;

const FB_VERIFY_TOKEN = process.env.FB_VERIFY_TOKEN || '';
const FB_APP_SECRET = process.env.FB_APP_SECRET || '';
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

function verifyMetaSignature(req) {
  if (!FB_APP_SECRET) return true; // Skip only if secret is not configured yet
  const signatureHeader = req.get('x-hub-signature-256');
  if (!signatureHeader || !req.rawBody) return false;

  const expectedHash =
    'sha256=' + crypto.createHmac('sha256', FB_APP_SECRET).update(req.rawBody).digest('hex');

  const sigBuf = Buffer.from(signatureHeader);
  const expBuf = Buffer.from(expectedHash);
  if (sigBuf.length !== expBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, expBuf);
}

// Health check for Render
app.get('/', (_req, res) => {
  res.status(200).json({ status: 'ok', service: 'liveloom-webhook' });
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

app.listen(PORT, () => {
  console.log(`LiveLoom webhook server listening on port ${PORT}`);
});
