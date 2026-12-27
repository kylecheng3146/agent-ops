# 獨立 QA

獨立 QA 在交付流程中加入一位分開的測試者：一個從未共用開發者對話的 agent，在實作前
規劃測試，針對整合後的候選版本撰寫自己的測試素材，再由 controller 執行。它封存的
PASS 是必要的交付 gate，與 verify 和兩輪全新審查並列，不取代其中任何一個。

## 範圍與啟用

- macOS 專案的 init/update **預設開啟（ON）** QA。明確指定 `--qa off` 會寫入
  `"qa": {"enabled": false}`，後續更新保留此選擇。用 `agent-ops update --qa on`
  （或 `agent-ops init --qa on`）重新開啟。確認前，預覽顯示 `Independent QA: enabled …`，
  config 變更由 init/update 原本的 trust 授權涵蓋。`--qa` 只用於專案範圍；
  `--scope user` 會拒絕。Linux／Windows 與使用者範圍安裝保留原本不啟用 QA 的預設。
- v1 **只支援 macOS**。已開啟 QA 的專案在 Linux 或 Windows 上會拒絕登記新 task，
  並以 `QA_UNSUPPORTED_PLATFORM` 阻擋任何已登記的交付；絕不會默默通過。
- 開啟只套用到**新的交付根 task**：`task create` 會把凍結的 QA 政策綁進 task 契約。
  子 task 保留各自的本地 verify；QA 測的是它們整合後的根 task。既有 task 在你明確
  採用（見下文）前維持原契約。已完成的交付永遠不會被重新判定。
- QA 只能證明已設定的 acceptance runner 實際執行的內容，因此 config 沒有宣告
  `verification.acceptanceRunners` 的專案**不會登記**新的交付（顯示未加入），明確採用
  也會以 `QA_RUNNER_REQUIRED` 拒絕。這類專案中先前已登記的 task，會在開啟任何 planner
  或 author 工作階段之前以 `QA_RUNNER_REQUIRED` 停下。
- 之後關閉 QA，不會移除已登記 task 的 gate。
- 從未登記的 task 在 `task status`、`qa show` 與 Office 顯示「未加入（不需要）」
  （not enrolled）。這**不是 QA PASS**。

## 流程

1. **實作前規劃。** criteria advisory 之後，一個唯讀 planner 在獨立工作階段讀取
   repository snapshot，把 advisory 當作資料使用，記錄對應到驗收條件與 surface 的
   案例（依風險涵蓋正常、負面、邊界、重試／並行與復原），每個案例使用的已設定
   runner、必要環境，以及真正未決的問題。
2. **照常實作並 commit**；子 task 執行自己的本地 verify。
3. **測試整合後的候選版本。** 已登記的一般 task 執行 `agent-ops verify --task <id>`
   時會先跑 QA；`agent-ops qa run --task <id> --yes` 可單獨執行。一個全新、可寫入的
   Claude 或 Codex 工作階段，在確切已 commit 候選版本的**隔離 clone** 中工作，只能
   新增測試、fixture 或 helper 檔案；需要修改既有檔案的要求會退回給開發者。
   controller 驗證路徑、擁有權與版本後，匯入並 commit 素材（HEAD 會前進），再透過
   專案已設定且受信任的 acceptance runner 執行每個案例：行為型案例必須在 baseline
   因斷言失敗、在候選版本通過。非機械案例（例如文件內容正確性）屬於有理由的檢查，
   由兩位最終審查者確認，永遠不是執行證明。
   已實作的交付在開始任何 planner 或 author 工作階段之前，`verify --task`、`qa run`
   與 `task advance` 會先跑 review 時的 surface gate：如果 review 會停下（例如
   `SURFACE_UNCLASSIFIED`），QA 會先以 `QA_SURFACE_NOT_READY` 停下並列出要分類的
   路徑，不花任何工作階段。criteria advisory 之後只做規劃的 QA，以及已封存且仍有效
   的 QA，不跑這個檢查。discovery 不會從審查範圍內由 QA controller 匯入、且內容仍
   符合紀錄中 QA 素材 digest 的檔案推導查詢，所以 QA 測試裡的 token 不會讓產品檔案
   變成未分類。
