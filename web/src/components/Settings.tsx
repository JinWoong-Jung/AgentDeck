import { useEffect, useState } from 'react';
import { Bell, BellOff, LogOut, Monitor, Sun, Moon, Send } from 'lucide-react';
import clsx from 'clsx';
import { api, disablePush, enablePush, pushState, toast, useStore } from '../store';
import { AgentMark, Button, Modal, agentLabel } from './ui';

export function applyTheme(t: string) {
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
}

export function SettingsModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const agents = useStore((s) => s.agents);
  const [push, setPush] = useState<'unsupported' | 'denied' | 'on' | 'off' | null>(null);
  const [theme, setTheme] = useState(() => localStorage.getItem('theme') ?? 'system');
  const [busy, setBusy] = useState(false);
  const standalone = matchMedia('(display-mode: standalone)').matches || (navigator as any).standalone;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const desktop = !!(window as any).agentdeck?.desktop;

  useEffect(() => { if (open) pushState().then(setPush); }, [open]);
  useEffect(() => { localStorage.setItem('theme', theme); applyTheme(theme); }, [theme]);

  async function togglePush() {
    setBusy(true);
    try {
      if (push === 'on') await disablePush(); else await enablePush();
      setPush(await pushState());
    } catch (e: any) { toast(e.message, 'error'); }
    setBusy(false);
  }

  return (
    <Modal open={open} onClose={onClose} title="설정">
      <div className="space-y-6 p-5">
        <section>
          <h3 className="mb-2 text-[13px] font-semibold text-muted">알림</h3>
          {desktop ? (
            <div className="flex items-center gap-3 rounded-ctl border border-line p-3.5">
              <Bell size={18} className="text-ok" />
              <div className="min-w-0 flex-1 text-[13.5px]">
                <div className="font-medium">승인 요청 · 작업 완료 알림</div>
                <div className="text-[12.5px] text-faint">앱이 켜져 있는 동안 macOS 알림으로 알려 드려요</div>
              </div>
              <Button size="sm" variant="outline" onClick={() => Notification.requestPermission().then((p) => toast(p === 'granted' ? '알림이 허용되었습니다' : '시스템 설정에서 알림을 허용해 주세요'))}>확인</Button>
            </div>
          ) : (
          <div className="rounded-ctl border border-line p-3.5">
            <div className="flex items-center gap-3">
              {push === 'on' ? <Bell size={18} className="text-ok" /> : <BellOff size={18} className="text-faint" />}
              <div className="min-w-0 flex-1 text-[13.5px]">
                <div className="font-medium">승인 요청 · 작업 완료 알림</div>
                <div className="text-[12.5px] text-faint">
                  {push === 'unsupported' ? (window.isSecureContext ? (ios && !standalone ? 'iPhone은 공유 → 홈 화면에 추가 후 앱에서 켜 주세요' : '이 브라우저는 푸시를 지원하지 않습니다') : 'HTTPS(tailscale serve)로 접속해야 합니다')
                    : push === 'denied' ? '브라우저 설정에서 알림이 차단되어 있습니다'
                    : push === 'on' ? '앱을 닫아도 이 기기로 알림이 옵니다' : '꺼짐'}
                </div>
              </div>
              {(push === 'on' || push === 'off') && (
                <Button size="sm" variant={push === 'on' ? 'outline' : 'ink'} disabled={busy} onClick={togglePush}>{push === 'on' ? '끄기' : '켜기'}</Button>
              )}
            </div>
            {push === 'on' && (
              <button onClick={() => api('/api/push/test', { method: 'POST' }).then(() => toast('테스트 알림을 보냈습니다'))}
                className="mt-2 flex items-center gap-1.5 text-[12.5px] text-muted hover:text-fg"><Send size={13} /> 테스트 알림 보내기</button>
            )}
          </div>
          )}
        </section>

        <section>
          <h3 className="mb-2 text-[13px] font-semibold text-muted">테마</h3>
          <div className="grid grid-cols-3 gap-2">
            {([['system', '시스템', Monitor], ['light', '라이트', Sun], ['dark', '다크', Moon]] as const).map(([k, l, I]) => (
              <button key={k} onClick={() => setTheme(k)}
                className={clsx('flex items-center justify-center gap-2 rounded-ctl border py-2 text-[13.5px]', theme === k ? 'border-ink bg-tint font-medium' : 'border-line text-muted hover:text-fg')}>
                <I size={15} /> {l}
              </button>
            ))}
          </div>
        </section>

        <section>
          <h3 className="mb-2 text-[13px] font-semibold text-muted">에이전트</h3>
          <div className="divide-y divide-line rounded-ctl border border-line">
            {agents.map((a) => (
              <div key={a.agent} className="flex items-center gap-3 px-3.5 py-2.5 text-[13.5px]">
                <AgentMark agent={a.agent} />
                <span className="font-medium">{agentLabel(a.agent)}</span>
                <span className={clsx('ml-auto text-[12.5px]', a.available ? 'text-ok' : 'text-err')}>
                  {a.available ? `사용 가능${a.version ? ` · v${a.version}` : ''}` : a.error ?? '사용 불가'}
                </span>
              </div>
            ))}
          </div>
          <p className="mt-2 text-[12px] leading-relaxed text-faint">
            두 에이전트 모두 서버에 이미 로그인된 계정(<code>~/.claude</code>, <code>~/.codex</code>)과 설정(CLAUDE.md, AGENTS.md, MCP)을 그대로 씁니다.
          </p>
        </section>

        <div className="flex justify-between">
          <Button variant="ghost" onClick={async () => { await api('/api/logout', { method: 'POST' }); location.reload(); }}>
            <LogOut size={15} /> 이 기기 로그아웃
          </Button>
          <Button variant="ink" onClick={onClose}>닫기</Button>
        </div>
      </div>
    </Modal>
  );
}
