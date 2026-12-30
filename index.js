const crypto = require('crypto');
const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { registerAdsRoutes } = require('./adsRoutes');

const app = express();
const PORT = process.env.PORT || 3000;

// [TEMP COMMENT-TO-DM AUTOMATION - DELETE LATER]
const tempIgTokens = new Map();
const tempDebugStatus = {
  lastWebhookAt: null,
  lastWebhookSummary: null,
  lastReplyResult: null,
  lastDmResult: null,
  lastError: null,
};
const TEMP_DM_PRODUCT_NAME = process.env.AUTO_DM_PRODUCT_NAME || 'Men T-Shirt';
const TEMP_DM_PRICE = process.env.AUTO_DM_PRICE || '₹499';
const TEMP_DM_BUY_URL =
  process.env.AUTO_DM_BUY_URL ||
  `https://wa.me/917452940531?text=${encodeURIComponent(
    `Hi, I want to buy ${TEMP_DM_PRODUCT_NAME} (${TEMP_DM_PRICE})`
  )}`;

function getTempIgToken(igAccountId) {
  if (igAccountId && tempIgTokens.has(String(igAccountId))) {
    return tempIgTokens.get(String(igAccountId));
  }
  if (tempIgTokens.size > 0) {
    return Array.from(tempIgTokens.values()).pop();
  }
  return process.env.IG_ACCESS_TOKEN || '';
}

async function handleTempCommentToDm({ igAccountId, commentId, text, senderId }) {
  tempDebugStatus.lastWebhookAt = new Date().toISOString();
  tempDebugStatus.lastWebhookSummary = { igAccountId, commentId, text, senderId };

  if (!igAccountId || !commentId) return;
  if (senderId && String(senderId) === String(igAccountId)) return;
  if (!/\bbuy\b/i.test(String(text || ''))) return;

  const accessToken = getTempIgToken(igAccountId);
  if (!accessToken) {
    const msg = `No access token cached for IG account ${igAccountId}`;
    tempDebugStatus.lastError = msg;
    console.warn(`[TEMP Comment-to-DM] ${msg}`);
    return;
  }

  // 1. Reply publicly to the comment (instagram_business_manage_comments)
  try {
    const replyBody = new URLSearchParams({
      message: `Check your DM! We just sent you the ${TEMP_DM_PRODUCT_NAME} (${TEMP_DM_PRICE}) order link. 🛍️`,
    });
    const replyRes = await fetch(
      `https://graph.instagram.com/v21.0/${encodeURIComponent(commentId)}/replies`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Bearer ${accessToken}`,
        },
        body: replyBody.toString(),
      }
    );
    const replyJson = await replyRes.json();
    tempDebugStatus.lastReplyResult = { ok: replyRes.ok, status: replyRes.status, body: replyJson };
    if (!replyRes.ok || replyJson.error) {
      console.warn('[TEMP Comment-to-DM] Comment reply failed:', replyJson);
    } else {
      console.log(`[TEMP Comment-to-DM] Replied to comment ${commentId}`);
    }
  } catch (err) {
    tempDebugStatus.lastReplyResult = { ok: false, error: err?.message || String(err) };
    console.warn('[TEMP Comment-to-DM] Comment reply error:', err?.message || err);
  }

  // 2. Send private DM with product card & WhatsApp Buy button (instagram_business_manage_messages)
  const msgUrl = `https://graph.instagram.com/v21.0/me/messages`;
  try {
    const dmRes = await fetch(msgUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        recipient: { comment_id: commentId },
        message: {
          attachment: {
            type: 'template',
            payload: {
              template_type: 'generic',
              elements: [
                {
                  title: TEMP_DM_PRODUCT_NAME,
                  subtitle: `${TEMP_DM_PRICE} · In Stock — Tap below to buy on WhatsApp`,
                  buttons: [
                    {
                      type: 'web_url',
                      url: TEMP_DM_BUY_URL,
                      title: `Buy Now · ${TEMP_DM_PRICE}`,
                    },
                  ],
                },
              ],
            },
          },
        },
      }),
    });
    const dmJson = await dmRes.json();
    if (!dmRes.ok || dmJson.error) {
      console.warn('[TEMP Comment-to-DM] Template DM failed, sending text fallback:', dmJson);
      const fallbackRes = await fetch(msgUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          recipient: { comment_id: commentId },
          message: {
            text: `Thanks for commenting! Order ${TEMP_DM_PRODUCT_NAME} (${TEMP_DM_PRICE}) on WhatsApp: ${TEMP_DM_BUY_URL}`,
          },
        }),
      });
      const fallbackJson = await fallbackRes.json();
      tempDebugStatus.lastDmResult = {
        templateError: dmJson,
        fallbackOk: fallbackRes.ok,
        fallbackBody: fallbackJson,
      };
    } else {
      tempDebugStatus.lastDmResult = { ok: true, body: dmJson };
      console.log(`[TEMP Comment-to-DM] Sent product DM for comment ${commentId}`);
    }
  } catch (err) {
    tempDebugStatus.lastDmResult = { ok: false, error: err?.message || String(err) };
    console.warn('[TEMP Comment-to-DM] DM error:', err?.message || err);
  }
}
// [END TEMP COMMENT-TO-DM AUTOMATION]

