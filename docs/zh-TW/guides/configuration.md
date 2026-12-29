# 設定

保持 project 設定明確且分層。請刻意選擇 scope、harness 與 profile；不要從 `--yes` 推論 trust 或安全例外。

使用 `--harness all` 選取 agy、Codex、Claude Code 與 opencode，或傳入
`codex,opencode` 這類逗號分隔的子集。`both` 仍是 legacy Codex 加 Claude
selection 的 input alias。

Project agy 使用 managed supplemental `GEMINI.md` routing block 與
`.agent-ops/GEMINI.md` baseline；這符合 agy CLI 官方文件所述，啟動時會讀取
workspace root 的 `GEMINI.md` 或 `AGENTS.md`。Codex 與 opencode 共用
`AGENTS.md` route 與 `.agent-ops/AGENTS.md` artifact。這些 block 只載入
managed baseline，並保留 project-specific instructions 的權威性。
Claude 使用對應的 `CLAUDE.md` route 與 `.agent-ops/CLAUDE.md` artifact。Opencode 另外取得
agent-ops 擁有的 `.opencode/plugins/agent-ops.js`；不會修改 `opencode.json`。
Plugin 使用安裝時的 absolute runtime path 產生，因此請透過
`agent-ops update` 更新，不要手動編輯。

User scope 下，agy 使用 `.agent-ops/GEMINI.md` 與共用 Gemini surface
`.gemini/GEMINI.md`；Codex 與 opencode 的 routing file 分別位於 `.codex/` 與
`.opencode/`。Global opencode plugin 預設位於 `.config/opencode/plugins/`，
若 `$XDG_CONFIG_HOME` 指向 managed user root 內的目錄，則改用
`$XDG_CONFIG_HOME/opencode/plugins/`。若 OpenCode 設定了
`$OPENCODE_CONFIG_DIR`，則 plugin 會放在其 `plugins/` 目錄。只有 profile
有暗示時才會註冊 advisory 與 guardrail hook。Installer 會 discovery 可寫入的
harness surface 並套用選定的 target policy；若不是 managed default，請使用
`--hook-target <harness>=<surface-id>` 明確選擇。Project-local Claude hook 預設
使用 `.claude/settings.json`；只有要使用 `.claude/settings.local.json` 時才需
明確選擇。Advisory 會經由真正的 SessionStart path 執行並 fail-open；
Claude 與 Codex lifecycle support 為 `supported`，OpenCode 從 app initialization
開始，因此誠實標示為 `degraded`。

### 外部 review 目標

`agent-ops review` 可以呼叫另一個 agent CLI 來審查你的工作。預設關閉 ——
缺少 `reviewRoles` 欄位、缺少 `--review-target` 旗標、互動式問題的預設值，
三者都代表關閉。在 `agent-ops init` 時啟用，或手動設定：

```json
{
  "reviewRoles": [
    { "role": "independent-review", "targets": ["claude"] }
  ]
}
```

`targets` 是完整指令 `agent-ops review --task <id> --yes` 的有序選擇。
每一條 task criterion 與原始 description 都會針對 staged／unstaged／untracked
變更（或乾淨的 `--base <ref>...HEAD`）審查；必要驗證的最新 PASS evidence
必須在 reviewer 啟動前存在。裸跑或 partial review 不算完整 task review，也
不能滿足 completion。

`--review-target` 只屬於 `init`，用來設定持久 reviewer selection。`review` 不接受
target、criterion 或 evidence override。審查 JSON 的 `plannedTargets` 列出兩輪順序。

新專案安裝時若有指定審查目標，`independent-review` 角色的 `independence`
預設為 `prefer-independent`。請將 `AGENT_OPS_HOST` 設為實作所用的 CLI
（`agy`、`claude` 或 `codex`）。有指定政策且已知開發主機時，依設定順序
選出前兩個不同的非開發主機。若不足兩個，依下列政策處理。

- `strict` 要求兩個不同的非開發主機。
- `exclude-implementer` 也允許同一非開發主機開兩個全新工作階段。
- `prefer-independent` 另外允許僅設定開發主機時，由該主機開兩個全新工作階段。

無法滿足要求時，審查會在第一輪前回報 `NOT_RUN`。若無法辨識開發主機，
三種政策中只有 `prefer-independent` 允許在設定一或兩個目標時沿用舊規則，
此時無法保證排除開發主機。

省略此欄位時保留舊規則，更新也不會改變。設定三個目標時必須辨識並排除
開發主機，優先選 `agy`。兩個目標依設定順序執行，即使其中之一是開發主機。
一個目標會開兩個全新工作階段。

每次嘗試都從全新 session、一次性 repository clone 與原生唯讀模式啟動。Claude 使用完整 safe-mode
隔離；Codex 與 Agy 為了支援既有 OAuth 登入而保留登入環境，因此 context
隔離較弱。Agy 會取得一次性 clone，即使 sandboxed plan mode 寫入 cwd，也無法
修改來源 repository：

| 目標 | 呼叫方式 | 唯讀 |
| --- | --- | --- |
| `codex` | `codex exec` | `-s read-only --ephemeral --ignore-user-config` |
| `agy` | `agy --print <prompt>` | `--sandbox --mode plan` |
| `claude` | `claude -p` | `--permission-mode plan --safe-mode` |

