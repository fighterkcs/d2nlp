import React from 'react';

/** Logo, and — once documents are uploaded — the choice of where answers come from. */
export default function Header({ source, setSource, docCount }) {
  return (
    <header className="header">
      <div className="header-left">
        <div className="brand">
          <div className="brand-icon">⚡</div>
          <div className="brand-title">SQL Analytics Agent</div>
        </div>
        {docCount > 0 && (
          <div className="source-toggle" role="radiogroup" aria-label="Answer from">
            <button className={source === 'docs' ? 'active' : ''} onClick={() => setSource('docs')} role="radio" aria-checked={source === 'docs'}>
              📄 Answer from documents ({docCount})
            </button>
            <button className={source === 'data' ? 'active' : ''} onClick={() => setSource('data')} role="radio" aria-checked={source === 'data'}>
              📊 Answer from default data
            </button>
          </div>
        )}
      </div>
    </header>
  );
}
