# v1.0.253 Windows 驗收（VM 210）— 六步 + 四項加驗

- 任務：`t_6b8b2182`（product-tester）
- 時間：2026-11-29 21:30–22:25 HKT
- 被測 exe：`smartssh-1.0.253-portable-x64.exe`
  - sha256 `2444E11AA6F9BAD421FCE26B48B5C8838344CD87DC76CF07E10235826EC7F899`，127,802,331 B
  - GitHub draft release asset digest ＝ `artifact-sha256.txt` ＝ VM `Get-FileHash` ＝ `ci-status/84.json`（**四邊一致**）
  - buildinfo（由 payload 自己嘅 `resources/extras/smartssh-buildinfo.json` 取出，sha256 `1FD89857…9B0A`）：`{"base":"1.0.253","build":"sms.84","commit":"fb7f918"}`
  - run 84（tag `v1.0.253` → `fb7f918`），全程冇用第三方 binary，冇改 tag，冇改門檻

## 結論

| 項目 | 判定 | 證據 |
|---|---|---|
| 六步 checklist（exit 0、`ALL CHECKS PASSED (skipped: 0)`、live ≥1/3） | **PASS** | `windows-checklist-2444E11A.log`：`60 pass / 0 fail / 0 skipped`、`ALL CHECKS PASSED (skipped: 0)`、`live measurements: 3/3` |
| ① measure 3/3 係真 live 3/3 | **PASS（但有 flakiness，見下）** | `windows-metrics-2444E11A.json`：三個 case `measured:true`、`dprSource:"runtime"` |
| ② armed coverage 報表 | **PASS** | 判檔行：`armed coverage: 3/3 cases armed (armed>=1 required)`，冇用 waiver |
| ③ 批准後 bar 終態 + 同 proposalId 再按被拒 | **PASS**（DOM＋截圖＋relay） | `windows-armed-flow-2444E11A.json`、`windows-screenshot-bar-terminal-2444E11A.png` |
| ④ vcredist 啟動引導 | **PASS** | 真 exe 出 `#32770` 對話框（標題 `Smart SSH · 需要 Microsoft Visual C++ 2015–2022 x64 Redistributable`），關窗後 exit 3，無主視窗 |

## ① measure 3/3（真量測，唔係 CASE_SPEC）

一次啟動（`SMARTSSH_MEASURE=1`，冇設 `SMARTSSH_MEASURE_CASE`），app 自己 resize sweep 量到三個 case：

| case | measured | dprSource | window | viewport |
|---|---|---|---|---|
| 683x512 | true | runtime | 683×512 @1 | h 296px / 17 rows / 91 cols / 17.41 px per row |
| 911x512 | true | runtime | 911×512 @1 | h 444px / 26 rows / 124 cols / 17.08 |
| 900-high-split | true | runtime | 1280×900 @1 | h 832px / 48 rows / 177 cols / 17.33 |

**Flakiness（要跟）**：同一隻 exe、同一部 VM，第一次 run（21:39，attempt 1）只量到 **2/3** —— `900-high-split` 停在 `declared / CASE_SPEC`。當時該 case 嘅 note 係 `runtime window 683x512 is not case 900-high-split (1280x900 +/-2)`（即 sweep 還原之後嘅最後一次 tick 蓋過咗），冇留低 stop 當刻嘅數字。單 case 診斷（`SMARTSSH_MEASURE_CASE=900-high-split`）在同一 session **量到 1280×900（h 832 / 48 rows / 177 cols）**，所以 1280×900 喺這部機係做得到，唔係環境限制 —— 即係 sweep 有一次漏咗呢個 stop。之後 attempt 3 同一設定 **3/3** 成功。建議 owner 跟進 sweep 第三個 stop 嘅時序（`MEASURE_SETTLE_MS=350 / MEASURE_DWELL_MS=900` 對 renderer 120ms tick），令「一次啟動 3/3」變成確定，而唔係睇彩數。

## ② armed coverage

判檔本身印 `armed coverage: 3/3 cases armed (armed>=1 required)`（`Get-ArmedCoverageLine` 有對到，checklist 亦印 `MEASURE armed coverage …`）。三個 case 都係 `trustVisible.armed=true / trust=propose / gate=clean`，冇 `armedWaived`，即係真 armed 而唔係靜默 waiver。QMP 截圖右上 chip 亦見到 `建議 · 已武裝`（DOM: `data-smartssh-armed=true`、`data-smartssh-trust=propose`）。

## ③ 批准後 bar 終態 + 只 dispatch 一次

真 bar、真 relay（`smartssh/relay/server.mjs` v2，127.0.0.1:8815）＋被動 observer：

