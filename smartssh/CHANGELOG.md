# Changelog

版本號 = SmartSSH base version（`.github/workflows/smartssh-win.yml` 的 `SMARTSSH_VERSION`）。
顯示用版本另加 build 與 commit，格式見 [README.md](README.md#版本)。

## [未發佈]

### sweep 每個 stop 都要「確認」，唔可以靠 120ms tick 撞彩（t_b10bd9b5）
- 實測問題：同一隻 exe、同一部機，第一次啟動只量到 2/3，第三次 3/3。原因係 sweep 只做 resize，
  讀數交畀 renderer 每 120ms 嘅 poll；視窗啱啱 resize 完嘅頭幾格 frame，終端可能仲未有 layout
  （`xterm.rows === 0`、content rect 高 0），嗰個 stop 就冇讀數，個 case 就跌落 `declared`。
- 修法：sweep 每個 stop 由 main process 主動問 renderer（`smartssh-measure-read` →
  `smartssh-measure-reading`），`measureAtStop()` 有界重試（12 次 × 100ms）直到 renderer 報
  「就係呢個 case 幾何」為止，先至畀個窗移去下一個 case。stop 讀數由 `proposalService.measureNow()`
  記落該 case，唔使等 poll。
- 可觀測性：stop 讀唔到嘅原因會變成該 case 嘅 `measurementNote`
  （`sweep stop reading for 900-high-split (attempt 12): the terminal has no layout yet (...)`），
  之後嘅 tick 唔可以再覆蓋佢；`measureSmartSSHCase()` 讀唔到時亦會講原因，唔再交一個靜默 `{}`。
- 門檻冇動：幾何判斷照舊 `±2px`，讀唔到就係 `declared`，judge 冇放寬。

### 三個 case 全部真量測（resize sweep）
- 量測模式再唔係「一個 app 啟動只度到一個 case」：第一個終端分頁開始捕捉之後，main process 用
  `BrowserWindow.setContentSize` 依次把視窗 resize 去 `683x512`、`911x512`、`900-high-split`，
  每個幾何停留等 xterm 重排＋renderer 捕捉，量完回復原本尺寸。一次啟動可以 `live measurements: 3/3`。
  renderer 只交佢真正見到嘅 viewport，寫入與否仍然由 writer 判（≤2px 才算該 case）—
  `smartssh/app/measureWindow.mjs`（`measurementPlan()` / `resizeWindowTo()` / `sweepWindowCases()` /
  `measureAllCases()`）、`app/lib/window.ts`、`tabby-core/src/api/hostApp.ts`、
  `tabby-electron/src/services/hostApp.service.ts`、`tabby-terminal/src/api/baseTerminalTab.component.ts`
- 誠實 fallback：resize 唔支援（headless）、setContentSize 拋錯、視窗已毀、或被螢幕工作區夾住而
  達不到 case 幾何時，該 case 保持 `measured:false` / `declared:true` / `dprSource:"CASE_SPEC"`，
  `measurementNote` 用真實原因開頭（例如 `window resize to 1280x900 did not take effect: the content
  size is 1280x720 ...`）再駁 writer 的 verdict，冇得再用宣告值冒充實測。
- judge 完全冇放寬：三個 case 全部 fallback 嘅檔仍然 `exit 2` 並印 `no live measurement`。
- 契約測試：mock window 驅動三個 case（真 resize､±2px 邊界､clamp､headless 忽略 request､renderer
  讀到第二個尺寸､讀數拋錯､destroyed､原尺寸回復､3/3 判檔 PASS､全 fallback 判檔 FAIL）—
  `smartssh/verify/live-measure-3of3.test.mjs`
### 判官收緊：armed=true 唔可以配 token_empty / token_untrusted（判官規則集 2）
- 覆核 `t_5382f8b9` 時發現：`armed=true` + `trustVisible.gateReason='token_empty'` 嘅 metrics
  檔仍然 exit 0、`56 pass / 0 fail / 1 skipped` —— `judgeMetrics()` 對 armed 嘅唯一檢查係
  `tv.armed === (trust ∈ {propose, readonly_auto})`，gateReason 只喺 **unarmed** 分支查過係
  唔係字串。即係驗收卡第 3 項「gate 原因唔係 token_empty/token_untrusted」，`windows-checklist.ps1`
  個 `PASS UI metrics judged` 證明唔到，要人手讀數才成立。
- **設計決定：`clean` 唔係 armed 嘅唯一合法值。** `armed` 講嘅係 token（`armed()` 要 token 非空
  而且 trusted），唔係 prompt 乾淨；真 armed session 一樣會坐喺 dirty / continuation /
  alt_screen / settling。所以新規則 = 白名單 `ARMED_GATE_REASONS`（`gate.mjs` + `settle.mjs`
  全部 reason）+ 黑名單 `TOKEN_GATE_REASONS = ['token_empty', 'token_untrusted']`，並且雙向釘死：
  產品新增一個 reason 而判官未分類 → 紅，白名單有產品唔會出嘅值 → 紅。
- 每個 case 各加兩條判官規則：`armed case gateReason is a real gate reason, not a token state`、
  `armed case records one gateReason, not two disagreeing copies`（開發者一份 gateReason 寫落
  case 同 chip 兩個位，兩份唔一致即係有人改過，只查其中一份等於留一半盲點）。
- 版號：設計契約仍然係 **v53**（冇 v54 設計頁，不冒充）；判官規則集另有 `JUDGE_RULES = 2`，
  `metrics-check.mjs` 會印 `judge rules: 2`，所以舊 transcript 唔會被當成新規則之下嘅證據。
  `SMARTSSH_MEASURE` 對外語義、`windows-checklist.ps1` 判定語義都冇改（清單照舊只睇 judge 的
  exit code，新規則自動生效）。
- 契約測試：`smartssh/core/metrics.test.mjs`（mutant 必須紅、`clean` 以外十個 reason 必須綠、
  捏造／缺失／`token-empty` 變形必須紅、兩份唔一致必須紅、白名單對 `gate.mjs`/`settle.mjs`
  雙向比對）、`smartssh/verify/metrics-evidence.test.mjs`（真 armed 文件 exit 0；同一份改
  `trustVisible.gateReason=token_empty` → exit 2；只改 case 層 → exit 2）。

### dev build 終於有可讀嘅 build 身份（metrics 唔再靜靜唔寫）
- 之前 `0.0.0-dev` 呢個 base 過唔到 consumer 嘅 `BASE_RE`（`^\d+\.\d+\.\d+$`），
  `parseBuildInfo()` 回 `null` → `readBuildInfo()` 回 `null` → `metricsDocument()` throw，
  而 throw 被 `metricsError` 吞掉：`SMARTSSH_MEASURE=1` 之下**一個寫入都冇、console 亦冇 error**，
  `windows-checklist.ps1` 只可以 SKIPPED。1.0.249 寫得到只係因為佢個 base 係 `1.0.249`。
  現在 `BASE_RE` 接受 semver 嘅 prerelease 後綴（`0.0.0-dev`、`1.0.250-nightly.7`），
  `v1.0.238`／`dev`／`0.0.0-dev-` 仍然拒絕 — `smartssh/core/buildinfo.mjs`
- About／版本 chip 對 dev build 由 `dev` 變成 `0.0.0-dev · sms.61 · 5afedd6`：dev build 有真身份，
  但 base 仍然係 `0.0.0-dev`，唔會冒充任何 release 號。
- 產品副本都搵得到：portable exe 嘅 buildinfo 由 CI 寫入 payload（`resources/extras/`），
  解壓後喺 `process.resourcesPath` 隔籬，而 `PORTABLE_EXECUTABLE_DIR` 指住 stub 資料夾，
  所以舊 lookup 一定要人手喺 stub 隔籬放一份。現在 lookup 會 fallback 讀 payload 自己嗰份
  （operator 放嘅仍然優先）— `smartssh/app/proposalService.mjs` (`buildInfoPaths`)
- metrics 失敗唔會再靜：`createProposalService({ onMetricsError })` 每個唔同原因只報一次，
  tab 會寫入 app log 同 renderer console（`SmartSSH UI metrics write failed: …`）—
  `smartssh/app/proposalService.mjs`、`tabby-terminal/src/api/baseTerminalTab.component.ts`
- 契約測試：dev 身份 parse、producer（workflow `SMARTSSH_VERSION_FALLBACK`）→ consumer 來回、
  portable payload 身份 fallback、`onMetricsError` 只報一次且帶真原因 —
  `smartssh/core/buildinfo.test.mjs`、`smartssh/core/buildinfoWrite.test.mjs`、
  `smartssh/app/proposalService.test.mjs`、`smartssh/app/metricsWriter.e2e.test.mjs`

### 真量測唔可以歸零（metrics 誠實化）
- writer 只有收到 runtime 交出的真實 viewport（`measuredViewport`：`wCss`/`hCss`/DPR/`rows`/`cols`/
  `cellHeightPx`/`heightPx`，而且同該 case 幾何相差 ≤2 CSS px）才會標 `measured:true` /
  `declared:false` / `dprSource:"runtime"`；拿唔到、唔齊或唔吻合就 fallback `measured:false` +
  `dprSource:"CASE_SPEC"`，並在 `measurementNote` 寫明原因，冇得再「宣告」成實測 —
  `smartssh/app/proposalService.mjs`
- 量測模式下視窗本身就係 case 幾何（預設 683×512，可用 `SMARTSSH_MEASURE_CASE` 揀第二個 case），
  renderer 只交真實讀數，匹配與否由 writer 判 — `smartssh/app/measureWindow.mjs`、`app/lib/window.ts`、
  `tabby-terminal/src/api/baseTerminalTab.component.ts`
- judge：`measured:true` 數量為 0 直接 FAIL（錯誤字串含 `no live measurement`），`metrics-check.mjs`
  另印 `JUDGE FAIL:` 原因行；`0/3 declared` 唔可能再出現 `ALL CHECKS PASSED` —
  `smartssh/core/metrics.mjs`、`smartssh/core/metrics-check.mjs`
- Windows checklist：judge 失敗時逐條印出原因（`FAIL     UI metrics  <reason>`），唔會只印 pass 數 —
  `smartssh/verify/judgeFailure.ps1`、`smartssh/verify/windows-checklist.ps1`
- 契約測試：writer 真量測與 fallback、judge 對 0 真量測必須 FAIL、declared 冒充 measured 必須 FAIL、
  checklist 原因輸出（有 PowerShell 時真跑，冇就 SKIPPED 講原因）—
  `smartssh/verify/live-measure.test.mjs`、`smartssh/verify/checklist-judge-reason.test.mjs`

### 證據綁定與誠實標記（metrics）
- UI metrics 必須記錄 `build.sha256`；Windows checklist 以受測 exe 的 SHA-256 比對。
- `trustVisible.armed` 取自即時 token 狀態，未 armed 時須附上 `gateReason`，不再一律寫 `true`。
- 每個 case 標示 `measured` 或 `declared` 並記錄 DPR 來源；實測覆蓋率不計宣告的幾何。

### 系統需求（缺 runtime 唔再卡 splash）
- 主進程在任何視窗建立之前先探測 `vcruntime140.dll` / `msvcp140.dll`；缺失就跳雙語對話框
  （原因、缺少哪個 DLL、官方下載連結、「已安裝，重試」、「結束」→ exit code 3），
  不會再出現「只有 splash、主視窗永遠不出現、乜都冇講」— `smartssh/app/vcredist.mjs`、
  `app/lib/vcredistPreflight.ts`
- 驗收清單第 0 段做同一個檢查，缺失時**任何量測都不執行**並以 exit code 3 失敗；
  `-RuntimeDirs` 只供隔離目錄模擬，用了會印出來 — `smartssh/verify/windows-checklist.ps1`
- 清單的 redirected stdout 釘死 UTF-8：PowerShell 5.1 原本按 OEM code page（runner 上係 437）輸出，
  中文變 `??`、`2015–2022` 的 en dash 被 best-fit 成 `-`，令 Windows 上讀到的訊息同常數不一致
  （run 22 就是這樣紅的）。現在有 byte 級測試守著 — `smartssh/verify/vcredist-preflight.test.mjs`
- 決策記錄：為何選「偵測 + 指引（支援自行放 installer）」而非內嵌微軟 installer —
  `smartssh/docs/vcredist-decision.md`
- 契約測試：清單次序、訊息字串與下載 URL、exit code、app 側接線，以及有 PowerShell 時真跑
  正反兩向 — `smartssh/verify/vcredist-preflight.test.mjs`、`smartssh/app/vcredist.test.mjs`

## [1.0.238] — 2026-11-27

### 提案閘門與 bar

- Gate 五個值 `clean` / `prompt_dirty` / `settling` / `alt_screen` / `continuation`，
  純函式、零 xterm 依賴 — `smartssh/core/gate.mjs`
- Settler：feed 後要見到輸出、見到 prompt 行，再用 150 ms 靜默窗決定 — `smartssh/core/settle.mjs`
- Gate input 狀態機（typed input、selection、scrolled、continuation 等阻擋原因）— `smartssh/core/gateInput.mjs`
- Bar model：九個 state `proposed` / `counting` / `settling` / `executing` / `exited` /
  `rejected` / `aborted` / `expired` / `offline`，每個 state 限定可出現的控制項 — `smartssh/core/barModel.mjs`
- Tail hint 判定（只認 shell 自己畫的 hint cell）— `smartssh/core/tailhint.mjs`
- 提案展開預覽 — `smartssh/core/preview.mjs`

### Redaction 與推送

- 七條去敏規則 `env_key` / `bearer` / `url_cred` / `cli_password` / `known_prefix` /
  `private_key` / `password_prompt`，mask 用 `***`，處理不可見字元、mask 不重疊 —
  `smartssh/core/redact.mjs`
- 獨立 audit 覆核 mask 覆蓋 — `smartssh/core/audit.mjs`
- Push payload：不帶原始行，severity 由 mask 結果推導 — `smartssh/core/pushPayload.mjs`

### Relay v2

- 路由、Bearer 認證（timing-safe，401 `token_invalid`）、200 行上限與 truncation 計數 —
  `smartssh/relay/server.mjs`、`smartssh/relay/state.mjs`、`smartssh/relay/response.mjs`
- 完整 wire contract 文件 — `smartssh/relay-contract.md`
- dev-only fault injection（`RELAY_DEV=1`）— `smartssh/relay/devFault.mjs`

### Metrics

- Metrics schema 1：三個 case、九個 bar state、collapsed 必須 height 0 且仍掛載 —
  `smartssh/core/metrics.mjs`
- 測量結果寫入 case 檔 — `smartssh/core/metricsWriter.mjs`
- 檢查器 — `smartssh/core/metrics-check.mjs`

### 版本與診斷

- Buildinfo 解析：strip BOM、base/build/commit 嚴格驗證、不合格顯示 `dev` —
  `smartssh/core/buildinfo.mjs`
- 診斷包（copy_diag 用）— `smartssh/core/diagnostics.mjs`

### Portable 與產品身份

- Portable userData 重定向：可寫 → `<exe>\data`；唯讀 → `%TEMP%\smartssh-ro`；
  永不靜默寫 `%LOCALAPPDATA%`；用探測檔而非 `mkdir` 判斷可寫性 —
  `smartssh/app/portablePath.mjs`、`app/lib/portable.ts`
- 產品身份：productName `Smart SSH`、appId `com.smartssh.app`、
  artifactName `smartssh-<version>-portable-<arch>.exe` — `scripts/build-smartssh.mjs`

### 驗證

- 單一測試入口（自動探索 16 個 test 檔）— `smartssh/verify/test-all.mjs`
- 產品身份靜態檢查 — `smartssh/verify/check-identity.mjs`
- 文件完整性檢查 — `smartssh/verify/check-docs.mjs`
- Windows 驗收清單（含唯讀資料夾與 SmartScreen 項）— `smartssh/verify/windows-checklist.ps1`
- 本機 build 腳本 — `smartssh/verify/build-local.ps1`

## 合併狀態（發佈前必讀）

此版文件描述的是 1.0.238 的完整意圖；下列項目在各自分支完成並已驗證，但**尚未合併入
`smartssh`**。由 `smartssh` HEAD 直接 build 出來的 exe **不含**它們：

| 項目 | 來源分支 | 影響 |
| --- | --- | --- |
| Portable 重定向（`smartssh/app/portablePath.mjs`、`app/lib/portable.ts`） | `wt/t_6cf5f28f`（d6b0620） | 未合併時只有舊行為：exe 旁邊**已存在** `data\` 才使用，唯讀位置會落回 `%APPDATA%` |
| 產品身份覆寫（`scripts/build-smartssh.mjs`） | `wt/t_6cf5f28f`（d6b0620） | 未合併時 productName 仍是 Tabby，artifact 仍是 `tabby-…` |
| 單一測試入口（`smartssh/verify/test-all.mjs`）、身份檢查（`check-identity.mjs`） | `wt/t_adbc0c00`（78aff41）、`wt/t_6cf5f28f` | 未合併時 CI 沒有一鍵全跑與身份檢查 |

## 未包含（base HEAD `3a771f6` 上明確沒有）

以下是文件與卡片常被誤讀成「已做」的項目，在 `3a771f6` 這個 base HEAD 上**未**落地，故不列為功能。
relay client 仍在另一條工作線上，落地後本節應同步刪除：

- **App 內 relay client**：`SMARTSSH_RELAY_URL` 在整個 repo 沒有任何消費端；
  relay 只有服務端。因此 bar 的 `offline` state 目前只存在於 model，不會由網絡狀況驅動。
- **Proposal producer**：app 內沒有把提案寫入 `smartsshProposal` 的呼叫端。
- **Bar UI 接線**：`app/` 內沒有任何檔案引用 `barModel`。
- **Relay 端執行**：relay 只記錄 dispatch，永不執行命令（這是設計，不是缺漏）。