4. **封存。** 只有 controller 能封存 PASS，並綁定候選 commit、source fingerprint、
   目標、QA task 與 tree 契約、範圍、config 與 QA 政策。QA 契約涵蓋目標、標題、
   intent、驗收條件，以及 surface 中只有 included 的 `{id, path}` 集合（子 task 則是
   `covers`）：重新分類 surface（排除、dismissed、UNKNOWN、scenarios、behavior 文字）
   不會讓封存過期；新增或移動 included surface 則會。
   只改驗收條件 `acceptance.bindings`（你自己驗證用的檢查與素材）的 `task revise`
   也會保留計畫與封存（包括靠已核准的測試修正封存的情況），因為 QA 自己撰寫並執行測試；`verify`、兩輪審查與完成檢查仍
   綁定新的 bindings。條件的文字、mode 與 baseline 一律綁定。其他任何後續變更都會讓它過期；
   候選版本不變時直接重用，不呼叫模型；候選版本移動時，只重新執行既有素材，不開新的
   工作階段。config 只透過 `verification.acceptanceRunners` 與 `qa` 欄位綁定 QA，
   修改審查角色、驗證指令或其他設定都不會讓封存與計畫失效。1.4.1 以前封存或規劃的
   QA，在輸入不變時升級後仍然有效。`review` 與 `batch` 會先跑這個不花費的 QA（重用
   封存或重新執行）；需要 planner 或 author 工作階段時只回報（`qa:session-required`），
   不會自行啟動，review 會停在 `qa-required`，直到執行
   `agent-ops qa run --task <id> --yes`。
5. **交付。** `task complete`、Stop completion gate、`worktree finish`、
   `task advance`、run finalize 與 `run land` 都要求這份封存 PASS；兩位審查者在
   `qa-proof` 準則下檢查 QA 的有效性、涵蓋範圍、來源與 fallback 原因，finish 收據
   保存 QA 計畫、報告、執行紀錄、決定與 attestation 的封存副本。

planner 與 author 優先使用和實作者不同的已設定 host；也允許同一 host 的全新工作
階段，並記錄 fallback 原因。只有 Claude 與 Codex 能撰寫素材；agy 只維持唯讀審查。

預設依 `reviewRoles` 中各主機首次出現的順序選擇，並檢查寫入能力。
例如，可在專案的 `qa` 欄位分別指定規劃與撰寫測試的主機順序。

```json
{"enabled": true, "plannerTargets": ["agy", "codex"], "authorTargets": ["claude"]}
```

兩份清單都可省略。設定後會取代該角色的預設清單，不可為空或重複。
planner 可用 `agy`、`codex`、`claude`，author 只可用 `codex` 和 `claude`。
額度不足時只能在該角色清單內切換，恢復暫停的 author 時也會檢查資格。
這些設定只授權 QA，正式 review 仍只使用 `independent-review`。
調整後請檢查專案信任狀態。更新或執行 `--qa off` 時會保留清單供已登記的任務使用。

### Planner 冷卻

重試時會跳過額度已用完的 planner，直到供應商回報的重置時間。
若沒有未來的重置時間，連續遇限時依序冷卻 5、15、30、60、120 分鐘，最多 120 分鐘。
成功儲存有效計畫後會清除該 planner 的計數。QA 會嘗試其他符合資格的主機，
全部遇限就維持阻擋，不會在背景發出付費請求。

內建 CLI 採用任務級冷卻。同一作業系統使用者在相連的 worktree 中，只有任務、planner 主機、模型與推理強度
都相同時才共用這份私有快取。系統無法可靠辨識供應商帳號是否已切換。
若換帳號後要手動清除，請等 QA 閒置，用 `git rev-parse --git-common-dir`
找出 Git 共用目錄，再把其中的 `agent-ops/qa/planner-cooldowns/<task-id>`
移到共用目錄外。這只清除該任務的 planner 冷卻，會保留 QA 控制紀錄、author 和 Run 工作階段。

受信任的規劃執行器若能確認下一次呼叫的帳號和額度池，可實作
`verifiedPlannerQuota(host, model, effort)`，回傳 `accountDigest` 和
`poolDigest` 兩個小寫十六進位 SHA-256 摘要。無法確認時請省略方法或回傳 null。
專案設定不能提供這些值。執行器可用實際模型和推理強度判斷額度池。
只要作業系統使用者、主機、帳號和額度池相同，即使模型不同也會跨專案共用冷卻。
缺少識別資訊或格式不符時沿用任務級冷卻。