第一個 session 是必要 reviewer。只有第一個 PASS 才會啟動第二個 adversarial
session，並將第一份完整 redacted report 以不可信資料傳入。第二輪無法取得判定時回報
NOT_RUN。相同主機的兩輪仍使用全新的 session 與 clone，不得恢復開發 session。

明確設定 `independence` 時，只有供應商因額度不足拒絕呼叫且未收到審查答案，
才可替換 reviewer。本次審查會排除已遇限的供應商，對剩餘目標套用原政策。
每次替換都開全新的唯讀工作階段，沿用原截止時間。第二輪遇限時，保留第一輪
PASS 並重新核對來源。原生恢復會綁定原始審查請求、驗證證據、政策與模型設定，
再重播替換歷程核對實際 reviewer。`quotaAttempts` 記錄所有額度拒絕，包含無人可替換時的最後一次。
`attempts` 保留兩輪判定，`plannedTargets` 列出最終組合。
FAIL 是終局結果。權限拒絕、登入錯誤、格式錯誤、逾時或取消都不能觸發替換。
沒有符合政策的組合，或未明確設定政策時，遇限就回報 NOT_RUN。

`opencode` **不是** review 目標，即使它是支援的 harness。它的 `--agent plan`
會被判定為 subagent 而遭拒，並靜默退回可寫入的 agent，因此無法滿足唯讀前置
條件。沒有唯讀旗標的目標會被跳過，不會在無沙箱狀態下執行。

Agy 的 prompt 會直接作為 `--print` 的值；裸用 `-p` 會誤吞下一個 flag。
agent-ops 刻意不傳會繞過權限邊界的 `--dangerously-skip-permissions`，也不傳會
使 plan mode 失效的 `--disable-slash-commands`。

Agy 可能在唯一一輪 `--print` 中沒有回答就結束。若原生信封包含 `denied_actions`，
review 會以 `permission-denied` 停止、保留拒絕，不自動 resume、重試或 fallback；
即使同時附有有效報告也一樣。只有沒有原生拒絕的空回應，才會在同一個對話續問一次
（`--conversation`，要求不用工具直接回答），失敗才退回一個全新的 session。lost turn 的
`stdout.json` 與可取得的 log 會保留在 `.agent-ops/reviews/lost-turns/<sessionId>/`
（僅本機、被 git 忽略、不會自動清理）。原生拒絕須先由使用者釐清授權，再執行新的
review；agent-ops 不會更動你的 agy 設定或權限。

Host 缺少 network 或 loopback 權限時，會在啟動任何 reviewer 前回傳
`REVIEW_NOT_RUN`。Managed 規則要求可信任的外部 host runner 在第一次呼叫時
就用兩項權限啟動同一個完整指令；不要先在原 sandbox 執行再重試，因為那不算
升權，也不能產生 PASS。文字與 JSON 輸出都會保留每次 attempt、preflight 與
diagnostic。

Capability check 與模型啟動進度都寫到 stderr，包括 `--json` 模式；stdout
仍只有最終 JSON envelope，且不會串流 reviewer 原始輸出。SIGINT 或 SIGTERM
會終止目前 reviewer 的完整 process tree、不進入 fallback，也不寫入
attestation。整條 chain 逾時時回報 `timeout`，不會誤報 `missing-cli`。每輪
reviewer 預設最多 30 分鐘（可用 `reviewRoles[].timeoutMs` 覆寫）；在 stall 視窗內
完全沒有輸出的 reviewer 仍會提早停止。

上述工作期限適用於一般獨立命令。已認證 `agent-ops run` 的 setup/build、verify、
acceptance replay 與正式 review 不設工作或靜默硬期限；RPC／能力檢查及取消後
清理仍有界。已知 native 額度重設時間會等待並恢復同一存活 session，Stop 優先；
未知時間或存活 transport 遺失則保留現場供人工恢復。

Acceptance runner 的步驟若未設定自己的 `timeoutMs`，`setup` 為 10 分鐘，
`build`、`testBuild` 與 runner 本身各 5 分鐘，git checkout 為 1 分鐘。逾時的步驟
回報為 `UNKNOWN`，並指出是哪個步驟、上限多少，以及要調整哪個 `timeoutMs` 欄位。

task ID 必須明確指定，且永遠使用該 task 的原始 criteria；不能用 session fallback
或 criterion filter 取代需求。review 會在 adversarial session 前、以及寫入證據前
重新確認 source fingerprint。完整 PASS 後，兩份完整 redacted report 會私密保存於
`.agent-ops/reviews/`；attestation 只保存 metadata 與 report digest。任何 evidence
寫入失敗都維持 `REVIEW_NOT_RUN`。Compact PASS evidence 仍以
`review:<target>:` 附加，已完成的 task 絕不改寫。

每次執行 review 仍需 `--yes`：init 的勾選決定「允許哪些目標」，
`--yes` 決定「現在是否要花錢」。

