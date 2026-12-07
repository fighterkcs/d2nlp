/**
 * routes/analytics.js
 * POST /api/analytics/query { prompt, db, threadId, mode, source, sourceQuestion }
 *   mode "search" (main input bar): questions → orchestrator picks documents / data / advice
 *   mode "action" (bell panel):     anything — mail, schedule, alerts, list / delete triggers, phone calls
 *                                   ("call Charan and ask …"), saving contacts, and plain questions
 * GET /api/analytics/calls/:sid → status of a phone call; when it ends, the answer / summary
 *   source "docs" | "data": the header switch; the user's preference for factual questions
 */
const express = require('express');
const crypto = require('crypto');
const { runAgent, isActionRequest } = require('../lib/sqlAgentGraph');
const { answer } = require('../lib/orchestrator');
const { getStatus } = require('../lib/rag/vectorStore');
const caller = require('../lib/caller');

const router = express.Router();

/**
 * threadId → {
 *   history:    [{question, sql}]       SQL follow-ups ("now by month")
 *   docHistory: [{question, answer}]    document follow-ups
 *   turns:      [{question, route, answer}]  every answer, so "improve this" knows what "this" is
 *   previous / answers                  answers the bell can mail
 *   lastEmails
 * }
 */
const threads = new Map();
const MAX_TURNS = 10;
const MAX_THREADS = 200;

function getThread(id) {
    if (!threads.has(id)) {
        if (threads.size >= MAX_THREADS) threads.delete(threads.keys().next().value);
        threads.set(id, { history: [], docHistory: [], turns: [], previous: null, answers: [], lastEmails: [] });
    }
    return threads.get(id);
}

