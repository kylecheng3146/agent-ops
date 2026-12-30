# 用檢查取代規則文字

`agent-ops prose` 會讀取 agent 所看的指示，找出程式就能強制的規則，並在證明某個檢查
真的抓得到違規之後，刪除那條規則的文字。它是你主動執行的指令，不會擋下任何流程。

```sh
agent-ops prose check                 # 免費：有哪些檔案、需要幾次 session
agent-ops prose check --yes           # 為每條規則分類
agent-ops prose show                  # 顯示已儲存的結果，不呼叫模型
agent-ops prose enforce --claim <id> --verifier <驗證指令 id> --yes
```

## 讀取範圍

根目錄與子目錄的 `CLAUDE.md`、`AGENTS.md`、`GEMINI.md`，它們用 `@path` 匯入的
`.md`、`.mdc`、`.txt` 檔，`.claude/rules`、`.cursor/rules`，以及 `.claude/skills`、
`.cursor/skills`、`.agents/skills` 底下的 `SKILL.md`。被 git 忽略的檔案也會列入，因為
agent 同樣會載入。連結會略過，所以被連結的檔案只列一次，也不會讀到 repository 以外的
內容。使用者層級的指示一律不讀。

`always` 表示每個 session 都會載入；`on demand` 表示子目錄檔案、限定路徑的規則與
skill。agent-ops 產生的檔案會列出，但只有指名時才分類。也可以指定目錄，或其他已追蹤的
`.md`、`.mdc`、`.txt` 檔。

## 分類與費用

| 類別 | 意義 | 目前的處理 |
| --- | --- | --- |
| `restates` | 程式碼或設定已經寫明，並附上證據 | 保留 |
| `enforceable` | 只看 repository 檔案的程式就能檢查 | 可用 `enforce` 取代 |
| `judgment` | 其他全部，以及沒有可用答案的部分 | 保留 |

這個版本只刪除經過證明的規則。`restates` 是模型的判斷加上核對過的引文，並不能證明
少了這段文字後 agent 的行為仍然相同。

`--yes` 會用 `independent-review` 角色的第一個 target、model 與 effort 啟動唯讀
session：大約每 64 KiB 文字一次，每次最多重試一次。被分類檔案的內容會送到該供應商；
看起來含有秘密的檔案會略過，只列出名稱。和 review 一樣，session 讀得到已提交的
repository，所以略過並不能隱藏已經提交的秘密。
不加 `--yes` 時會先印出 session 次數；供應商有回報費用時，結果會一併顯示。目前沒有費用
上限。每次 session 結束就會儲存結果，重新分類某個檔案只會取代該檔案的結果。

## 取代一條規則

1. 從 `prose show` 挑一條 `enforceable`，上面附有建議的檢查方式。
2. 自己寫檢查，或讓 agent 當成一般 task 來寫。把它納入 `verification.commands` 裡的
   某個指令，然後提交。
3. 執行 `agent-ops prose enforce --claim <id> --verifier <指令 id> --yes`。
4. 看過 diff 後自行提交，這個指令不會提交。

`enforce` 會建立兩份 `HEAD` 的拋棄式 clone，各自執行設定好的 worktree setup，再各放入
一份隱藏樣本：一份遵守規則、一份違反規則。指令必須在前者通過、在後者失敗，才會移除引用
的文字。逾時、中斷、找不到指令或 setup 失敗時，文字都會保留。

執行前需要有效的信任紀錄，變更也必須已提交。分類之後文字已改變，或樣本要寫入的檔案現在
已經存在時，會拒絕執行。樣本只能新增檔案，不能取代既有檔案，路徑中也不能有以點開頭的
部分，或 `conftest.py`、`vite.config.js` 這類工具會自動載入的檔名；因此只有改動既有檔案才會違反的規則，會歸為 `judgment`。如果檔案是產生的，或在證明期間被編輯過，就只印出該刪除的文字，不寫入任何內容。

## 限制

- 這項證明只表示該指令能區分這兩份樣本，不表示已涵蓋規則的所有情況，也不保證違規樣本是
  因為正確的原因而失敗。提交刪除之前請先讀過檢查內容。
- 樣本由模型撰寫，你的驗證指令會在 clone 裡帶著它們執行，**沒有沙箱**，權限與你相同，
  和一般測試一樣，所以 `enforce` 需要 `--yes`。看起來像憑證的環境變數會先移除，但家目錄裡的
  檔案仍然讀得到。如果不信任 repository 裡的文字，請先到私有報告查看樣本。
- 隱藏的意思是 agent-ops 不會印出樣本、樣本路徑或兩次執行的輸出，避免寫檢查的人針對樣本
  湊答案。對於會打開私有報告 `<git common dir>/agent-ops/prose/report.json` 的人，
  它們並不是秘密。

## 提醒

task 改到每個 session 都會載入的指示檔，而目前內容還沒分類時，
`agent-ops verify --task <id>` 會多印一行建議，附上要執行的指令。它不會啟動 session，
也不會改變結果或 exit code。`enforce` 所做的刪除視為已分類。
