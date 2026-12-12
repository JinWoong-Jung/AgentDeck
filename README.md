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

- 세션 목록: 열려 있는 세션을 **응답 필요 / 작업 중 / 세션** 순으로 모두 보여 주고, Claude·Codex별로 거를 수 있습니다.
- 실시간 스트리밍: 답변, 생각(reasoning), 명령 출력, 할 일(plan) 체크리스트
- 승인 카드: 명령 실행과 파일 수정(diff 미리보기)을 허용하거나 거부합니다. "이 세션 동안 허용", "거부하고 지시하기"도 지원합니다.
- Claude의 계획 승인(Plan 모드), 에이전트가 묻는 질문에 대한 선택형 답변
- 작업 중에 보낸 메시지는 대기열에 들어갔다가 이어서 전달됩니다. 중단 버튼(Esc)도 있습니다.
- 권한 모드, 모델, 노력치(effort)를 세션 중에 바꿀 수 있습니다. Claude는 Low~Max, Codex는 모델마다 지원하는 단계가 나옵니다.
  - Claude: Ask, Accept edits, Plan, Auto, Bypass
  - Codex: Read only, Auto, Ask, Full access
- 변경사항 패널: git diff, 변경된 파일 목록, 파일 탐색과 보기
- **기존 세션 이어받기**: 터미널(tmux)에서 쓰던 Claude/Codex 세션을 불러와 이어서 작업합니다. 반대로 메뉴의 "터미널에서 이어가기"로 `claude --resume …`, `codex resume …` 명령을 복사할 수 있습니다.
- **터미널과 실시간 동기화**: 같은 세션을 터미널이나 Remote Control에서 이어 쓰면, 그 대화가 몇 초 안에 AgentDeck 화면에도 나타납니다. [아래 참고](#터미널과-같이-쓰기)
- **`/` 명령**: 입력창에 `/`를 치면 그 세션에서 쓸 수 있는 명령이 설명과 함께 뜹니다. Claude는 `/compact`, `/context`, 스킬 등 CLI 명령을 그대로, Codex는 `/compact`, `/review`, `/diff`, `/status`, `/model`, `/init`을 씁니다.
- **우클릭 메뉴**: 왼쪽 세션을 우클릭(또는 ⋯)하면 고정, 이름 바꾸기, 팀에 넣기·빼기, 터미널 명령·ID·경로 복사, 보관, 삭제를 할 수 있습니다.
- **빠른 이동**: ⌘K(Ctrl+K)로 세션이나 팀을 찾아 바로 엽니다.
- **변경 줄에 메모**: 변경사항 패널에서 diff 줄을 눌러 메모를 남기고, 모은 메모를 이 세션이나 다른 세션(예: 검토 담당)에게 한 번에 보냅니다.
- **사용량**: 왼쪽 아래에 Claude·Codex 요금제 한도(5시간, 주간)의 사용량 또는 남은 양과 초기화까지 남은 시간이 보입니다.
- 이미지 첨부(붙여넣기, 드래그)
- 휴대폰 홈 화면 앱(PWA)과 **푸시 알림**(승인 요청, 작업 완료, 오류, 팀원 보고. 종류별로 끄고 켜며 방해 금지 시간도 정할 수 있습니다)
- **계정**: 왼쪽 아래에서 서버의 Claude·Codex 계정과 요금제를 보고, 로그인·로그아웃합니다. Claude는 브라우저에서 받은 코드를 붙여 넣고, Codex는 기기 코드로 로그인합니다.
- **설정 창**: 새 세션 기본값(에이전트·폴더·모델·노력·권한 모드), Claude 권한 규칙(허용·묻기·거부), CLAUDE.md·AGENTS.md(전역·프로젝트), MCP 서버 추가·끄기·삭제, 휴대폰 연결 QR, 서버 로그와 다시 시작. [아래 참고](#설정-창)
- **팀 페이지**: 열려 있는 세션들로 팀을 만들어 메인 에이전트와 서브에이전트(Claude·Codex 섞어서)로 묶고, 일을 나눠 맡기는 과정을 한 화면에서 봅니다. [아래 참고](#팀-메인-에이전트와-서브에이전트)
- **업데이트**: 설정에서 AgentDeck 서버, Claude Code, Codex, Mac 앱을 버튼으로 업데이트합니다. [아래 참고](#업데이트)
- 라이트/다크 테마: 왼쪽 위 해/달 버튼으로 바로 바꿉니다. Mac 앱에서는 모든 창이 함께 바뀝니다.

## 팀: 메인 에이전트와 서브에이전트

왼쪽 목록의 **팀 +** 로 팀을 만들면 팀 페이지가 열립니다. 팀은 세션과 따로 있고, 그 안에서 지금 열려 있는 세션들을 메인 에이전트와 서브에이전트로 묶습니다.

```
                 socialgaze-code (Codex) · 실험·수치
                        ╲
socialgaze-ppt ── socialgaze-paper (메인) ── socialgaze-figure
 · 발표 자료                                    · 그림
```

- **메인 에이전트 지정**: 열린 세션 하나를 골라 팀의 중심에 둡니다. **팀 목표**를 적어 두면 메인 에이전트가 계속 참고합니다.
- **서브에이전트 추가**: 열린 세션에서 고르거나 새 세션을 만들고, 역할과 세부 작업을 적습니다. "세부 작업을 첫 지시로 바로 보내기"를 켜면 바로 일을 시작하고, 끄면 메인 에이전트가 맡길 때 시작합니다.
- **서브에이전트 아래에 서브에이전트**: 카드의 사람+ 버튼(또는 ⋯ → "이 에이전트 아래에 서브에이전트 추가")으로 그 에이전트 아래에 붙입니다. 이미 있는 서브에이전트는 "역할 · 세부 작업 · 위치 수정"에서 옮길 수 있습니다. 지시는 위에서 아래로 한 단계씩 내려가고, 결과는 바로 위 에이전트에게 보고됩니다. 아래에 서브에이전트가 있는 Claude 서브에이전트는 메인처럼 일을 나눠 맡깁니다.
- **메인 에이전트가 일을 나눠 맡깁니다**: Claude 메인 에이전트에게는 `team_status`, `delegate`, `read_result` 도구가 생깁니다. 아래 입력창에 "그림이랑 코드 나눠서 3장 준비해 줘"처럼 지시하면 서브에이전트에게 일을 보내고, 서브에이전트가 끝내면 결과가 자동으로 보고됩니다.
- **보이는 것**: 카드 가운데에 역할이 보입니다(세부 작업은 카드에 마우스를 올리면 보입니다). 일하는 서브에이전트로 가는 선이 흐르고, 일을 넘기거나 보고할 때 점이 선을 따라 움직입니다. 카드마다 지금 하는 일(실행 중인 명령, 승인 대기, 최근 결과)이 보입니다.
- **오른쪽에서 대화 보기**: 카드를 누르면 그 에이전트의 대화가 오른쪽 창에 열립니다. 팀 그림을 보면서 대화를 읽고 바로 지시할 수 있습니다. 창 왼쪽 경계를 끌어 너비를 바꾸고, ⤢ 버튼으로 전체 화면으로 엽니다.
- **조절**: 카드를 끌어 배치를 바꾸고, 카드에서 바로 지시·중단·역할 수정·메인으로 지정·팀에서 빼기를 할 수 있습니다.
- 한 세션은 한 팀에만 들어갑니다. 세션 화면 위의 팀 버튼으로 그 세션의 팀 페이지로 갈 수 있습니다.
- Codex 메인 에이전트는 아직 자동 위임을 못 합니다. 카드의 "지시"로 직접 맡기세요. 서브에이전트는 Claude, Codex 모두 됩니다.

## 터미널과 같이 쓰기

AgentDeck은 세션마다 Claude(`~/.claude/projects/…/<id>.jsonl`)와 Codex(rollout 파일)의 원본 기록을 지켜봅니다. 같은 세션을 터미널, tmux, Remote Control에서 이어 쓰면 그 대화가 2초 안에 AgentDeck에도 나타나고, 다음에 AgentDeck에서 보내는 메시지는 그 내용까지 이어서 처리합니다.

- 반대 방향은 자동이 아닙니다. 이미 켜져 있는 터미널의 `claude`는 AgentDeck에서 보낸 대화를 모릅니다. 터미널에서 `claude --resume <id>`로 다시 열면 반영됩니다.
- 양쪽에서 동시에 보내면 대화가 엇갈립니다. 한쪽 작업이 끝난 뒤에 다른 쪽에서 보내세요(밖에서 진행 중이면 입력창 위에 안내가 뜹니다).
- 동기화 기능이 생기기 전에 놓친 내용은 세션 메뉴의 **원본 기록에서 다시 불러오기**로 가져옵니다.

## Mac 앱 (Apple Silicon)

웹과 똑같은 화면을 Mac 앱으로도 쓸 수 있습니다. [여기](https://github.com/JinWoong-Jung/AgentDeck/releases/latest/download/AgentDeck-mac-arm64.dmg)를 눌러 `AgentDeck-mac-arm64.dmg`를 받고, 열어서 AgentDeck을 응용 프로그램 폴더로 끌어다 놓으세요.

앱을 열면 서버 목록이 나옵니다.

- **이 Mac**: Mac에 설치된 `claude`, `codex`로 바로 작업합니다. 앱 안에 AgentDeck 서버가 들어 있습니다. Mac에 없는 CLI는 설정 → 업데이트에서 설치할 수 있습니다(npm 필요).
- **SSH 서버**: `~/.ssh/config`의 호스트나 `user@주소`를 넣고 **열기**를 누르면 됩니다. 비밀번호를 쓰는 서버는 그때 비밀번호(또는 OTP)를 묻고, 원하면 키체인에 저장해 다음부터 묻지 않습니다. SSH 키가 있으면 아무것도 묻지 않습니다. 원격 AgentDeck이 꺼져 있으면 앱이 켜 주므로 tmux에서 따로 켤 필요가 없고, 이렇게 켠 서버는 앱을 꺼도 계속 돕니다. 서버에 AgentDeck을 설치·빌드해 두기만 하면 됩니다(아래 [설치](#설치)). Tailscale은 필요 없습니다.
- **URL**: `https://<서버>.<tailnet>.ts.net`처럼 이미 웹으로 접속하는 주소를 열어 둡니다.

추가한 서버는 줄에 마우스를 올리면 나오는 연필 버튼으로 이름·호스트·경로를 고치거나 지울 수 있습니다.

서버마다 창과 로그인 상태가 따로 관리됩니다. 승인 요청이나 작업 완료는 macOS 알림으로 옵니다. 서버 목록은 메뉴 막대의 **AgentDeck → 서버 목록**(⌘⇧L)에서 다시 열 수 있습니다.

앱이 Apple 공증을 받지 않아서 처음 열 때 "'AgentDeck'을(를) 열지 않음" 경고가 뜹니다. "완료"를 누른 뒤 시스템 설정 → 개인정보 보호 및 보안 맨 아래에서 **그래도 열기**를 누르세요. 처음 설치할 때 한 번만 하면 됩니다.

터미널에서 `xattr -dr com.apple.quarantine /Applications/AgentDeck.app`를 쓰려면 먼저 시스템 설정 → 개인정보 보호 및 보안 → **앱 관리**에서 터미널을 켜야 합니다(켜지 않으면 `Operation not permitted`가 납니다). 앱 안에서 업데이트할 때 같은 이유로 막히면 앱이 알려 주니, 앱 관리에서 AgentDeck을 켜 주세요.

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
- 서버에 로그인된 Claude Code: `claude` 실행 후 `/login`, 또는 `ANTHROPIC_API_KEY` 설정 (AgentDeck 왼쪽 아래 계정 메뉴에서 해도 됩니다)
- 서버에 로그인된 Codex: `codex login` (마찬가지로 계정 메뉴에서 가능)
- (권장) `bubblewrap`: Codex 샌드박스용. `sudo apt install bubblewrap`
- 서버와 휴대폰·노트북에 [Tailscale](https://tailscale.com)

Claude Agent SDK와 Codex CLI는 `package.json`에 버전을 고정해 함께 설치됩니다. 서버에 더 새 `claude`, `codex`가 설치되어 있으면 그것을 씁니다([설정](#설정) 참고).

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
| `CLAUDE_BIN` | 자동 | 사용할 `claude` 실행 파일 경로 |
| `CODEX_BIN` | 자동 | 사용할 `codex` 실행 파일 경로 |

`CLAUDE_BIN`, `CODEX_BIN`을 정하지 않으면 서버에 설치된 `claude`·`codex`, 설정에서 업데이트해 받은 사본(`~/.agentdeck/tools`), AgentDeck에 들어 있는 버전 중 가장 새것을 씁니다. 같으면 서버에 설치된 것을 씁니다. 그래서 CLI가 업데이트되면 새 세션부터 바로 새 버전이 쓰입니다.

### 설정 창

왼쪽 위 톱니바퀴나 왼쪽 아래 계정 메뉴에서 엽니다. 에이전트 설정은 CLI가 쓰는 파일을 그대로 고치므로 터미널에서 쓰는 `claude`·`codex`에도 똑같이 적용되고, 새 세션부터 반영됩니다.

| 탭 | 하는 일 | 저장 위치 |
|---|---|---|
| 계정 | Claude·Codex 로그인·로그아웃, CLI 상태 | `~/.claude`, `~/.codex` |
| 새 세션 | 처음 고를 에이전트·폴더·모델·노력·권한 모드 (비워 두면 마지막 사용값) | `~/.agentdeck/prefs.json` |
| 알림 | 승인·완료·오류·팀원 보고별 켜기, 소리, 방해 금지 시간 | `~/.agentdeck/prefs.json` |
| 권한 규칙 | Claude의 `permissions.allow/ask/deny` | `~/.claude/settings.json` |
| 지침 파일 | 전역 또는 프로젝트의 CLAUDE.md, AGENTS.md | `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `<폴더>/…` |
| MCP | MCP 서버 목록과 연결 상태, 자주 쓰는 서비스 추가, 인증(OAuth)·인증 해제, 직접 추가(명령 또는 URL), 끄기, 삭제 | `~/.claude.json`(사용자 범위), `~/.codex/config.toml` |
| 기기 연결 | 접속 주소와 로그인 QR. 휴대폰으로 찍으면 바로 로그인됩니다 | `~/.agentdeck/prefs.json` |
| 업데이트 | 아래 참고 | |
| 서버 | 최근 로그(토큰은 가려짐), 다시 시작 | |

**외부 서비스 연결(MCP)**: 자주 쓰는 서비스(Notion, Canva, GitHub, Linear, Sentry, Figma, Gmail, Google Drive)는 누르면 공식 MCP 서버가 추가되고 바로 로그인으로 이어집니다. 로그인 페이지에서 허용하면 브라우저가 `localhost` 주소로 넘어가며 "연결할 수 없음"이 뜨는데, 그 주소창의 주소를 AgentDeck에 붙여 넣으면 서버의 CLI가 로그인을 마칩니다(서버와 같은 기기의 브라우저라면 자동으로 끝납니다). Gmail·Google Drive는 Google Cloud에서 만든 OAuth 클라이언트(데스크톱 앱) ID와 비밀번호가 필요합니다. claude.ai로 로그인했다면 claude.ai에 연결해 둔 커넥터도 목록에 함께 보입니다.

Claude에는 사용자 MCP 서버를 끄는 설정이 없어서, 끄면 그 설정을 `~/.agentdeck/mcp-disabled-claude.json`에 보관하고 Claude에서는 지웠다가 켤 때 되돌립니다. QR과 링크에는 접속 토큰이 들어 있으니 비밀번호처럼 다루세요.

## 업데이트

**설정 → 업데이트**에서 버튼으로 합니다.

- **AgentDeck 서버**: `git pull`, `npm install`, `npm run build`를 차례로 실행한 뒤 서버를 다시 시작합니다. 화면(웹 UI)도 서버에서 받아 오므로 브라우저와 Mac 앱 모두 새로고침되며 바로 새 화면이 됩니다. systemd로 띄웠다면 systemd가 다시 켜고, 아니면 새 프로세스가 이어받습니다(로그: `~/.agentdeck/server.log`).
- **Claude Code**: 서버에 설치한 `claude`면 `claude update`를 실행합니다. AgentDeck에 들어 있는 버전을 쓰는 중이면 최신 버전을 `~/.agentdeck/tools`에 받아 씁니다(npm 필요).
- **Codex**: npm으로 전역 설치한 `codex`면 `npm i -g @openai/codex@latest`, 그 밖에는 최신 버전을 `~/.agentdeck/tools`에 받아 씁니다.
- CLI를 업데이트하면 쉬고 있는 세션은 바로, 작업 중인 세션은 그 턴이 끝난 뒤 새 버전으로 다시 시작합니다. 대화는 이어집니다.
- **Mac 앱**: 새 릴리스가 나오면 서버 목록 위와 설정에 알림이 뜹니다. "업데이트 후 다시 시작"을 누르면 앱이 새 버전을 받아 바꾼 뒤 다시 켜집니다. 앱이 하는 일은 서버 목록, SSH 터널, 내장 서버뿐이라 자주 바꿀 일은 없습니다.

직접 하려면 다음을 실행합니다.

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
  sessions.ts             세션 수명주기, 이벤트 저장·브로드캐스트, 알림, 팀, 터미널 동기화
  store.ts                ~/.agentdeck/sessions.json, teams.json, events/<id>.jsonl
  bins.ts, updater.ts     claude·codex 실행 파일 고르기, 업데이트
  prefs.ts                기기 공통 설정(새 세션 기본값, 알림)
  agentconfig.ts          권한 규칙, CLAUDE.md·AGENTS.md, MCP 편집
  logbuf.ts               설정 → 서버에 보여 줄 최근 로그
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