Reviewer 失敗會依輸出採保守分類：網路錯誤（`ENOTFOUND`、`fetch failed`、
`getaddrinfo` 等）為 `network-unreachable`，可辨識的認證訊息為 `login-required`，
quota 訊息為 `quota-exhausted`，其他非零退出則為 `capability-unavailable`。
因此沙盒擋住網路時不會被誤報成 CLI 未登入：`network-unreachable` 會提示改在
沙盒外執行，而不是執行 `<target> login`。當 `--check-auth` 探測或 review
preflight 判定目標未認證時，會再對該目標的 API 主機（agy 為
`cloudcode-pa.googleapis.com`、codex 為 `api.openai.com`、claude 為
`api.anthropic.com`）的 443 埠做 2 秒 TCP 連線測試，據此在兩種原因間擇一；
它只修正回報的原因，不會阻擋 review。
只有偵測到認證失敗時，review 才會建議執行 `doctor --check-auth`。
探測失敗但輸出沒有網路或登入字樣時為 `probe-failed`，不會被當成
`login-required`：preflight 紀錄與 `doctor` 會引述目標自己的第一行輸出
（agy 在 stderr 為空時取其 log 檔最後一行），讓真正原因可見而非猜測。
可用以下指令確認目標的認證狀態：

```bash
agent-ops doctor              # 只驗執行檔存在：零 token、零網路
agent-ops doctor --check-auth # 每個目標一次真實 print 呼叫
```

`--check-auth` 是專屬旗標；`--yes` 對 doctor 維持惰性。doctor 只回報該做什麼，
不會代為修復：所有目標都經由互動式 OAuth 認證，因此沒有 `--fix`。
請自行執行 `<target> login`。

### 在 worktree 中並行 session

Verification、review 與 completion gate 都對整個 Git change surface 計算
fingerprint，因此兩個對話修改同一個 checkout 會互相作廢對方的 evidence。
請讓每個修改中的對話使用自己的 worktree：

```json
{
  "worktree": {
    "mode": "auto",
    "setup": [{ "command": "pnpm", "args": ["install", "--frozen-lockfile"] }]
  }
}
```

- `mode: "auto"` 讓每個修改中的對話都先在主 checkout 執行
  `agent-ops worktree add <name> --session <id>`。Claude Code 與 opencode 直接以 Edit 或
  Write 修改主 checkout 中 `.worktrees/` 以外的檔案會被拒絕（需先執行一次
  `agent-ops update`，讓 PreToolUse hook 比對檔案工具）。未設定或 `"off"` 則維持
  目前的單一 checkout。
- 在主 checkout、已知 session 的情況下執行 `agent-ops task create`，會先建立（或重用）
  該 session 的 worktree，並把 task 記錄在那裡，讓工作一開始就在 worktree 內。輸出會列出
  要進入的路徑與 verify 用的 `--base`。
- 作為 Claude Code 與 opencode 上的後備，第一次被拒絕的編輯會自動建立該 worktree：
  `.worktrees/session-<session id 前八個字元>`，包含 setup，並綁定該 session。
  拒絕訊息會列出要進入的路徑（Claude Code 以 EnterWorktree 進入，其他 harness
  則作為每條命令的工作目錄）；同一 session 之後被拒絕時會重用它。
  建立失敗時，拒絕訊息會說明原因並退回手動 `worktree add`。需先執行一次
  `agent-ops update`，讓 PreToolUse hook 取得 setup 所需的 600 秒逾時。
- `add` 建立 `.worktrees/<name>` 與 branch `agent-ops/<name>`，並透過
  `.git/info/exclude`（而非 `.gitignore`）排除 `/.worktrees/`。它的 base 與合併
  目標是 session 開始時主 checkout 所在的 branch：SessionStart 會為每個 session
  記錄該 branch 一次（resume、compact、clear 都不會覆寫；detached HEAD 或在
  worktree 內觸發時不記錄），所以中途切換 branch 不會改變工作的目標。沒有記錄時
  會在 add 當下讀取主 checkout 的 HEAD；明確的 `--target-branch` 或 `--from`
  優先於記錄；記錄的 branch 已不存在時會報錯，並提示使用 `--target-branch`。它會複製 agent-ops 安裝的 ignored 檔案，以及根目錄
  `.worktreeinclude`（gitignore 語法，例如 `.env` 或 `local.properties`）比對到
  的檔案；Git 已 checkout 的檔案一律不覆寫。只有主 checkout 已 trusted 且
  worktree 的 effective config 完全相同時才繼承 trust。
- 在主 checkout 核准的 `agent-ops update` 會把新 config 複製到副本仍是先前已
  信任版本的每個 session worktree，並以相同指令信任它；確認前 plan 會列出這些
  session worktree。手動修改過的 worktree config 不會被覆寫，run 的 worktree 也
  保留自己的授權。舊 config 下建立的 task 不會自動重新綁定：
  review 會列出可重新綁定的
  `agent-ops task revise --task <id> --expected-contract <hash> --reason <text>`
  （criteria 與 surface 不變），之後再重新 verify。
- `setup` 指令在新 worktree 中執行（預設 timeout 十分鐘），處理 Git 不會帶過去
  的東西，例如已安裝的相依套件。它屬於 trusted config 的一部分，不需另外核准；
  任一步驟失敗會移除該 worktree。
- Session 的 completion gate 會跟著它：Claude Code 以 EnterWorktree 進入
  worktree；無法移動 session 的 host（agy）則透過主 checkout 記錄的 redirect，
  由 worktree 的 gate 判定。