到期後第一個實際請求取得重試權，其他專案跳過該主機，直到重試結束或確認程序已退出。
同時發生的首次限額只計一次。重試因其他錯誤失敗時保留原計數。
手動清除前，請等該使用者所有 planner 閒置，再將 `~/.agent-ops/state/planner-pools`
移到狀態目錄外。設定了 `AGENT_OPS_HOME` 時以它取代 `~`。若檔案損壞，請保留原檔供診斷。
快取只包含冷卻與協調重試所需的資料。

## 指令

| 指令 | 作用 |
| --- | --- |
| `agent-ops qa plan --task <id> --yes` | 在獨立唯讀工作階段規劃或重新規劃。對尚未登記、仍在進行中的根 task 會**採用** QA（此後為必要），若實作已開始則標記為**晚**（late）規劃。 |
| `agent-ops qa run --task <id> --yes [--base <ref>]` | 在已 commit 的候選版本上撰寫、匯入、執行並封存；回報真實狀態。 |
| `agent-ops qa show --task <id> [--json]` | 從私有狀態讀取計畫、結果、問題、native 暫停與用量，並列出 owner、可沿用的部分與下一步；也能找到其他 worktree 的 task。不啟動任何模型、host 或 runner。 |
| `agent-ops qa respond --task <id> --question <id> --answer <text>` | 記錄一則真人對 QA 所提問題的回答。 |
| `agent-ops qa stop --task <id>` | 隔離並停止此 task 的一般 QA 寫入者；在明確執行 `qa plan` 或 `qa run` 前不會繼續。隔離 clone 會保留供診斷。 |

`task status`（及其 `--json` 的 `qa` 欄位）顯示 QA 階段、結果（PASS、STALE、PENDING
或 NOT_REQUIRED）、未解決的阻擋問題、待回答問題與阻擋原因，並與 verify 覆蓋率分開。
Office 在房間詳細資料與 QA 狀態看板上以「獨立 QA」顯示同樣內容，和「驗證」分開。
閒置、停止或已結束的 QA 檢視會在一般的兩小時視窗後從 Office 退場；私有紀錄保留。

## 中斷之後

重新執行同一個 `verify --task`、`qa run` 或交付即可。QA 會先確認原程序與程序群組已結束，
再以新的 generation 接管，因此只有一個 controller 能成功。它在執行與封存期間都會登記，第二個會以 `QA_WRITER_LIVE` 被拒絕。仍有效的部分會沿用：目前的計畫、
已儲存的 author 素材及其問題、完成的執行結果或封存證據。只有缺少或過期的部分才重做。
執行中斷時留在 checkout 的素材副本，若未追蹤且內容未變會自動移除；改過的副本屬於你，QA 會停下。

`qa show` 列出 owner（`live`、`exited`、`unidentified` 或沒有）、可沿用的部分與下一步。
人工停止、native 拒絕、同一失敗重複、author 測試始終未就緒，或 author 的 provider 額度用盡且重置時間不明之後，
以及缺少必要環境、由 run 擁有、owner 存活或身分不明時，
QA 都不會自行恢復。額度用盡的 planner 在 `qa show` 所列時間之後才會再啟動；provider 未回報時為五分鐘到兩小時。某一輪未通過時，會列出已存的原因，以及由人處理後要執行的指令；採用哪種處理方式由人決定。已完成或封存的 task 不再執行。若沒有任何 checkout 保有該 task 的合約，
`qa show` 會以 `contract:missing` 回報已存狀態，絕不當成目前的 PASS。若某個 checkout 的 task 狀態無法讀取，則會指出該 checkout。

舊版 `agent-ops` 會拒絕讀取含有已儲存 author 素材的 QA 紀錄，不會因此放棄 owner 或停止狀態。

## 修復、問題與控制

