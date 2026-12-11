import { useState } from 'react';
import clsx from 'clsx';
import { ShieldQuestion, MessageCircleQuestion, ClipboardList, Check, X } from 'lucide-react';
import type { EventBody, SessionMeta } from '../../../shared/types';
import { actions } from '../store';
import { Button } from './ui';
import { FileDiffView } from './Diff';
import { Markdown } from './Markdown';

type Req = Extract<EventBody, { kind: 'permission_request' }>;

const decisionText: Record<string, string> = {
  answered: '답변함', allow: '허용함', allow_session: '이 세션 동안 허용함', deny: '거부함', cancelled: '취소됨', expired: '만료됨', resolved: '처리됨',
};

export function PermissionCard({ req, resolved, session }: { req: Req; resolved?: string; session: SessionMeta }) {
  if (resolved) {
    if (req.type === 'question' && resolved === 'allow') resolved = 'answered';
    const ok = resolved === 'answered' || resolved === 'allow' || resolved === 'allow_session' || resolved === 'resolved';
    return (
      <div className="flex items-center gap-2 px-1 text-[12.5px] text-faint">
        {ok ? <Check size={13} className="text-ok" /> : <X size={13} />}
        <span className="truncate">{req.type === 'question' ? '질문' : req.type === 'plan' ? '계획' : req.name ?? '요청'}{req.detail ? ` · ${req.detail.split('\n')[0]}` : ''}</span>
        <span className="shrink-0">— {decisionText[resolved] ?? resolved}</span>
      </div>
    );
  }
  if (req.type === 'question') return <QuestionCard req={req} session={session} />;
  if (req.type === 'plan') return <PlanApproval req={req} session={session} />;
  return <ToolApproval req={req} session={session} />;
}

function Shell({ icon, title, children }: { icon: React.ReactNode; title: string; children: React.ReactNode }) {
  return (
    <div className="rise overflow-hidden rounded-card border border-warn/50 bg-surface shadow-soft">
      <div className="flex items-center gap-2 border-b border-line bg-warn-soft px-4 py-2.5 text-[14px] font-semibold">
        {icon}<span>{title}</span>
      </div>
      <div className="space-y-3 p-4">{children}</div>
    </div>
  );
}

function ToolApproval({ req, session }: { req: Req; session: SessionMeta }) {
  const [feedback, setFeedback] = useState('');
  const [showFb, setShowFb] = useState(false);
  const cmd = (req.input as any)?.command;
  return (
    <Shell icon={<ShieldQuestion size={16} className="text-warn" />} title={req.title}>
      {cmd ? (
        <pre className="whitespace-pre-wrap break-words rounded-ctl bg-[var(--code-bg)] px-3 py-2 font-mono text-[12.5px] text-[var(--code-fg)]">
          <span className="select-none opacity-50">$ </span>{cmd}
        </pre>
      ) : req.detail && !(req.diffs?.length && req.diffs.some((d) => d.path === req.detail)) ? (
        <pre className="whitespace-pre-wrap break-words rounded-ctl bg-surface-2 px-3 py-2 font-mono text-[12.5px]">{req.detail}</pre>
      ) : null}
      {cmd && req.detail && req.detail !== cmd && !req.detail.startsWith(cmd) && <div className="text-[13px] text-muted">{req.detail}</div>}
      {cmd && req.detail?.includes('\n') && <div className="text-[13px] text-muted whitespace-pre-wrap">{req.detail.split('\n').slice(1).join('\n')}</div>}
      {req.diffs?.length ? <div className="space-y-2">{req.diffs.map((d, i) => <FileDiffView key={i} d={d} />)}</div> : null}
      {showFb && (
        <textarea autoFocus value={feedback} onChange={(e) => setFeedback(e.target.value)} rows={2}
          placeholder="대신 이렇게 해 달라고 알려주세요 (선택)"
          className="w-full resize-none rounded-ctl border border-line bg-bg px-3 py-2 text-[14px] outline-none focus:border-line-strong" />
      )}
      <div className="flex flex-wrap gap-2">
        <Button variant="ink" onClick={() => actions.permission(session.id, req.reqId, 'allow')}>허용</Button>
        {req.canAllowSession && (
          <Button onClick={() => actions.permission(session.id, req.reqId, 'allow_session')}>이 세션 동안 허용</Button>
        )}
        {showFb ? (
          <Button onClick={() => actions.permission(session.id, req.reqId, 'deny', { message: feedback || undefined })}>거부하고 보내기</Button>
        ) : (
          <>
            <Button variant="ghost" onClick={() => actions.permission(session.id, req.reqId, 'deny')}>거부</Button>
            <Button variant="ghost" onClick={() => setShowFb(true)}>거부하고 지시하기</Button>
          </>
        )}
      </div>
    </Shell>
  );
}

