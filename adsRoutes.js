const GRAPH_BASE = 'https://graph.facebook.com/v21.0';

function parseDateTimeToUnix(dateStr, timeStr) {
  const parts = String(dateStr || '').split('-').map(Number);
  const match = String(timeStr || '').match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (parts.length !== 3 || !match) return Math.floor(Date.now() / 1000) + 300;
  let hour = Number(match[1]);
  const min = Number(match[2]);
  const ampm = match[3].toUpperCase();
  if (ampm === 'PM' && hour < 12) hour += 12;
  if (ampm === 'AM' && hour === 12) hour = 0;
  // Treat seller input as IST (+05:30)
  const utcMs = Date.UTC(parts[0], parts[1] - 1, parts[2], hour - 5, min - 30);
  return Math.floor(utcMs / 1000);
}

function mapObjective(objective) {
  if (objective === 'sales') return { objective: 'OUTCOME_SALES', optimizationGoal: 'OFFSITE_CONVERSIONS' };
  if (objective === 'profile_visit') return { objective: 'OUTCOME_TRAFFIC', optimizationGoal: 'LINK_CLICKS' };
  return { objective: 'OUTCOME_TRAFFIC', optimizationGoal: 'LINK_CLICKS' };
}

function mapCtaType(cta) {
  if (cta === 'Shop Now') return 'SHOP_NOW';
  if (cta === 'Send Message') return 'SEND_MESSAGE';
  if (cta === 'Learn More') return 'LEARN_MORE';
  return 'WATCH_MORE';
}

function parseAgeBounds(ageRange) {
  if (ageRange === '18-34') return { age_min: 18, age_max: 34 };
  if (ageRange === '25-45') return { age_min: 25, age_max: 45 };
  if (ageRange === '35-55') return { age_min: 35, age_max: 55 };
  return { age_min: 18, age_max: 65 };
}