- **`QA_REPAIR_REQUIRED`**：QA 找到可重現的範圍內失敗。QA 不寫產品程式碼。請修正
  產品，用 `agent-ops task pin-finding <task-id> qa:<digest>:<index> --expected-contract
  <hash> --criterion-file <json>` 釘住每個列出的 finding，commit 後再執行
  `verify --task`（或 `qa run`）。重新規劃後仍以原始報告摘要和 finding 索引釘選。
  自動結案需要在不同 commit 上以相同模式、runner 設定、檢查項目、紅燈檢查和
  素材摘要（含 helper 與 fixture）重跑，且可信執行結果為 PASS。在原綁定增加檢查
  或素材會改變證據，額外檢查請另開案例。同 ID、改名或拆分的案例都要完整重跑
  原綁定、維持必測要求，合計涵蓋所有原始 criterion。每個重播案例都要保留
  原本所有 surface ID，前置條件、操作順序與預期結果須逐字一致。即使只改措辭
  也需要另行舉證。規劃者會收到大小受限的原始案例清單。漏列、部分涵蓋或缺少證據
  都會保留阻擋。若因重新規劃換了 author，沒有案例能逐字重跑某個 finding，控制器會自行
  以保存的原始檔案，在基準與新候選版本上重跑原案例，不開啟任何工作階段。只有完整 PASS 才結案。
  FAIL 對該候選版本即為定論；原檔遺失、原檔路徑已被交付內容使用，或結果為 UNKNOWN 時，finding
  都保持開啟。任何一次執行曾在基準上失敗的不變條件測試，都無法證明修復，仍交由獨立裁決。`qa show`、兩輪審查與收據都會列出這些重跑紀錄。每次新封存前，QA 都會依目前候選版本重新核對上次封存以來的
  失敗紀錄。中途未封存的 PASS 無法沿用。
  非阻擋或無關的既有問題，會帶著 QA 來源進入 `agent-ops followup`。
- **`QA_AWAITING_INPUT`**：QA 需要產品決定。agent 只轉述問題；只有真人能用
  `qa respond` 回答。agent 絕不能自行編寫答案，回答也永遠不能豁免失敗或缺少的
  機械證據。空白答案或未填寫的範本（例如 `<你的回答>`）會以 `QA_ANSWER_PLACEHOLDER`
  拒絕，不記錄任何內容。
- **`QA_RUNNER_UNTRUSTED`**：已設定 acceptance runner，但 repository trust 沒有涵蓋它們
  （trust 綁定 config 與 CLI 版本，升級後可能失效）。QA 會在開啟任何 planner 或 author
  工作階段之前停下，而不是在沒有 runner 的情況下規劃。先用 `agent-ops trust status`
  檢查、授予 trust，再重新執行 QA。
- **`QA_SETUP_FAILED`**：計畫所用 runner 的 `setup` 或 `build` 步驟在 author 的隔離
  clone 失敗。不會啟動 author 工作階段，clone 會保留。若 author 作答後才出現這個代碼，表示 runner 的
  test build 或執行指令未安裝；若只有選測案例需要該 runner，則那些案例記為 UNKNOWN。修正環境或 runner 後再執行 QA。
- **`QA_AUTHOR_SELF_TEST_STOPPED`**：author 自己的素材仍無法執行。author 開始前，
  controller 會在它的 clone 安裝並建置一次；author 作答後，controller 在同一 clone
  對候選版本執行每個計畫中的機械檢查。通過或斷言失敗都會接受；語法、import、收集、
  缺少檢查、缺少檔案與未宣告檔案的問題，以及逾時或沒有可用結果的執行，都退回同一工作階段
  （清單過長時放在 clone 內的檔案）；author 建立但被 Git 忽略的檔案也算未宣告，
  因為正式 clone 不會有它。連續兩次修正沒有進展，或總共三次修正，
  QA 就會停止並保留 clone 與診斷，暫停後恢復也不重新計數；若只剩選測案例有問題則照常提交，
  該案例記為 UNKNOWN。只有明確執行 `qa run`
  才會啟動另一個 author。自測永遠不是證據：基準與候選仍在各自乾淨的 clone 執行。
  自測與正式執行相同，都以 controller 的權限執行 author 的程式；clone 不是沙箱。
- **`QA_NATIVE_DENIED`**：native host 拒絕規劃或撰寫動作。規劃會保留拒絕、清除目前
  plan 指標並關閉自動續跑；舊的不可變 plan 與歷史仍保留。須先釐清授權，再明確執行新的
  `qa plan` 或 `qa run`。沒有 native 拒絕的空規劃回應是 `QA_PLAN_NOT_RUN`，不會誤報為
  無效 plan 資料。Claude 作者在某個工具呼叫被拒後仍成功完成，不算拒絕：產出照常匯入與
  檢查，被拒的工具會記為它所撰寫各案例的觀察。
- **受阻**：觀察到缺少的必要環境（`environment:<name>`；unknown 不阻擋）、native 拒絕或 provider 限制，或
  同一語意失敗連續兩輪沒有進展。請修正原因；QA 不會安裝工具，也不會更改 trust 或設定。
