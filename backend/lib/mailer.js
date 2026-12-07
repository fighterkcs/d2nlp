/**
 * lib/mailer.js
 *
 * Sends analysis results by email with Nodemailer (Gmail by default).
 *   NODE_MAILER_USER  – the Gmail address that owns the app password (sender)
 *   node_mailer_cred  – Gmail app password (spaces are ignored)
 *   NODE_MAILER_HOST / NODE_MAILER_PORT – optional, for a non-Gmail SMTP server
 *
 * Each email contains the question, the formatted answer, a results table,
 * the SQL used, and the full result set as a CSV attachment.
 */

const nodemailer = require('nodemailer');

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
let transporter = null;

function mailConfig() {
    const user = (process.env.NODE_MAILER_USER || '').trim();
    const pass = (process.env.node_mailer_cred || process.env.NODE_MAILER_CRED || '').replace(/\s+/g, '');
    return { user, pass };
}

function getTransporter() {
    if (transporter) return transporter;
    // MAIL_DRY_RUN=1 builds the full message but does not send it (for testing)
    if (process.env.MAIL_DRY_RUN === '1') return (transporter = nodemailer.createTransport({ jsonTransport: true }));
    const { user, pass } = mailConfig();
    if (!user) throw new Error('NODE_MAILER_USER (the sender Gmail address) is not set in .env.');
    if (!pass) throw new Error('node_mailer_cred (the Gmail app password) is not set in .env.');
    transporter = process.env.NODE_MAILER_HOST
        ? nodemailer.createTransport({
            host: process.env.NODE_MAILER_HOST,
            port: Number(process.env.NODE_MAILER_PORT || 587),
            secure: Number(process.env.NODE_MAILER_PORT) === 465,
            auth: { user, pass }
        })
        : nodemailer.createTransport({ service: 'gmail', auth: { user, pass } });
    return transporter;
}

function extractEmails(text) {
    return [...new Set(String(text || '').match(EMAIL_RE) || [])].map(e => e.toLowerCase());
}

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function fmtCell(v) {
    if (v == null) return '';
    if (typeof v === 'number') return Number.isInteger(v) ? v.toLocaleString('en-US') : v.toLocaleString('en-US', { maximumFractionDigits: 2 });
    return String(v);
}

/** Minimal markdown → HTML for the answer text (bold, italics, bullets, tables, paragraphs). */
function markdownToHtml(md) {
    const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/(^|\W)\*(?!\s)(.+?)\*(?=\W|$)/g, '$1<i>$2</i>').replace(/`([^`]+)`/g, '<code>$1</code>');
    const lines = String(md || '').split(/\r?\n/);
    const html = [];
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] || '')) {
            const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
            const head = cells(line);
            i += 2;
            const body = [];
            while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) body.push(cells(lines[i++]));
            html.push(tableHtml(head, body.map(r => r.map(inline)), true));
            continue;
        }
        if (/^\s*[-*•]\s+/.test(line)) {
            const items = [];
            while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) items.push(`<li>${inline(lines[i++].replace(/^\s*[-*•]\s+/, ''))}</li>`);
            html.push(`<ul style="margin:8px 0 8px 18px;padding:0">${items.join('')}</ul>`);
            continue;
        }
        if (/^#{1,4}\s+/.test(line)) { html.push(`<h3 style="margin:14px 0 6px;color:#1e293b">${inline(line.replace(/^#+\s+/, ''))}</h3>`); i++; continue; }
        if (line.trim()) html.push(`<p style="margin:6px 0;line-height:1.5">${inline(line)}</p>`);
        i++;
    }
    return html.join('\n');
}

function tableHtml(head, rows, preEscaped = false) {
    const th = head.map(h => `<th style="text-align:left;padding:6px 10px;background:#eef2ff;border-bottom:1px solid #c7d2fe;font-size:12px">${esc(h)}</th>`).join('');
    const tr = rows.map((r, idx) => `<tr style="background:${idx % 2 ? '#f8fafc' : '#fff'}">${r.map(c => `<td style="padding:6px 10px;border-bottom:1px solid #f1f5f9;font-size:12px">${preEscaped ? c : esc(c)}</td>`).join('')}</tr>`).join('');
    return `<table style="border-collapse:collapse;width:100%;margin:8px 0">${th ? `<thead><tr>${th}</tr></thead>` : ''}<tbody>${tr}</tbody></table>`;
}

function toCsv(rows) {
    if (!rows?.length) return '';
    const cols = Object.keys(rows[0]);
    const cell = (v) => {
        const s = v == null ? '' : String(v);
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    return [cols.join(','), ...rows.map(r => cols.map(c => cell(r[c])).join(','))].join('\n');
}

/**
 * sendReport({ to, subject, question, content, rows, sql, note })
 */
async function sendReport({ to, subject, question, content, rows = [], sql, note }) {
    const recipients = Array.isArray(to) ? to : extractEmails(to);
    if (!recipients.length) throw new Error('No valid recipient email address.');

    const cols = rows.length ? Object.keys(rows[0]) : [];
    const shown = rows.slice(0, 50);
    const html = `
<div style="font-family:Segoe UI,Arial,sans-serif;color:#334155;max-width:760px">
  <div style="font-size:11px;font-weight:700;letter-spacing:1px;color:#6366f1;text-transform:uppercase">SQL Analytics Agent</div>
  <h2 style="margin:4px 0 12px;color:#0f172a">${esc(subject)}</h2>
  ${note ? `<p style="font-size:12px;color:#64748b">${esc(note)}</p>` : ''}
  ${question ? `<p style="background:#f8fafc;border-left:3px solid #6366f1;padding:8px 12px;margin:0 0 12px"><b>Question:</b> ${esc(question)}</p>` : ''}
  ${markdownToHtml(content)}
  ${shown.length ? `<h3 style="margin:18px 0 6px;color:#1e293b">Results${rows.length > shown.length ? ` (first ${shown.length} of ${rows.length}; full data attached)` : ''}</h3>
  ${tableHtml(cols, shown.map(r => cols.map(c => fmtCell(r[c]))))}` : ''}
  ${sql ? `<details><summary style="font-size:12px;color:#64748b">SQL used</summary><pre style="background:#0f172a;color:#e2e8f0;padding:10px;border-radius:6px;font-size:12px;white-space:pre-wrap">${esc(sql)}</pre></details>` : ''}
  <p style="font-size:11px;color:#94a3b8;margin-top:18px">Generated ${new Date().toLocaleString()}</p>
</div>`;

    const text = `${subject}\n\n${question ? `Question: ${question}\n\n` : ''}${content || ''}${sql ? `\n\nSQL:\n${sql}` : ''}`;

    const info = await getTransporter().sendMail({
        from: `"SQL Analytics Agent" <${mailConfig().user || 'dry-run@localhost'}>`,
        to: recipients.join(', '),
        subject,
        text,
        html,
        attachments: rows.length ? [{ filename: 'results.csv', content: toCsv(rows), contentType: 'text/csv' }] : []
    });
    console.log(`[Mailer] Sent "${subject}" to ${recipients.join(', ')} (${info.messageId})`);
    return { to: recipients, messageId: info.messageId };
}

async function verifyMailer() {
    try {
        await getTransporter().verify();
        return { ok: true };
    } catch (err) {
        transporter = null;
        return { ok: false, error: err.message };
    }
}

module.exports = { sendReport, extractEmails, verifyMailer, toCsv };
