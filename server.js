// ─────────────────────────────────────────────────────────────────────────────
//  $PORDRIA — X API Proxy Server
//  Forwards requests to Twitter/X API v2 with your Bearer Token
//  Deploy on: Railway · Render · Fly.io · any Node.js host
// ─────────────────────────────────────────────────────────────────────────────

const express  = require('express');
const cors     = require('cors');
const fetch    = require('node-fetch');
require('dotenv').config();

const app  = express();
const PORT = process.env.PORT || 3000;

// ── CORS — restrict to your memecoin site domain in production ───────────────
const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim())
  : ['*'];   // dev default: allow all

app.use(cors({
  origin: (origin, cb) => {
    if (allowedOrigins.includes('*') || !origin) return cb(null, true);
    if (allowedOrigins.includes(origin)) return cb(null, true);
    cb(new Error(`CORS blocked: ${origin}`));
  }
}));

app.use(express.json());

// ── Health check ─────────────────────────────────────────────────────────────
app.get('/', (req, res) => {
  res.json({ status: 'ok', project: '$PORDRIA Proxy', version: '1.0.0' });
});

// ── Main proxy endpoint ───────────────────────────────────────────────────────
// GET /api/mentions?ticker=$PORDRIA&max_results=25
app.get('/api/mentions', async (req, res) => {
  const BEARER_TOKEN = process.env.X_BEARER_TOKEN;

  if (!BEARER_TOKEN) {
    return res.status(500).json({ error: 'X_BEARER_TOKEN not configured on server.' });
  }

  const { ticker = '$PORDRIA', max_results = 25 } = req.query;

  // Clamp max_results between 10 and 100 (X API limits)
  const maxR = Math.min(Math.max(parseInt(max_results) || 25, 10), 100);

  // Build X API query — exclude retweets, get English tweets
  const query      = `${ticker} -is:retweet lang:en`;
  const tweetFields = 'author_id,created_at,public_metrics,text';
  const expansions  = 'author_id';
  const userFields  = 'username,public_metrics,name,profile_image_url';

  const xUrl = new URL('https://api.twitter.com/2/tweets/search/recent');
  xUrl.searchParams.set('query',         query);
  xUrl.searchParams.set('max_results',   maxR);
  xUrl.searchParams.set('tweet.fields',  tweetFields);
  xUrl.searchParams.set('expansions',    expansions);
  xUrl.searchParams.set('user.fields',   userFields);

  try {
    const xRes = await fetch(xUrl.toString(), {
      headers: {
        Authorization: `Bearer ${BEARER_TOKEN}`,
        'User-Agent':  'PordriaRankBot/1.0'
      }
    });

    const data = await xRes.json();

    if (!xRes.ok) {
      console.error('[X API Error]', xRes.status, data);
      return res.status(xRes.status).json({
        error: data.detail || data.title || 'X API error',
        code:  xRes.status
      });
    }

    // ── RANKING ALGORITHM (server-side) ────────────────────────────────────
    const ranked = rankMentions(data);

    res.json({
      ticker,
      fetched_at: new Date().toISOString(),
      tweet_count: data.data?.length || 0,
      user_count: ranked.length,
      ranked
    });

  } catch (err) {
    console.error('[Proxy Error]', err.message);
    res.status(500).json({ error: 'Proxy fetch failed', detail: err.message });
  }
});