const FB_VERIFY_TOKEN = process.env.FB_VERIFY_TOKEN || '';
const FB_APP_ID = process.env.FB_APP_ID || '1338976461287347';
const FB_APP_SECRET = process.env.FB_APP_SECRET || '';
const FB_REDIRECT_URI =
  process.env.FB_REDIRECT_URI ||
  'https://liveloom-facebook-server.onrender.com/auth/facebook/callback';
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

registerAdsRoutes(app, supabase);

// [TEMP DEBUG STATUS - DELETE LATER]
app.get('/debug/ig-status', (_req, res) => {
  res.status(200).json({
    cachedAccounts: Array.from(tempIgTokens.keys()),
    hasEnvToken: Boolean(process.env.IG_ACCESS_TOKEN),
    ...tempDebugStatus,
  });
});

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sendAppHandoff(res, queryString, isError = false, platform = 'instagram') {
  const isFacebook = platform === 'facebook';
  const deepLink = `liveloom://${isFacebook ? 'facebook-auth' : 'instagram-auth'}?${queryString}`;
  if (isFacebook) {
    return res.redirect(302, deepLink);
  }
  const safeHref = escapeHtml(deepLink);
  const safeJsUrl = JSON.stringify(deepLink);
  const label = isFacebook ? 'Facebook' : 'Instagram';
  const title = isError ? `${label} Connection Issue` : `${label} Connected!`;
  const subtitle = isError
    ? 'Tap below to return to Liveloom and see the details.'
    : 'Returning you to Liveloom automatically...';
  const btnColor = isFacebook ? '#1877F2' : '#e1306c';

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0a0a0c; color: #fff; display: flex; align-items: center; justify-content: center; min-height: 100vh; text-align: center; padding: 24px; }
    .card { max-width: 360px; width: 100%; background: #16161a; border: 1px solid #2a2a32; border-radius: 16px; padding: 28px 20px; }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p { font-size: 14px; color: #a1a1aa; margin: 0 0 22px; line-height: 1.45; }
    a.btn { display: inline-block; width: 100%; box-sizing: border-box; padding: 14px 18px; border-radius: 12px; background: ${btnColor}; color: #fff; font-weight: 600; font-size: 15px; text-decoration: none; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${title}</h1>
    <p>${subtitle}</p>
    <a class="btn" href="${safeHref}">Return to Liveloom</a>
  </div>
  <script>
    setTimeout(function () {
      window.location.replace(${safeJsUrl});
    }, 150);
  </script>
</body>
</html>`;

  return res.status(200).type('html').send(html);
}

// Facebook OAuth Callback: exchanges code for user token and hands off back to LiveLoom
app.get('/auth/facebook/callback', async (req, res) => {
  const { code, error, error_description } = req.query;

  if (error || !code) {
    const msg = encodeURIComponent(String(error_description || error || 'Facebook login cancelled'));
    return sendAppHandoff(res, `error=${msg}`, true, 'facebook');
  }

  if (!FB_APP_ID || !FB_APP_SECRET) {
    const msg = encodeURIComponent('Server missing FB_APP_ID or FB_APP_SECRET');
    return sendAppHandoff(res, `error=${msg}`, true, 'facebook');
  }

  try {
    const tokenUrl =
      `https://graph.facebook.com/v21.0/oauth/access_token` +
      `?client_id=${encodeURIComponent(FB_APP_ID)}` +
      `&redirect_uri=${encodeURIComponent(FB_REDIRECT_URI)}` +
      `&client_secret=${encodeURIComponent(FB_APP_SECRET)}` +
      `&code=${encodeURIComponent(String(code))}`;

    const tokenRes = await fetch(tokenUrl);
    const tokenJson = await tokenRes.json();

    if (!tokenRes.ok || tokenJson.error || !tokenJson.access_token) {
      const errMsg =
        tokenJson?.error?.message ||
        tokenJson?.error_description ||
        'Failed to exchange Facebook authorization code';
      return sendAppHandoff(res, `error=${encodeURIComponent(errMsg)}`, true, 'facebook');
    }

    const accessToken = tokenJson.access_token;
    let userId = '';
    let name = '';
    try {
      const meRes = await fetch(
        `https://graph.facebook.com/v21.0/me?fields=id,name&access_token=${encodeURIComponent(accessToken)}`
      );
      const meJson = await meRes.json();
      userId = meJson?.id || '';
      name = meJson?.name || '';
    } catch {
      // Non-fatal
    }

    const qs =
      `access_token=${encodeURIComponent(accessToken)}` +
      `&user_id=${encodeURIComponent(userId)}` +
      `&name=${encodeURIComponent(name)}`;
    return sendAppHandoff(res, qs, false, 'facebook');
  } catch (err) {
    return sendAppHandoff(
      res,
      `error=${encodeURIComponent(err?.message || 'Facebook auth server error')}`,
      true,
      'facebook'
    );
  }
});

