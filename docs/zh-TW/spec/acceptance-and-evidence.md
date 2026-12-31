# 驗收與證據

## EVIDENCE-CONTRACT-001

可執行驗收 MUST 將目前契約綁定到不可變的 replay 證據。

- Trigger: 驗證或完成 typed 驗收契約。
- Action: 在固定 baseline 與目前 candidate replay 授權 checks，再取得 fresh review。
- Evidence: 綁定摘要的 phase results 與目前 coverage 進入兩輪 reviewer packet。
- Positive: baseline 斷言 FAIL、candidate PASS 證明 behavioral check。
- Negative: 把 fixture error 算 red，或用舊 review 證明修訂後 criteria。

- `behavioral`：指定 red checks 在 baseline 都因斷言失敗，candidate 的必要 checks 全部通過。`invariant`：candidate 的必要 checks 通過，baseline 原本 PASS 有效。`review-only`：兩輪 fresh review 對照原始目標驗收，不宣稱機械證明。
- repo 授權的 `verification.acceptanceRunners` 定義 argv、setup、產品與 test build。task 提供穩定 check IDs 與明列且已 commit 的 test／fixture／helper；兩側各自安裝並 build 其版本，再覆蓋 candidate 材料。task 不能改 runner 命令。
- generic runner 必須輸出共用相同 runner、baseline 與材料之 criteria 所要求的每個 `checkId`，且各恰好一次；缺少或重複為 UNKNOWN。其他列會被忽略，因此 binding 可以只列 red checks。未要求的列若失敗，runner 的 exit code 仍與 PASS 彙總矛盾，candidate 會成為 UNKNOWN，絕不會 green。
- fixture、collection、build、timeout、取消、輸出截斷、缺少或重複 ID、retry、skip MUST NOT 算 red 或 green。完整 execution artifacts 以摘要綁定契約、材料與 commits。
- 原生 Jest JSON 與 Vitest task errors 無法完整區分 test-call 斷言與 hook／fixture cleanup。除非已 review 的 repo collector 提供明確斷言分類，失敗列 MUST 保持 UNKNOWN；AssertionError 名稱、matcher 資料與 pass 的 hook 狀態都不足。green 需要明確的單次 attempt 證據：attempts、Jest invocations，或 Vitest retryCount 與 repeatCount 兩者。原生 Vitest JSON 省略這些 counters，不能單獨提供機械證明。pytest 每個 nodeid 必須有一組依序的 setup／call／teardown；Rust protocol 必須提供 attempts。缺 metadata MUST NOT 預設為一次成功。
- baseline 為建立 commit；finding pin 使用被 FAIL 的 candidate。`task revise --baseline <ref>` 會一次把所有 typed criterion 的 baseline（以及 task 的建立 commit）移到 HEAD 的某個祖先 commit，例如 task 開在錯的分支時，並使其驗證失效。revise／replan 保留原始目標、全部映射要求與先前契約／證據。
- verification evidence 只綁定 criteria 的 execution hash。只改 surface 或 origin 的 revise 會保留它；改 criteria 或設定則使其失效。0.11 之前的證據綁定完整 contract hash，契約未變時仍相符。每個新契約都需要兩輪 fresh review。
- `task pin-finding` 驗證已保存 report 的 digest／index 來源。recurrence 明確引用既有 pin。第六條回傳 replan 義務且不修改狀態；映射後必須保留 pin 與全部要求。
- reviewer packet 包含原始目標、修訂歷史、coverage 與 verifier 材料，審查斷言本身與明確的 fallback 理由。機械 green 不會省略必要 policy commands 或任一 fresh review。

task state 寫入 version 2、讀取 version 1；evidence version 4 讀取舊證據，attestation version 3 綁定契約與 coverage。legacy criteria 維持下列 verifier 規則；typed／revised 契約不能沿用舊 review。coverage 分列機械證明、review-only、legacy；runner 綁定本身不算證明。明確 no-change proof 列出固定 candidate 上已 commit 的 regular source files；整合時重新解析支持路徑。一般 empty-diff review 與 empty-branch direct finish 仍拒絕。

English source version: 2026-11-04. Revalidate: when the English specification changes.

## EVIDENCE-CRITERION-001

每項驗收條件 MUST 對應可觀察的證據。

- Trigger: 定義或審查任務完成度。
- Action: 為每項條件命名命令、讀回內容或產物。
- Evidence: 最終報告為每項條件提供一個證據參照。
- Positive: `tests → npm test（354 個測試通過）`。
- Negative: `看起來正確，所以不需要證據。`

## EVIDENCE-INTENT-001

每個子 worktree MUST 在編輯前記錄完整程式修改意圖。

- Trigger: 子 agent 即將在自己的 worktree 編輯。
- Action: 使用 `task create --intent <text>` 記錄使用者同意的行為、限制與整合點；協調者連同子 task 匯入意圖，並在整合候選版本重跑驗證。
- Evidence: 子 task 與最終完成紀錄保留意圖，最終 verifier 證據綁定整合候選版本。
- Positive: `子 agent 先記錄預定 API 修改、提交程式碼，最後完成紀錄包含該意圖與整合後驗證。`
- Negative: `先修改程式碼，交付時才補寫一行事後意圖。`

## EVIDENCE-SURFACE-001

每個新 task MUST 在寫驗收條件前記錄變更還會影響哪些位置（surface audit）；discovery 找到未分類位置時，review MUST NOT 執行。