- **絕不**為了讓 QA 通過而修改、弱化或刪除 QA 素材、斷言或需求。

## Native run

在 `agent-ops run` 中由 supervisor 擁有 QA：根 task 在 advisory 之後取得計畫，
finalize 或 land 會在整合後的候選版本執行 QA。`qa plan`、`qa run` 與 `qa stop`
會以 `QA_NATIVE_OWNED` 拒絕並指出該 run；`agent-ops run stop <run-id>` 也會停止它的
QA 寫入者。run agent 以 `action=question` 轉述 QA 問題；真人用 `qa respond` 回答，
再用 `run respond` 讓 run 繼續。部分 `run land` 只證明實際落地的 task 與其相依，
永遠不代表整個目標完成。

## 費用與用量

QA 沒有總時間或總輪數上限（no total cap）；只要有進展就會繼續，既有的停止控制、
provider 限制與指令期限仍然有效。規劃與撰寫是真實的 Claude/Codex 工作階段，會消耗
provider 額度與費用。用量只記錄 host 回報的數字；未回報的一律是 `UNKNOWN`，不估算。
`qa show` 與 `task status` 不花費任何額度。

## 相容性

既有原始 config 沒有此欄位時，仍關閉直到 managed init/update 設定支援的平台預設。
明確 OFF 保持新 task 不登記；既有與已完成 task 的契約、證明及 hash 不會回溯改動。QA 資料是附加的：
config 的 `qa` 欄位、task 的 `qa` 綁定、QA finding 釘選，以及收據中的 QA 證明。
舊版 CLI（1.3.x 及更早）可能拒絕這些資料；有已登記 task 的專案請勿降版。私有 QA
狀態存放在 Git common directory（`agent-ops/qa/`），經過遮蔽，且不進入 source
fingerprint。

## 測試收集與續跑

Runner 必須能收集新撰寫的素材。本 source repo 提供 `node tests/qa/acceptance.mjs`，
讀取 `tests/qa/independent/**/*.check.mjs` 匯出的 `checks` 物件（穩定 ID 對應斷言函式）。
在此開啟 QA 前，以正常 config／trust 預覽設定 generic acceptance runner。缺少 check、
重複 ID、import 失敗與符號連結都不會通過。

重新規劃會取得有上限的歷史 controller 結果與真人回答，附原版本與參照，僅作不可信資料。
歷史回答不會回答新計畫，也不是目前證明。被拒的 planner 輸出經遮罩後保留在私有
`planning-diagnostics/`；舊計畫與失敗紀錄不會被清除。

唯讀 planner 檢查已安裝瀏覽器等外部條件。程序啟動、loopback 連接埠、暫存 profile 與
runner 的 CDP 傳輸屬於執行前提，必須由可信測試實際驗證；失敗仍是 UNKNOWN 或 FAIL。
planner 觀察到缺少的必要環境會阻擋交付；唯讀規劃無法探測的環境（已安裝的 toolchain、
桌面 GUI session）記為 unknown，不阻擋：mechanical case 由執行證明，nonmechanical case
從不執行。同一 runner 的多個 binding 各自保留確切素材 digest
與自己的 baseline／candidate 執行配對。

兩個最終 reviewer clone 都會取得原始封存 QA artifacts 與可信 replay 證據，放在有大小
上限與 hash 檢查的 bundle，由 review manifest 的 `qaProofs` 索引；每個 QA 素材的原文另以
`.agent-ops/tasks/qa-material/<digest>` 提供（列在 `qaProofs[].materials`）。歷史決策與目前封存
證明分開；`executionTaskContracts` 對應 verifier evidence 的 hash，完整 task 與 QA 契約
仍綁定交付。證據缺失、變更或超出上限會阻擋 review，不以摘要替代。

所有獨立 QA case 都使用 task 建立時的固定 baseline，review manifest 以 `qaBaselines`
揭露。criterion 可為一般 task verifier 釘選不同 baseline，但不會覆蓋 QA baseline。
invariant 必須在 baseline 與 candidate 都通過。請按檢查 ID 逐項從基線讀到候選版本。
兩端都是 PASS 代表該項檢查通過。
PASS 轉 FAIL 是新回歸，即使選測也阻擋交付。
同一項 invariant 檢查在兩端都因斷言失敗時，報告會在該案例下保存待獨立裁決的紀錄，
列出 runner、檢查 ID 和兩端的執行參照。即使是選測，裁決前仍阻擋封存。
其他檢查的新回歸也會繼續阻擋交付。舊報告仍可讀取。封存時 QA 會根據原始執行紀錄
重新核對。證據缺失、人工回答或重新規劃時移除案例，都不能豁免這項失敗。
若舊封存涵蓋兩端都失敗的檢查，也不能重用。

