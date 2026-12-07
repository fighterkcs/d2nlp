/**
 * lib/caller.js — "call Charan and ask him if the doc is updated" from the 🔔 panel.
 *
 *  1. understand   Qwen extracts who to call and the questions (resolving "him", "the POC", "this question"
 *                  from the conversation) and rephrases each question to be spoken to the person.
 *  2. find number  explicit number in the message → saved contacts (data/contacts.json) → recent answers in
 *                  this chat → uploaded documents (FAISS) → database columns like phone / mobile / contact.
 *                  A number is only used if it literally appears in one of those sources (never invented).
 *  3. call         Twilio REST: outbound call whose TwiML webhook is the Vercel voice agent (voice-agent/),
 *                  which greets the person and asks each question with <Gather input="speech">.
 *  4. read back    the voice agent writes every answer to a Twilio Sync document; when the call ends this
 *                  module shows the answer (one question) or a summary of the conversation (several).
 *
 * .env: account_sid, auth_token, twilio_phone_number (or TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_PHONE_NUMBER),
 *       CALL_WEBHOOK_URL (the Vercel production URL), DEFAULT_COUNTRY_CODE (default +91)
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { invokeLLM } = require('./llmClient');
const { getDb } = require('./sqliteManager');
const { search, getStatus } = require('./rag/vectorStore');

const SID = () => process.env.TWILIO_ACCOUNT_SID || process.env.account_sid;
const TOKEN = () => process.env.TWILIO_AUTH_TOKEN || process.env.auth_token;
const FROM = () => process.env.TWILIO_PHONE_NUMBER || process.env.twilio_phone_number;
const WEBHOOK = () => (process.env.CALL_WEBHOOK_URL || '').replace(/\/+$/, '');
const COUNTRY = () => process.env.DEFAULT_COUNTRY_CODE || '+91';

const CONTACTS_FILE = path.join(__dirname, '..', 'data', 'contacts.json');
const SYNC_SERVICE_NAME = 'sql-analytics-calls';
const FINAL = new Set(['completed', 'busy', 'no-answer', 'failed', 'canceled']);

// call sid → { name, label, phone, questions, service, doc, threadId, startedAt, result }
// persisted so a backend restart doesn't lose calls that are still ringing / being summarised
const CALLS_FILE = path.join(__dirname, '..', 'data', 'calls.json');
const calls = new Map((() => { try { return Object.entries(JSON.parse(fs.readFileSync(CALLS_FILE, 'utf8'))); } catch { return []; } })());
function persistCalls() {
    const recent = [...calls.entries()].sort((a, b) => b[1].startedAt - a[1].startedAt).slice(0, 100);
    try { fs.writeFileSync(CALLS_FILE, JSON.stringify(Object.fromEntries(recent))); } catch (err) { console.warn('[Caller] Could not save call log:', err.message); }
}

// ── Twilio REST ──────────────────────────────────────────────────────────
async function twilio(method, url, form) {
    const res = await fetch(url, {
        method,
        headers: {
            Authorization: 'Basic ' + Buffer.from(`${SID()}:${TOKEN()}`).toString('base64'),
            ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {})
        },
        body: form ? new URLSearchParams(form) : undefined
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
        const err = new Error(`Twilio ${res.status}: ${body.message || 'request failed'}`);
        err.code = body.code;
        throw err;
    }
    return body;
}
const api = p => `https://api.twilio.com/2010-04-01/Accounts/${SID()}${p}`;

let syncServicePromise = null;
function syncService() {
    if (!syncServicePromise) {
        syncServicePromise = (async () => {
            const list = await twilio('GET', 'https://sync.twilio.com/v1/Services?PageSize=50');
            const found = (list.services || []).find(s => s.friendly_name === SYNC_SERVICE_NAME);
            return found ? found.sid : (await twilio('POST', 'https://sync.twilio.com/v1/Services', { FriendlyName: SYNC_SERVICE_NAME })).sid;
        })().catch(err => { syncServicePromise = null; throw err; });
    }
    return syncServicePromise;
}

// ── phone numbers & contacts ─────────────────────────────────────────────
const PHONE_RE = /(\+?\d[\d\s\-().]{7,16}\d)/g;
const digits = s => String(s || '').replace(/\D/g, '');

/** "+91 93430 12345", "9343012345", "09343012345", "919343012345" → "+919343012345" (E.164) or null. */
function normalizePhone(raw) {
    const s = String(raw || '').trim();
    let d = digits(s);
    if (!d) return null;
    if (s.startsWith('+')) return d.length >= 8 && d.length <= 15 ? `+${d}` : null;
    if (s.startsWith('00')) return `+${d.slice(2)}`;
    const cc = digits(COUNTRY());
    if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
    if (d.length === 10) return `+${cc}${d}`;
    if (d.length === 10 + cc.length && d.startsWith(cc)) return `+${d}`;
    return d.length >= 8 && d.length <= 15 ? `+${d}` : null;
}

