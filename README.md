# AgentDeck

내 서버에서 도는 **Claude Code**와 **Codex**를 Mac 앱·브라우저·휴대폰에서 함께 쓰는 도구입니다.

<p>
  <a href="https://github.com/JinWoong-Jung/AgentDeck/releases/latest/download/AgentDeck-mac-arm64.dmg"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/download-dark.svg"><img src="docs/download-light.svg" alt="Mac 앱 다운로드" height="56"></picture></a>
  &nbsp;
  <a href="#웹에서-쓰기"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/web-dark.svg"><img src="docs/web-light.svg" alt="웹에서 쓰기" height="56"></picture></a>
</p>

claude.ai/code처럼 세션을 만들고, 진행 상황을 실시간으로 보고, 명령 실행·파일 수정을 승인할 수 있습니다. 차이점은 에이전트를 **Claude Code와 Codex 중에서 고를 수 있다**는 것입니다.

```
[브라우저 / 폰 PWA] ──HTTPS(Tailscale)──▶ [AgentDeck 서버 (Node)]
                                           ├─ Claude Agent SDK  → claude (서버에 로그인된 계정)
                                           └─ codex app-server  → codex  (서버에 로그인된 계정)
```

- tmux가 필요 없습니다. 서버 프로세스가 세션을 계속 붙잡고 있어서, 브라우저를 닫아도 작업이 이어집니다.
- 서버의 `~/.claude`, `~/.codex`에 있는 로그인·설정(CLAUDE.md, AGENTS.md, MCP, 스킬)을 그대로 씁니다.
- 기록은 `~/.agentdeck` 아래 일반 파일(JSON/JSONL)로 남습니다. 데이터베이스는 쓰지 않습니다.

## 기능

- 세션 목록: **응답 필요 / 작업 중 / 최근** 순으로 정리하고, Claude·Codex별로 거를 수 있습니다.
- 실시간 스트리밍: 답변, 생각(reasoning), 명령 출력, 할 일(plan) 체크리스트
- 승인 카드: 명령 실행과 파일 수정(diff 미리보기)을 허용하거나 거부합니다. "이 세션 동안 허용", "거부하고 지시하기"도 지원합니다.
- Claude의 계획 승인(Plan 모드), 에이전트가 묻는 질문에 대한 선택형 답변
- 작업 중에 보낸 메시지는 대기열에 들어갔다가 이어서 전달됩니다. 중단 버튼(Esc)도 있습니다.
- 권한 모드와 모델을 세션 중에 바꿀 수 있습니다.
  - Claude: Ask, Accept edits, Plan, Auto, Bypass
  - Codex: Read only, Auto, Ask, Full access