- 指令依序以 `--session`、`AGENT_OPS_SESSION_ID`、`CODEX_THREAD_ID`、SessionStart
  為該 checkout 記錄的 id 得知自己的 session。Claude Code 的 SessionStart 會把
  `AGENT_OPS_SESSION_ID` 寫入 `CLAUDE_ENV_FILE`，之後每個 Bash 指令都帶有它。
  十五分鐘內若有另一個 session 在同一 checkout 啟動，記錄的 id 視為有爭議：
  `task create`、`attach`、`status` 會以 `SESSION_ID_AMBIGUOUS` 失敗，而不是以
  錯誤的 session 行動。
- Worktree 屬於建立它的 session：寫入別的 session 的 worktree 會被拒絕
  （`WORKTREE_OWNED_BY_OTHER_SESSION`），並指出該 session 自己的 worktree。沒有
  baseline 的 session（SessionStart 沒送達）會在第一次呼叫工具時補建，絕不會在
  Stop 時補建。
- 在 worktree 內，專案 config 一律取自主 checkout，因此分支無法在合併前改變判定
  它自己的 gate、verifier 或 trust；主 checkout 沒有 config 時才使用 worktree 自己的。
- `agent-ops worktree commit --message <text>` 會暫存並 commit 目前 worktree 的
  所有變更。Git 由 agent-ops 自己執行而非經過 shell，因此即使 host 無法證明某條
  shell 指令停留在 worktree 內，session 仍能 commit；它會拒絕主 checkout、別的
  session 擁有的 worktree、無法辨識的呼叫者，以及沒有變更的情況。它會暫存所有
  Git 未忽略的檔案，所以請不要把雜檔留在 worktree 裡。
- 在 auto 模式下，Claude 的 PreToolUse hook 也處理 `EnterWorktree`：切入恰好是
  為呼叫 session 記錄的 worktree 時，不必經過 Claude Code 自己的確認即放行；其他
  任何路徑一律拒絕（`WORKTREE_ENTER_DENIED`，並列出該 session 的 worktree）。請
  執行一次 `agent-ops update`，讓 hook 的 matcher 包含 `EnterWorktree`；`doctor`
  會把較舊的 matcher 回報為註冊漂移。
- 當 `worktree.mode` 為 auto，`init` 與 `update` 也會預先授權 session 自己會執行的
  指令，並在你確認前先列在計畫裡：在 `.claude/settings.local.json` 寫入
  `agent-ops task`、`verify`、`review`、`worktree`、`doctor`，加上 `EnterWorktree`
  （hook 仍會擋下 session 不擁有的路徑）與 `npx lint-staged` 的 `permissions.allow`，
  以及 `agent-ops review`、`batch`、`worktree commit` 與 `npx lint-staged` 的
  `sandbox.excludedCommands`（你原有的項目會保留，計畫只描述該檔案而不印出內容）；
  若 CLI 找得到 Codex 的 home（`CODEX_HOME`，否則 `~/.codex`），另寫入
  `rules/agent-ops.rules`，內含 `agent-ops review` 與 `doctor --check-auth` 的 allow
  規則（含與不含 `AGENT_OPS_HOST=`），以及 `agent-ops worktree commit` 與
  `npx lint-staged` 的 allow 規則，讓 pre-commit hook 能寫入主 `.git`。`trust`、
  `allow-stop`、`allow-review`、`init`、`update`、`uninstall` 永遠不會被預先授權。關閉 auto 模式或
  `uninstall` 會精確移除這些項目；同名但不是 agent-ops 寫的規則檔不會被動到。
- opt-in `run` profile 另外在 Claude 與 Codex 授權 `agent-ops run` 與明確選取的
  `agent-ops followup process`。一般 init/update 計畫會列出精確項目；移除 profile
  會移除這些權限。中繼資料操作不授予原生執行權限，process 仍遵守目前儲存庫信任與所有原生啟動限制。
- `review` 與 `doctor` 支援 `--output <file>`：JSON envelope 寫入該檔（權限 0600），
  並只印出一行摘要。請用它取代 shell 重導向；Codex 會把重導向包成 `zsh -lc`，只能
  以整串指令比對來放行。
- Trust 綁定 config hash，因此手動編輯 `.agent-ops/config.json`（例如加入
  `worktree.setup`）會讓 repository 變成未受信任，`WORKTREE_SETUP_UNTRUSTED` 會擋下
  下一個 worktree。唯一的授權點屬於使用者：`agent-ops update` 會列出它將信任的指令並
  詢問一次。
- 在 worktree 裡對每個 task 執行 verify 與 review，但不要執行 `task complete`
  （Claude Code 在隔離的 worktree session 中會拒絕它）。`agent-ops worktree finish
  <name>` 會在合併之前 complete worktree 內每個未封存的 task，先 subtask
  後 parent，各自使用其 PASS review 記錄的 base（沒有記錄時使用 worktree 的 base）。
  任一 task 無法完成時不會合併，錯誤訊息會指出是哪個 task。建立 subtask 時 session
  維持附著在 task 樹最上層，且每個 task 各自保留 review 紀錄，所以在同一份原始碼上
  review 的 parent 與 subtask 不會互相覆蓋。
  session root 仍 active 時，未指定 `--parent` 的下一個 task 會自動加入，並沿用相同
  goal、debug 與 surface covers 規則。一般 finish 保留各 task 的 review base；這些
  證據若無法形成完整 sealed receipt，會明示 receipt warning。需要所有 task 都綁定
  同一 final base 與來源的收據時，使用 `task advance` 的最終全樹證明。
