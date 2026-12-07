/**
 * server.js — Text-to-SQL agentic analytics backend (LangGraph + SQLite).
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const express = require('express');
const cors = require('cors');

const { listDatabases, DATA_DIR } = require('./lib/sqliteManager');
const { HF_MODEL } = require('./lib/llmClient');
const { verifyMailer } = require('./lib/mailer');
const { initTriggers } = require('./lib/triggers');

const app = express();
const PORT = process.env.PORT || 3001;
// Localhost only by default: the API can send email from your account, so don't expose it on the network
const HOST = process.env.HOST || '127.0.0.1';

app.use(cors({ origin: [/^http:\/\/localhost:\d+$/, /^http:\/\/127\.0\.0\.1:\d+$/] }));
app.use(express.json({ limit: '1mb' }));

app.use('/api/db', require('./routes/database'));
app.use('/api/analytics', require('./routes/analytics'));
app.use('/api/triggers', require('./routes/triggers'));

app.get('/api/health', async (req, res) => {
    res.json({
        status: 'ok',
        model: HF_MODEL,
        llmConfigured: !!process.env.HF_TOKEN,
        mail: await verifyMailer(),
        databases: listDatabases()
    });
});

app.listen(PORT, HOST, async () => {
    console.log(`⚡ SQL Analytics Agent backend on http://${HOST}:${PORT}`);
    console.log(`   Model: ${HF_MODEL} (HuggingFace${process.env.HF_TOKEN ? '' : ' — ⚠️ HF_TOKEN missing'})`);
    console.log(`   Data:  ${DATA_DIR} → ${listDatabases().join(', ') || '(no .db files)'}`);
    initTriggers();
    const mail = await verifyMailer();
    console.log(`   Mail:  ${mail.ok ? 'ready' : `not ready — ${mail.error}`}`);
});
