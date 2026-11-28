# VC++ 2015–2022 x64 runtime：選「方案 B（啟動引導）」的決定與理由

狀態：**已決定**（1.0.243 起實作，本文件於 1.0.247 改寫成卡片的 A/B 命名）。
決定：**方案 B — 啟動時引導，不內建 Microsoft binary。**

實作位置（單一真相）：

| 檔案 | 角色 |
| --- | --- |
| `smartssh/app/vcredist.mjs` | DLL 清單、雙語訊息、`EXIT_CODE_MISSING_RUNTIME=3`、下載 URL（**唯一的清單**） |
| `smartssh/app/vcredistStartup.mjs` | 缺 runtime → 對話框 → 重試／下載／安裝／取消 的純邏輯（無 `electron`，可離線測） |
| `app/lib/vcredistPreflight.ts` | Electron 轉接層：真實檔案探測、原生對話框、執行使用者提供的 installer |
| `app/lib/index.ts` | 在建立任何視窗前呼叫；未解決 → `app.exit(3)` |
| `smartssh/app/vcredistContract.mjs` | 由上面兩者產生 JSON 契約，給驗收清單讀（避免第二份清單） |
| `smartssh/verify/windows-checklist.ps1` | 第 0 段經 `node … --base64` 讀該契約；缺 runtime → exit 3，任何量測都未執行 |

## 事實（量測所得，非推測）

VM 210（Windows 11 Enterprise Eval 24H2, 26100.1742）全新安裝後直接跑
`smartssh-1.0.242-portable-x64.exe`：

| 觀察 | 值 |
| --- | --- |
| 視窗 | 只有 splash，主視窗永遠不出現 |
| 主進程 | 沒有 crash log、沒有 dialog |
| 根因 | `russh.win32-x64-msvc.node` `dlopen` 失敗，Windows **error 126** |
| 連鎖 | renderer 拋 `NullInjectorError: No provider for HostAppService`，safe-mode 重試亦失敗 |
| 裝 `vc_redist.x64.exe` 後 | 六步驗收 PASS |

VC++ 2015–2022 x64 runtime 在乾淨 Windows 上**不保證存在**（OEM image、精簡版、Server Core、
部分受管企業 image 都會缺），所以這是產品缺陷，不是驗收機的問題。

## 兩個方案（卡片的 A / B）

### 方案 A — 內建 `vc_redist.x64.exe`

`electron-builder.yml` 加 `extraFiles` 把 25 MB 的 `vc_redist.x64.exe` 打包進 exe；啟動時偵測缺失 →
靜默或互動安裝 → 重新啟動。CI 產物需含該檔，並在 `ci-status/<run>.json` 記錄其 sha256。

- 成本：exe 121 MB → 約 146 MB（+20%）。portable target 每次啟動都要多解壓 25 MB。
- 必須背 Microsoft redistributable 授權聲明（`docs/` 與 installer 內），並在 CI 加「缺檔即 build 失敗」
  的 gate——`extraFiles` 缺檔是**靜默**的（run 19 就曾這樣出廠零 plugin）。
- 仍然避不開 UAC：`vc_redist` 一定要提權安裝。

### 方案 B — 啟動引導（**採用**）

不打包任何 Microsoft 檔案。app 在任何視窗出現**之前**探測 `vcruntime140.dll` / `msvcp140.dll`；
缺失就顯示原生雙語對話框：

- 標題：`Smart SSH · 需要 Microsoft Visual C++ 2015–2022 x64 Redistributable`
- 內容：缺哪個 DLL、已搜尋哪些目錄、原因（error 126 / `russh.win32-x64-msvc.node`）
- 按鈕：**開啟下載頁面**（`https://aka.ms/vs/17/release/vc_redist.x64.exe`）、**已安裝，重試**、**結束**
- 若使用者自己把 `vc_redist.x64.exe` 放在 exe 旁邊：多一個 **安裝本機的 vc_redist.x64.exe**，
  以 `/install /passive /norestart` 執行，完成後重新探測
