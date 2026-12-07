import React, { useCallback, useEffect, useState } from 'react';
import Header from './components/Header';
import ChatInterface from './components/ChatInterface';

export default function App() {
  const [db, setDb] = useState('');
  const [error, setError] = useState('');
  const [threadId, setThreadId] = useState(null);
  const [rag, setRag] = useState({ ready: false, state: 'starting', docs: [] }); // document engine status
  const [source, setSource] = useState('data');                                 // 'data' (database) | 'docs' (uploaded files)

  useEffect(() => {
    fetch('/api/db/list')
      .then(r => r.json())
      .then(d => (d.defaultDb ? setDb(d.defaultDb) : setError('No database found in backend/data.')))
      .catch(() => setError('Cannot reach the backend. Is it running on port 3001?'));
  }, []);

  const refreshRag = useCallback(() =>
    fetch('/api/rag/status').then(r => r.json()).then(s => { setRag(s); return s; }).catch(() => null), []);

  // poll until the embedder + FAISS index have finished loading
  useEffect(() => {
    let timer;
    const tick = async () => {
      const s = await refreshRag();
      if (!s || (!s.ready && s.state !== 'error')) timer = setTimeout(tick, 3000);
    };
    tick();
    return () => clearTimeout(timer);
  }, [refreshRag]);

  // no documents left → fall back to the database
  useEffect(() => { if (!rag.docs?.length && source === 'docs') setSource('data'); }, [rag.docs, source]);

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