- Trigger: 建立 task（`task create`，含 `--debug`，或 run plan）、修訂 surface，或審查 task。
- Action: 以記錄下來的固定字串查詢或 `n/a: 理由` 搜尋四個軸向，把每個命中分類為 included、excluded（glob + 理由）或 UNKNOWN，每列 surface 都寫出可觀察的 `behavior`，並宣告每個共享契約為 compatible 或 breaking。以 `task create|revise --surface-file <json>` 提交。
- Evidence: surface 存在 task 上、綁進 contract hash 並保留修訂歷史，review 前以 `git grep -F` 重放，並以 `surface-coverage` 條件交給兩位 reviewer。
- Positive: `diff token 命中三個複製貼上的同類頁面；review 前 audit 已把它們連同行為列入 included。`
- Negative: `以「out of scope」排除 src/**，或只列 diff 已修改的檔案。`

- 軸向：`dependents`（import、呼叫者、讀取者）、`duplicates`（複製的 markup、
  字串或不 import 任何東西的邏輯）、`otherPaths`（同一概念的其他路由、模式、
  入口或重新進入點）、`sharedState`（storage、cache、訊息、外部 API、client
  storage、已發出的 URL）。設計與技術棧無關：相同軸向涵蓋前端、後端、資料庫、
  cache 與訊息流。
- `included` 列含 `id`、`path` glob 與 `behavior`；`excluded` 列含 `glob` 與說明
  該 surface 為何不受影響的理由（「out of scope」不是理由）；`unknown` 列記錄
  repository 看不到的讀取者。`contracts` 宣告 `compatible` 或 `breaking`。只有單一
  surface 也可以。`included` 或 `unknown` 的 path glob 與排除一樣，至多涵蓋 diff
  以外 10 個 tracked 檔案；請改列更窄的路徑，各自寫出 behavior。
- 值的語意改變（clear、redact、default、normalize、unit/format）時，
  `valueChanges` `[{producer, kind, change, consumers, indirectConsumers}]` 列出兩層
  consumer。
- `scenarios` 涵蓋六個通用維度：`initialState`（空 vs 既有）、`redo`（重新載入、
  重試、重送、冪等）、`timeBoundary`（日界、TTL、時區）、`identitySwitch`（門市、
  角色、租戶）、`concurrency` 與 `stateSpace`（變更有分支的每個 status、kind、
  error 或 enum，逐一列出所有值與其行為），每項為 `{applies: true, behavior}` 或
  `{na: 理由}`。Gate 只看得出每項是否已回答；第二輪審查會找出 `stateSpace` 漏列的
  值。learning 的 suite 與 strategy 維持前五個。
- 父 task 持有 surface；子 task 宣告 `{"covers": [surface-id]}`，聯集必須等於父
  task 的 included 清單。
- 任何 reviewer 執行前，discovery 以 argv 執行 `git grep -F`（絕不經過 shell，也
  不以 task 文字組 regex），由便宜的來源先跑：記錄的查詢；diff hunk header 的外層
  函式名；template literal 固定片段（至少 4 字元且以分隔符界定，例如 `order:`、
  `user_`、`menu.`）；新增與刪除行的複合識別字（snake_case、camelCase 或含數字，
  因此一般文字單字不會成為查詢）與字串常值（至少 6 字元）。未帶 `--base` 時，
  變更範圍內未追蹤的一般檔案視為全部新增行（含 NUL 位元組的檔案、symlink 與已消失的
  檔案會略過）。審查範圍內由獨立 QA 匯入 commit（`test(qa): import independent QA
  materials for <task>`）新增的檔案，只要內容仍符合該 task QA attempt 紀錄的素材
  digest，就不會產生衍生查詢；它們仍屬於 diff，記錄的查詢也仍搜尋全部。匯入後被
  修改過的素材，會像一般變更一樣被搜尋。每類衍生查詢上限 400 個；各來源被捨棄的數量一定會回報、絕不默默略過：
  verify 會列印、review packet 會帶上，並告知第二輪 reviewer。衍生查詢在 diff 以外命中
  超過 10 個檔案時視為太通用而略過；略過的查詢依命中數由少到多交給第二輪 reviewer。diff 與 surface 清單之外的任何命中都會擋下 review。
- 衍生查詢（diff 字詞、template 片段或 hunk header 函式名）的命中若只是巧合，可在
  surface 選用的 `dismissed` 清單中以一筆 `{query, reason}` 排除（理由至多 256
  字元，「out of scope」不是理由），不必逐檔排除。記錄的軸查詢與 escape rule 命中
  不能排除；diff 以外命中少於 4 個檔案的查詢（最可能是兄弟頁面線索）也不能排除；
  至多 128 筆。Reviewer 會看到每筆排除與其命中數，若它隱藏了先前
  `SURFACE_UNCLASSIFIED` 阻擋所列的檔案則會標示出來。
  結果以 HEAD、base、diff、查詢集合與 config hash 快取。