- 按「結束」或關窗 → `exit code 3`，**不會**再退回「卡 splash」

README「系統需求」章節寫明上述行為與下載連結（使用者可見的承諾）。

## 決定：方案 B

三個理由，按重要性：

1. **真正的缺陷是「靜默」，不是「缺 DLL」。** 使用者看到的是「一裝即開唔到、只見到 splash，乜都冇講」。
   B 把這個缺陷完全消除：一句可讀的原因、一個下載連結、一個重試鍵，而且**在任何視窗出現之前**就講清楚。
   A 只省掉一次瀏覽器下載，卻要付出體積、CI gate 與授權維護。
2. **A 避不開 UAC，換不到少一步操作。** `vc_redist` 一定要提權安裝，使用者無論如何都要按一次 UAC。
   既然如此，多背 25 MB 沒有換到任何操作上的簡化。
3. **B 出廠不含任何 Microsoft binary，授權面最乾淨。** 我們不散布、不轉載、不再托管微軟的二進位檔；
   使用者由微軟官方 `aka.ms` 取得，授權關係是「使用者 ↔ Microsoft」。A 則要在 `docs/`、installer
   與 CI 產物三處維護授權聲明與雜湊。

程式永遠不會在缺 runtime 的情況下硬著頭皮啟動：那樣只會重現原本的 splash 死局，並讓 log 看起來像別的錯。
程式也永遠不會自行下載並執行二進位檔（未簽章的 portable app 做這件事安全上不可接受）——
下載是使用者在瀏覽器裡的動作，app 只執行**使用者自己放進去**的 installer。

## 授權合規聲明

- 本專案**不散布** Microsoft Visual C++ Redistributable 的任何檔案：repo、portable exe、setup.exe 與
  CI artifact 內都沒有 `vc_redist.x64.exe`，也沒有 `vcruntime140.dll` / `msvcp140.dll`。
- 使用者依 Microsoft 的官方連結自行下載與安裝，授權條款為 Microsoft 的 Visual Studio 授權條款；
  本專案不對該二進位檔再授權、不修改、不重新打包。
- 對話框顯示的 URL 是 Microsoft 的穩定轉址（`https://aka.ms/vs/17/release/vc_redist.x64.exe`），
  說明頁為 <https://learn.microsoft.com/cpp/windows/latest-supported-vc-redist>。
- 若日後改採方案 A（內建），必須同時：在 `docs/` 與 NSIS installer 內保留上述授權聲明、在
  `ci-status/<run>.json` 記錄 `vc_redist.x64.exe` 的 sha256、並加一個「檔案不存在就 build 失敗」的
  CI gate。三者未齊不得發布。

## 具體行為（可驗證）

| 場景 | 行為 |
| --- | --- |
| 有 runtime | 完全沒有額外步驟；preflight 只做兩次 `existsSync` |
| 缺 runtime，在線上 | 對話框：原因 + 官方下載連結（開啟瀏覽器）+「已安裝，重試」+「結束」 |
| 缺 runtime，exe 旁有 installer | 對話框多一個「安裝」；跑 `/install /passive /norestart`，完成後重新探測 |
| 使用者按「結束」/ 關閉對話框 | `app.exit(3)`，**不會**再出現「卡 splash」 |
| 重試仍然失敗 | 對話框再出現（不會靜默掉回 splash）；有次數上限（12），超過即以 exit 3 結束 |
| 非 Windows（dev） | preflight 是 no-op（`applicable=false`） |
| 驗收清單 | 第 0 段讀共用契約後探測；缺失 → exit 3，訊息含 runtime 名稱與下載 URL，且**任何量測都未執行** |
| 驗收清單讀不到契約 | exit 4，訊息明講「nothing was measured」——不會假裝成 runtime 缺失或通過 |

## 測試（機器可驗證）

