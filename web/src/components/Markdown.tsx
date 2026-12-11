import { memo } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';

const remark = [remarkGfm];
const rehype: any[] = [[rehypeHighlight, { detect: false, ignoreMissing: true }]];

export const Markdown = memo(function Markdown({ text, streaming }: { text: string; streaming?: boolean }) {
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={remark}
        // highlighting on every streamed token is wasteful; do it once the message is final
        rehypePlugins={streaming ? undefined : rehype}
        components={{ a: ({ node: _n, ...p }) => <a {...p} target="_blank" rel="noreferrer" /> }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