遇到待裁決項目時，`qa run` 和 `verify` 會自動請已獲 `independent-review` 授權、
且與開發者不同的主機，開啟全新的唯讀工作階段進行獨立裁決。這可能產生模型費用。
審查者會在隔離的候選版本中檢查測試素材。`qa show` 會列出各項檢查的分類、原因
和位置，查詢時不呼叫模型。計畫、候選版本、素材、兩端執行證據及審查授權都不變時，
可以重用有效裁決。零額度模式不會啟動裁決工作階段。

若另有回歸，QA 會列出該回歸的修復 pin。釘選無法解除待裁決項目的阻擋。重複失敗達到停止門檻後，即使裁決中斷，也不會自動重試。

裁決區分產品修復、測試修正、既有缺陷、需要人工決定和證據不足。
模型的回答不能自行結案、豁免回歸或封存交付。單靠釘選也不能解除兩端失敗的阻擋。
缺少授權或回答無效時，QA 仍會阻擋交付。技術修正仍需獨立的機械驗證證據。

原裁決為 `test-correction` 時，可透過 `qa plan --replan` 說明原因並保留整份案例清單與模式。
僅有一項兩端失敗的 invariant、單一檢查和單一私有測試檔時，才可走這條結案流程。
新作者須修正原檔，保留操作和預期要求。修正版必須在任務基準、原失敗提交
（以 candidate 階段執行）和目前候選版本全部通過。系統會另開獲授權的唯讀工作階段，
比對兩份測試，確認等價性並記錄原因和修正檔案行號，可能產生額外模型費用。
此流程不提供豁免。報告與審查摘要會保留兩次裁決、原報告參照與重播證據。缺少證據、舊執行未記錄提交身分、
混合失敗、改變情境或裁決不明時，均無法透過此流程結案。

換版後舊封存失效。計畫、測試內容、範圍與審查授權不變時，QA 在基準與新候選版本
重跑修正版並通過後，可沿用有效裁決。新報告會直接連回原始比對紀錄並保留歷史重播證據。
零額度模式不會另開付費比對。比對若因供應商限額等原因中斷，
自動 QA 會停止，明確執行 `qa run` 才會重新比對。遭否決的測試在重新規劃並改用不同測試前，
後續執行都沿用否決結果，即使比對期間候選版本已變動，或先前曾有比對核准過也一樣。
修正版若在基準或原失敗提交上失敗，也會留下紀錄，重跑 QA 無法清除。
原測試日後在兩端都通過，同樣不能讓自己的 finding 結案，重新規劃後也一樣。任何一次執行曾在基準上失敗
都算，包括控制器自行重跑原案例的那次。

請在診斷後立即重新規劃。若原測試先在另一個提交上再次失敗，任何修正都無法同時回應兩次失敗，
finding 會維持阻擋。

必要環境未確認時，測試修正流程會維持阻擋，
一般 QA 仍將未知環境列為提示。

封存後若目標、契約、範圍、政策或設定改變（例如將後來的 finding 釘選為新條件），
只要結案證據仍完整，已封存的測試修正即視為已結案。QA 會對新範圍重新規劃、撰寫並執行全部測試，
不沿用先前裁決。最終審閱者仍會在 `closedCorrections` 看到該次修正，
其證明也保留在審閱資料與收據中。證據遺失或出現矛盾時，原 finding 會再次阻擋。

FAIL 轉 PASS 需要重新確認分類，
維持 UNKNOWN。執行不完整時無法證明通過或判定新回歸。即使基線未知，
候選版本可信的斷言失敗仍記為 FAIL。必測案例通過後才能封存。
每項未通過的檢查都有註記，列出 runner 與檢查 ID，將基線和候選版本各自的
狀態標在階段名稱旁，並說明下一步。例如
`qa-runner invariant baseline PASS -> candidate FAIL (blocking regression): stable-name.`
表示 `qa-runner` 執行的 `stable-name` 出現新回歸。已知的阻擋性失敗或必測證據不足
仍會阻擋封存。註記不提供豁免，也不代表已完成裁決。