| 檢查 | 指令 | 釘住什麼 |
| --- | --- | --- |
| 啟動流程兩條路徑 | `node smartssh/app/vcredistStartup.test.mjs` | ① 缺失 → 按重試 → 重探成功 ⇒ `action:'continue'`、`exitCode:0`、冇跑 installer、冇開 URL；② 取消／關窗 ⇒ `action:'exit'`、`exitCode:3`；另加對話框逐字內容、下載分支、drop-in installer 分支、對話框拋錯、次數上限 |
| 契約由 app 事實導出 | `node smartssh/app/vcredistContract.test.mjs` | 清單／標題／URL／exit code／對話框按鈕逐項等於 `vcredist.mjs` / `vcredistStartup.mjs`；base64 傳輸 ASCII 且可還原；錯誤參數 exit 2 |
| 清單與 app 共用同一份清單 | `node smartssh/verify/vcredist-preflight.test.mjs` | PS 內再無硬編清單／標題／URL；有 PowerShell 的機器上真跑：空目錄 → exit 3、有 DLL → exit 1、**改契約多一個 DLL → 報新 DLL**、壞契約 → exit 4 |
| 全部 | `node smartssh/verify/test-all.mjs` | exit 0 |

## 驗證（VM 210 實機，2026-11-28 重跑）

| 檢查 | 怎麼做 | 結果 |
| --- | --- | --- |
| 清單：缺 runtime | `windows-checklist.ps1 -Exe <exe> -ExpectedSha <sha> -RuntimeDirs <空資料夾>` | **exit 3**，訊息含 runtime 名稱與下載 URL，`sha256` / size / 啟動測試等量測**完全冇執行** |
| 清單：有 runtime | 同上，`-RuntimeDirs <放住兩個 DLL 的資料夾>` | preflight `PASS vc++-runtime`，之後照常走到 exe 檢查（故意指向不存在的 exe，所以 exit 1） |
| 清單：契約被改 | `-ContractScript <多一個 DLL 的契約> -RuntimeDirs <空資料夾>` | **exit 3**，且報的是契約新增的 DLL 名（證明真的讀契約，不是自己有一份） |
| 清單：契約壞 | `-ContractScript <exit 5 的腳本>` | **exit 4**，訊息 `vc++-runtime-contract`，沒有假裝 runtime 缺失 |
| App：缺 runtime | `smartssh/verify/vcredist-dialog-proof.ps1 -Electron <electron.exe> -AppDir <app> -Simulate`（Electron 43 + webpack main bundle，`SMARTSSH_SIMULATE_MISSING_VCRUNTIME=1`） | 只有一個 `#32770`，標題「Smart SSH · 需要 Microsoft Visual C++ 2015–2022 x64 Redistributable」，**冇 `Chrome_WidgetWin_1`**；`WM_CLOSE` 後 **exit code 3**（`VERDICT=PASS`） |
| App：對照組 | 同上但唔加 `-Simulate` | 冇 `#32770`，出現 `Chrome_WidgetWin_1` 應用視窗（`VERDICT=PASS main window created, no runtime dialog`） |

`vcredist-dialog-proof.ps1` 係可以重跑的：它自己啟動 Electron、列舉該 pid 的視窗、斷言 class／標題、
關窗讀 exit code。兩個踩過的坑寫在它檔頭（`GetWindowTextW` 要 `CharSet=Unicode`；應用視窗是
`Chrome_WidgetWin_1`，唔係任何 `Chrome_WidgetWin_*`）。

用模擬開關而唔係改 System32 的 DLL：刪／改名系統 DLL 會令同一部機的 sshd、node 一齊壞，而且驗證唔需要
真刪。開關只會**強制失敗**，不可能令檢查通過。

## 之後若要改選 A

先決條件：CI 要有「檔案不存在就 build 失敗」的 gate（`extraFiles` 缺檔是靜默的）、
`docs/` 與 NSIS installer 要有微軟授權聲明、`ci-status/<run>.json` 要記錄 `vc_redist.x64.exe` 的 sha256，
且要重跑一次 VM 210 的「乾淨 image」驗收。在這些條件成立之前，B 是成本最低而可驗證的選擇。