const mask = p => (p ? `${p.slice(0, 5)}•••••${p.slice(-2)}` : '');

function loadContacts() {
    try { return JSON.parse(fs.readFileSync(CONTACTS_FILE, 'utf8')); } catch { return {}; }
}
function saveContact(name, phone) {
    const all = loadContacts();
    all[name.trim().toLowerCase()] = { name: name.trim(), phone };
    fs.writeFileSync(CONTACTS_FILE, JSON.stringify(all, null, 2));
}

/** Finds a phone number written next to `name` in some text. */
function phoneNear(text, name) {
    const t = String(text || '');
    const lower = t.toLowerCase();
    const at = lower.indexOf(name.toLowerCase());
    if (at < 0) return null;
    const window = t.slice(Math.max(0, at - 120), at + name.length + 160);
    const found = [...window.matchAll(PHONE_RE)].map(m => m[1]).filter(p => digits(p).length >= 10 && digits(p).length <= 13);
    if (!found.length) return null;
    // closest to the name
    found.sort((a, b) => Math.abs(window.indexOf(a) - (at - Math.max(0, at - 120))) - Math.abs(window.indexOf(b) - (at - Math.max(0, at - 120))));
    return found[0];
}

/** Looks for a phone number for `name` in the database (columns named like phone / mobile / contact). */
function phoneFromDatabase(name, dbPath) {
    try {
        const db = getDb(dbPath);
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%'").all();
        for (const { name: t } of tables) {
            const cols = db.prepare(`PRAGMA table_info("${t.replace(/"/g, '""')}")`).all().map(c => c.name);
            const phoneCols = cols.filter(c => /phone|mobile|cell|contact_no|contact_number|tel/i.test(c));
            if (!phoneCols.length) continue;
            const textCols = cols.filter(c => !phoneCols.includes(c));
            const where = textCols.map(c => `CAST("${c}" AS TEXT) LIKE ?`).join(' OR ');
            if (!where) continue;
            const row = db.prepare(`SELECT * FROM "${t}" WHERE ${where} LIMIT 1`).get(...textCols.map(() => `%${name}%`));
            if (row) {
                const p = phoneCols.map(c => row[c]).find(v => v && digits(v).length >= 10);
                if (p) return { phone: String(p), source: `database table ${t}` };
            }
        }
    } catch (err) {
        console.warn('[Caller] Database lookup failed:', err.message);
    }
    return null;
}

/** name → { phone, source } using contacts, this chat, documents and the database. */
async function findPhone(name, { turns = [], dbPath }) {
    if (!name) return null;
    const saved = loadContacts()[name.toLowerCase()];
    if (saved) return { phone: saved.phone, source: 'saved contacts' };

    for (const t of [...turns].reverse()) {
        const p = phoneNear(`${t.question}\n${t.answer}`, name);
        if (p) return { phone: p, source: 'this conversation' };
    }

    if ((getStatus().docs || []).length) {
        const hits = await search(`${name} phone number mobile contact`, 8).catch(() => []);
        for (const h of hits) {
            const p = phoneNear(h.text, name);
            if (p) return { phone: p, source: `document "${h.docName}"` };
        }
    }
    return phoneFromDatabase(name, dbPath);
}

// ── understanding the request ────────────────────────────────────────────
const CALL_RE = /\b(call|phone|ring|dial|redial)\b/i;
const SAVE_RE = /\b(save|remember|store|add)\b.*\b(number|contact|phone)\b|\b(number|phone|mobile)\s+(of\s+\w+\s+)?is\b|'s\s+(phone\s+|mobile\s+)?number\s+is\b/i;