1. 提案 → bar mount：`data-state=proposed`，按鈕 `批准 Enter / 唔好 Esc / 全文 F`；`clickGuard` = `KBD「批准 Enter」`（真 CDP mouse 事件，`isTrusted=true`）。
2. 撳批准 → relay observer 收到 **1 條** `POST /v1/command.dispatch`：HTTP 200、`status=executing`、UA `tabby/1.0.253 … Electron/43.7.0`（即 app 自己）。
3. bar 進終態：`data-state=exited`、文字 `已執行 · 22:13:10`、`approveCandidates=0`，只剩 `echo DISPATCH_253_OK` 同 `收 Esc`（截圖 `windows-screenshot-bar-terminal-2444E11A.png`）。
4. 同一位置再撳：140ms 後嗰下落在 `停 Esc`（settling 嘅控制），之後再撳舊批准位置命中唯讀 `P「已執行 · 22:13:10」`，observer 次數不變 → **冇第二次 dispatch**。
5. relay 層：同一個 `proposal_id`、新 `Idempotency-Key` 再 POST → **409 `stale_approval`**。
6. 命令真係跑咗：截圖見到 `echo DISPATCH_253_OK` → `DISPATCH_253_OK`（DOM 嘅 xterm 係 canvas，accessibility 文字係空，所以用畫面做證）。

**要講清楚嘅限制**：v1.0.253 嘅 bar 一批准就離開 `proposed`，而 `barModel` 嘅 terminal 狀態唔容許 `approve` 控制存在，所以「第二次撳批准」在實機 **構造唔到**（button 已經冇）。本次觀察到嘅係「同一 proposalId 第二次 dispatch 被拒」嘅三個證據：bar 終態無批准控件、relay 409 `stale_approval`、以及 `smartssh/verify/approve-terminal-state.test.mjs`（`fb7f918` 上綠）嘅 `already_dispatched` 斷言。冇觀察到任何用戶可見嘅 `already_dispatched` 字句，因為喺正常流程下呢個 refusal 唔會出現。

## ④ vcredist 啟動引導

用 shipped main process 自己嘅開關 `SMARTSSH_SIMULATE_MISSING_VCRUNTIME=1`（唔係測試自己砌 MessageBox），session 1 實跑：

- 出 `#32770` 對話框，標題 `Smart SSH · 需要 Microsoft Visual C++ 2015–2022 x64 Redistributable`，內容列出缺 `vcruntime140.dll, msvcp140.dll`、搜過嘅兩個目錄、下載 URL `https://aka.ms/vs/17/release/vc_redist.x64.exe`、docs 連結同修復步驟；對話框自己標明 `simulated / 模擬` —— **可讀提示，唔係卡 splash**。
- 同時間 **冇** `Chrome_WidgetWin_1` 主視窗；用 `WM_CLOSE` 關窗後 stub **exit code 3**（`EXIT_CODE_MISSING_RUNTIME`）。
- 對照組（唔設開關）：主視窗 `Smart SSH` 正常開，冇 runtime 對話框 → `VERDICT=PASS`。
- 證據：`windows-vcredist-2444E11A.json`、`windows-screenshot-vcredist-2444E11A.png`。

## 未驗 / 限制

- **冇做**「真正移除 runtime 嘅乾淨 Windows」測試（會改 machine state，超出本卡同 VM 交還窗口）；用咗 app 自己嘅 simulate 開關，而對話框本身有標示。
- xterm 係 canvas，`確認碼 / Ctrl+C` 等 control 只靠 DOM 屬性 + 畫面；冇逐個 control 做 UIA 驗證（另卡 `t_6133875f` 已做 UIA smoke）。
- 只驗 portable asset；`setup-x64` 冇跑。
- 三個 attempt 之中 attempt 2 嘅 bar 過期係**我方 harness 錯**（QMP watcher 讀到上一個 run 嘅舊 flag，ack 太遲），唔算產品缺陷，已記錄在 flow JSON。

## 檔案

- `ci-status/windows-metrics-2444E11A.json`
- `ci-status/windows-checklist-2444E11A.log`
- `ci-status/windows-armed-flow-2444E11A.json`
- `ci-status/windows-relay-dispatch-2444E11A.jsonl`
- `ci-status/windows-vcredist-2444E11A.json`
- `ci-status/windows-run-2444E11A.log`
- `ci-status/windows-screenshot-armed-2444E11A.png`（批准前：armed bar）
- `ci-status/windows-screenshot-bar-terminal-2444E11A.png`（批准後：`已執行` 終態）
- `ci-status/windows-screenshot-executed-2444E11A.png`（命令輸出）
- `ci-status/windows-screenshot-vcredist-2444E11A.png`（缺 runtime 對話框）