function errorResponse(res, threadId, err) {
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

/** Remembers an answer for follow-ups and for the bell ("mail this"). */
function remember(thread, question, r) {
    const answerText = r.content || '';
    thread.turns = [...thread.turns, { question, route: r.route, answer: answerText }].slice(-MAX_TURNS);
    if (r.route === 'data' && r.sql) thread.history = [...thread.history, { question: r.analysisQuestion || question, sql: r.sql }].slice(-MAX_TURNS);
    if (r.route === 'docs' && !r.notFound) thread.docHistory = [...thread.docHistory, { question: r.standalone || question, answer: answerText }].slice(-MAX_TURNS);

    const mailable = (r.route === 'data' && r.sql) || r.route === 'advice' || r.route === 'call' || (r.route === 'docs' && !r.notFound);
    if (!mailable) return false;
    const srcList = (r.sources || []).map(s => `[${s.n}] ${s.name}${s.page ? `, p.${s.page}` : ''}`).join('\n');
    const based = r.basedOn?.length ? `**Based on:** ${r.basedOn.join(' · ')}` : '';
    thread.previous = {
        question: r.route === 'data' ? (r.analysisQuestion || question) : question,
        content: [answerText, based, srcList ? `**Sources**\n\n${srcList}` : ''].filter(Boolean).join('\n\n'),
        rows: r.rows || [],
        sql: r.route === 'data' ? r.sql : null,
        title: r.title || question
    };
    thread.answers = [...thread.answers, { ...thread.previous, asked: question }].slice(-20);
    return true;
}

router.post('/query', async (req, res) => {
    const prompt = String(req.body?.prompt || '').trim();
    const db = req.body?.db || process.env.SQLITE_DB;
    let mode = req.body?.mode === 'action' ? 'action' : 'search';
    const source = req.body?.source === 'docs' ? 'docs' : 'data';
    const threadId = req.body?.threadId || crypto.randomUUID();

    if (!prompt) return res.status(400).json({ success: false, threadId, content: 'Please type a question.' });
    if (prompt.length > 2000) return res.status(400).json({ success: false, threadId, content: 'That message is too long (max 2,000 characters). Please shorten it.' });

    // Clear commands typed in the main bar ("call Srikar …", "mail this to …", "every Monday …") are handled
    // exactly as in the 🔔 panel instead of being run as a data question.
    if (mode === 'search' && (/^\s*(please\s+|can you\s+|could you\s+)?(call|phone|ring|dial|redial|mail|e-?mail|send|forward|schedule|every|alert|remind|notify|save)\b/i.test(prompt)
        || /\b(show|list|delete|remove)\s+(my\s+)?(triggers?|schedules?|alerts?)\b/i.test(prompt))) {
        mode = 'action';
    }
    if (!db) return res.status(400).json({ success: false, threadId, content: 'Select a database first.' });

    const thread = getThread(threadId);

    try {
        // Bell panel: phone calls and contacts
        if (mode === 'action' && caller.isSaveContact(prompt)) {
            return res.json({ success: true, threadId, route: 'action', ...(await caller.handleSaveContact(prompt)) });
        }
        if (mode === 'action' && caller.isCallRequest(prompt)) {
            console.log(`\n[Call] "${prompt}"`);
            const r = await caller.handleCallRequest({ message: prompt, thread, dbPath: db, threadId });
            // keep the request in the conversation so "call him again" / "call back" have context
            thread.turns = [...thread.turns, { question: prompt, route: 'call', answer: r.content }].slice(-MAX_TURNS);
            return res.json({ success: true, threadId, route: 'action', content: r.content, call: r.call || null });
        }

        // Bell panel: mail / schedule / alerts / triggers go to the action agent; anything else is a question
        if (mode === 'action' && isActionRequest(prompt)) {
            console.log(`\n[Action] "${prompt}"`);
            // the bell sits on a specific answer; "mail this" must refer to THAT answer
            let previous = thread.previous;
            if (req.body?.sourceQuestion) {
                const hit = [...thread.answers].reverse().find(a => a.asked === req.body.sourceQuestion || a.question === req.body.sourceQuestion);
                if (hit) previous = hit;
            }
            const r = await runAgent({ question: prompt, dbPath: db, history: thread.history, previous, lastEmails: thread.lastEmails, actionMode: true });
            if (r.sql) remember(thread, prompt, { route: 'data', ...r });
            if (r.actions.some(a => a.type === 'email') || r.intent === 'schedule') thread.lastEmails = r.emails;
            return res.json({ success: true, threadId, route: 'action', intent: r.intent, content: r.content, visualization: r.visualization, sql: r.sql, actions: r.actions });
        }

        if (source === 'docs' && !getStatus().ready) {
            return res.status(503).json({ success: false, threadId, content: `The document engine is still starting (${getStatus().error || getStatus().state}). Try again in a moment.` });
        }

        const r = await answer({ question: prompt, source, db, thread });
        const mailable = remember(thread, prompt, r);
        res.json({
            success: true,
            threadId,
            route: r.route,
            content: r.content,
            visualization: r.visualization || null,
            sql: r.sql || null,
            sources: r.sources || null,
            metrics: r.metrics || null,
            attempts: r.attempts || 0,
            basedOn: r.basedOn || null,
            mailable
        });
    } catch (err) {
        errorResponse(res, threadId, err);
    }
});

router.get('/calls/:sid', async (req, res) => {
    try {
        const r = await caller.getCallStatus(req.params.sid);
        const c = caller.getCall(req.params.sid);
        // once finished, keep the result in the chat thread so it can be mailed and referred to ("this")
        if (r.final && c && !c.remembered && threads.has(c.threadId)) {
            c.remembered = true;
            remember(threads.get(c.threadId), `Call with ${c.label}`, { route: "call", content: r.content, title: `Call with ${c.label}` });
        }
        res.json({ ...r, mailable: !!(r.final && r.answered) });
    } catch (err) {
        res.status(500).json({ status: 'error', final: false, content: `Couldn't check the call: ${err.message}` });
    }
});

module.exports = router;
