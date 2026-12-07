import React, { useCallback, useEffect, useState } from 'react';
import Header from './components/Header';
import ChatInterface from './components/ChatInterface';
import { apiFetch, setAccessKey } from './api';

export default function App() {
  const [db, setDb] = useState('');
  const [error, setError] = useState('');
  const [threadId, setThreadId] = useState(null);
  const [rag, setRag] = useState({ ready: false, state: 'starting', docs: [] }); // document engine status
  const [source, setSource] = useState('data');                                 // 'data' (database) | 'docs' (uploaded files)
  const [needKey, setNeedKey] = useState(false);  // hosted backend asked for the access key
  const [session, setSession] = useState(0);      // bumps after the key is entered, to reload
  const [keyInput, setKeyInput] = useState('');

  useEffect(() => {
    const onAuth = () => setNeedKey(true);
    window.addEventListener('auth-required', onAuth);
    return () => window.removeEventListener('auth-required', onAuth);
  }, []);

  useEffect(() => {
    setError('');
    apiFetch('/api/db/list')
      .then(r => (r.status === 401 ? null : r.json()))
      .then(d => { if (d) (d.defaultDb ? setDb(d.defaultDb) : setError('No database found in backend/data.')); })
      .catch(() => setError('Cannot reach the backend. Is it running?'));
  }, [session]);

  const refreshRag = useCallback(() =>
    apiFetch('/api/rag/status').then(r => r.json()).then(s => { setRag(s); return s; }).catch(() => null), []);

  // poll until the embedder + FAISS index have finished loading
  useEffect(() => {
    let timer;
    const tick = async () => {
      const s = await refreshRag();
      if (!s || (!s.ready && s.state !== 'error')) timer = setTimeout(tick, 3000);
    };
    tick();
    return () => clearTimeout(timer);
  }, [refreshRag, session]);

  // no documents left → fall back to the database
  useEffect(() => { if (!rag.docs?.length && source === 'docs') setSource('data'); }, [rag.docs, source]);

  if (needKey) {
    const submit = (e) => {
      e.preventDefault();
      if (!keyInput.trim()) return;
      setAccessKey(keyInput);
      setKeyInput('');
      setNeedKey(false);
      setSession(n => n + 1);
    };
    return (
      <div className="app-container">
        <Header source={source} setSource={setSource} docCount={0} />
        <form className="key-gate" onSubmit={submit}>
          <div className="key-title">Enter the access key</div>
          <input type="password" autoFocus value={keyInput} onChange={(e) => setKeyInput(e.target.value)} placeholder="Access key" />
          <button type="submit">Continue</button>
        </form>
      </div>
    );
  }

  return (
    <div className="app-container">
      <Header source={source} setSource={setSource} docCount={rag.docs?.length || 0} />
      <div style={{ flex: 1, overflow: 'hidden' }}>
        <ChatInterface
          db={db} error={error} threadId={threadId} setThreadId={setThreadId}
          rag={rag} setRag={setRag} source={source} setSource={setSource}
        />
      </div>
    </div>
  );
}
