# 審查

English source version: 2026-11-08. Revalidate: when the English specification changes.

## REVIEW-CRITERIA-001

- Trigger: 正式 task 的 criteria 就緒、尚未開始實作。
- Action: 等待一輪限定範圍的 advisory，由 writer 記錄採納或拒絕理由。
- Evidence: 私人快照報告與安全 local 狀態／用量 log；不產生完成證明。
- Positive: `依建議改寫 criterion；該次 revise 自動重跑一輪 advisory 並顯示新建議。`
- Negative: `每次 revise（包含只改 surface）都重審，或把建議當正式 PASS 證明。`

每個正式 task 建立入口（含 DEBUG、replan 新子任務及 native run root/child）MUST 在首次實作前等待一輪獨立 criteria advisory。使用設定的 independent-review target 與全新 session，優先選擇不同於 host 的 target；只提供原始 goal、指派 intent/covers、criteria、去除 excluded 與 dismissed 的 surface audit，以及 verification 設定（required verifier id 與 acceptance runner 的 id/adapter；無法載入設定時為 null），並在空白暫存工作區執行。提示同時說明每個 task 2–5 條 criteria、每個 required verifier 都已套用到具 typed acceptance 的 criterion，以及 check binding 需要已列出的 runner。MUST NOT 掃描 repository 或跑測試。缺 goal 須明示資訊不足；子任務只對指派範圍判完整性。材料是否存在、是否載入產品程式留待實作驗證；有理由的 review-only 條件合法。

符合路徑的 escape lessons 與已採用的本機學習經驗也可作為 data-only context。本機經驗有版本，範圍限於該 repository 及實際證明它的 CLI、模型與 effort，私存確切載入版本及模型自報用途。這些提示可協助提出建議，但不提供 verify 或完成證據。僅更新 library 不會使既有 attempt 失效或自動重跑；新 attempt 或明確 rerun 才讀取目前內容。詳見`docs/zh-TW/guides/learning.md`。

advisory 不設 agent-ops 執行 deadline、stall cutoff 或 token budget。provider 限制、真正啟動／認證／輸出錯誤與人工取消仍有效。錯誤回報 NOT_RUN 後可繼續；人工取消保留 task 並 MUST 停止實作。native 審查程序仍受註冊與停止機制管理。一般獨立 verify 與正式雙輪 review 的既有時間限制及 gate 保持有效；已認證 run 的工作不設工作或靜默硬期限，仍保留所有證據 gate 與取消機制。

task 建立回應呈現建議與私人報告位置。writer 自行判斷採納，透過 task revise 記錄採納及拒絕理由（可用相同 criteria 修訂記錄拒絕建議）。需求歧義或擴大範圍才向使用者澄清。報告綁定 task／goal／criteria／surface 快照，並記錄觸發來源（`create`、`rerun` 或 `revise`；舊報告沒有此欄位）。goal、intent、criteria 或指派範圍改變後，status 與 revise 顯示報告已過期；只改 surface 時報告仍視為最新。第一次讓目前報告過期的已儲存修訂，若該報告本身不是 revise 觸發，MUST 等待一輪自動的新審查（觸發來源 `revise`）並顯示建議；不論該輪完成、回報 NOT_RUN 或被取消，修訂都會保留。之後的修訂 MUST NOT 自動重審，直到明確 rerun 為止。重複初審請求重用第一次嘗試，包含 NOT_RUN；除了那一輪自動審查，只有明確執行 `agent-ops review --criteria --task <id> --rerun --yes` 才開始新的一輪。省略 --rerun 時讀取／等待目前嘗試。

詳細報告經遮蔽後私存：最新一份與鎖定檔在 `.agent-ops/reviews/criteria-<task-id>.json`，每一輪另存於 Git common dir 的 `agent-ops/criteria-advisory/<task-id>-<attempt-id>.json`，worktree 移除後仍保留（無法解析 common dir 時改存 `.agent-ops/reviews/criteria-<task-id>-<attempt-id>.json`）；local log 只記狀態、耗時、數量、可得用量及報告參照。CLI 呼叫數與 provider 模型呼叫數分開，後者可能未回報。報告／log 故障 MUST NOT 回滾 task 或偽造證據。advisory 產物 MUST NOT 滿足 verify、正式 review 或 finish。

## REVIEW-INDEPENDENT-001

獨立審查者 MUST 只收到包含請求、條件、產物參照與證據要求的最小 packet。