- 多個寫入型 subagent 各自在獨立 worktree 工作時，每個子 task 在編輯前以
  `--intent` 記錄完整修改意圖，提交後進行局部 verify。協調者從主 checkout
  經由與 review 相同的可信外層 host runner 執行
  `agent-ops task advance --task <parent-id> --session <id> --yes`。
  Advance 整合所有子 worktree 的程式與意圖，在同一候選版本重跑全部必要
  verifier，並進行一次兩輪全樹 review。只有明確的 `NOT_RUN / scope-too-large`
  會退回逐 task 雙輪 review；PASS 後在 `.git/agent-ops/receipts/` 保存完整
  收據並呼叫 finish。Target 移動時最多重做一次最終門檻。仍有兄弟子 worktree
  時，直接 finish 單一子 worktree 會被拒絕。
- `agent-ops worktree finish <name>` 只以 fast-forward 合併，一次只執行一個
  finish。主 checkout 就在 target branch 上時，合併會更新它的檔案，所以那裡有未
  commit 的變更會擋住合併；主 checkout 在其他 branch 或 detached 時，只移動
  target 的 ref，checkout、檔案與未 commit 的變更都不會被動到。Target 若被其他
  worktree checkout 則拒絕，並指出該路徑。Target 若已前進，會 rebase worktree 後以
  `WORKTREE_REBASED` 停下，不 complete 任何 task：先前的證據涵蓋的是舊 base，
  不是即將合併的組合。以印出的 `--base` 重新 verify 與 review，再執行一次 finish；
  已 complete 的 task 不能再記錄證據，需以 follow-up task 涵蓋 rebase 後的變更。
  若 rebase 無衝突、沒有已 complete 的 task、target 的變更與 task 的變更沒有共同檔案，
  且已記錄的 surface 查詢都沒有命中 target 變更的檔案，審查證據會沿用而不重跑：finish
  把每份審查複製到 rebase 後的原始碼狀態下，並附上 `carriedFrom` 紀錄（審查時的
  fingerprint 與 commit、target、理由），由 receipt 封存。驗證永遠不沿用：以印出的
  `--base` 執行 `verify --task`（獨立 QA 會零工作階段重跑已封存的材料），再執行一次
  finish。每次判斷都記錄為 `evidence-carry` 事件；未沿用時，訊息會說明原因。
  衝突則重設並連同先合併那份工作在 `refs/notes/agent-ops` 的意圖一起
  回報。Note 會記錄 worktree 的每個 task，subtask 縮排在其 parent 之下，並附上
  一行 `session: <id>`，標明完成這次 finish 的 session。Finish 也會把該 session
  的 gate baseline 重設為合併後的原始碼，所以即使 task 現在只存在於 note 裡，
  session 仍可停止。作為後備，gate 在 checkout 乾淨、且 `HEAD` 最近 500 個 commit
  內有帶該 `session:` 行的 note 時，會讓未附著 task 的 session 停止；更舊的合併需要
  一次性的 `allow-stop`。
- `worktree list`、`resume <name> --session <id>` 與 `remove <name>` 管理剩下的
  worktree；`remove --force` 會丟棄工作，執行前會先詢問使用者。`doctor` 會回報
  閒置超過七天的 worktree。

### Project-local loop profile

`--profile loop` 是明確 opt-in 的 project-scope profile。請選擇 `codex`、
`claude` 或兩者（例如 `--harness codex,claude`）。Claude Code 已支援原生
Windows，會使用產生的 PowerShell launcher；Codex 的 loop launcher 仍需要
POSIX-compatible `bash`。建議先 dry run：

```bash
agent-ops init --dry-run --scope project --harness codex,claude --profile loop --json
agent-ops init --scope project --harness codex,claude --profile loop --yes
```

在原生 Windows 上，除非 Codex 是在 POSIX environment 執行，請選擇
`--harness claude`；Codex loop 仍會呼叫 `bash`。

對每個選定且支援的 harness，agent-ops 擁有最小的 native launcher：Codex 是
`.codex/hooks/agent-ops-loop.sh`；Claude Code 是
`.claude/hooks/agent-ops-loop.sh` 與 `.claude/hooks/agent-ops-loop.ps1`。兩個
Claude launcher 都委派給同一個已安裝的 Node runtime，因此不會複製
project-specific loop script。Windows 產生的 settings 會選用 PowerShell
launcher。Codex 只會在 `.codex/config.toml` 不存在時建立它。首次安裝會在不
覆寫既有內容的前提下，於選定 harness directory 建立 `loop-goal.md`、
`loop-state.md` 與 `loop-telemetry.jsonl`；並以 hash-commented `.gitignore`
block 忽略這些 local file。

agy 會安裝原生 `PreInvocation` 與 `PreToolUse(run_command)` 子集，doctor
會將 loop 標示為 degraded。Project hook 位於 `.agents/hooks.json`，user hook
位於 `.gemini/config/hooks.json`；user scope 會修改共享 Gemini rule surface
`.gemini/GEMINI.md`。機器可讀的 `/hooks` 診斷要求 agy 1.1.12 以上。

