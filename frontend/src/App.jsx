import React, { useEffect, useState } from 'react';
import Header from './components/Header';
import ChatInterface from './components/ChatInterface';

export default function App() {
  const [db, setDb] = useState('');
  const [error, setError] = useState('');
  const [threadId, setThreadId] = useState(null);

  useEffect(() => {
    fetch('/api/db/list')
      .then(r => r.json())
      .then(d => (d.defaultDb ? setDb(d.defaultDb) : setError('No database found in backend/data.')))
      .catch(() => setError('Cannot reach the backend. Is it running on port 3001?'));
  }, []);

  return (
    <div className="app-container">
      <Header />
      <div style={{ flex: 1, overflow: 'hidden' }}>
        <ChatInterface db={db} error={error} threadId={threadId} setThreadId={setThreadId} />
      </div>
    </div>
  );
}
