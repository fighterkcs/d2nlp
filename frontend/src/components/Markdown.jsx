import React from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

/** Renders assistant answers (bold, lists, tables) safely — raw HTML is not rendered. */
export default function Markdown({ children }) {
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{String(children || '')}</ReactMarkdown>
    </div>
  );
}