function PlanApproval({ req, session }: { req: Req; session: SessionMeta }) {
  const [feedback, setFeedback] = useState('');
  const [showFb, setShowFb] = useState(false);
  return (
    <Shell icon={<ClipboardList size={16} className="text-warn" />} title={req.title}>
      {req.plan && <div className="max-h-[50vh] overflow-y-auto rounded-ctl border border-line bg-bg px-4 py-3 text-[14px]"><Markdown text={req.plan} /></div>}
      {showFb && (
        <textarea autoFocus value={feedback} onChange={(e) => setFeedback(e.target.value)} rows={3}
          placeholder="계획에서 바꿀 점을 알려주세요"
          className="w-full resize-none rounded-ctl border border-line bg-bg px-3 py-2 text-[14px] outline-none focus:border-line-strong" />
      )}
      <div className="flex flex-wrap gap-2">
        <Button variant="ink" onClick={() => actions.permission(session.id, req.reqId, 'allow', { nextMode: 'acceptEdits' })}>승인 · 편집 자동 허용</Button>
        <Button onClick={() => actions.permission(session.id, req.reqId, 'allow', { nextMode: 'default' })}>승인 · 매번 확인</Button>
        {showFb
          ? <Button variant="ghost" onClick={() => actions.permission(session.id, req.reqId, 'deny', { message: feedback || undefined })}>수정 요청 보내기</Button>
          : <Button variant="ghost" onClick={() => setShowFb(true)}>계속 계획하기</Button>}
      </div>
    </Shell>
  );
}

function QuestionCard({ req, session }: { req: Req; session: SessionMeta }) {
  const qs = req.questions ?? [];
  const [sel, setSel] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});
  const toggle = (qid: string, label: string, multi?: boolean) => setSel((s) => {
    const cur = s[qid] ?? [];
    if (multi) return { ...s, [qid]: cur.includes(label) ? cur.filter((l) => l !== label) : [...cur, label] };
    return { ...s, [qid]: [label] };
  });
  const answers = () => {
    const out: Record<string, string[]> = {};
    for (const q of qs) {
      const v = [...(sel[q.id] ?? [])];
      if (other[q.id]?.trim()) v.push(other[q.id].trim());
      out[q.id] = v;
    }
    return out;
  };
  const complete = qs.every((q) => (sel[q.id]?.length ?? 0) > 0 || other[q.id]?.trim());
  return (
    <Shell icon={<MessageCircleQuestion size={16} className="text-warn" />} title={req.title}>
      {qs.map((q) => (
        <div key={q.id} className="space-y-2">
          {q.header && <div className="text-[11.5px] font-semibold uppercase tracking-wide text-faint">{q.header}</div>}
          <div className="text-[14.5px] font-medium">{q.question}</div>
          <div className="grid gap-1.5">
            {q.options.map((o) => {
              const on = sel[q.id]?.includes(o.label);
              return (
                <button key={o.label} onClick={() => toggle(q.id, o.label, q.multiSelect)}
                  className={clsx('rounded-ctl border px-3 py-2 text-left transition-colors',
                    on ? 'border-ink bg-tint' : 'border-line hover:border-line-strong')}>
                  <div className="text-[14px] font-medium">{o.label}</div>
                  {o.description && <div className="text-[12.5px] text-muted">{o.description}</div>}
                </button>
              );
            })}
            {(q.allowOther || !q.options.length) && (
              <input value={other[q.id] ?? ''} onChange={(e) => setOther((s) => ({ ...s, [q.id]: e.target.value }))}
                placeholder={q.options.length ? '기타 (직접 입력)' : '답변 입력'}
                className="rounded-ctl border border-line bg-bg px-3 py-2 text-[14px] outline-none focus:border-line-strong" />
            )}
          </div>
        </div>
      ))}
      <div className="flex gap-2">
        <Button variant="ink" disabled={!complete} onClick={() => actions.permission(session.id, req.reqId, 'allow', { answers: answers() })}>답변 보내기</Button>
        <Button variant="ghost" onClick={() => actions.permission(session.id, req.reqId, 'deny')}>건너뛰기</Button>
      </div>
    </Shell>
  );
}