const isCallRequest = text => CALL_RE.test(text) && !/\bcall[- ]to[- ]action\b/i.test(text) && !SAVE_RE.test(text);
const isSaveContact = text => SAVE_RE.test(text) && /\d{6,}/.test(digits(text));

const PARSE_PROMPT = `You prepare a phone call that an assistant will make for the user.
Return ONLY JSON: {"name":"person to call, '' if only a number is given","phone":"phone number exactly as written in the MESSAGE or CONVERSATION, else ''","questions":["..."]}

- Resolve "him/her/them/the POC/that person" and "this question" from the CONVERSATION.
- questions: every question the user wants asked, each rewritten to be SPOKEN directly to that person
  (second person, polite, short, self-contained — e.g. "call Charan and ask if he updated the doc for the last weeks"
  → "Have you updated the document for the previous weeks?"). Split multiple questions into separate items.
- Never invent a phone number.`;

const AGAIN_RE = /\b(again|redial|re-?call|retry|once more|same (person|number|question)|call (him|her|them) back|call back)\b/i;

async function parseCallRequest(message, turns, lastCall = null) {
    const convo = turns.slice(-4).map(t => `User: ${t.question}\nAssistant: ${String(t.answer || '').slice(0, 600)}`).join('\n\n');
    const prev = lastCall ? `PREVIOUS CALL: to ${lastCall.name || 'a number'}${lastCall.phone ? ` (${lastCall.phone})` : ''}, questions asked: ${JSON.stringify(lastCall.questions)}\n` +
        '(If the message says "again", "call back", "him/her" etc. it means this same person; with no new question, reuse those questions.)\n\n' : '';
    const r = await invokeLLM(PARSE_PROMPT, `${prev}${convo ? `CONVERSATION:\n${convo}\n\n` : ''}MESSAGE: ${message}`,
        { json: true, maxTokens: 500, temperature: 0, reasoningEffort: 'low' });
    const questions = (Array.isArray(r.questions) ? r.questions : []).map(q => String(q).trim()).filter(Boolean).slice(0, 6);
    let name = String(r.name || '').trim();
    // "call 93xxxxxxxx and ask…": don't borrow a name from the conversation for a number the user typed
    const typedNumber = [...message.matchAll(PHONE_RE)].some(m => digits(m[1]).length >= 10);
    const mentioned = name && name.toLowerCase().split(/\s+/).some(part => part.length > 1 && message.toLowerCase().includes(part));
    if (typedNumber && !mentioned) name = '';
    let phone = String(r.phone || '').trim();
    let qs = questions;

    // "call again" / "call him back" / "redial": same person, and the same questions unless new ones were given
    if (lastCall && !typedNumber) {
        const again = AGAIN_RE.test(message);
        const sameName = name && lastCall.name && name.toLowerCase() === lastCall.name.toLowerCase();
        const pronoun = /\b(him|her|them)\b/i.test(message);
        if (again || sameName || (pronoun && !name) || (pronoun && sameName)) {
            if (again || sameName || !name) { name = lastCall.name || name; phone = lastCall.phone; }
            if (!qs.length || (again && !/\bask\b/i.test(message))) qs = lastCall.questions;
        }
    }
    return { name, phone, questions: qs };
}

// ── placing the call ─────────────────────────────────────────────────────
function missingConfig() {
    const missing = [];
    if (!SID()) missing.push('account_sid');
    if (!TOKEN()) missing.push('auth_token');
    if (!FROM()) missing.push('twilio_phone_number');
    if (!WEBHOOK()) missing.push('CALL_WEBHOOK_URL (your Vercel URL)');
    return missing;
}

function friendlyTwilioError(err, phone) {
    if (err.code === 21219 || /unverified/i.test(err.message)) {
        return `Twilio trial accounts can only call **verified** numbers, and ${mask(phone)} isn't verified. Verify it at console.twilio.com → Phone Numbers → Verified Caller IDs, or upgrade the account.`;
    }
    if (err.code === 21215 || /geo/i.test(err.message)) {
        return `Calling this country isn't enabled. Turn it on at console.twilio.com → Voice → Settings → Geo permissions.`;
    }
    return `Twilio refused the call: ${err.message}`;
}

/**
 * handleCallRequest({ message, thread, dbPath, threadId }) → { content, call? }
 */
