import React, { useEffect, useRef, useState } from 'react';
import SendIcon from '@mui/icons-material/Send';
import Markdown from './Markdown';

const HINTS = [
  'mail this to name@example.com',
  'every Monday at 9am mail revenue by campaign to name@example.com',
  'alert me at name@example.com when completed revenue today is below 500'
];

/** Bell panel: mailing and triggers. General questions go in the main search bar. */
export default function ActionsPanel({ db, threadId, setThreadId, sourceQuestion, onClose }) {
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [triggers, setTriggers] = useState([]);
  const endRef = useRef(null);
  const panelRef = useRef(null);

  const loadTriggers = () => fetch('/api/triggers').then(r => r.json()).then(d => setTriggers(d.triggers || [])).catch(() => {});
  useEffect(() => { loadTriggers(); }, []);
  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages, loading]);

  // Close when clicking outside the panel
  useEffect(() => {
    const onDown = (e) => {
      if (panelRef.current && !panelRef.current.contains(e.target) && !e.target.closest('.bell-btn')) onClose();
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [onClose]);

  const send = async () => {
    const text = input.trim();
    if (!text || loading) return;
    setMessages(m => [...m, { from: 'user', text }]);
    setInput('');
    setLoading(true);
    try {
      const res = await fetch('/api/analytics/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: text, db, threadId, mode: 'action', sourceQuestion })
      });
      const data = await res.json();
      if (data.threadId) setThreadId(data.threadId);
      setMessages(m => [...m, { from: 'ai', text: data.content || 'Done.' }]);
    } catch {
      setMessages(m => [...m, { from: 'ai', text: 'Could not reach the backend.' }]);
    } finally {
      setLoading(false);
      loadTriggers();
    }
  };

  const remove = async (id) => {
    await fetch(`/api/triggers/${id}`, { method: 'DELETE' });
    loadTriggers();
  };

  return (
    <div className="actions-panel" ref={panelRef}>
      <div className="actions-title">Mail & triggers</div>
      {sourceQuestion && <div className="actions-context">"this" = <i>{sourceQuestion}</i></div>}

      {triggers.length > 0 && (
        <div className="actions-triggers">
          {triggers.map(t => (
            <div key={t.id} className="actions-trigger">
              <span>{t.kind === 'alert' ? '🔔' : '⏰'} {t.title} · {t.scheduleText}</span>
              <button onClick={() => remove(t.id)} title="Delete trigger">✕</button>
            </div>
          ))}
        </div>
      )}

      <div className="actions-log">
        {messages.length === 0 && (
          <div className="actions-hints">
            {HINTS.map(h => <button key={h} onClick={() => setInput(h)}>{h}</button>)}
          </div>
        )}
        {messages.map((m, i) => (
          <div key={i} className={m.from === 'user' ? 'actions-msg-user' : 'actions-msg-ai'}>
            {m.from === 'user' ? m.text : <Markdown>{m.text}</Markdown>}
          </div>
        ))}
        {loading && <div className="actions-msg-ai" style={{ color: '#6366f1' }}>Working…</div>}
        <div ref={endRef} />
      </div>

      <div className="actions-input">
        <input
          autoFocus
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && send()}
          placeholder="Mail, schedule or alert…"
          disabled={loading}
        />
        <button onClick={send} disabled={loading}><SendIcon style={{ fontSize: 16 }} /></button>
      </div>
    </div>
  );
}