// Instagram OAuth Callback: exchanges code for token and hands off back to the LiveLoom app
app.get('/auth/instagram/callback', async (req, res) => {
  const { code, error, error_description } = req.query;

  if (error || !code) {
    const msg = encodeURIComponent(String(error_description || error || 'Instagram login cancelled'));
    return sendAppHandoff(res, `error=${msg}`, true);
  }

  if (!IG_APP_ID || !IG_APP_SECRET) {
    const msg = encodeURIComponent('Server missing IG_APP_ID or IG_APP_SECRET');
    return sendAppHandoff(res, `error=${msg}`, true);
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
      return sendAppHandoff(res, `error=${errMsg}`, true);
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

    // 4. Subscribe this Instagram account to webhook events (comments, live_comments, messages)
    if (igUserId) {
      try {
        const subUrl = `https://graph.instagram.com/v21.0/${encodeURIComponent(
          igUserId
        )}/subscribed_apps?subscribed_fields=comments,live_comments,messages&access_token=${encodeURIComponent(
          finalToken
        )}`;
        const subRes = await fetch(subUrl, { method: 'POST' });
        const subJson = await subRes.json();
        if (!subRes.ok || !subJson.success) {
          console.warn('[IG OAuth] Webhook subscription failed:', subJson);
        } else {
          console.log(`[IG OAuth] Subscribed IG account ${igUserId} (@${username}) to webhooks`);
        }
      } catch (subErr) {
        console.warn('[IG OAuth] Webhook subscription error:', subErr?.message || subErr);
      }
    }

    // [TEMP COMMENT-TO-DM AUTOMATION - DELETE LATER]
    if (igUserId && finalToken) {
      tempIgTokens.set(String(igUserId), finalToken);
      console.log(`[TEMP Comment-to-DM] Cached token for IG account ${igUserId}`);
    }

    const params = new URLSearchParams({
      access_token: finalToken,
      user_id: igUserId,
      username,
    });
    return sendAppHandoff(res, params.toString(), false);
  } catch (err) {
    const msg = encodeURIComponent(err?.message || 'Instagram auth error');
    return sendAppHandoff(res, `error=${msg}`, true);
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

        // [TEMP COMMENT-TO-DM AUTOMATION - DELETE LATER]
        handleTempCommentToDm({
          igAccountId,
          commentId: val.id,
          text: val.text,
          senderId: val.from?.id,
        }).catch((err) => {
          tempDebugStatus.lastError = err?.message || String(err);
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