`agy` 或 `claude` 搭配 `loop` 時，互動式 installer 會建議啟用
`features.completionGate.enabled`；非互動安裝必須明確傳入
`--completion-gate`。這兩者是 Stop hook 能真正拒絕收工的 host：codex 在
`codex exec` 下不會觸發 Stop hook，且拒絕 `permissionDecision: ask`，其 permit
無法交由使用者核准；OpenCode plugin 只能拒絕單一 tool call。閘門使用官方定義的 `conversationId`、
`terminationReason` 與 `fullyIdle` Stop 欄位，只有在本次 conversation 產生
Git-visible net change 且缺少當前 task、驗證或 review 證據時，才回傳官方定義的
`decision: "continue"`。純問答、分析、唯讀診斷、錯誤、max-step 與 non-idle Stop
都正常結束。Claude Code 以自身的 Stop contract 執行同一道閘門，拒絕時回傳
`decision: "block"`；本版不改變 Codex 或 OpenCode 的 Stop 行為。Headless
請使用 `agent-ops agy-run -- <agy arguments>`；使用者可核准一次
`agent-ops allow-stop --session <conversationId>`，該命令在 agy 由官方定義的
`force_ask` 強制詢問，在 Claude Code 則由 `permissionDecision: ask` 強制詢問。