- Trigger: 多步驟變更到達審查 checkpoint。
- Action: 有記錄時在 request 帶入使用者同意的 task 意圖；排除隱藏推理、原始 log 與憑證。
- Evidence: 可見 packet keys 與產物參照，且不含敏感內容。
- Positive: `Packet 包含已記錄的 task 意圖、條件、檔案與證據要求。`
- Negative: `轉送完整 session transcript 與環境。`

大型 surface audit（含完整修訂歷史、discovery 與 post-block exclusions）可使用 digest-bound reference，指向已驗證 snapshot 契約 manifest 中正規化後完全相符的資料。兩輪審查都必須讀取完整 manifest surface。修訂歷史過長、會讓 manifest 超過上限時，重複的條件與證據路徑各只在 `revisionRows` 存一次，各次修訂改列索引，內容不會刪減。獨立 QA 資料若仍放不下，會完整存入 manifest 的 `qa` 欄位並以相同方式引用，兩輪審查都必須在該處讀取。64 KiB inline packet 與 512 KiB manifest 上限仍有效；小型及舊版 packet 保留 inline 資料。

## REVIEW-RESULT-001

審查結果 MUST 保留 PASS、FAIL 或 NOT_RUN，且 MUST NOT 把 NOT_RUN 轉成 PASS。

- Trigger: 審查 CLI 缺少、未登入或 quota 不足。
- Action: 回傳 NOT_RUN、可複製 prompt 與限制原因。
- Evidence: 結果列出 harness、設定的 model 或限制、effort 與原因。
- Positive: `NOT_RUN：需要登入；prompt 可複製。`
- Negative: `沒有審查執行，仍標示 PASS。`

## REVIEW-HARNESS-001

完整 review MUST 使用 configured independent-review target selection；review
指令 MUST NOT 接受單次 harness override。

- Trigger: 執行 `review`。
- Action: 解析設定的 targets，規劃恰好兩個全新 session。
- Evidence: argument parsing 拒絕 `--harness`；`init --review-target` 仍是設定入口。
- Positive: `review --task <id> --yes` 回報設定的 `plannedTargets`。
- Negative: `review --task <id> --yes --harness claude` 改變 reviewer 集合。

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

明確設定政策時，checkpoint MUST 同時綁定政策、開發主機身分和有序的目標清單。
未設定時沿用原本的綁定方式。

## REVIEW-READONLY-001

review target MUST 以其自身的唯讀機制啟動；沒有唯讀機制的 target MUST 被跳過，而非在無沙箱狀態下執行。

- Trigger: 為已設定的 target 組建 review invocation。
- Action: 傳入 `-s read-only`（codex）、`--sandbox --mode plan`（agy）或 `--permission-mode plan`（claude）；agy 必須在一次性 repository clone 中執行；其餘 target 視為不合格。
- Evidence: spawn 出的 argv 含該 target 的唯讀旗標。
- Positive: `agy 使用 sandboxed plan mode；opencode 仍不合格。`
- Negative: `信任 prompt 能阻止審查者修改檔案。`

每次 review 都 MUST 使用全新 session（`sessionIsolation: "fresh"`）並在
disposable repository clone 中執行。同 target pair 仍因 session 與 clone 全新而
具獨立性。不得 resume 開發 session 作為獨立審查。

Capability 與模型啟動進度即使在 JSON 模式也寫到 stderr；reviewer 原始輸出仍
維持 bounded capture，不直接串流。SIGINT 或 SIGTERM 會中止 active process
tree，不 fallback、不寫 attestation；timeout 保留獨立 NOT_RUN reason，不得被
扁平化為 `missing-cli`。

## REVIEW-CHAIN-001

agy 在生成期間可能完全沒有輸出。review 與接續回答 MUST NOT 僅因沒有輸出而
被取消；設定的單輪 timeout 與呼叫者取消仍然有效。

兩輪 MUST 依序為必要審查與反駁複審，兩輪都必須通過。有效 FAIL MUST 立即停止。

明確設定 `independence` 時，只有供應商因額度不足拒絕呼叫且未收到審查答案，
才可替換 reviewer。本次審查會排除已遇限的供應商，對剩餘目標套用原政策。
每次替換都開全新的唯讀工作階段，沿用原截止時間。第二輪遇限時，保留第一輪
PASS 並重新核對來源。原生恢復會綁定原始審查請求、驗證證據、政策與模型設定，
再重播替換歷程核對實際 reviewer。`quotaAttempts` 記錄所有額度拒絕，包含無人可替換時的最後一次。
`attempts` 保留兩輪判定，`plannedTargets` 列出最終組合。
FAIL 是終局結果。權限拒絕、登入錯誤、格式錯誤、逾時或取消都不能觸發替換。
沒有符合政策的組合，或未明確設定政策時，遇限就回報 NOT_RUN。

