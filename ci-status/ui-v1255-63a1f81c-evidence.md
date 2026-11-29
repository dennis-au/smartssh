# v1.0.255 出廠驗收 — 四張實機圖 + metrics + sha 三邊一致（t_e5e15b20）

同一隻 binary：`smartssh-1.0.255-portable-x64.exe`，tag `v1.0.255` → commit `742d1a2`，
buildinfo `1.0.255 / sms.98 / 742d1a2`（2026-11-29T19:14:34Z），CI run 46298735452 success。

## sha256 三邊一致（實測值）

| 來源 | 值 |
|---|---|
| release asset digest（GitHub API, asset 809563209） | `63A1F81CEF3B90B274F38370D34CE4FB28D8789923C2389276EB305F51B70114` |
| `artifact-sha256.txt` 內同一行（檔案本身 sha256 `300819E6…221B6`） | `63A1F81CEF3B90B274F38370D34CE4FB28D8789923C2389276EB305F51B70114` |
| VM 210 內 `Get-FileHash`（127,830,375 bytes） | `63A1F81CEF3B90B274F38370D34CE4FB28D8789923C2389276EB305F51B70114` |

三個值逐字相同。app 自己寫入 metrics 的 `build.sha256` 亦是同一值（自我綁定）。

## 四張圖（VM 210 實機 QMP screendump，1920×1080）

| 檔名 | 內容 | 觀察 |
|---|---|---|
| `ui-v1255-63a1f81c-01-main-titlebar.png` | 主視窗 + 自繪標題列 | 標題列由 renderer 繪製（`Smart SSH` + 最小化/最大化/關閉），無原生 caption；右上 chip「信任: 關」，單一 terminal tab |
| `ui-v1255-63a1f81c-02-bar-pending.png` | 提案 bar 待批 | badge「Hermes 提案」、指令 `echo DISPATCH_255_OK`、三粒掣 `批准 Enter` / `略過 Esc` / `全文 F`；DOM `data-state=proposed`、`data-gate=clean`，chip `data-smartssh-armed=true` `trust=propose`「建議 · 已武裝」 |
| `ui-v1255-63a1f81c-03-approved-executed.png` | 批准後終態 | `已執行 · 04:21:36`（DOM `.done-chip` = `已執行 · 04:21:36`），批准掣已消失（`approveCandidates=0`，只剩 `收 Esc`），terminal 印出 `DISPATCH_255_OK` |
| `ui-v1255-63a1f81c-04-settings-hermes.png` | Settings → Hermes 連線 | 三組齊：`Relay 位址` / `Profile` / `憑證`；relay `http://127.0.0.1:8816`、profile `qaprof-b`、token 欄位 `已設定（留空＝保留）`（不回讀）；綠 chip `成功` —「已連上 relay http://127.0.0.1:8816（2 個 tab 註冊中）。」 |

第 4 張來自同一 exe 的第二個視窗（`SMARTSSH_MEASURE` 關閉），因為掃描後視窗停在 683×512，
設定頁 577px 高，動作列與 chip 會被切走；用 app 自己的「最大化」掣放大到 innerHeight 600→1032
後三組與 chip 同時在畫面內（`windows-settings-63a1f81c.json` 記錄 before/after 與各組 onScreen）。

## metrics（app 自己寫的文件，非人手填）

`windows-metrics-63a1f81c.json`（run 結束時的 app 文件）：

| case | measured | dprSource | window | viewport | armed | gate |
|---|---|---|---|---|---|---|
| 683x512 | true | runtime | 683×512 dpr1 | 346.75px / 14 rows / 93 cols | true | clean |
| 911x512 | true | runtime | 911×512 dpr1 | 436px / 18 rows / 126 cols | true | clean |
| 900-high-split | true | runtime | 1280×900 dpr1 | 824px / 34 rows / 179 cols | true | clean |

**3/3 measured:true，0 個 declared / CASE_SPEC。** `windows-metrics-63a1f81c-at-sweep.json`
是同一 run 在掃描剛完成時（每個 case 正處於自己尺寸、bar 未掛上）的 app 文件，683x512 當時是
436px / 18 rows。差別原因：bar 掛上後終端可視高度少 89px，app 下一個 tick 以 bar 在場的視窗重測，
所以最終文件 683 case 的 viewport 是 14 rows。兩個文件都是 app 寫的 live 量測，無人手改。

## windows-checklist（同一 run，同一 exe）

`windows-checklist-63a1f81c.log`：**60 pass / 0 fail / 0 skipped**（harness 行 66 PASS、0 FAIL、
0 SKIPPED），`live measurements: 3/3 (measured:true only; declared cases excluded)`，
`armed coverage: 3/3 cases armed`，`ALL CHECKS PASSED (skipped: 0)`。

## armed / dispatch 證據

- relay observer `relay-dispatch-63a1f81c.jsonl`：**恰好 1 行**，
  `POST /v1/command.dispatch` → 200 `executing`，UA `tabby/1.0.255 … Electron/43.7.0`。
- 同一 run 第二粒撳（批准位置）只命中 `echo DISPATCH_255_OK` 按鈕，observer 行數 1→1（無第二次 dispatch）。
- `windows-armed-flow-63a1f81c.json`：debugger 全部 timeline（arm 兩次 sample 一致 → trusted、
  gate `clean`、clickGuard `isButton=true inBar=true`、terminal `exited`）。

## mica

renderer 冇輸出 `[smartssh] mica: …` 記錄，main 的 `setBackgroundMaterial("mica")` 日誌在
portable stub 內被吞（stub 不轉發 stdout），所以本卡記 **`mica: unsupported`（未能觀察，非失敗）**。
