import React, { useState, useRef, useEffect } from 'react';
import SendIcon from '@mui/icons-material/Send';
import NotificationsNoneIcon from '@mui/icons-material/NotificationsNone';
import ActionsPanel from './ActionsPanel';
import VisualizationCard from './VisualizationCard';
import Markdown from './Markdown';

/** Main search: plain data questions only. Mail and triggers live in the bell panel. */
export default function ChatInterface({ db, error, threadId, setThreadId }) {
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [bellFor, setBellFor] = useState(null); // id of the answer whose mail/trigger panel is open
  const endRef = useRef(null);

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages, loading]);

  const handleSend = async () => {
    const queryText = input.trim();
    if (!queryText || loading || !db) return;

    setMessages(prev => [...prev, { id: Date.now(), sender: 'user', text: queryText }]);
    setInput('');
    setLoading(true);

    try {
      const res = await fetch('/api/analytics/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: queryText, db, threadId, mode: 'search' })
      });
      const data = await res.json();
      if (data.threadId) setThreadId(data.threadId);

      setMessages(prev => [...prev, {
        id: Date.now() + 1,
        sender: 'ai',
        text: data.content || 'Sorry, I could not answer that.',
        question: queryText,
        hasData: !!data.sql,
        visualization: data.visualization || null,
        error: !res.ok
      }]);
    } catch {
      setMessages(prev => [...prev, { id: Date.now() + 1, sender: 'ai', text: 'Could not reach the backend. Make sure it is running.', error: true }]);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div className="chat-container">
        {error && <div className="message-bubble-ai" style={{ borderColor: '#fecaca', background: '#fef2f2' }}>{error}</div>}
        {!error && messages.length === 0 && (
          <div className="empty-state">Ask a question about your data.</div>
        )}

        {messages.map(msg => (
          <div key={msg.id} style={{ display: 'flex', flexDirection: 'column' }}>
            {msg.sender === 'ai' ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, width: '100%' }}>
                <div className="answer-wrap">
                  <div className="message-bubble-ai" style={{ ...(msg.hasData ? { paddingRight: 52 } : {}), ...(msg.error ? { borderColor: '#fecaca', background: '#fef2f2' } : {}) }}>
                    <Markdown>{msg.text}</Markdown>
                  </div>
                  {msg.hasData && (
                    <>
                      <button className="bell-btn" title="Mail or schedule this" onClick={() => setBellFor(bellFor === msg.id ? null : msg.id)}>
                        <NotificationsNoneIcon style={{ fontSize: 18 }} />
                      </button>
                      {bellFor === msg.id && (
                        <ActionsPanel db={db} threadId={threadId} setThreadId={setThreadId} sourceQuestion={msg.question} onClose={() => setBellFor(null)} />
                      )}
                    </>
                  )}
                </div>
                {msg.visualization && <VisualizationCard visualization={msg.visualization} />}
              </div>
            ) : (
              <div className="message-bubble-user">{msg.text}</div>
            )}
          </div>
        ))}

        {loading && <div className="message-bubble-ai" style={{ color: '#6366f1', fontStyle: 'italic' }}>Thinking…</div>}
        <div ref={endRef} />
      </div>

      <div className="chat-input-bar">
        <div className="chat-input-wrapper">
          <input
            type="text"
            className="chat-input"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && handleSend()}
            placeholder="Ask a question…"
            disabled={loading}
          />
          <button className="send-btn" onClick={handleSend} disabled={loading}>
            <SendIcon style={{ fontSize: 18 }} />
          </button>
        </div>
      </div>
    </div>
  );
}