同一段 contract 文字（goal、title、intent，以及每個非 pinned finding 的 criterion 的 id 與
description）的 review 失敗三次後，該 task 的 review 會停止；只改 surface、check 或 pin 不會重新
計數。第一次停止可用修改文字，或用 `task revise --approach-file <json>` 儲存 approach 記錄
（`premise`、`test`、`approach`）解除。第二次起只有使用者能以
`agent-ops allow-review --task <id>` 繼續，詢問方式與 `allow-stop` 相同；沒有 PreToolUse 詢問的
host 或關閉 gate 時，只靠文字規則約束。同一個 criterion 連續兩次 review 都失敗時，結果會印出提示
並列出兩次的 finding。詳見 [REVIEW-ROUNDS-001](../spec/review.md#review-rounds-001)。

官方依據：[agy CLI workspace rule file](https://www.antigravity.google/docs/cli/best-practices/)
與 [Antigravity hook contract](https://www.antigravity.google/docs/hooks/)。

完整 Codex/Claude loop 會執行 `SessionStart`、`UserPromptSubmit`、`PreToolUse`、
`PermissionRequest`、`PostToolUse`、`PreCompact`、`PostCompact`、
`SubagentStart` 與 `SubagentStop`，但永遠不加入 `Stop`。它只攔截
high-confidence 的 literal secret prompt 或 Bash command，以及危險 Bash command
（包括 broad recursive deletion 與 `git reset --hard`）。Codex 使用原生 exit-code blocking
mechanism；Claude Code 則取得文件化的 native JSON decision shape。
`PermissionRequest`（包括 `sandbox_permissions: "require_escalated"`）只記錄
outcome，不會輸出 allow 或 deny decision，因此 host 原本的 approval flow 保持
權威。

Session context、telemetry 與 compaction state 都受到明確上限。Telemetry 只含
timestamp、event、outcome 與 rule identifier，不會存 raw prompt、command 或
credential，並依 byte size rotation。PreCompact 的 Git-status snapshot 會先
redact，再寫入 `loop-state.md` 的專用 block，周圍的 user content 保持不變。
installer update 與 uninstall 只管理 launcher、native handler registration 與
精確的 `.gitignore` block；goal、state、telemetry 與 `config.toml` 都保留為 local
user file。若既有 `.codex/config.toml` 明確寫有 `[features]` 後的
`hooks = false`，planning 會在任何 write 之前以
`CODEX_LOOP_HOOKS_DISABLED` 停止。

Codex 與 Claude Code 對這些 generated handler 仍須走各自正常的 project-hook
trust/review flow。Loop 是聚焦的 guardrail，不是完整 sandbox、permission bypass
或 Stop-verification feature。啟用前請閱讀 [Codex hook
文件](https://developers.openai.com/codex/config-advanced#hooks)與 [Claude Code
hook 文件](https://code.claude.com/docs/en/hooks)。

### Runtime-failure 保護措施

對一般 `guardrails` profile 而言，只有 `command-policy` 具有 fail-closed failure mode。當已安裝的 config 被分類
為無效時，Claude Code 可在原生 `PreToolUse` 輸出文件化的 denial shape。受管理的
OpenCode `tool.execute.before` plugin 可在其支援的 Bash surface
上 throw 文件化的 command-policy denial 或 unavailable-runtime error。Codex 明確
不執行強制措施（`unknown`）。這些是 agent-ops 的 output 與 plugin contract，不
證明 host 會實際遵守 denial。所有 `SessionStart` 與一般 Stop verification failure
path 都維持 fail-open；只有明確啟用的 completion gate 會在 final Stop
fail-closed，適用於 agy 與 Claude Code。

Claude 的無效 config fallback 有四項防護：(1) 缺少 project configuration 時保持
fail-open，因此只有無效的 `.agent-ops/config.json` 能進入 fallback；(2) manifest
必須安全地證明目前 harness 已安裝；(3) 使用者可在啟動 host 前於 shell export
`AGENT_OPS_DISABLE=1`，暫時恢復 fail-open；(4) Claude Code denial 會列出 config
path，並告知使用者修正它或暫時設定該 shell variable。此 variable 只從
hook-process environment 讀取，不能由 agent-ops configuration、manifest 或
managed file 設定。

`guardrails` 只安裝 command policy，不會啟用 Stop verification。Stop 是獨立的
config v3 feature，必須明確啟用且至少提供一個已確認的 command：

```json
{
  "features": { "stopVerification": { "enabled": true } },
  "verification": {
    "commands": [
      {
        "id": "unit",
        "command": "npm",
        "args": ["test"],
        "cwd": ".",
        "required": true,
        "evidence": { "kind": "test-count", "minimum": 1 }
      }
    ]
  }
}
```

變更此 feature 會改變 native registration，請依序執行：

```bash
agent-ops update
```

未執行 `update` 時，doctor 可因 registration drift 回報 `UPDATE_REQUIRED`。另
外，toolkit upgrade 或 effective profile 或 capability change 使完整的
path-independent managed rules artifact 改變時，`artifact-staleness` 會回報帶有
`UPDATE_REQUIRED` 的 `DEGRADED`。`agent-ops update` 會重新產生 artifact 並清除
這個結果；artifact 缺失或 hash 不符時，`artifacts` check 仍為 `FAIL`。未重新
project update 經確認後，若有 verifier 會自動更新 stale trust binding。

doctor 從不寫入檔案，部分結果本來就無法修復：安裝根目錄以外的 surface，
或 harness 依 descriptor 宣告只部分支援的 capability（例如 opencode 的
`lifecycle-summary`），會永久回報 `UNKNOWN` 或 `DEGRADED` 且 exit 0。若 CI
需要自動修復，請直接呼叫 `agent-ops update`；也可手動呼叫 `agent-ops trust grant`，
不要解析 doctor 的輸出。

Stop 是 report-only：`PASS`、`FAIL`
與 `UNKNOWN` 都會讓 harness 繼續，只輸出有界的 command ID、exit code、test-count、
config-hash 與 timestamp evidence，且永遠不會完成 task。Config v1 會決定性遷移
為 Stop disabled 的 v2；舊 binary 無法讀取遷移後的 config，routing migration
一旦套用即為單向，降版前請先閱讀 release notes。

若要縮減既有 installation，請將目標清單傳給
`agent-ops update --harness`；shared path 會繼續受管理，被移除 harness
擁有的 artifact、marker 與 hook 則會被安全同步。

Update 會保留已設定的 profile。opt-in 的 `run` profile 仍屬實驗性（Experimental）：
多 task run 尚未能穩定完成；未啟用時，需要超過五條驗收條件的變更改用子 task 與
`agent-ops batch`。若要在既有 installation 加入或移除 `run` profile，請使用 `agent-ops update --auto-run on` 或 `--auto-run off`；
`off` 只移除 `run`，它帶入的 `loop` 會保留（其他 profile 請用 `init` 變更）。
未提供此旗標時，在已安裝 Claude Code 或 Codex 的 macOS 上互動式 update 會詢問
一次，預設為目前的選擇；`--yes` 與非互動式 update 會保留原設定。

若只要移除單一已整合 harness，可使用
`agent-ops uninstall --harness agy`（或其他已安裝 id）。剩餘 manifest 與
shared path 會保留；省略 `--harness` 才會移除整套 managed installation。

使用舊版 canonical routing wording 的 installation 會由
`agent-ops update` 遷移；若 managed block 曾被修改，指令會 fail closed，
直到該變更被檢查。

Dry-run 的 human 與 JSON plan 不會輸出原始 harness settings 內容，只提供
expected hash、content hash 與安全摘要；internal apply plan 仍保留完整合併後的設定。
Manifest 維持 schema v2。

新增驗證命令時使用[驗收與證據規則](../../en/spec/acceptance-and-evidence.md)，
設定 Codex、Claude Code 或 opencode 行為時使用[adapter 規則](../../en/spec/harness-adapters.md)。

## 自動學習註冊

自動實驗為可選的 repository 本機功能。人員確認已獨立標註、已提交的 suite 與
明確固定版本模型後，才在 project 設定加入 `learning`。預設不安裝 live suite／
model；沒有此欄位的既有設定仍合法。

物件僅包含 `suitePath`（repository 相對路徑的 regular JSON）、`suiteDigest`
（parsed JSON 正規化後的 SHA-256）、`humanConfirmed`、`independentlyLabelled`
（兩者必須 true），以及含 `target`、`model`、`effort` 的 `settings`。
target 必須已列在某個 `reviewRoles` role。若不在 advisory 可用清單，
`agent-ops learn list` 會回報 `advisoryTargetMismatch`。另見[學習](learning.md)的 `advisoryAlignment`。

可選填 `scheduling: "advisory-frequency"`，讓自動實驗依 advisory 實際使用的模型
排序，不再只用 `settings`。只納入設定中模型與 effort 都明確且固定的可用 advisory
目標中近 30 天 advisory 用過的，用得最多的先做，次數相同時選最久未實驗的。沒有使用紀錄的模型
不測；全都沒有時不開始實驗（`NO_RECENT_ADVISORY_USE`）。只有記下模型與 effort 的報告才計入，
開始記錄之前的報告不算任何模型的使用。
省略此欄位就只測 `settings` 指定的模型。無論測哪個模型，整個 repository 每日上限
仍是兩次。

專案可選填 `criteriaAdvisory`，限制 independent-review 已授權的主機與順序。
例如 `{"targets":["codex","claude"],"settings":{"codex":{"model":"gpt-6.2-sol","effort":"medium"}}}`
優先選 Codex。若 Codex 是開發者主機且 Claude 也可用，則選 Claude。主機不可重複。
選填的 settings 沿用 `qa.plannerSettings` 的識別碼規則，agy 只能指定模型。
省略的欄位沿用角色預設，不會授權其他角色。修改或移除此欄位會改變設定雜湊，請確認後重新授予信任。
啟用後若信任失效或清單交集為空，advisory 不會呼叫模型。移除此欄位可恢復舊選擇方式。

正規化 JSON 遞迴排序物件 key，保留
array 順序；雜湊 UTF-8 JSON 編碼而非檔案空白。先提交 suite，才註冊；不使用
浮動 latest／auto 模型，id 結尾須為日期或 `@vN`／`:N`。agy 不提供日期快照，
所以 target 為 `agy` 時改接受 `agy models` 列出的精確 id（含版本數字並以
`-low`／`-medium`／`-high` 結尾，例如 `gemini-3.8-flash-high`）。Codex 同樣
不提供日期快照，所以 target 為 `codex` 時接受精確目錄 id `gpt-<版本>-<名稱>`
（例如 `gpt-6.2-sol`）；`-high` 這類 effort 字不算名稱。target 為 `claude` 時
接受目錄 id `claude-<家族>-<主版>[-<次版>]`（例如 `claude-sonnet-5-5`），
`sonnet` 這類別名不接受。註冊不授予
trust，也不修改 verifier authority；設定
變更仍須依原有授權程序。

suite 至少需兩個不同 probe 與兩個獨立 holdout、受限且適用的路徑及既有固定
標籤／evaluator。候選來源與 snapshot 不得包含 holdout 答案／結果。
`tests/learning/scenarios.json` 是合成範例，自動註冊拒絕使用，不能證明生產品質
改善。設定遺失、未確認、無效、洩漏、dirty 或不適用時，顯示 waiting 原因且
不呼叫實驗模型。

`suitePath` 也可指向題庫（`"schemaVersion": 2`、`questions`，最多 200 題、512 KiB）。
此時 `suiteDigest` 與 `humanConfirmed` 涵蓋整份題庫，任何變更（含撤銷）都須重新註冊。
見[題庫](learning.md#題庫)。

一般 CLI 檢查持久待辦，同 repository 同時最多一個背景實驗。日界為
00:00 UTC，每日兩次自動嘗試、每輪十二次額外 CLI 呼叫，失敗也計入。
provider request 數、token、金額是不同量測；跨日不重跑相同條件，基礎設施
失敗不自動 retry。`agent-ops learn list --json` 顯示原因／quota，
`agent-ops learn retry <job-id>` 明確重試終止工作，仍受授權與額度限制。
固定輸入隔離、去重與保守採用詳見[學習指南](learning.md)。task → commit →
verify → 兩輪獨立 review → finish 仍須完成；付費生產品質改善尚未測量。

## 獨立 QA

`"qa": {"enabled": true}` 讓專案加入獨立 QA（只支援 macOS）。用
`agent-ops init --qa on` 或 `agent-ops update --qa on` 重新開啟；macOS 專案的
init/update 預設 ON。`--qa off` 寫入 `"qa": {"enabled": false}`，之後更新保留此明確選擇。
既有原始 config 缺少欄位時仍關閉，直到 managed update 設定預設。它只用於專案範圍；
使用者範圍與不支援的平台保留原本預設。update 會預覽變更，不另外詢問 QA。此欄位只會登記新的交付根 task：每個 task 把凍結的 QA 政策綁進契約，所以之後
關閉專案 QA 不會移除已登記 task 的 gate。QA 各角色預設從 `reviewRoles` 選擇主機。
可用 `qa.plannerTargets` 和 `qa.authorTargets` 分別取代預設清單。
選填的 `qa.plannerSettings` 只設定已授權的 planner，不會新增權限。
例如 `{"claude":{"model":"sonnet"},"codex":{"effort":"medium"}}` 會在每次執行時依主機套用設定，遇到額度限制切換時也一樣。
Claude 和 Codex 可指定 model、effort 或兩者，agy 只接受 model。
識別碼長度為 1 至 128，限英數字與 `._:/-`，開頭須為英數字。內建 CLI 的冷卻時間依任務、實際主機、模型和推理強度分開計算。受信任的執行器確認帳號與額度池後，可跨專案和模型共用 [planner 冷卻](qa.md#planner-冷卻)。
即使關閉 QA，變更這些設定也會改變設定雜湊。新登記任務的政策雜湊會納入這些設定。
已登記任務保留原有政策，但先前的 QA 計畫與驗收證明會失效，重新規劃與執行 QA 可能產生費用。
正式 review 只使用 `independent-review`。QA 以受信任的
`verification.acceptanceRunners` 執行案例；不新增 runner、
相依套件或瀏覽器引擎。沒有設定 runner 時，新的交付不會登記（採用或先前已登記者回報
`QA_RUNNER_REQUIRED`）；已設定但未受 trust 涵蓋的 runner 會讓 QA 在開啟任何工作階段前以
`QA_RUNNER_UNTRUSTED` 停下。詳見[獨立 QA](qa.md)。