async function handleCallRequest({ message, thread, dbPath, threadId }) {
    const missing = missingConfig();
    if (missing.length) return { content: `📞 Calling isn't set up yet. Missing in .env: **${missing.join(', ')}**.` };

    const req = await parseCallRequest(message, thread.turns, thread.lastCall);
    if (!req.questions.length && AGAIN_RE.test(message) && !thread.lastCall) {
        return { content: "There's no earlier call in this chat to repeat. Say who to call and what to ask, e.g. *\"call Srikar on 93xxxxxxxx and ask if the report is ready\"*." };
    }
    if (!req.questions.length) {
        return { content: `What should I ask${req.name ? ` ${req.name}` : ''}? For example: *"call ${req.name || 'Charan'} and ask if the report for last week is updated"*.` };
    }

    // a number counts only if it literally appears in the message or in this chat
    const haystack = digits(`${message}\n${thread.lastCall?.phone || ''}\n${thread.turns.map(t => `${t.question} ${t.answer}`).join('\n')}`);
    let phone = req.phone && digits(req.phone).length >= 8 && haystack.includes(digits(req.phone)) ? req.phone : null;
    let source = !phone ? null
        : digits(message).includes(digits(req.phone)) ? 'your message'
        : thread.lastCall && thread.lastCall.phone === normalizePhone(req.phone) ? 'the previous call' : 'this conversation';
    if (!phone) {
        const raw = [...message.matchAll(PHONE_RE)].map(m => m[1]).find(p => digits(p).length >= 10);
        if (raw) { phone = raw; source = 'your message'; }
    }
    if (!phone && req.name) {
        const found = await findPhone(req.name, { turns: thread.turns, dbPath });
        if (found) ({ phone, source } = found);
    }
    const to = normalizePhone(phone);
    if (!to) {
        return {
            content: req.name
                ? `I couldn't find a phone number for **${req.name}** in your contacts, this chat, the documents or the database.\n\nTell me once and I'll remember it: *"save ${req.name}'s number as 93xxxxxxxx"*, or say *"call ${req.name} on 93xxxxxxxx and ask …"*.`
                : 'Who should I call? Give a name I can look up or a phone number.'
        };
    }
    if (to === normalizePhone(FROM())) return { content: "📞 That's the app's own Twilio number, so I can't call it." };

    // don't ring the same person twice at once
    for (const [sid, c] of calls) {
        if (c.phone === to && !c.result && Date.now() - c.startedAt < 15 * 60 * 1000) {
            const st = await getCallStatus(sid).catch(() => ({ final: true }));
            if (!st.final) return { content: `📞 I'm already on a call with **${c.label}** (${st.content}). Wait for it to finish, then ask again.` };
        }
    }
    if (req.name && source === 'your message') saveContact(req.name, to);

    const service = await syncService();
    const doc = `call_${crypto.randomBytes(6).toString('hex')}`;
    await twilio('POST', `https://sync.twilio.com/v1/Services/${service}/Documents`, {
        UniqueName: doc,
        Data: JSON.stringify({ name: req.name, questions: req.questions, answers: [], status: 'queued' }),
        Ttl: String(7 * 24 * 3600)
    });

    const state = Buffer.from(JSON.stringify({ n: req.name, q: req.questions, i: 0, a: [], svc: service, doc })).toString('base64url');
    let call;
    try {
        call = await twilio('POST', api('/Calls.json'), {
            To: to,
            From: FROM(),
            Url: `${WEBHOOK()}/api/index?step=start&s=${state}`,
            Method: 'POST',
            Timeout: '30'
        });
    } catch (err) {
        return { content: `📞 ${friendlyTwilioError(err, to)}` };
    }

    calls.set(call.sid, { name: req.name, label: req.name || mask(to), phone: to, questions: req.questions, service, doc, threadId, startedAt: Date.now(), result: null });
    persistCalls();
    thread.lastCall = { name: req.name, phone: to, questions: req.questions };
    console.log(`[Caller] Calling ${req.name || to} (${mask(to)}, from ${source}) → ${call.sid}: ${req.questions.join(' | ')}`);
    const who = req.name ? `**${req.name}**` : `**${mask(to)}**`;
    return {
        content: `📞 Calling ${who}${req.name ? ` (${mask(to)}, number from ${source})` : ''} to ask:\n${req.questions.map(q => `- ${q}`).join('\n')}\n\nThe ${req.questions.length > 1 ? 'summary' : 'answer'} will appear in the chat when the call ends.`,
        call: { id: call.sid, name: req.name || mask(to), questions: req.questions }
    };
}