- `verify` 在驗證後執行同一個 gate，並以建議性質的輸出列印結果（`Surface: PASS`，或錯誤碼與未分類路徑），讓 surface 在 review 前修好；只有 review 會強制。
- Review 以 NOT_RUN 回報：`SURFACE_MISSING`（沒有或無法解析的 surface；
  task 建立時也會拒絕）、`SURFACE_UNCLASSIFIED`、`SURFACE_QUERY_TOO_BROAD`（單一
  記錄查詢超過 200 個檔案）、`SURFACE_EXCLUSION_TOO_BROAD`（單一 glob 超過 10 個
  檔案，或包含 diff 內的檔案）、`SURFACE_INCLUSION_TOO_BROAD`（單一 included 或
  UNKNOWN glob 涵蓋 diff 以外超過 10 個檔案）、`SURFACE_DISMISSAL_TOO_BROAD`（超過 128 筆排除）、
  `SURFACE_DISMISSAL_INVALID`（記錄的查詢或稀有查詢）、`SCENARIO_MISSING`、`LESSON_MISSING`、
  `ESCAPE_LESSON_INVALID` 或 `ESCAPE_LESSON_UNSAFE`（[EVIDENCE-ESCAPE-003](#evidence-escape-003)）、`SURFACE_BUDGET_EXCEEDED`
  （總計 120 秒，絕不默默略過）、`SURFACE_DISCOVERY_FAILED`（git 指令失敗、`git grep`
  結束碼不是 0 或 1，或未追蹤的變更檔無法讀取；絕不當成「沒有命中」）或 `SURFACE_UNASSIGNED`（子 task covers 與父 task
  included 不一致；每次 review 都檢查，包含 advance 與 batch）。
- 修訂 surface 等同修訂 contract：需要新的證據與兩次新的 review。在
  `SURFACE_UNCLASSIFIED` 阻擋之後才加入的排除，會以 post-block exclusion 標示給
  reviewer。
- 本規則上線前建立的 task 不受影響。每個 discovery 來源的 local-log 指標僅供參考、
  fail-open，絕不作為證據。
- 一般 `worktree finish` 也會寫入與 advance 相同的本機 receipt，包含兩輪的 residual
  risks 與 non-blocking findings，在 git note 引用它並印出 residual risks。

## EVIDENCE-DESIGN-001

每個新的交付根 task 都 MUST 在寫任何程式之前宣告將新增什麼；程式超出宣告時，verify MUST 停止。

- Trigger: 以 `task create` 建立交付根 task，或改變它要新增的內容。
- Action: 把 `--design-file <json>` 傳給 `task create`；以 `task revise --design-file <json>` 取代宣告。每一列都先問：可以不存在嗎？標準函式庫、平台、已安裝的相依套件、既有檔案或函式，或就地幾行程式能不能做到？
- Evidence: 宣告存在 task 上並綁進契約 hash，由 criteria advisory 提出質疑，並由 verify 以及 QA 花費之前與變更比對。
- Positive: `grownFunctions 列出 runReviewCommand：新的停止條件屬於它依序排列的停止清單，抽出其中一項會看不出順序。`
- Negative: `用「為了這個功能」宣告 src/**，或先加檔案再回頭找理由。`

- 檔案是一個 object，恰好含 `newFiles` `[{path, why}]`、`newAbstractions`
  `[{name, why}]` 與 `grownFunctions` `[{path, name, why}]`；`[]` 表示沒有。path
  可以是確切路徑，或與 surface audit 相同語法、且第一段為字面值的 glob。缺少、
  讀不到或無效的檔案回 `DESIGN_MISSING`。
- 變更新增了沒有任何 `newFiles` 列符合的檔案，或有函式變長後超過 150 行而沒有
  `grownFunctions` 列指名時，`verify` 會在執行任何 verifier 指令之前以
  `DESIGN_UNDECLARED` 停止，並逐一列出與變更前後的長度。請重整結構，或補上該列與
  理由。這不是上限：寫了理由就會通過。
- 測試、Markdown 或文字檔、agent-ops 資料、`package.json`、`package-lock.json`、
  二進位檔、刪除與單純改名的檔案不需要列出。測試依路徑辨識：`test`、`tests`、
  `fixtures` 或 `__tests__` 目錄、名稱以 `Test` 或 `Tests` 結尾的目錄，或
  `a.test.ts`、`a_test.go`、`ATests.swift` 這類檔案。改名的檔案會與舊路徑比對。Git 無法回答時，verify 以
  `DESIGN_CHECK_FAILED` 停止。
- 不檢查：`newAbstractions`（只有 advisory 會質疑）與沒有名稱的函式：callback、
  closure，以及 Java 或 C++ 的 lambda。具名函式裡的函式算在外層函式內。依副檔名估算 JavaScript、TypeScript、Vue、
  Svelte、Java、C#、PHP、Dart、C、C++、Swift、Kotlin、Go、Rust、Scala 與 Python。
  長度依函式開頭的括號與本體的縮排判斷，不使用 parser。估算可能漏掉：認不得的函式
  開頭（例如以 macro 呼叫開始）不會量測，verify 也不會提示。沒有依區塊縮排的程式會
  量錯；函式內的 template 或 here-document 文字比程式更靠左時也會量錯。reviewer 仍會
  讀每個函式；這個停止點只是提早攔下常見情況。同一檔案有多個同名函式時，以最長的為準。
- 修訂宣告需要重新審查，並與修改 criteria 一樣自動重跑一次 advisory。已封存的 QA
  仍有效。只新增列時驗證證據保留；第一次宣告、移除或改寫列則會作廢。
- 子 task 沒有宣告：整棵樹的宣告由交付根 task 持有。1.9 之前建立的 task、API
  呼叫者與 native run（`agent-ops run`）沒有宣告，也不檢查。在子 worktree 建立的
  task 在該處宣告自己的設計；整合後只看根 task 的宣告，因此它也必須涵蓋子 task 的
  檔案與函式。

## EVIDENCE-ESCAPE-001

bug 修復在已知來源時 SHOULD 宣告 bug 的來源；宣告的逃逸 MUST 以機械方式連結、標記並記錄。此宣告屬建議性質（advisory），絕不阻擋 finish；但 `scenario`、`requirement` 或 `review` 逃逸仍需要 lesson 記錄（[EVIDENCE-ESCAPE-003](#evidence-escape-003)）。

- Trigger: DEBUG task（`task create --debug`）或任何 task 修復一個通過了先前關卡的 bug，且已知其來源。
- Action: 以 `task create|revise --escape-of <commit> --escape-label <label> [--escape-receipt <id>]` 宣告 `origin`，DEBUG 與一般 task 相同。0.10 `task debug` 記錄的 `pre-existing` 與 `external` origin（附 `reason`）仍可讀取；未宣告的 origin 另行計數。把 `.agent-ops-escapes/<task-id>.json` 記錄與修復一起 commit。
- Evidence: `origin` 綁進 task contract hash；兩位 reviewer 在 `escape-label` 條件下收到連結狀態、標記、事實與 residual risks。沒有 origin 的 task 仍可 finish；0.10 標記 `originRequired` 的 task 不再被拒絕（`ESCAPE_ORIGIN_MISSING` 已於 0.11.0 移除）。
- Positive: `回歸在 baseline 為紅、修復後為綠；origin escape-of 864dbbe2 label surface；重放把漏掉的頁面標為 surface-unseen；記錄與修復一起 commit。`
- Negative: `把 surface-excluded 的漏網改標成 review，理由是 reviewer「應該注意到」。`

- 宣告是一次 contract revision：重新 verify，然後 review。重新宣告會取代記錄。輸出會列出修復所改或刪行的 `git blame` 提示 commit；blame 只是提示，因為遺漏
  型 bug 存在於沒人寫過的行。
- finish receipt 留在本機 Git common directory。Schema 2 記錄 target..candidate 的每個
  commit 與逐檔 diff fingerprint（去掉 blob id 與 hunk 位置，squash merge 後仍相同）；
  schema 1 receipt 仍可載入，但只以 exact head 連結。
- 連結狀態分開計數：`gated`（找到 receipt）、帶理由的 `unresolved`（Git note 或
  `--escape-receipt` 指向本機沒有的 receipt 時為 `receipt-not-local`，另有
  `ambiguous-receipt`、`link-unavailable`）與 `ungated`（沒有 receipt 也沒有 note）。
  解析順序：`--escape-receipt` 覆寫、commit 位於某 receipt 記錄的範圍內（schema 1：exact
  head）、逐檔 fingerprint 相符，最後才是 unresolved 或 ungated。
- 標記：單一主要標記，取最早能抓到此逃逸的關卡 —— `requirement`、`surface`、
  `scenario`、`criteria`、`verify`、`review` —— 或 `flagged`（residual risk 或 finding 已
  提過）或 `out-of-model`。由 agent 提議；以 `git grep -F` 在被連結 receipt 的 candidate
  上重放其記錄的 surface 查詢，把修復碰到的每個檔標為 included、excluded、hit、unseen 或
  absent，`surface-excluded` 或 `surface-unseen` 會覆寫任何較晚的標記。兩位 reviewer 裁決。
- ledger 受 git 追蹤且只含資料（commit、路徑、標記、理由、計數；絕不含檔案內容或對話紀錄），
  每個 task 一個檔案，平行 worktree 不會衝突。關卡攔截（`SURFACE_*` 與 `SCENARIO_MISSING`
  review 阻擋、review FAIL、verify 由紅轉綠）會附加僅含 code 與 task id 的參考性 local-log
  `gate-catch` 事件；記錄失敗時 fail-open，origin 要求則 fail-closed。
- 範圍 R1 只負責記錄。由逃逸學到的規則、重放證明、回測、`--escape-fix` 與
  `agent-ops escapes` 報表屬於 R2（[EVIDENCE-ESCAPE-002](#evidence-escape-002)）。

## EVIDENCE-ESCAPE-002

surface 逃逸 SHOULD 變成已證明、受追蹤的規則；學到的規則 MUST 只能收緊 surface gate。此證明屬建議性質，絕不阻擋 finish。

- Trigger: 已宣告的 escape-of origin（EVIDENCE-ESCAPE-001），或以 `task create --escape-of <commit> --escape-label <label> --escape-fix <fix-commit>` 回填的過去逃逸。
- Action: 標記為 `surface`、`surface-unseen` 或 `surface-excluded` 時，commit 一條規則 `.agent-ops-escapes/rules/<rule-id>.json`，形狀為 `{"id", "escape", "label", "trigger": {"paths", "tokens"}, "expand": {"paths", "queries"}, "noExclude"}`，並重新宣告 origin。`criteria` 或 `verify` 以 `--escape-promote <runnerId:checkId>`（origin 欄位 `"promote"`）指名修復 task 由紅轉綠的 check。其他標記記錄為 lesson。
- Evidence: 宣告 origin 時執行證明，失敗時印出 `ESCAPE_RULE_UNPROVEN`、`ESCAPE_RULE_TOO_BROAD` 或 `SURFACE_BUDGET_EXCEEDED`；自 0.11.0 起 finish 不再因此拒絕。ledger 記錄保存證明用規則、其內容 hash 與回測的 fires、commits 與比率。
- Positive: `逃逸 surface-unseen；規則 image-size-siblings 在被逃逸 commit 上觸發，其查詢在該 commit 命中兩個漏掉的兄弟頁面，且在最近 200 個 commit 中只觸發 2 次。`
- Negative: `規則從未在被逃逸 commit 上觸發卻把 surface 逃逸報為已證明，或新增可排除路徑的規則欄位。`

- 規則只含資料且不需要 trust：trigger 與 expand 變成 argv `git grep -F` 查詢與路徑
  glob，絕不經過 shell 或 regex。嚴格 schema 沒有任何能移除查詢、新增排除或放寬關卡的
  欄位。無效規則以 review NOT_RUN `ESCAPE_RULE_INVALID` fail-closed；symlink 或非一般
  檔案的規則目錄或檔案則為 `ESCAPE_RULE_UNSAFE`。
- Surface gate：只有 task diff 符合 trigger 路徑 glob，或某個變更行包含 trigger token
  時，規則才會觸發。已觸發規則的每個 expand 命中都必須位於 diff、included、UNKNOWN 或
  excluded，否則為 `SURFACE_UNCLASSIFIED`；有 `noExclude` 時，被排除的命中為
  `ESCAPE_RULE_NO_EXCLUDE`。每條規則的觸發與 included/excluded 計數寫入 local-log
  `escape-rule` 事件（fail-open）。
- 證明：規則必須指名被逃逸 commit、在該 commit 自身的 diff 上觸發，並在該 commit 重放時
  命中當時已存在的每個漏掉路徑。有 `--escape-fix` 時漏掉路徑取自 fix commit，否則取自
  task diff。`criteria`/`verify` 逃逸需要其 promoted check 是修復 task 某個已證明
  behavioral 條件的 `redCheckIds` 項目（baseline 紅、candidate 綠）；輸出會印出新增
  required verifier 的 config 提案，agent-ops 絕不寫入 `.agent-ops/config.json`。
  `flagged` 與 `out-of-model` 記錄帶理由的未證明 lesson，不阻擋；`scenario`、
  `requirement` 與 `review` 則產生逃逸 lesson（[EVIDENCE-ESCAPE-003](#evidence-escape-003)）。絕不在被逃逸 commit 上執行 review 或測試。
- 回測：以一次 argv `git log` 把 trigger 比對最近 200 個 first-parent commit 的 diff；
  觸發比率超過 30% 為 `ESCAPE_RULE_TOO_BROAD`。回測有時間預算（超出為
  `SURFACE_BUDGET_EXCEEDED`，絕不默默通過），並以 HEAD 與規則 hash 快取。編輯證明用規則
  會讓 ledger 記錄過期，直到重新宣告。
- `agent-ops escapes [--json]` 是唯讀、fail-open 的報表：來自 ledger 的各標記漏網數、
  來自 local log 的 `gate-catch` code、origin 組成、帶 unresolved 理由的連結狀態組成，
  以及每條規則的觸發/included/excluded 計數與時間窗，皆為附 n 的原始計數，n < 10 時標為
  `insufficient-data`。至少觸發 10 次且從無 included 命中的規則列為退役候選；移除一律
  經過審查的 commit，絕不自動。History 段落統計本機的 learning 使用紀錄（每次載入歷史
  case 的 criteria advisory 一筆）：每個 case 被幾筆紀錄載入、被幾筆回報使用，以及整體使用/載入比例。載入至少
  10 次且從未回報使用的 case 列為檢索雜訊候選，只供調整檢索時參考，絕不自動移除。
- `agent-ops escapes --backfill` 選用地加入最近 50 張本機 finish receipt 的漏網率。
  分母是交付（receipt），不是 task；不足 50 張即為較小樣本。若 receipt 之外、較晚的
  `fix:`、`fix(scope):` 或 `fix!:` commit 修改了 blame 歸給某次交付的產品程式行，
  該交付即為推測漏網；同一 receipt 內的修正屬於關卡攔截。`confirmed` 與 `lowerRate`
  來自連結到窗內交付的 ledger 記錄（下限）；`rate` 再加上推測結果，是估計值而非保證的
  上限：只計本機 receipt，其他 fix 標題與只新增程式行的修正會漏掉，且近期交付被發現
  漏網的時間較短。跳過的 fix 與無法解析的 origin 會列出。此漏網率從不寫入，也沒有關卡讀取。
- `agent-ops taste review` 量測關卡量不到的事：使用者會不會留下這段程式。它從本機
  receipt 隨機抽出已完成的交付，只顯示產品程式的 diff，不顯示 task、目標或 commit
  message，並記錄 `keep` 或 `would restructure` 與選填的備註。判定必須由人在終端機
  作答，agent 不得代答。`agent-ops escapes` 的 Taste 段落列出各樣本，並以最新一組至少
  10 個判定的樣本判斷是否達到 80% keep 的目標。它不呼叫模型。criteria advisory 與第二輪
  審查會從 Git common dir 的所有樣本讀取最新 10 則 restructure 備註（已遮蔽），作為不可信
  的提醒：advisory 可建議一條把該結構集中在一處的準則，第二輪審查把重犯列為不阻擋的
  minor finding。備註從不改變判定或 task contract，讀不到時只是略過。
- R2 取代 phase-2 的 `surface.aliases` 設定（改為受追蹤規則）與 `surface stats`
  （改為 `agent-ops escapes`）。

## EVIDENCE-ESCAPE-003

`scenario`、`requirement` 或 `review` 逃逸 MUST 留下 lesson 記錄，且被觸發的 lesson MUST 在 surface audit 中回應。lesson 只會增加 task 必須回答的問題，絕不放寬任何關卡。

- 觸發：宣告的逃逸（EVIDENCE-ESCAPE-001）標記為 `scenario`、`requirement` 或 `review` 的 task，或 diff 觸發了受追蹤 lesson 的任何 task。
- 動作：commit 修復之後、review 之前，執行 `agent-ops escapes reflect --task <id>`（過去的逃逸用 `--fix <sha>`，review 否決 lesson 後用 `--rerun`），並 commit `.agent-ops-escapes/lessons/<task-id>.json`。在 surface audit 的選用 `lessons` 鍵回應每個被觸發的 lesson：`{"<lesson-id>": {"applies": true, "behavior": "..."}}` 或 `{"<lesson-id>": {"na": "理由"}}`。
- 證據：每筆記錄為 `{id, escape, taskId, label, status, cue, check, evidence, trigger, backtest, reflector}`，status 為 `lesson`、`no-entry` 或 `not-run`；被觸發的 lesson 與其回應會在 `surface-coverage` 條件下送給兩位審查者。
- 正例：`resume 處理的 scenario 逃逸留下一個 lesson，其 trigger 指名 runtime/src/run/service.ts；下一個改到它的 task 回應「applies：從舊版 snapshot 手動 resume 會保留計數」。`
- 反例：`修完 scenario 逃逸卻沒有 lesson 檔就 finish，或用與改動矛盾的 na 理由回應被觸發的 lesson。`

- Reflector：在空的工作目錄，以 independent-review 角色的第一個 target 做一次只讀資料的
  呼叫。它讀取修復 diff（task base..HEAD，或 `--fix` commit）、被逃逸 commit 的 diff、
  漏掉的路徑、task 的 goal 與 criteria，加上 `--rerun` 時最新的 review findings。回答包含
  `cue`（會重複出現的情境）、`check`（之後的改動必須回答的問題）、`evidence`，以及沿用
  逃逸規則格式 `{paths, tokens}` 且至少一個 path 的 `trigger`。trigger 必須在被逃逸 commit
  自身的 diff 上觸發，且在最近 200 個 first-parent commit 的回測中觸發比率不超過 30%；被拒絕
  的回答會帶著理由重試一次。`NO_ENTRY` 記為 `no-entry`；target 不可用、啟動錯誤或第二次被拒
  記為 `not-run`。只有 `lesson` 記錄會觸發。逃逸記錄的 `escapeOf` 與 `fix` 必須是完整的
  commit SHA（否則為 `ESCAPE_ORIGIN_INVALID`），其他標記則為 `ESCAPE_LESSON_INELIGIBLE`。
- 關卡：diff 符合 trigger 路徑 glob，或變更行含 trigger token 時，lesson 觸發。被觸發卻沒有
  回應的 lesson 會以 `LESSON_MISSING` 停下 surface 關卡（review NOT_RUN）；無效或為 symlink
  的 lesson 檔為 `ESCAPE_LESSON_INVALID` 或 `ESCAPE_LESSON_UNSAFE`。沒有 lesson 檔的
  `scenario`、`requirement` 或 `review` 逃逸，finish 會拒絕（`ESCAPE_LESSON_MISSING`）；
  `lesson`、`no-entry` 與 `not-run` 皆可通過。task create 會印出 trigger 路徑與 surface
  included glob 重疊的 lesson，criteria advisory 也會收到；兩者都不阻擋。
- 報表與退役：`agent-ops escapes` 列出每個 lesson 的觸發次數與 `applies` / `na` 回應數；
  觸發至少 10 次且從未回應 `applies` 的 lesson 為退役候選。每個 task 被觸發的 lesson 沒有
  數量上限，移除一律經過審查的 commit，絕不自動。

## EVIDENCE-AGGREGATE-001

驗證器 MUST 在條件缺少、重複、未知或證據為空時回傳 FAIL。

- Trigger: 合併獨立驗證器結果。
- Action: 僅接受精確的 criterion 集合且各一次，並要求非空證據。
- Evidence: 聚合結果列出 criterion ID 與證據參照。
- Positive: `tests PASS [report.json]；scope PASS [diff.txt]`。
- Negative: `tests PASS；tests PASS；extra PASS`。

## EVIDENCE-COMPLETION-001

`agent-ops task complete` MUST 獨立於 host、啟用的 profile 與 Stop hook，驗證任務是否可完成。

- Trigger: 完成任務，包括重複提交完成請求。
- Action: 寫入狀態前檢查 required verifier、目前有效的證據、全任務審查與子任務完成狀態。
- Evidence: 僅在檢查通過後回傳 `TASK_COMPLETED`；拒絕請求時保留原狀態。
- Positive: 有目前有效的驗證證據與 task-bound review，且子任務已完成，才允許收口。
- Negative: 填入 `criterion=PASS`、提供舊 review，或封存未完成子任務來繞過檢查。

- 具 typed acceptance 的 criterion，不論是否列出，都需要每個 required verifier 目前有效的 PASS evidence。沒有 typed acceptance 的 criterion 至少要列出一個 required verifier，且列出的每個都要有目前有效的 PASS evidence。因此在含 typed acceptance 的 task 中，只列 required verifier 的 criterion 不會增加任何 verifier evidence；task 文字會標示它。即使 path mapping 選出較小範圍，verify 也會包含 task 明列的 required 命令。請提供 `agent-ops verify --task <id>` 產生的證據檔參照，不能只填命令文字或自行宣稱 PASS。
- 任務的 config baseline、evidence 必須符合目前有效設定與所選 scope 的來源指紋。尚未解決的驗證失敗會阻擋完成；舊 PASS 不能蓋過較新的失敗，同時間戳的矛盾結果也會阻擋。
- 使用 `agent-ops review --task <id> --yes` 審查整個任務。完成時必須有目前有效且綁定該 task 的 PASS attestation；generic review 與只涵蓋部分 criterion 的 review 不算。
- task、來源、criteria 與 config 不變時，重新驗證後可沿用原 PASS review。開始新的已授權 review（`--rerun`）才會撤銷該來源指紋先前的 attestation。若 reviewer 未能執行或未通過，完成前必須重新取得成功的全任務 review。
- 所有子任務與後代任務都必須已完成，且沒有尚未解決的失敗。封存未完成工作不算完成；已完成或封存的 parent 不能新增子任務。若放棄某個 subtask，請重建不含該取消分支的 parent task，並重新驗證與審查新的 task tree。
- 證據、來源與設定檢查在 task store 鎖外執行。再次確認來源與設定後，完成操作才短暫鎖住狀態，比對 task 快照（改變時回傳 `TASK_COMPLETION_STATE_CHANGED`）、重查後代任務並原子寫入。慢速檢查不會阻擋 task 讀取或其他修改；完成被拒絕時，併發修改仍會保留。

`test-count.minimum` 只計明確 passed 的測試，排除 skipped、todo、預期失敗與 discovery total。零 passed 即使 minimum 為零也會 FAIL；無法辨識 passed 摘要時為 UNKNOWN。摘要有 failed、error 或 cancelled，即使 process exit code 為零也會 FAIL。exit-code verifier 保留既有行為。任一沒有 typed acceptance 的 criterion 未列出 required verifier 時，task verify 回傳 `VERIFICATION_UNKNOWN`、列出缺少 coverage 的 criterion，且不執行 verifier 命令；只有 optional 結果不能建立正式 task 的驗證 PASS。

新 verification evidence 使用 schema 3。Schema 2 仍可讀取，其 exit-code 證據仍有效；schema 2 test-count 證據不能建立 PASS，必須重新驗證。舊參照會保留。Completed task 只可為原來源、criteria 與 config 追加 fresh verification，保留 completedAt 與 review 參照。追加與清除 failure 前，會原子比對完整狀態快照；併發修改保留並拒絕本次追加。Fresh FAIL 或 UNKNOWN 在修正前阻擋完成；archived task 不可修改。來源或 config 改變時必須建立新 task。

既有 task 檔案仍可直接讀取，不需資料格式遷移。缺少 config baseline、使用任意文字證據，或含有未完成但已封存子任務的舊任務，必須重建並完成驗證與審查。重複執行 complete 也會重新驗證證據；舊的 completed 狀態本身不夠。Runtime 呼叫端必須提供 `TaskServiceOptions.completion`；缺少此 repository context 時，complete 會拒絕執行，但仍可讀取任務。

Commit 前，verify、review、complete 使用預設 worktree scope。Commit 後，三個命令都使用相同的 `--base <git-ref>`，為已提交範圍重新產生證據。未指定 `--base` 且 worktree 乾淨時，verify 與 review 自動選擇：session worktree 使用與目標分支的 merge-base（finish rebase 後會跟著移動），其他情況使用 task 的建立 commit（須為 HEAD 的祖先）。Base 模式的 source fingerprint 忽略 escape ledger 的 task 記錄（`.agent-ops-escapes/task-*.json`；rules 仍納入 fingerprint），因此 commit ledger 不會使驗證與 review 失效；0.10 計算的 fingerprint 不同，升級後需重新 verify 一次；runtime 呼叫端使用 `TaskServiceOptions.completion.base`。Base 模式要求 worktree 乾淨。沒有 worktree 變更又未指定 base 時，complete 會回傳 `TASK_COMPLETION_SCOPE_REQUIRED`。agy Stop gate 仍檢查 worktree scope 的證據：請在 commit 前完成並停止，或由使用者檢查已完成的 base-scope 任務後，核准一次性的 Stop permit。

這項機制強制的是 toolkit 的完成命令，無法阻止 host 直接用自然語言宣稱完成，也無法阻止具有相同檔案權限的 process 直接改寫 task／evidence 檔案；它不會鎖住 Git 或其他來源檔案寫入者。

Project init/update 在所有 harness 與 profile 安裝 `.agent-ops/.gitignore`，忽略 `/tasks/` 與 `/reviews/`；若已有使用者自建的 `.agent-ops/.gitignore`，init/update 會回傳 `UNMANAGED_INSTALL_PATH`：先將原檔備份到其他位置，並將自訂規則移到根目錄 `.gitignore`（加上 `/.agent-ops/` 前綴），再重試。這些目錄若包含 index 中的檔案（即使 tracked 且未修改）或 staged 的 runtime 刪除，Git 範圍收集會回傳 `CHANGE_SURFACE_TRACKED_RUNTIME`。請先移出真正的程式來源、安裝 ignore 規則，再執行 `git rm -r --cached --ignore-unmatch -- .agent-ops/tasks/ .agent-ops/reviews/`，保留本機檔案並解除追蹤。若有 staged 刪除，先提交清理 commit，再重新產生 verify/review 證據。啟用的 completion Stop gate 也會以 `COMPLETION_GATE_TRACKED_RUNTIME` 阻擋此狀況並提供修復訊息。請從 Git repository 根目錄執行 verify/review；目前路徑與指紋收集不支援巢狀 project root。Uninstall 會移除 managed ignore 檔，但保留 runtime 輸出。

## EVIDENCE-FOLLOWUP-001

保留的非阻擋 finding 與自由文字剩餘風險必須（MUST）保留原始來源，不得（MUST NOT）因一般測試通過而視為已解決。

- Trigger: 成功且有 receipt 的交付、本機歷史匯入或明確選取處理。
- Action: 收集中繼資料、保留來源與處置，修復前先重驗目前原始碼。
- Evidence: 結案綁定原始 finding、精確 commit、對應驗收，或有理由的 review-only 契約及兩次新鮮審查。
- Positive: 選取的 PRESENT finding 啟動全新原生修復；對應紅轉綠與封存交付可解決該項目。
- Negative: 只因一般測試通過、路徑變動或 run 完成，就在缺乏專屬證據時結案。

- 一般 finish、原生執行最終交付與復原，在成功交付後，從驗證過的本機 receipt、Git note
  摘要及完整封存報告自動收集。一般儲存庫 CLI 使用時會重試收集及修復結果對帳。
  `agent-ops followup import`（別名 `sync`）回填歷史只處理中繼資料：不呼叫模型、
  不重驗、不修復、不花 provider 額度。無效來源保守警告；收集為建議性功能，
  失敗不影響已有效完成的交付（fail-open）。
- 版本化私有狀態位於 Git common directory 的 `agent-ops/followup/`，所有連結 worktree
  共用，不提交至 Git。以精確來源識別去重，重複匯入保留處置、重驗、修復連結與證據歷史。
  舊 schema 1 receipt 保留明確的舊版契約來源限制，不改寫已完成的來源 task、run 或 receipt。
- `followup list`、`show <followup-id>` 支援文字與 `--json`。具體 finding 是候選項；
  文字風險是待釐清觀察。`clarify <followup-id> --finding-file <json> --reason <text>`
  保留原始觀察並提供含位置與證據的非阻擋 ReviewFinding。`accept`、`defer` 必須有非空理由，
  保留歷史，且不等於解決。`reopen` 保留既有證據；可再次選取 `process` 重新處理。
- `followup process <followup-id> --host <claude|codex>` 明確授權針對目前原始碼重驗，
  且只在確定 PRESENT 時啟動全新、有界的正式原生修復 run，不重複要求確認。
  兩次獨立唯讀審查使用隔離的目前原始碼及不可變原始 finding。UNKNOWN（含 reviewer
  失敗、無效輸出、逾時、原始碼或設定漂移、證據不足）不能啟動修復或結案。
  指紋、路徑變動與檔案存在本身不能證明語意結論。
- 原生啟動保留 macOS、乾淨主 checkout、已 checkout 目標分支、目前信任、run policy、
  原生控制與 worktree 所有權。拒絕時保留項目與原始錯誤碼；不得繞過 nested-run 限制，
  不重啟已完成的來源 run。私有互斥宣告與預留 run 身分避免重複啟動；中斷且結果未知時維持待處理。
- ABSENT 結案需要 `--review-only-reason <text>` 的具體合理契約與兩次新鮮審查。
  可重現錯誤仍需對應 behavioral 紅轉綠驗收。修復結案需驗證原始 finding 專屬的
  `followup-resolution` criterion、baseline、目標、原始碼與設定、成對檢查或有理由的
  review-only 契約、兩次新鮮封存審查、交付 receipt，以及精確 commit 與證據摘要。
  一般測試 PASS、run 狀態、接受與延後都不能結案；過期或未連結的證據維持未解決。
  清理與復原不得遺失連結。
- `followup process` CLI 權限只隨 opt-in run profile 提供，並在一般 init/update 計畫中可見；
  不授權修改信任或 policy。不新增 Office 寫入 UI、SessionStart 摘要、雲端服務或強制關卡。

## EVIDENCE-QA-001

已登記的交付在沒有 controller 封存、且針對確切已 commit 候選版本的獨立 QA PASS 前，不得（MUST NOT）交付；獨立 QA 也不得（MUST NOT）取代 required verifier 或審查。

- Trigger: 完成、finish、advance、finalize 或 land 一個根 task 帶有 `qa` 綁定的 task tree。
- Action: 交付前檢查共用的 QA 證據 gate；透過 QA controller 規劃、撰寫、匯入、執行與封存。
- Evidence: 封存的 attestation 載明候選 commit、source fingerprint、目標、task、tree、範圍、config 與 QA 政策 hash、每個必要案例與每則記錄的真人決定。
- Positive: `verify --task` 在已 commit 的候選版本上執行獨立 QA，匯入新的測試檔，每個案例都在 baseline 紅、候選版本綠，封存 PASS 後才執行一般 verifier。
- Negative: 把模型宣稱完成、native goal 完成、一般測試套件 PASS、真人回答，或未登記的舊 task 當成 QA PASS。

- macOS 專案 init/update 預設 QA ON，保留明確的 `--qa off`，且只綁定新的交付根 task；關閉專案 QA 不會移除已登記 task 的 gate。進行中 task 的採用必須明確執行（`qa plan --task <id> --yes`），實作已開始時標記為晚規劃。已完成的 task 永遠不重新判定。
- 子 task 保留本地 verify；獨立 QA 涵蓋整合後的交付。部分 `run land` 只證明所選 task 與其相依。
- QA 只在隔離 clone 中撰寫測試、fixture 與 helper 素材；產品修正以 `qa:<digest>:<index>` 釘選退回開發者。缺少必要環境、native 拒絕、provider 限制與沒有變化的語意失敗都會阻擋，永遠不會變成 PASS。
- v1 只在 macOS 執行；其他平台上的已登記交付以 `QA_UNSUPPORTED_PLATFORM` 失敗。詳見 `docs/zh-TW/guides/qa.md`。