async function metaGraphPost(path, params, token) {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    body.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  body.append('access_token', token);

  const res = await fetch(`${GRAPH_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const json = await res.json();
  if (!res.ok || json.error) {
    const errMsg = json?.error?.error_user_msg || json?.error?.message || `Meta API error (${res.status})`;
    throw new Error(errMsg);
  }
  return json;
}

function registerAdsRoutes(app, supabase) {
  const META_BUSINESS_ID = process.env.META_BUSINESS_ID || '';
  const RAW_AD_ACCOUNT_ID = (process.env.META_AD_ACCOUNT_ID || '').replace(/^act_/, '');
  const ACT_ID = RAW_AD_ACCOUNT_ID ? `act_${RAW_AD_ACCOUNT_ID}` : '';
  const META_SYSTEM_USER_TOKEN = process.env.META_SYSTEM_USER_TOKEN || '';
  const DEFAULT_DEST_URL = process.env.AD_DEFAULT_DESTINATION_URL || 'https://liveloom.in';

  async function requireAuth(req, res) {
    if (!supabase) {
      res.status(500).json({ error: 'Supabase service role is not configured on server.' });
      return null;
    }
    const authHeader = req.get('authorization') || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) {
      res.status(401).json({ error: 'Missing Authorization Bearer token.' });
      return null;
    }
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) {
      res.status(401).json({ error: 'Invalid or expired user session.' });
      return null;
    }
    return data.user;
  }

  // Health check for Ads configuration
  app.get('/ads/health', (_req, res) => {
    res.status(200).json({
      configured: Boolean(META_BUSINESS_ID && ACT_ID && META_SYSTEM_USER_TOKEN),
      businessId: META_BUSINESS_ID || null,
      adAccountId: ACT_ID || null,
      hasSupabase: Boolean(supabase),
    });
  });

  // 1. Grant Business Manager Partner/Advertiser access to Seller's Page
  app.post('/ads/connect-page', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;

    if (!META_BUSINESS_ID) {
      return res.status(500).json({ error: 'META_BUSINESS_ID is not configured on server.' });
    }

    const { pageId, pageAccessToken } = req.body || {};
    if (!pageId || !pageAccessToken) {
      return res.status(400).json({ error: 'pageId and pageAccessToken are required.' });
    }

    try {
      const result = await metaGraphPost(
        `/${encodeURIComponent(pageId)}/agencies`,
        {
          business: META_BUSINESS_ID,
          permitted_tasks: ['ADVERTISE', 'ANALYZE'],
        },
        pageAccessToken
      );
      return res.status(200).json({ ok: true, result });
    } catch (err) {
      console.error('[Ads] connect-page error:', err.message);
      return res.status(400).json({ error: err.message });
    }
  });

  // 2. Publish Campaign -> Ad Set -> Ad Creative -> Ad on Meta using System User + Your Ad Account
  app.post('/ads/campaigns/publish', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;

    if (!ACT_ID || !META_SYSTEM_USER_TOKEN) {
      return res.status(500).json({ error: 'Meta Ad Account or System Token not configured on server.' });
    }

    const {
      campaignId,
      title,
      adCopy,
      cta,
      objective,
      placement,
      lifetimeBudget,
      startDate,
      startTime,
      endDate,
      endTime,
      ageRange,
      gender,
      targetingMode,
      pageId,
      igUserId,
      destinationUrl,
    } = req.body || {};

    if (!title || !lifetimeBudget || Number(lifetimeBudget) < 500) {
      return res.status(400).json({ error: 'Valid title and lifetimeBudget (>= 500) are required.' });
    }
    if (!pageId) {
      return res.status(400).json({ error: 'A connected Facebook Page (pageId) is required by Meta.' });
    }

    try {
      const { objective: metaObjective, optimizationGoal } = mapObjective(objective);
      const { age_min, age_max } = parseAgeBounds(ageRange);
      const startUnix = Math.max(Math.floor(Date.now() / 1000) + 120, parseDateTimeToUnix(startDate, startTime));
      const endUnix = Math.max(startUnix + 3600, parseDateTimeToUnix(endDate, endTime));

      // Step A: Create Campaign
      const campaignRes = await metaGraphPost(
        `/${ACT_ID}/campaigns`,
        {
          name: `[LiveLoom] ${title}`,
          objective: metaObjective,
          status: 'ACTIVE',
          special_ad_categories: [],
        },
        META_SYSTEM_USER_TOKEN
      );

      // Step B: Create Ad Set
      const publisherPlatforms =
        placement === 'facebook'
          ? ['facebook']
          : placement === 'instagram'
            ? ['instagram']
            : ['facebook', 'instagram'];

      const targeting = {
        geo_locations: { countries: ['IN'] },
        age_min,
        age_max,
        publisher_platforms: publisherPlatforms,
      };
      if (gender === 'Women') targeting.genders = [2];
      if (gender === 'Men') targeting.genders = [1];
      if (targetingMode === 'ai_auto') {
        targeting.targeting_automation = { advantage_audience: 1 };
      }

      const adsetRes = await metaGraphPost(
        `/${ACT_ID}/adsets`,
        {
          name: `${title} - AdSet`,
          campaign_id: campaignRes.id,
          lifetime_budget: Number(lifetimeBudget) * 100, // paise
          billing_event: 'IMPRESSIONS',
          optimization_goal: optimizationGoal,
          bid_strategy: 'LOWEST_COST_WITHOUT_CAP',
          start_time: startUnix,
          end_time: endUnix,
          targeting,
          status: 'ACTIVE',
        },
        META_SYSTEM_USER_TOKEN
      );

      // Step C: Create Ad Creative
      const storySpec = {
        page_id: pageId,
        link_data: {
          link: destinationUrl || DEFAULT_DEST_URL,
          message: adCopy || `Join ${title} live now!`,
          name: title,
          call_to_action: {
            type: mapCtaType(cta),
            value: { link: destinationUrl || DEFAULT_DEST_URL },
          },
        },
      };
      if (igUserId && (placement === 'instagram' || placement === 'both')) {
        storySpec.instagram_user_id = igUserId;
      }

      const creativeRes = await metaGraphPost(
        `/${ACT_ID}/adcreatives`,
        {
          name: `${title} - Creative`,
          object_story_spec: storySpec,
        },
        META_SYSTEM_USER_TOKEN
      );

      // Step D: Create Ad
      const adRes = await metaGraphPost(
        `/${ACT_ID}/ads`,
        {
          name: `${title} - Ad`,
          adset_id: adsetRes.id,
          creative: { creative_id: creativeRes.id },
          status: 'ACTIVE',
        },
        META_SYSTEM_USER_TOKEN
      );

      if (campaignId) {
        await supabase
          .from('ad_campaigns')
          .update({
            meta_campaign_id: campaignRes.id,
            meta_adset_id: adsetRes.id,
            meta_creative_id: creativeRes.id,
            meta_ad_id: adRes.id,
            updated_at: new Date().toISOString(),
          })
          .eq('id', campaignId)
          .eq('user_id', user.id);
      }

      return res.status(200).json({
        ok: true,
        meta_campaign_id: campaignRes.id,
        meta_adset_id: adsetRes.id,
        meta_creative_id: creativeRes.id,
        meta_ad_id: adRes.id,
      });
    } catch (err) {
      console.error('[Ads] publish error:', err.message);
      return res.status(400).json({ error: err.message });
    }
  });

  // 3. Pause / Resume / Complete Campaign on Meta
  app.post('/ads/campaigns/:id/status', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;

    const { id } = req.params;
    const { status } = req.body || {};
    if (!['active', 'paused', 'completed'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status.' });
    }

    const { data: row, error: fetchErr } = await supabase
      .from('ad_campaigns')
      .select('id, meta_campaign_id')
      .eq('id', id)
      .eq('user_id', user.id)
      .maybeSingle();

    if (fetchErr || !row) {
      return res.status(404).json({ error: 'Campaign not found.' });
    }

    if (row.meta_campaign_id && META_SYSTEM_USER_TOKEN) {
      try {
        const metaStatus = status === 'active' ? 'ACTIVE' : 'PAUSED';
        await metaGraphPost(
          `/${encodeURIComponent(row.meta_campaign_id)}`,
          { status: metaStatus },
          META_SYSTEM_USER_TOKEN
        );
      } catch (err) {
        console.warn('[Ads] Meta status sync failed:', err.message);
      }
    }

    await supabase
      .from('ad_campaigns')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('id', id)
      .eq('user_id', user.id);

    return res.status(200).json({ ok: true, status });
  });

  // 4. Sync Insights (impressions, clicks, spend) from Meta into Supabase
  app.get('/ads/campaigns/sync', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;

    if (!META_SYSTEM_USER_TOKEN) {
      return res.status(200).json({ ok: true, synced: 0 });
    }

    const { data: rows } = await supabase
      .from('ad_campaigns')
      .select('id, meta_campaign_id')
      .eq('user_id', user.id)
      .not('meta_campaign_id', 'is', null);

    let synced = 0;
    for (const row of rows || []) {
      try {
        const url = `${GRAPH_BASE}/${encodeURIComponent(row.meta_campaign_id)}/insights?fields=impressions,clicks,spend&access_token=${encodeURIComponent(META_SYSTEM_USER_TOKEN)}`;
        const r = await fetch(url);
        const json = await r.json();
        const insight = Array.isArray(json.data) ? json.data[0] : null;
        if (insight) {
          await supabase
            .from('ad_campaigns')
            .update({
              impressions: Number(insight.impressions) || 0,
              clicks: Number(insight.clicks) || 0,
              spent: Math.round(Number(insight.spend) || 0),
              updated_at: new Date().toISOString(),
            })
            .eq('id', row.id)
            .eq('user_id', user.id);
          synced += 1;
        }
      } catch {
        // Ignore single-campaign insight fetch errors
      }
    }

    return res.status(200).json({ ok: true, synced });
  });
}

module.exports = { registerAdsRoutes };
