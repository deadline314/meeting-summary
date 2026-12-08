# [MS-67] 讓 MCP 能新增修改任務並查詢結果

> 狀態：完成

## 內文

### 需求
老師想透過外部 AI（Claude Desktop、Claude Code 等 MCP 客戶端）管理任務，但 MCP 目前只能列出任務與查自己的提交。要讓 MCP 能：新增任務（標題、Markdown 說明、開放與截止時間、所屬專案、繳交方式、評測設定等網站上建立任務能填的欄位）；修改任務（只改給的欄位，包括發布、取消發布與封存）；查詢任務結果（單一任務詳細資料、排行榜、自己或指定學生的提交列表與分數、評測狀態、單次提交的評測 log）。log 很長時要能分段讀。權限與網站完全相同：只有老師（管理者）能新增、修改任務與查看別人的提交；學生只看得到自己的提交與 log；評分程式、隱藏測資與別人的程式碼、log 不能經由 MCP 取得。

### 來源
使用者 2026-12-08 對話：「可以幫我把 mcp 加上可以新增任務、修改任務、查詢任務結果的功能嗎?」

### 驗收條件
- [x] MCP 工具清單出現新增任務、修改任務、任務詳細資料、排行榜、提交列表、提交 log 的工具，每個工具與參數都有說明
- [x] 老師用 write 權限的金鑰透過 MCP 新增任務，網站任務列表看得到，活動紀錄標示來源為 MCP
- [x] 老師透過 MCP 修改任務標題與截止時間，網站上同步更新；沒跑過通過的試跑就發布會被拒絕並說明原因
- [x] 學生透過 MCP 新增或修改任務被拒絕；read 權限的金鑰也無法新增或修改
- [x] 學生透過 MCP 看任務詳細資料時，不會出現評分程式、隱藏測資或套件需求
- [x] 學生只能列出自己的提交與讀自己的 log；查別人的提交或讀別人的 log 回傳找不到
- [x] 老師可以列出全部或指定學生的提交，含分數、評測狀態與失敗原因
- [x] 排行榜可分頁，回傳總數與呼叫者自己的名次；關閉排行榜的任務學生查不到
- [x] 讀 log 從結尾開始一段一段往前讀（錯誤通常在最後），每段回傳內容、本段起訖位置與總長度；讀到開頭時起點為 0
- [x] 參數錯誤（缺標題、時間格式不對、長度超過上限）回傳清楚的錯誤訊息，不會寫入任何資料
- [x] 網站與既有 MCP 工具的行為不變（完整測試與 e2e 通過）

### 測試流程
1. 老師在網站「設定 › API 金鑰」建立 write 金鑰，在 MCP 客戶端呼叫新增任務，帶標題與 Markdown 說明
2. 到網站任務列表確認新任務出現；打開活動紀錄看到來源 MCP
3. 呼叫修改任務改截止時間並嘗試發布：回傳需要先試跑；在網站試跑通過後再呼叫發布，成功
4. 學生提交兩次後，老師呼叫提交列表帶該學生的 id，看到兩筆分數與狀態；呼叫讀 log，先拿到最後一段，再依回傳的起點往前讀到開頭
5. 學生用自己的金鑰呼叫修改任務：被拒絕；呼叫讀老師或其他學生的 log：找不到
6. 學生呼叫任務詳細資料：沒有評分程式與測資欄位

---

# 跟其他票的關係

- Blocks：無
- Blocked by：無
- Related：MS-21、MS-62、MS-66

---

# Commit-1

## 內文

外部 AI 透過 MCP 只能列出任務、看自己的提交，老師要出任務、改截止時間、看全班成績都得回到網站。
現在 MCP 多了七個任務工具：新增任務（草稿）、修改任務（只改給的欄位，可發布、取消發布、封存、全部重評）、任務詳細資料、排行榜、提交列表（自己的；老師可指定學生、看全部或看試跑）、全班總覽（老師）、分段讀評測 log。權限與網站相同：學生新增或修改任務、查別人的提交或 log、看總覽都回傳找不到；read 金鑰不能寫入；學生看到的任務沒有評分程式、隱藏測資與套件需求；提交列表與總覽不夾帶 log，log 只能用分段工具讀，與網站相同從結尾往前每段 8000 字，並告訴前一段從哪裡接。參數錯誤會指出哪個欄位錯了，不寫入任何資料。
用老師、兩位學生的金鑰跑完整流程（建立 → 改截止時間 → 未試跑發布被拒 → 試跑後發布 → 學生提交 → 各角色查詢 → 關排行榜 → 取消發布）逐項確認，活動紀錄來源為 MCP；17008 字的 log 從結尾往前讀三段，拼回來與原文相同。

### 測試結果

| 項目 | 結果 |
|---|---|
| 完整測試套件（vitest） | 通過 62 / 62（13 個檔案；新增的 MCP 任務測試涵蓋各工具成功、權限拒絕、log 分段） |
| 型別檢查（tsc -b） | 0 錯誤 |
| lint（eslint、色碼、對比） | 通過 |
| e2e（Playwright，桌機／手機 × 淺色／深色） | 通過 137 / 137，15 個依裝置略過；多組 e2e 同時跑、機器負載高時，首輪 5 個逾時或超過效能門檻，重跑通過（導覽引導那支單獨重跑 8 / 8 通過） |

### 工具呼叫範例

MCP 沒有畫面，以下是測試中實際的工具回傳（id 縮短、長內容截斷）。

老師新增任務：

```json
→ task_create {"title":"影像分類","description":"```mermaid
graph TD; A-->B
```","dailyLimit":5}
← {"id":"b50e…","status":"draft","dailyLimit":5,"maxBytes":10485760,"timeoutSec":300,"leaderboard":true, …}
```

未試跑就發布、學生修改任務、參數錯誤：

```json
→ task_update {"taskId":"b50e…","status":"published"}
← isError: "trial_required: Run a passing trial submission first"
→ task_update {"taskId":"b50e…","title":"hack"}        （學生金鑰）
← isError: "not_found: Not found"
→ task_create {"title":"x","dueAt":"tomorrow"}
← isError: "Invalid arguments: dueAt: Invalid input: expected number, received string"
```

學生查自己的提交與分段讀 log：

```json
→ task_submissions {"taskId":"b50e…"}
← {"total":1,"items":[{"id":"99ff…","status":"failed","score":0.4,"message":"too low","fileName":"a.py","logLength":17008, …}]}
→ task_submission_log {"submissionId":"99ff…"}
← {"submissionId":"99ff…","text":"xxx…END","start":9008,"end":17008,"total":17008}
→ task_submission_log {"submissionId":"99ff…","end":1008}
← {"submissionId":"99ff…","text":"STARTxxx…","start":0,"end":1008,"total":17008}
→ task_submission_log {"submissionId":"2f22…"}          （別人的提交）
← isError: "not_found: Not found"
```

排行榜（分頁，附自己的名次）：

```json
→ task_leaderboard {"taskId":"b50e…","limit":1}
← {"items":[{"rank":1,"userId":"f563…","score":0.9,"attempts":1}],"total":1,"mine":null}
```
