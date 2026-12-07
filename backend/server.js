/**
 * server.js — Text-to-SQL agentic analytics backend (LangGraph + SQLite).
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const crypto = require('crypto');
const express = require('express');
const cors = require('cors');

const { listDatabases, DATA_DIR } = require('./lib/sqliteManager');
const { HF_MODEL } = require('./lib/llmClient');
const { verifyMailer } = require('./lib/mailer');
const { initTriggers } = require('./lib/triggers');
const { initRag, getStatus: ragStatus } = require('./lib/rag/vectorStore');

const app = express();
const PORT = process.env.PORT || 3001;
// Localhost only by default: the API can send email from your account, so don't expose it on the network
const HOST = process.env.HOST || '127.0.0.1';

// Browsers may call the API from localhost (dev) and from the origins in CORS_ORIGINS (e.g. the Vercel frontend)
const extraOrigins = (process.env.CORS_ORIGINS || '').split(',').map(o => o.trim().replace(/\/+$/, '')).filter(Boolean);
app.use(cors({ origin: [/^http:\/\/localhost:\d+$/, /^http:\/\/127\.0\.0\.1:\d+$/, ...extraOrigins] }));
app.use(express.json({ limit: '1mb' }));

// Public deployments: APP_ACCESS_KEY must be sent as the x-access-key header on every /api call
// (the API can send email, place phone calls and spend LLM credits). Unset locally = open.
const ACCESS_KEY = process.env.APP_ACCESS_KEY || '';
app.use('/api', (req, res, next) => {
    if (!ACCESS_KEY || req.method === 'OPTIONS') return next();
    const given = Buffer.from(String(req.get('x-access-key') || ''));
    const expected = Buffer.from(ACCESS_KEY);
    if (given.length === expected.length && crypto.timingSafeEqual(given, expected)) return next();
    res.status(401).json({ success: false, error: 'Access key required.' });
});

app.use('/api/db', require('./routes/database'));
app.use('/api/analytics', require('./routes/analytics'));
app.use('/api/triggers', require('./routes/triggers'));
app.use('/api/rag', require('./routes/rag'));

app.get('/api/health', async (req, res) => {
    res.json({
        status: 'ok',
        model: HF_MODEL,
        llmConfigured: !!process.env.HF_TOKEN,
        mail: await verifyMailer(),
        rag: ragStatus(),
        databases: listDatabases()
    });
});

app.listen(PORT, HOST, async () => {
    console.log(`⚡ SQL Analytics Agent backend on http://${HOST}:${PORT}`);
    if (ACCESS_KEY) console.log('   Auth:  access key required');
    console.log(`   Model: ${HF_MODEL} (HuggingFace${process.env.HF_TOKEN ? '' : ' — ⚠️ HF_TOKEN missing'})`);
    console.log(`   Data:  ${DATA_DIR} → ${listDatabases().join(', ') || '(no .db files)'}`);
    initTriggers();
    initRag().catch(() => {}); // loads the embedder + FAISS index; errors are reported by /api/rag/status
    const mail = await verifyMailer();
    console.log(`   Mail:  ${mail.ok ? 'ready' : `not ready — ${mail.error}`}`);
});