async function handleSaveContact(message) {
    const r = await invokeLLM('Extract the contact to save. Return ONLY JSON {"name":"...","phone":"number exactly as written"}.', message,
        { json: true, maxTokens: 100, temperature: 0, reasoningEffort: 'low' });
    const phone = digits(message).includes(digits(r.phone)) ? normalizePhone(r.phone) : null;
    if (!r.name || !phone) return { content: 'Say it like: *"save Charan\'s number as 93xxxxxxxx"*.' };
    saveContact(r.name, phone);
    return { content: `📇 Saved **${r.name}** (${mask(phone)}). You can now say *"call ${r.name} and ask …"*.` };
}

// ── reading the result back ──────────────────────────────────────────────
const STATUS_TEXT = { queued: 'Dialling…', initiated: 'Dialling…', ringing: 'Ringing…', 'in-progress': 'On the call…' };

async function summarise(c, data) {
    const qa = c.questions.map((q, i) => ({ q, a: data.answers?.[i] })).filter(x => x.a && x.a !== '(no answer)');
    const who = c.name || 'They';
    if (!qa.length) return `📞 The call with **${c.name || mask(c.phone)}** connected, but no answer was captured.`;

    const transcript = qa.map(x => `- **Q:** ${x.q}\n  **${who}:** "${x.a}"`).join('\n');
    if (c.questions.length === 1) {
        return `📞 **Call with ${c.name || mask(c.phone)}**\n\n**Q:** ${qa[0].q}\n\n**${who}'s answer:** "${qa[0].a}"`;
    }
    let summary = '';
    try {
        summary = await invokeLLM(
            'Summarise this phone conversation for a manager in 2–4 short bullet points: what was confirmed, dates/commitments, open issues. Use only what was said. Markdown, no preamble.',
            qa.map(x => `Q: ${x.q}\nA (${who}): ${x.a}`).join('\n\n'),
            { maxTokens: 400, temperature: 0.2, reasoningEffort: 'low' }
        );
    } catch { /* show the transcript alone */ }
    const unanswered = c.questions.length - qa.length;
    return `📞 **Call with ${c.name || mask(c.phone)}: summary**\n\n${summary || ''}\n\n**Conversation**\n${transcript}` +
        (unanswered ? `\n\n_${unanswered} question(s) were not answered (the call ended early)._` : '');
}

/** getCallStatus(sid) → { status, final, content } */
async function getCallStatus(sid) {
    const c = calls.get(sid);
    if (!c) return { status: 'unknown', final: true, content: 'This call is not known to the server (was the backend restarted?).' };
    if (c.result) return c.result;

    const call = await twilio('GET', api(`/Calls/${sid}.json`));
    if (!FINAL.has(call.status)) return { status: call.status, final: false, content: STATUS_TEXT[call.status] || call.status };

    let data = {};
    try { data = (await twilio('GET', `https://sync.twilio.com/v1/Services/${c.service}/Documents/${c.doc}`)).data || {}; } catch { /* no answers saved */ }

    let content;
    if (call.status === 'completed') content = await summarise(c, data);
    else if (call.status === 'busy') content = `📞 **${c.name || mask(c.phone)}** was busy. Try again later.`;
    else if (call.status === 'no-answer') content = `📞 **${c.name || mask(c.phone)}** didn't pick up.`;
    else content = `📞 The call to **${c.name || mask(c.phone)}** ${call.status === 'canceled' ? 'was cancelled' : 'failed'}.`;
    if (call.status === 'completed' && call.duration) content += `\n\n_Call duration: ${call.duration}s_`;

    c.result = { status: call.status, final: true, content, answered: (data.answers || []).some(a => a && a !== '(no answer)'), name: c.name, questions: c.questions };
    persistCalls();
    console.log(`[Caller] ${sid} → ${call.status}, ${(data.answers || []).length} answer(s)`);
    return c.result;
}

const getCall = sid => calls.get(sid);

module.exports = {
    isCallRequest, isSaveContact, handleCallRequest, handleSaveContact, getCallStatus, getCall,
    normalizePhone, phoneNear, parseCallRequest, findPhone, summarise // exported for tests
};