// ── RANKING ALGORITHM ─────────────────────────────────────────────────────────
// Scores each unique user by their aggregate impression impact across all tweets.
//
// IMPACT SCORE formula (0–10000):
//   score = (
//     follower_norm  * 0.30   ← reach: log-normalized to reduce whale dominance
//     + like_norm    * 0.25   ← engagement quality
//     + retweet_norm * 0.25   ← amplification
//     + reply_norm   * 0.10   ← conversation depth
//     + recency_norm * 0.10   ← freshness bonus (full score if <1h ago)
//   ) × 10000
//
function rankMentions(apiData, weights = {
  followers : 0.30,
  likes     : 0.25,
  retweets  : 0.25,
  replies   : 0.10,
  recency   : 0.10,
}) {
  if (!apiData.data) return [];

  // Build user lookup from includes
  const userMap = {};
  (apiData.includes?.users || []).forEach(u => { userMap[u.id] = u; });

  // Group tweets by author
  const byAuthor = {};
  apiData.data.forEach(tweet => {
    const uid = tweet.author_id;
    if (!byAuthor[uid]) byAuthor[uid] = { user: userMap[uid], tweets: [] };
    byAuthor[uid].tweets.push(tweet);
  });

  // Build raw signal per user
  const entries = Object.values(byAuthor)
    .filter(({ user }) => !!user)
    .map(({ user, tweets }) => {
      let totalLikes = 0, totalRetweets = 0, totalReplies = 0, bestRecency = 0;

      tweets.forEach(t => {
        const m = t.public_metrics || {};
        totalLikes    += (m.like_count     || 0);
        totalRetweets += (m.retweet_count  || 0);
        totalReplies  += (m.reply_count    || 0);

        const hoursAgo = (Date.now() - new Date(t.created_at).getTime()) / 3_600_000;
        const rec = Math.max(0, 1 - hoursAgo / 24);
        if (rec > bestRecency) bestRecency = rec;
      });

      const bestTweet = [...tweets].sort((a, b) =>
        (b.public_metrics?.like_count || 0) - (a.public_metrics?.like_count || 0)
      )[0];

      return {
        user_id:     user.id,
        username:    user.username,
        name:        user.name,
        followers:   user.public_metrics?.followers_count || 0,
        tweet_count: tweets.length,
        best_tweet:  {
          id:        bestTweet.id,
          text:      bestTweet.text,
          likes:     bestTweet.public_metrics?.like_count     || 0,
          retweets:  bestTweet.public_metrics?.retweet_count  || 0,
          created_at:bestTweet.created_at,
          url:       `https://x.com/${user.username}/status/${bestTweet.id}`,
        },
        _raw: { totalLikes, totalRetweets, totalReplies, bestRecency }
      };
    });

  // Normalize each signal to [0,1] range
  const maxOf = key => Math.max(...entries.map(e => e._raw[key] ?? e[key]), 1);

  const maxFollowers = Math.max(...entries.map(e => e.followers), 1);
  const maxLikes     = maxOf('totalLikes');
  const maxRetweets  = maxOf('totalRetweets');
  const maxReplies   = maxOf('totalReplies');

  entries.forEach(e => {
    const r = e._raw;
    const followerNorm  = Math.log1p(e.followers)  / Math.log1p(maxFollowers);
    const likeNorm      = r.totalLikes    / maxLikes;
    const retweetNorm   = r.totalRetweets / maxRetweets;
    const replyNorm     = r.totalReplies  / maxReplies;
    const recencyNorm   = r.bestRecency;

    e.impact_score = Math.round((
      followerNorm  * weights.followers +
      likeNorm      * weights.likes     +
      retweetNorm   * weights.retweets  +
      replyNorm     * weights.replies   +
      recencyNorm   * weights.recency
    ) * 10000);

    e.signals = {
      follower_norm  : +followerNorm.toFixed(4),
      like_norm      : +likeNorm.toFixed(4),
      retweet_norm   : +retweetNorm.toFixed(4),
      reply_norm     : +replyNorm.toFixed(4),
      recency_norm   : +recencyNorm.toFixed(4),
    };

    delete e._raw; // clean up internal field
  });

  return entries.sort((a, b) => b.impact_score - a.impact_score);
}

// ── Start ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n🚀 $PORDRIA Proxy running on port ${PORT}`);
  console.log(`   Health: http://localhost:${PORT}/`);
  console.log(`   Mentions: http://localhost:${PORT}/api/mentions?ticker=$pordria&max_results=25\n`);
});
