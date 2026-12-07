import React, { useState, useRef, useEffect } from 'react';
import SendIcon from '@mui/icons-material/Send';
import AttachFileIcon from '@mui/icons-material/AttachFile';
import NotificationsNoneIcon from '@mui/icons-material/NotificationsNone';
import ActionsPanel from './ActionsPanel';
import VisualizationCard from './VisualizationCard';
import Markdown from './Markdown';
import { apiFetch } from '../api';

const ACCEPT = '.pdf,.docx,.doc,.txt,.md,.csv,.tsv,.json,.log,.html,.htm,.xml,.yaml,.yml,.rtf,.png,.jpg,.jpeg,.webp,.bmp,.tif,.tiff';
const METRIC_LABELS = { faithfulness: 'Faithfulness', answer_relevancy: 'Answer relevancy', context_precision: 'Context precision' };
const ROUTE_LABELS = { docs: '📄 From your documents', data: '📊 From your data', advice: '💡 Analysis & recommendations', call: '📞 Phone call' };
const CALL_POLL_MS = 4000;
const CALL_POLL_LIMIT = 150; // ~10 minutes

/** RAGAS scores, the analyses behind an advice answer, and cited document sources. */
function Evidence({ sources, metrics, attempts, basedOn }) {
  return (
    <div className="doc-evidence">
      {basedOn?.length > 0 && (
        <div className="based-on"><b>Based on {basedOn.length} analyses:</b> {basedOn.join(' · ')}</div>
      )}
      {metrics && (
        <div className="ragas-row" title="RAGAS quality check: the answer is regenerated until every score meets its threshold">
          <span className="ragas-label">RAGAS</span>
          {Object.entries(METRIC_LABELS).filter(([k]) => metrics[k] != null).map(([k, label]) => (
            <span key={k} className={`ragas-chip ${metrics[k] >= metrics.thresholds[k] ? 'ok' : 'low'}`} title={`threshold ${metrics.thresholds[k]}`}>
              {label} {metrics[k].toFixed(2)}
            </span>
          ))}
          <span className="ragas-attempts">{attempts} attempt{attempts > 1 ? 's' : ''}</span>
        </div>
      )}
      {sources?.length > 0 && (
        <div className="sources">
          {sources.map(s => (
            <div key={s.n} className="source" title={s.excerpt}>
              <b>[{s.n}]</b> {s.name}{s.page ? ` · p.${s.page}` : ''}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Main search: any question. The backend decides whether it is answered from the documents, from the data,
 * or — for "how can I improve / why / what should we do" — with an analysis and recommendations.
 * Mail and triggers live in the bell panel on each answer.
 */
export default function ChatInterface({ db, error, threadId, setThreadId, rag, setRag, source, setSource }) {
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [bellFor, setBellFor] = useState(null); // id of the answer whose mail/trigger panel is open
  const [uploading, setUploading] = useState([]); // file names being indexed
  const [uploadErrors, setUploadErrors] = useState([]); // [{ name, error }]
  const endRef = useRef(null);
  const fileRef = useRef(null);

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages, loading]);

  const docs = rag?.docs || [];
  const askDocs = source === 'docs' && docs.length > 0;

  const handleFiles = async (fileList) => {
    const files = [...fileList];
    if (!files.length) return;
    setUploadErrors([]);
    setUploading(files.map(f => f.name));
    const form = new FormData();
    files.forEach(f => form.append('files', f));
    try {
      const res = await apiFetch('/api/rag/upload', { method: 'POST', body: form });
      const data = await res.json();
      if (data.status) setRag(data.status);
      const failed = (data.results || []).filter(r => !r.ok).map(r => ({ name: r.name, error: r.error }));
      if (!data.results) failed.push({ name: files.map(f => f.name).join(', '), error: data.error || 'Upload failed.' });
      setUploadErrors(failed);
      if ((data.results || []).some(r => r.ok)) setSource('docs');
    } catch {
      setUploadErrors([{ name: files.map(f => f.name).join(', '), error: 'Could not reach the backend.' }]);
    } finally {
      setUploading([]);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  // A call started from a bell panel: show its progress in the chat, then the answer / summary
  const trackCall = (call) => {
    const msgId = `call-${call.id}`;
    const update = (patch) => setMessages(prev => prev.map(m => (m.id === msgId ? { ...m, ...patch } : m)));
    setMessages(prev => [...prev, { id: msgId, sender: 'ai', route: 'call', text: `📞 Calling **${call.name}**… Dialling…`, question: `Call with ${call.name}` }]);

    let polls = 0;
    const poll = async () => {
      polls += 1;
      try {
        const r = await apiFetch(`/api/analytics/calls/${call.id}`).then(res => res.json());
        if (r.final) return update({ text: r.content, hasData: !!r.mailable });
        update({ text: `📞 Call with **${call.name}**: ${r.content}` });
      } catch { /* keep polling */ }
      if (polls < CALL_POLL_LIMIT) setTimeout(poll, CALL_POLL_MS);
      else update({ text: `📞 Stopped waiting for the call with **${call.name}**.` });
    };
    setTimeout(poll, CALL_POLL_MS);
  };

  const removeDoc = async (id) => {
    const res = await apiFetch(`/api/rag/docs/${id}`, { method: 'DELETE' }).catch(() => null);
    const data = await res?.json().catch(() => null);
    if (data?.status) setRag(data.status);
  };

  const handleSend = async () => {
    const queryText = input.trim();
    if (!queryText || loading || !db) return;

    setMessages(prev => [...prev, { id: Date.now(), sender: 'user', text: queryText }]);
    setInput('');
    setLoading(true);

    try {
      const res = await apiFetch('/api/analytics/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: queryText, db, threadId, mode: 'search', source: askDocs ? 'docs' : 'data' })
      });
      const data = await res.json();
      if (data.threadId) setThreadId(data.threadId);

      setMessages(prev => [...prev, {
        id: Date.now() + 1,
        sender: 'ai',
        text: data.content || 'Sorry, I could not answer that.',
        question: queryText,
        hasData: !!data.mailable,
        route: data.route,
        basedOn: data.basedOn || null,
        visualization: data.visualization || null,
        sources: data.sources || null,
        metrics: data.metrics || null,
        attempts: data.attempts || 0,
        error: !res.ok
      }]);
      if (data.call) trackCall(data.call); // "call …" typed in the main bar
    } catch {
      setMessages(prev => [...prev, { id: Date.now() + 1, sender: 'ai', text: "The server didn't respond (it may be restarting). Please try again in a moment.", error: true }]);
    } finally {
      setLoading(false);
    }
  };

  const ragBusy = !rag?.ready;
  const attachTitle = rag?.state === 'error'
    ? `Document engine failed to start: ${rag.error}`
    : ragBusy ? 'Document engine is starting…' : 'Add files (PDF, Word, text, images)';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div className="chat-container">
        {error && <div className="message-bubble-ai" style={{ borderColor: '#fecaca', background: '#fef2f2' }}>{error}</div>}
        {!error && messages.length === 0 && (
          <div className="empty-state">{askDocs ? 'Ask a question about your documents.' : 'Ask a question about your data.'}</div>
        )}

        {messages.map(msg => (
          <div key={msg.id} style={{ display: 'flex', flexDirection: 'column' }}>
            {msg.sender === 'ai' ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, width: '100%' }}>
                <div className="answer-wrap">
                  <div className="message-bubble-ai" style={{ ...(msg.hasData ? { paddingRight: 52 } : {}), ...(msg.error ? { borderColor: '#fecaca', background: '#fef2f2' } : {}) }}>
                    {ROUTE_LABELS[msg.route] && <div className={`route-label ${msg.route}`}>{ROUTE_LABELS[msg.route]}</div>}
                    <Markdown>{msg.text}</Markdown>
                    {(msg.metrics || msg.sources?.length > 0 || msg.basedOn?.length > 0) && (
                      <Evidence sources={msg.sources} metrics={msg.metrics} attempts={msg.attempts} basedOn={msg.basedOn} />
                    )}
                  </div>
                  {msg.hasData && (
                    <>
                      <button className="bell-btn" title="Mail or schedule this" onClick={() => setBellFor(bellFor === msg.id ? null : msg.id)}>
                        <NotificationsNoneIcon style={{ fontSize: 18 }} />
                      </button>
                      {bellFor === msg.id && (
                        <ActionsPanel db={db} threadId={threadId} setThreadId={setThreadId} sourceQuestion={msg.question} onClose={() => setBellFor(null)} onCallStarted={trackCall} />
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

        {loading && (
          <div className="message-bubble-ai" style={{ color: '#6366f1', fontStyle: 'italic' }}>
            Thinking… (questions like "how can I improve…" run several analyses and can take up to a minute)
          </div>
        )}
        <div ref={endRef} />
      </div>

      <div className="chat-input-bar">
        <div className="chat-input-column">
          {(docs.length > 0 || uploading.length > 0 || uploadErrors.length > 0) && (
            <div className="file-section">
              {docs.map(d => (
                <span key={d.id} className="file-chip" title={`${d.chunks} chunks indexed${d.pages ? ` · ${d.pages} pages` : ''}`}>
                  📄 {d.name}
                  <button onClick={() => removeDoc(d.id)} title="Remove document">✕</button>
                </span>
              ))}
              {uploading.map(n => <span key={n} className="file-chip busy">⏳ {n} · indexing…</span>)}
              {uploadErrors.map(e => (
                <span key={e.name} className="file-chip failed" title={e.error}>
                  ⚠️ {e.name}: {e.error}
                  <button onClick={() => setUploadErrors(prev => prev.filter(x => x !== e))} title="Dismiss">✕</button>
                </span>
              ))}
            </div>
          )}
          <div className="chat-input-wrapper">
            <input ref={fileRef} type="file" multiple accept={ACCEPT} hidden onChange={(e) => handleFiles(e.target.files)} />
            <button
              className="attach-btn"
              onClick={() => fileRef.current?.click()}
              disabled={ragBusy || uploading.length > 0}
              title={attachTitle}
            >
              <AttachFileIcon style={{ fontSize: 20 }} />
            </button>
            <input
              type="text"
              className="chat-input"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleSend()}
              placeholder={askDocs ? 'Ask about your documents…' : 'Ask a question…'}
              disabled={loading}
            />
            <button className="send-btn" onClick={handleSend} disabled={loading}>
              <SendIcon style={{ fontSize: 18 }} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