- 변경사항 패널: git diff, 변경된 파일 목록, 파일 탐색과 보기
- **기존 세션 이어받기**: 터미널(tmux)에서 쓰던 Claude/Codex 세션을 불러와 이어서 작업합니다. 반대로 메뉴의 "터미널에서 이어가기"로 `claude --resume …`, `codex resume …` 명령을 복사할 수 있습니다.
- 이미지 첨부(붙여넣기, 드래그)
- 휴대폰 홈 화면 앱(PWA)과 **푸시 알림**(승인 요청, 작업 완료)
- **팀 지도**: 리더 세션과 서브에이전트(Claude·Codex 섞어서)를 연결하고, 일을 나눠 맡기는 과정을 한 화면에서 봅니다. [아래 참고](#팀-리더와-서브에이전트)
- 라이트/다크 테마

## 팀: 리더와 서브에이전트

세션 화면 위의 **팀** 버튼을 누르면 가운데에 팀 지도가 나옵니다. 리더 세션을 가운데 두고 서브에이전트를 연결해 역할을 나눌 수 있습니다.

```
                 socialgaze-code (Codex) · 코드 작업
                        ╲
socialgaze-ppt ── socialgaze-paper (리더) ── socialgaze-figure
 · PPT 디자인                                   · 그림 작업
```

- **서브에이전트 추가**: Claude 또는 Codex, 이름, 역할, 세부 작업, 폴더를 정하면 새 세션이 만들어지고 바로 작업을 시작합니다. 이미 쓰던 세션은 **기존 세션 연결**로 팀에 넣습니다.
- **리더가 일을 나눠 맡깁니다**: Claude 리더에게는 `team_status`, `delegate`, `read_result` 도구가 생깁니다. 아래 입력창에 "그림이랑 코드 나눠서 3장 준비해 줘"처럼 지시하면 리더가 서브에이전트에게 일을 보내고, 서브에이전트가 끝내면 결과가 리더에게 자동으로 보고됩니다.
- **보이는 것**: 일하는 서브에이전트로 가는 선이 흐르고, 일을 넘기거나 보고할 때 점이 선을 따라 움직입니다. 카드마다 지금 하는 일(실행 중인 명령, 승인 대기, 최근 결과)이 보입니다.
- **조절**: 카드를 끌어 배치를 바꾸고, 카드에서 바로 지시·중단·역할 수정·팀에서 빼기를 할 수 있습니다. "최근 결과를 리더에게 전달"로 결과를 직접 넘길 수도 있습니다.
- Codex 리더는 아직 자동 위임을 못 합니다. 카드의 "지시"로 직접 맡기세요. 서브에이전트는 Claude, Codex 모두 됩니다.

## Mac 앱 (Apple Silicon)

웹과 똑같은 화면을 Mac 앱으로도 쓸 수 있습니다. [여기](https://github.com/JinWoong-Jung/AgentDeck/releases/latest/download/AgentDeck-mac-arm64.dmg)를 눌러 `AgentDeck-mac-arm64.dmg`를 받고, 열어서 AgentDeck을 응용 프로그램 폴더로 끌어다 놓으세요.

앱을 열면 서버 목록이 나옵니다.

- **이 Mac**: Mac에 설치된 `claude`, `codex`로 바로 작업합니다. 앱 안에 AgentDeck 서버가 들어 있습니다.
- **SSH 서버**: `~/.ssh/config`의 호스트를 고르면 앱이 SSH 터널을 열고 서버의 토큰으로 자동 로그인합니다. Tailscale 없이도 됩니다. 서버에 AgentDeck을 설치해 두어야 하고(아래 [설치](#설치)), 비밀번호 없이 키로 접속돼야 합니다. AgentDeck이 꺼져 있으면 "원격에서 시작" 버튼으로 켤 수 있습니다.
- **URL**: `https://<서버>.<tailnet>.ts.net`처럼 이미 웹으로 접속하는 주소를 열어 둡니다.

서버마다 창과 로그인 상태가 따로 관리됩니다. 승인 요청이나 작업 완료는 macOS 알림으로 옵니다. 서버 목록은 메뉴 막대의 **AgentDeck → 서버 목록**(⌘⇧L)에서 다시 열 수 있습니다.

앱이 Apple 공증을 받지 않아서 처음 열 때 "손상되었거나 확인할 수 없는 개발자" 경고가 뜹니다. 아래 명령을 한 번 실행하거나, 시스템 설정 → 개인정보 보호 및 보안에서 "그래도 열기"를 누르세요.

```bash
xattr -dr com.apple.quarantine /Applications/AgentDeck.app
```

직접 빌드하려면 Mac에서 다음을 실행합니다(`desktop/release/`에 dmg가 생깁니다).

```bash
npm install && (cd web && npm install) && npm run build
cd desktop && npm install && npm run dist
```

## 웹에서 쓰기

서버에 AgentDeck을 설치해 두면 브라우저와 휴대폰에서 바로 접속할 수 있습니다. 요약하면 세 단계입니다.

1. 서버에 설치: `git clone` → `npm install` → `npm run build` ([설치](#설치))
2. 서버에서 실행: `npm start` → 로그인 링크가 출력됩니다 ([실행](#실행))
3. 접속: `sudo tailscale serve --bg 8787` 후 `https://<서버>.<tailnet>.ts.net/login?token=…`을 한 번 열기 ([Tailscale](#tailscale로-외부에서-접속하기)). Tailscale이 없으면 노트북에서 `ssh -L 8787:127.0.0.1:8787 <서버>` 후 `http://localhost:8787/login?token=…`

### 요구 사항

- Linux 서버, Node.js 20 이상, git
- 서버에 로그인된 Claude Code: `claude` 실행 후 `/login`, 또는 `ANTHROPIC_API_KEY` 설정
- 서버에 로그인된 Codex: `codex login`
- (권장) `bubblewrap`: Codex 샌드박스용. `sudo apt install bubblewrap`
- 서버와 휴대폰·노트북에 [Tailscale](https://tailscale.com)

Claude Agent SDK와 Codex CLI는 `package.json`에 버전을 고정해 함께 설치됩니다. 서버에 이미 설치된 바이너리를 쓰려면 `CLAUDE_BIN`, `CODEX_BIN`을 지정하세요.

### 설치

```bash
git clone https://github.com/JinWoong-Jung/AgentDeck.git ~/AgentDeck
cd ~/AgentDeck
npm install
(cd web && npm install)
npm run build
```

### 실행

```bash
AGENTDECK_CWD=~/projects npm start
```

처음 실행하면 접속 토큰이 만들어지고, 아래처럼 로그인 링크가 출력됩니다.

```
AgentDeck 0.1.0 listening on http://127.0.0.1:8787
login    : http://127.0.0.1:8787/login?token=…
```

토큰은 `~/.agentdeck/config.json`에 저장됩니다.

### Tailscale로 외부에서 접속하기

AgentDeck은 기본적으로 `127.0.0.1`에서만 열립니다. 바깥에서는 Tailscale이 HTTPS로 대신 열어 줍니다.

```bash
sudo tailscale serve --bg 8787
tailscale serve status
```

`status`에 나오는 `https://<서버이름>.<tailnet>.ts.net` 주소로, 기기마다 한 번씩 아래 링크를 열면 로그인됩니다.

```
https://<서버이름>.<tailnet>.ts.net/login?token=<토큰>
```

- **iPhone**: Safari로 열고 공유 → 홈 화면에 추가. 그 앱 안에서 설정 → 알림 켜기(iOS 16.4 이상). 홈 화면 앱은 Safari와 저장소가 분리돼 있어서, 처음 한 번은 앱 안에서도 토큰을 입력해야 합니다.
- **Android/데스크톱 Chrome**: 설정 → 알림 켜기

> ⚠️ 이 웹은 서버의 셸 권한을 그대로 가집니다. `tailscale funnel`(공개 인터넷)로 열지 마세요.
> 연구실 서버처럼 여러 사람이 쓰는 서버라면, 토큰이 있어야만 접속되므로 `config.json`이 남에게 보이지 않게 두세요(파일 권한은 600으로 만들어집니다).

### 항상 켜 두기 (systemd)

```bash
mkdir -p ~/.config/systemd/user
cp deploy/agentdeck.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now agentdeck
sudo loginctl enable-linger $USER   # 로그아웃해도 계속 실행
journalctl --user -u agentdeck -f   # 로그 보기
```

conda나 pyenv 같은 환경이 필요하면 유닛 파일의 `Environment=PATH=…`에 경로를 추가하세요.

## 설정

환경변수 또는 `~/.agentdeck/config.json`으로 설정합니다.

| 변수 | 기본값 | 설명 |
|---|---|---|
| `AGENTDECK_PORT` | `8787` | 포트 |
| `AGENTDECK_HOST` | `127.0.0.1` | 바인드 주소 |
| `AGENTDECK_CWD` | `~` | 폴더 선택 창이 처음 여는 위치 |
| `AGENTDECK_HOME` | `~/.agentdeck` | 데이터 폴더 |
| `AGENTDECK_TOKEN` | (자동 생성) | 접속 토큰 |
| `CLAUDE_BIN` | SDK 내장 | 사용할 `claude` 실행 파일 경로 |
| `CODEX_BIN` | npm 고정 버전 | 사용할 `codex` 실행 파일 경로 |

## 업데이트

```bash
cd ~/AgentDeck && git pull && npm install && (cd web && npm install) && npm run build
systemctl --user restart agentdeck
```

재시작하면 진행 중이던 턴은 중단됩니다. 대화 기록은 남아 있어서 다음 메시지부터 이어집니다.

## 구조

```
shared/types.ts           두 에이전트를 하나로 맞춘 이벤트 형식과 WebSocket 프로토콜
server/src/
  index.ts                HTTP, WebSocket, 인증, 정적 파일
  sessions.ts             세션 수명주기, 이벤트 저장·브로드캐스트, 알림
  store.ts                ~/.agentdeck/sessions.json, events/<id>.jsonl
  adapters/claude.ts      Claude Agent SDK → 공통 이벤트
  adapters/codex.ts       codex app-server(JSON-RPC, stdio) → 공통 이벤트
  adapters/fake.ts        개발용 가짜 에이전트 (AGENTDECK_FAKE_AGENTS=1)
  push.ts, fsapi.ts       웹 푸시, 폴더·파일·git API
web/src/                  React + Tailwind 프런트엔드
desktop/                  Mac 앱 (Electron): 서버 목록, SSH 터널, 내장 서버
```

새 에이전트를 붙이려면 `AgentDriver` 인터페이스(`server/src/adapters/base.ts`)를 구현하면 됩니다.

## 개발

```bash
AGENTDECK_FAKE_AGENTS=1 npm run dev:server   # API 없이 대본대로 움직이는 가짜 에이전트
cd web && npm run dev                        # http://localhost:5173 (API는 8787로 프록시)
```

## 참고 및 주의

- Codex `app-server`는 아직 실험 기능이라 버전마다 형식이 바뀔 수 있습니다. 그래서 `@openai/codex` 버전을 고정해 두었습니다. 올릴 때는 `npx codex app-server generate-ts --out /tmp/x`로 바뀐 점을 확인하세요.
- Claude 쪽은 서버에 로그인된 계정을 그대로 씁니다. Anthropic은 claude.ai 구독 로그인을 서드파티 제품에 쓰는 것을 허용하지 않습니다. 개인 서버에서 본인만 쓰는 이 경우가 해당되는지는 최신 약관을 직접 확인하세요. 걱정되면 `ANTHROPIC_API_KEY`를 설정해 API 키로 쓰면 됩니다.
- 같은 세션을 터미널과 AgentDeck에서 **동시에** 쓰면 기록이 꼬일 수 있습니다.