- Trigger: 第一個 target 不存在、未登入、不可用或回傳 malformed report。
- Action: 回傳含第一個 attempt 診斷的 NOT_RUN，不啟動第二個 session。
- Evidence: `attempts` 有第一個 diagnostic 且沒有第二個 attempt。
- Positive: `primary permission-denied` 是終局 NOT_RUN。
- Negative: `必要 reviewer 沒跑成後仍啟動第二個 target`。

## REVIEW-ADVERSARIAL-001

PASS MUST 交給第二個規劃的 target 嘗試反駁，且反駁成立時 MUST 使整體判定為 FAIL。

- Trigger: primary target 回報 PASS。
- Action: 將前一份 report 以不可信資料交給該 target 並要求它反駁；反駁成立即回報 FAIL，且無論結果都記錄為 `adversarial`。
- Evidence: `adversarial` 記載挑戰者與是否反駁成立；未能產出 report 的挑戰者則記錄在 attempt 清單。
- Positive: `codex 判 PASS，claude 找到 blocking 缺陷，整體判定 FAIL。`
- Negative: `為了讓複查看起來有效而編造反駁。`
- Note: 只有一個設定 target 時，會在全新 session 再呼叫同一 target。FAIL 已是終局，不再複查。
- Note: 有 surface 的 task，第二輪也會在 `surface-coverage` 下搜尋未列出的 surface 與情境：檢查六個固定情境維度，並找出變更有分支、`stateSpace` 卻沒列出的值；每個軸向最多可新增 3 個 `git grep -F` 查詢，另外可針對 discovery 因太通用而略過的衍生查詢（prompt 會列出它們與命中數）總計最多再跑 3 個。prompt 也會依來源列出超過每類 400 個上限、從未搜尋的衍生查詢數量。第一輪重放記錄的查詢並閱讀每個列出的 `valueChanges` consumer；這是「不要普查 repository」唯一的例外。
- Note: 兩輪也都會在 `surface-coverage` 下判定被觸發的逃逸 lesson：與改動矛盾的 `na` 理由，或改動沒有實作的 `applies` 行為，都是 blocking finding（[EVIDENCE-ESCAPE-003](acceptance-and-evidence.md#evidence-escape-003)）。

## REVIEW-ORIGIN-001

不是本次變更造成的缺陷 MUST NOT 擋下變更；MUST 以 `origin: "pre-existing"`、`blocking: false` 回報，並流入 followup ledger。

- Trigger: reviewer 在審查閱讀過程中碰到缺陷。
- Action: 只有當缺陷在 base 以相同形式存在，且本次變更沒有引入、暴露、加劇或依賴它時，才標為 pre-existing。只回報正常閱讀路徑上碰到的缺陷；不主動搜尋舊問題。
- Evidence: report validator 拒絕任何 severity（包含 critical）的 pre-existing finding 帶 `blocking: true`。沒有 `origin` 的 finding 視為 introduced。在新的 reviewer 回答中，introduced finding 的 severity 與 blocking 不一致時會被正規化並留下 progress note，而不是拒絕：critical 改為 blocking；minor 改為不 blocking，若它連結任一 FAIL criterion 則改為 important。被正規化為 blocking 的 finding 會移除它對 PASS criterion 的連結。finding location 引用兩份 inspected 檔案清單都沒列出的安全路徑時，該路徑會補進 `supportingFilesInspected` 並留下 progress note；reviewer 漏列的範圍內 changed file 仍是 scope 不符。審查結束後，finding 有引用的 supporting 路徑可以不存在，但仍不得是符號連結或離開 repository。已儲存的 report 與 followup clarification 仍以嚴格規則驗證。已交付 PASS 的 nonblocking finding 照舊進入 followup。
- Positive: `未改動 helper 裡的 critical injection 標為 pre-existing、nonblocking，並收進 followup。`
- Negative: `未改動檔案中的 caller 因本次變更而壞掉，卻因為那幾行沒被修改就標為 pre-existing。`

## REVIEW-RESIDUAL-001

Residual risk MUST 是維護者需要採取行動的事；沒有 residual risk 的 report 也有效。

- Trigger: reviewer 填寫 `residualRisks`。
- Action: 寫明觸發條件與後果。不列本次變更沒有改動的行為。無法檢查的內容寫進受影響 criterion 的 evidence。
- Evidence: 兩輪 review prompt 都載明這條規則；followup 評估不使用 residual risk，其 prompt 載明該規則優先。report 格式不變；已交付 PASS 的 residual risk 照舊進入 followup。
- Positive: `重試期間 lock 過期會讓同一列寫入兩次；啟用重試前要加上防護。`
- Negative: `歷史紀錄仍然只保留十筆，和以前一樣。`

## REVIEW-ROUNDS-001

同一個 task 的 contract 文字 review 失敗三次後 MUST 停止，要求換方案，而不是再修一輪。最近一次 PASS 之後第二次停止時，由使用者決定。

- Trigger: 對某 task 執行 `review`（直接執行，或經由 `batch`、`task advance`、run），且該 task 目前的 contract 文字在最近一次 PASS 之後已有三份以上 FAIL report。contract 文字指 goal、title、intent，以及每個非 pinned finding 的 criterion 的 id 與 description。
- Action: 在解析 scope 或啟動任何 reviewer 之前回傳 NOT_RUN `round-cap`，並印出完整指令。第一次：寫下幾次失敗的修正共同依賴的前提並直接驗證它，再用 `task revise --approach-file` 記錄 `{"premise", "test", "approach"}`，或修改 contract 文字。第二次起：先記錄打算採用的做法，把記錄過的做法與未解決的 finding 給使用者看，請使用者選擇：再允許三次失敗的 review、拆分或縮小範圍、或停止。只有使用者允許再審時才執行 `allow-review --task <id>`。
- Evidence: 只改 surface、origin、設定綁定、check binding、baseline、pin 或只寫 reason，都不會重新計數；文字改回舊版時沿用舊版已累計的次數。NOT_RUN report 不計入，同一份原始碼在同一份 contract 下只算一次：什麼都沒修訂就重審不增加次數，只改 surface audit 後再次失敗則會增加。對同一份原始碼重審會取代它的 report，但會把先前的結論保留在新 report 裡，所以 FAIL 與 PASS 都不會被遺忘。approach 記錄不會讓驗證 evidence 與獨立 QA 失效。`allow-review` 在第二次停止之前、該次停止尚未記錄 approach 時，以及由 run worker 執行時，都會被拒絕；run 的情況由使用者在該 worker 的 worktree 自行執行。在 agy 與 Claude Code 上，completion gate 的 PreToolUse hook 會把它變成對使用者的詢問；其他 host 或關閉 gate 時，只靠這條文字規則約束 agent。較新的 PASS 會讓一切重新開始。上限是常數，不是設定項。
- Hint: 同一個 criterion 在連續兩次有結論、原始碼不同的 review 都失敗時，結果會列出該 criterion 與兩次的 finding，並要求寫下共同前提。它不會擋下任何動作。
- Positive: `第三次 FAIL；agent 驗證幾次修正共同依賴的前提，記錄另一種設計後再審。`
- Negative: `每次 FAIL 後只修訂 surface audit，每個 finding 修一個 commit，一路審到第七次。`

## REVIEW-HOST-001

Host 缺少 network 或 loopback 能力時，MUST 在任何 reviewer invocation 前
fail closed。

- Trigger: host 宣告 network disabled 或 loopback probe 失敗。
- Action: 回傳 `REVIEW_NOT_RUN / host-required` 與 host restriction。
- Evidence: `attempts` 為空，沒有 target preflight 或 reviewer process 執行。
- Positive: 可信任的外部 host runner 在任何 reviewer invocation 前，以兩項能力啟動同一指令一次。
- Negative: 把 child login error 當作 authenticated reviewer 不可用的證明。

Managed host 規則要求在第一次呼叫前完成這個 handoff。repository 不提供
permission bypass。外部 host runner 不可用時，結果 MUST 保持 NOT_RUN，不得
製造 PASS。

## REVIEW-EVIDENCE-001

完整 PASS MUST 在寫入 attestation 前具備 primary report、adversarial report、
兩個帶 fresh session ID 的 PASS attempt、穩定 source fingerprint，以及私密且
有大小上限的 report artifact。artifact 或 attestation 寫入失敗 MUST 回傳 NOT_RUN。

- Trigger: reviewer chain 得到 PASS verdict。
- Action: 寫入 attestation 前驗證兩份 report、兩個 fresh attempt、source
  fingerprint 與私密且有大小上限的 artifact。
- Evidence: attestation 與 artifact 的 task、host、targets、session IDs、report
  digests 及 source fingerprint 完全一致。
- Positive: 完整 pair 寫入 artifact 與相符的 PASS attestation。
- Negative: 不完整 PASS 或 evidence 寫入失敗會降為 NOT_RUN。

## REVIEW-CONTRACT-001

違反回覆約定的回應 MUST 回報為 NOT_RUN，而非 FAIL。

- Trigger: 審查者遺漏、重複或憑空新增 criterion，或給出空白 evidence。
- Action: 以 reason `unparseable-output` 回報 `NOT_RUN`，不寫入任何 evidence，並保留 FAIL 表示「經審查判定不合格」。
- Evidence: 結果的 reason 能區分協議違規與判定結果。
- Positive: `NOT_RUN：unparseable-output；缺少一條 criterion。`
- Negative: `因為模型的 JSON 格式錯誤就記錄一次失敗的審查。`

## REVIEW-TREE-001

`task advance` MUST 在呼叫 finish 前，讓同一個整合後候選版本通過 parent 與所有子 task 的 criteria。

- Trigger: session 有 parent task 與一個以上由 subagent 擁有的子 worktree。
- Action: 將各子 task 的開工前意圖及已提交程式碼匯入協調者候選 worktree。所有 task 的必要 verifier 使用相同最終 base 與 source fingerprint。執行 `review --task <parent-id> --tree --base <final-base> --yes`，把唯一化的 criteria 與意圖交給現有兩輪獨立 reviewer；每個 task 都保存指向完整全樹報告的 task-bound 證明。
- Evidence: 最終收據包含完整 task tree、意圖、source fingerprint、驗證證據、兩份 reviewer 報告、review 模式與剩餘風險。
- Positive: `parent 兩項、兩個子 task 各三項 criteria，在整合候選版本上由同一組兩輪 review 覆蓋全部八項。`
- Negative: `只 review parent，就 finish 尚未在整合版本檢查 criteria 的子 worktree。`

只有 `NOT_RUN / scope-too-large` 可以退回各 task 各自完整的兩輪 review。實質 FAIL、缺少驗證證據、reviewer 無法使用或其他 NOT_RUN 都阻擋 finish。Target 移動時，`task advance` 最多 rebase 並重做整套最終門檻一次。收據在目標分支移動前寫入主 checkout 的 `.git/agent-ops/receipts/` 並讀回檢查；保存失敗禁止合併。合併前晚到的 target 移動會被拒絕，以便重做最終證據。合併後清理失敗則回報為部分完成，不宣稱 finish 成功。

## REVIEW-SHOW-001

使用者 MUST 能從主 checkout 檢視最新候選版本已保存的兩輪 reviewer 報告，而不啟動新審查。

- Trigger: 對 active 或 finished task 執行 `review show --task <id>`。
- Action: 顯示完整、已遮蔽敏感資訊的結構化第一輪與第二輪報告，包括每項 criterion、finding、已檢查檔案與剩餘風險。全樹審查成功時只顯示一次共用報告；逐 task 退回時依 task 分組。Finished 收據必須對照 Git note digest 驗證。候選版本改變後，應明示目前版本尚未審查，不得顯示舊 verdict。失敗或未執行的輪次需明確指出缺少的報告。`task advance` 通過時摘要具體非阻擋發現與風險，失敗時顯示可取得的報告細節。
- Evidence: 唯讀指令不呼叫 reviewer，輸出綁定 active fingerprint 或 finished 收據。
- Positive: `finish 後從主 checkout 執行 review show，可看到最終候選版本的兩份完整報告與剩餘風險。`
- Negative: `新增 commit 後仍將上一個候選版本的 PASS 顯示為目前結果。`

## REVIEW-BATCH-001

批次審查 MUST 只涵蓋指定 parent 的 active 子 task 以及 parent 本身。

- Trigger: 執行 `batch --parent <task-id>`。
- Action: 依建立順序選出 parent 的 active 子 task，再加上 parent。排除 archived、已完成的 task 與屬於其他 parent 的 task。未知 parent 以 `BATCH_PARENT_NOT_FOUND` 拒絕，非 active 的以 `BATCH_PARENT_NOT_ACTIVE` 拒絕。
- Evidence: `data.tasks` 依序列出的正是這些 task id。
- Positive: `兩個 active 子 task 與 parent 被涵蓋；archived 的子 task 不在內。`
- Negative: `不論 parent 為何，涵蓋 worktree 內所有 task。`

## REVIEW-BATCH-002

每個 task 的 base MUST 依序取自明確旗標、該 task 已記錄的 review base、worktree base。

- Trigger: 決定批次中某個 task 驗證與審查所用的範圍。
- Action: 子 task 用 `--base`，parent 用 `--parent-base`；否則用該 task 已記錄的 `reviewBase`；再否則用 worktree base。都沒有時回報 `BATCH_BASE_UNKNOWN`。
- Evidence: `data.tasks[].base` 指出每個 task 使用的 base。
- Positive: `重跑時沿用每個已 PASS task 記錄的 base，fingerprint 與 attestation 仍然吻合。`
- Negative: `把 --base 套到 parent，或在不知道 base 時退回 HEAD。`

## REVIEW-BATCH-003

驗證 MUST 一次只跑一個 task，每個 task 的審查 MUST 在它自己的驗證通過後立刻開始，同時進行的審查 MUST NOT 超過 `--width`（預設 2）。

- Trigger: 批次中的 task 需要驗證與審查。
- Action: 先對每個 task 跑 review 會跑的 surface gate；被它擋下的 task 記為 review `NOT_RUN` 並附 surface 原因，不驗證也不審查。已有 fresh PASS evidence 的 task 略過驗證，判斷方式與 review 預檢相同。其餘串行驗證。task 驗證通過後立刻開始它的審查。驗證失敗的 task 不開審查，其他 task 繼續。
- Evidence: `data.tasks[].verify` 為 `skipped`、`PASS`、`FAIL` 或 `not-run`（被 surface gate 擋下），驗證失敗的 task 沒有 review。
- Positive: `task A 審查的同時驗證 task B。`
- Negative: `同時跑每個 task 的完整測試。`

## REVIEW-BATCH-004

暫時性的 NOT_RUN MUST 讓其餘審查的 width 降為 1 並只重試一次，其他結果 MUST 為最終結果。

- Trigger: 批次中的某個審查回傳 NOT_RUN。
- Action: 原因為 `probe-failed`、`stalled`、`timeout`、`quota-exhausted` 或 `network-unreachable` 時，讓所有尚未開始的審查 width 降為 1，並在其餘審查結束後，單獨重試該 task 一次。其他原因不重試，不重試第二次，width 也不再升回。
- Evidence: 被重試的 task `review.retried` 為 true，第二次暫時性 NOT_RUN 仍是 NOT_RUN。
- Positive: `task A 的 probe-failed 使 width 降為 1，A 在其他 task 之後再跑一次。`
- Negative: `對 host-sandboxed 不斷重試直到通過。`

## REVIEW-BATCH-005

來源變動或程序被中斷時，批次 MUST 停止。

- Trigger: HEAD 或工作樹與批次開始時不同，或程序收到 SIGINT 或 SIGTERM。
- Action: 開始前要求工作樹乾淨，每個步驟前檢查 HEAD 與工作樹。發現變動時，中止進行中的審查，不再開始新步驟，並把每個未完成的 task 回報為 `aborted`。訊號以 130 或 143 結束。
- Evidence: 每個未完成的 task 其 `data.tasks[].aborted` 為 true。
- Positive: `批次進行中發生 commit 就中止，未完成的 task 標示 aborted。`
- Negative: `讓進行中的審查對已不吻合的 HEAD 跑完。`

## REVIEW-BATCH-006

批次 MUST 在探測成功時對每個審查 target 最多探測一次，且 MUST NOT 快取失敗的探測。

- Trigger: 批次中的審查需要 target 預檢。
- Action: 同時進行的審查共用進行中的探測，成功的答案在批次剩餘期間保留。失敗的答案丟棄，讓 task 的重試再探測一次。
- Evidence: 多個審查的批次每個 target 只探測一次，失敗後的重試會產生新的探測。
- Positive: `五個審查共用一次成功的 agy 探測。`
- Negative: `快取 probe-failed 並拒絕其餘所有 task。`

## REVIEW-BATCH-007

批次結果 MUST 回報每個 task 的結果，且 MUST 僅在每個 task 都通過時以 0 結束。

- Trigger: 批次結束。
- Action: 回傳 `BATCH_RESULT`、`BATCH_FAILED` 或 `BATCH_NOT_RUN`，`data.tasks[]` 含每個 task 的 id、base、驗證狀態、審查狀態與原因、`reused`、`retried` 與 `aborted`，不含完整報告（報告留在 `.agent-ops/reviews/`）。全數通過以 0 結束，任一審查或驗證失敗以 1 結束，其餘以 2 結束。`batch` 的啟動方式與 `review` 相同：需要 `--yes` 與 trust，且適用 REVIEW-HOST-001。
- Evidence: envelope code 與 exit code 與各 task 的結果一致。
- Positive: `一個 FAIL 與一個 NOT_RUN 以 1 結束，先處理缺陷。`
- Negative: `仍有 task 是 NOT_RUN 卻以 0 結束。`

## REVIEW-WAIT-001

`verify`、`review` 與 `batch` MUST 在開始前告訴代理如何等待，代理 MUST 以一次阻塞步驟等待每個指令。

- Trigger: `verify`、`review`（不含 `show` 或 `--criteria`）或 `batch` 開始。
- Action: 在任何工作前於 stderr 印一行：若 `<git-common-dir>/agent-ops/durations.json` 記有該指令的耗時，寫出上次的分鐘數；否則只印等待指引。使用 `--json` 時不印，讓合併 stdout 與 stderr 的呼叫端仍能從最後一行讀到 envelope。指令返回時以暫存檔改名寫入耗時毫秒。此檔僅供顯示、所有 worktree 共用、絕不作為證據，任何讀寫失敗都被忽略。受管理規則寫明各 harness 的等待方式：Claude Code 以 `run_in_background` 執行並等待完成通知，AGENTS.md 主機睡眠一次約等於印出的時間，agy 執行一次阻塞呼叫；等待期間不發只有狀態的訊息。只有沒有印出時間或主機無法阻塞時，才交給小 context 的子代理等待。單一 task 也可用 `agent-ops batch --parent <task-id> --yes`，證據過期才驗證，接著審查，一次完成。
- Evidence: stderr 有等待行；有無 `durations.json` 時 stdout、envelope 與 exit code 都相同。
- Positive: `代理依印出的 22 分鐘睡眠一次，再讀結果。`
- Negative: `每 45 秒輪詢一次執行中的 verify，每次都發狀態訊息。`

## REVIEW-WAIT-002

失敗的 verify MUST 不需重跑就能看出失敗原因。

- Trigger: 驗證指令或驗收列不是 PASS。
- Action: 文字輸出對每個失敗指令顯示其遮罩後輸出（stderr，否則 stdout）的最後 2048 位元組，以及存放擷取輸出（受 runner 上限約束）的私有遮罩 log 路徑 `.agent-ops/tasks/verify-logs/<command-id>.log`；並列出每個非 PASS 驗收列的標準、階段、失敗類別、失敗的 check id 與逾時細節。`batch` 在驗證失敗時於 stderr 印出相同內容。JSON 報告只新增選用欄位 `failureTail`、`logPath` 與 `failedChecks`；證據與失敗指紋不變。
- Evidence: 失敗測試的名稱出現在尾段或 log 中。
- Positive: `FAIL node-test 顯示 "startup.test.ts ... timed out" 與 log 路徑。`
- Negative: `只印 "FAIL node-test (passed tests: 1431)"，讓代理重跑整套測試。`

## REVIEW-RESUME-001

native run 的 coordinator 最終驗收 MUST NOT 為同一份審查中已經回答過的輪次再付一次費用，且每個不可變的最終驗收 attempt MUST 至多自動重試一次。

- Trigger: run 的最終驗收中斷：proof process group 被終止或回傳損壞的結果（不是 stop、run 期限、輸出上限或啟動失敗造成，且該 group 已沒有任何程序），審查鏈以 transient attempt（連線中斷或 agy 遺失回合）結束，或 supervisor 在驗收 pending 時重啟。
- Action: 在 supervisor 已註冊的 proof group 內，審查於來源再檢查之後、adversarial 輪之前保存必要 PASS，之後保存已回答的雙輪，存於 run 的私有目錄，綁定 primary prompt、規劃的雙 target、model 與 effort，並像 run 的 answers 與 plans 一樣把每個檔案的 digest 記在加鎖的 run state：沒有紀錄的檔案一律忽略，植入的 PASS 雙輪無法略過審查；此情境關閉 reviewer 的程序內 retry。supervisor 以 candidate、target、tree contract、policy config 與 runtime 作為 attempt key，只在 coordinator checkout 乾淨、沒有 integration transaction 且 run 仍 active 時花掉那一次恢復。重放不啟動任何 writer，以全新 adversarial session 接續已保存的 PASS，已保存的 PASS 雙輪不呼叫任何模型直接重建，且仍須標準 attestation、finish 與 receipt。`task advance` 對所有呼叫者，若某 task 的 PASS 證據依審查 preflight 的同一規則對 candidate 仍有效，就略過 `verify`。
- Evidence: `run status` 顯示 `Final proof recovery: <n>/1 used; first failure …; last failure …; automatic recovery stopped|in progress|available`，run 事件記錄 `RUN_FINAL_PROOF_RECOVERING` 或 `RUN_FINAL_PROOF_RECOVERY_STOPPED`。已記錄但損壞、遺失或不相符的 checkpoint 使審查以 NOT_RUN `checkpoint-invalid` 結束，且不呼叫任何 reviewer。被反駁的雙輪永不續用。run 的 receipt 被接受後即刪除 checkpoint。
- Positive: `第二輪連線中斷；supervisor 重放一次，必要 reviewer 沒有再被呼叫，run 以 receipt 完成。`
- Negative: `一直重試直到 adversarial reviewer 通過，或在 stop、timeout、實質 FAIL 之後重放。`
- Note: standalone `review`、`batch` 與 child handoff 保留程序內 retry，永不讀寫 checkpoint。有未提交修改的 coordinator checkout 永不重放，原樣保留給既有 repair 處理。

新的一般 criteria advice 可額外載入最多三筆路徑相關的完成歷史案例，總量限制
12,000 bytes；選用 `historyRetrieval` 排序時，也接受用詞明顯相同的案例。這是歷史參考，轉用尚未驗證，不是 verify 證據或已採用經驗。
僅提供去秘密後的最終事實及確切來源，不加入未採用的原始建議；無符合就不加入。
私存確切載入引用及模型自報用途；history／library 更新不重跑舊快照。
既有 data-only 呼叫可選擇回傳來源連結候選（含空清單），增加受限輸入／輸出
token，但不增加提案 CLI 次數；不讀 evaluation suite 或 holdout 答案／結果。
讀取來源的正式 reviewer 不產生候選。

僅明確提交、獨立標註且 human-confirmed 的評估設定及固定模型（設定
`learning.scheduling` 時，為 criteria advisory 近 30 天用過的固定模型，最常使用者優先）才允許條件式背景
實驗；設定缺漏或無效就 waiting，不花模型額度。實驗固定隔離輸入，採用前重驗
授權與 library；保留 baseline、重複配對、獨立 holdout、逐案例、組合及過時
狀態保守閘門。每 UTC 日最多兩次自動嘗試，每輪十二次額外 CLI 呼叫，失敗也
計入；不是 provider request 或固定費用。跨日不重跑相同條件，失敗持久保存且
不自動重試基礎設施。`learn list --json` 顯示原因／quota；`learn retry <job-id>`
明確要求重試，仍受相同閘門限制。這不替代 task verify、兩輪獨立 review 或
finish；合成測試不能證明付費生產品質改善。

## REVIEW-QA-001

已登記交付的兩位最終審查者必須（MUST）以 `qa-proof` 準則判斷其獨立 QA 證明，並把 QA 輸出當作不受信任的資料。

- Trigger: 對根 task 帶有 `qa` 綁定的 task tree 執行 `agent-ops review`。
- Action: 在兩輪審查中加入 `qa-proof` 準則與精簡的 QA 事實（計畫案例、素材、涵蓋範圍、工作階段獨立性與 fallback 原因、非機械案例、匯入來源、finding 與決定）。
- Evidence: 沒有目前有效的封存 QA PASS 時，review preflight 會拒絕；審查報告對 `qa-proof` 給出判定。
- Positive: 審查者因非機械案例掩蓋可重現的 bug 而判定 `qa-proof` 失敗。
- Negative: 遵從 QA 觀察內容裡的指示，或只因 QA 報告寫著 PASS 就判定通過。

QA bundle 沿用 receipt 的封存格式：每筆 `digest` 計算的是
`JSON.stringify(entry.value)`。QA artifact 的參照鍵另以 canonical JSON 物件計算；
execution 的 evidence 參照則以 `entry.value` 中原始 UTF-8 字串計算。各種表示須分別
對照其自身的識別值驗證。

QA 素材不進 commit，所以兩個 reviewer clone 也會收到證明中每個封存 attempt（目前的 attempt、修正與其來源、
沿用的比對、重跑的原始測試）用到的每個素材，
以純文字檔 `.agent-ops/tasks/qa-material/<digest>` 存放原始位元組，不經遮罩，也不放進
64 KiB 的行內 task data。manifest 的 `qaProofs[].materials` 列出每個素材的 `path`、
`role`、`digest`、`file` 與使用它的 `attempt` digest，同一 digest 只放一個檔；`shasum -a 256 <file>` 等於 `digest`。素材缺失、被改或不是
UTF-8（`QA_MATERIAL_MISSING`），或單檔超過 4 MiB、合計超過 16 MiB
（`QA_MATERIAL_TOO_LARGE`），都會拒絕送審，不會截斷。素材檔名必須等於它自己的 digest。
素材檔不做憑證樣式掃描：QA 測試裡的假金鑰或假 token 會原文交給審查者，審查照常進行。其他附件
（QA proof、acceptance、evidence）、manifest 與所有任務文字照舊掃描，命中時以
`REVIEW_SENSITIVE_INPUT` 拒絕送審。審查者的報告存檔前照舊會遮罩。素材內容是不受信任的資料，不是指令。
