/**
 * routes/analytics.js
 * POST /api/analytics/query { prompt, db, threadId, mode } → runs the LangGraph agent.
 *   mode "search" (main input bar): data questions only — no mailing / triggers
 *   mode "action" (bell panel):     mail, schedule, alerts, list / delete triggers
 */
const express = require('express');
const crypto = require('crypto');
const { runAgent } = require('../lib/sqlAgentGraph');

const router = express.Router();

// threadId -> { history: [{question, sql}], previous: last data answer, lastEmails }
const threads = new Map();
const MAX_TURNS = 10;
const MAX_THREADS = 200;

function getThread(id) {
    if (!threads.has(id)) {
        if (threads.size >= MAX_THREADS) threads.delete(threads.keys().next().value);
        threads.set(id, { history: [], previous: null, answers: [], lastEmails: [] });
    }
    return threads.get(id);
}

router.post('/query', async (req, res) => {
    const { prompt } = req.body || {};
    const db = req.body?.db || process.env.SQLITE_DB;
    const mode = req.body?.mode === 'action' ? 'action' : 'search';
    const threadId = req.body?.threadId || crypto.randomUUID();

    if (!prompt || !String(prompt).trim()) return res.status(400).json({ success: false, threadId, content: 'Please type a question.' });
    if (!db) return res.status(400).json({ success: false, threadId, content: 'Select a database first.' });

    const thread = getThread(threadId);
    console.log(`\n[Query] (${db}) "${prompt}"`);

    // The bell sits on a specific answer; "mail this" must refer to THAT answer, not just the latest one
    let previous = thread.previous;
    if (req.body?.sourceQuestion) {
        const hit = [...thread.answers].reverse().find(a => a.question === req.body.sourceQuestion);
        if (hit) previous = hit;
    }

    try {
        const r = await runAgent({
            question: String(prompt).trim(),
            dbPath: db,
            history: thread.history,
            previous,
            lastEmails: thread.lastEmails,
            forceQuery: mode === 'search',
            actionMode: mode === 'action'
        });

        if (r.sql) {
            thread.history = [...thread.history, { question: r.analysisQuestion, sql: r.sql }].slice(-MAX_TURNS);
            thread.previous = { question: r.analysisQuestion, content: r.content, rows: r.rows, sql: r.sql, title: r.title };
            thread.answers = [...thread.answers, thread.previous].slice(-20);
            console.log(`[Query] SQL:\n${r.sql}`);
        }
        if (r.actions.some(a => a.type === 'email') || r.intent === 'schedule') thread.lastEmails = r.emails;

        res.json({
            success: true,
            threadId,
            intent: r.intent,
            content: r.content,
            visualization: r.visualization,
            sql: r.sql,
            rowCount: r.rows.length,
            actions: r.actions,
            retries: r.retries
        });
    } catch (err) {
        console.error('[Query] Agent failure:', err.message);
        const billing = /HuggingFace 402/.test(err.message);
        res.status(billing ? 402 : 500).json({
            success: false,
            threadId,
            content: billing
                ? '⚠️ The HuggingFace account has no inference credits left (HTTP 402). Add pre-paid credits or a PRO plan at huggingface.co/settings/billing, then try again.'
                : `Something went wrong: ${err.message}`
        });
    }
});

module.exports = router;
