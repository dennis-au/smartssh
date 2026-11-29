# Windows 11 chrome 規格（Smart SSH）

狀態：規格，1.0.25x 起適用。只講 Windows 11 的視窗外觀（chrome）；macOS 的 vibrancy 與 Linux 的
GTK 行為另有規格。實作落點：`app/lib/window.ts`（視窗選項、WCO、material）、`app/lib/app.ts`（tray）、
`tabby-core/src/components/appRoot.component.scss`（拖曳區與按鈕保留位）、
`tabby-core/src/services/themes.service.ts`（`--theme-*` token 與對比度）。

每一節的表格是「規格」，正文是「為什麼」。`## Decisions` 是唯一可以引用嚟拒絕一個 UI 改動的清單：
不同意就先改這份文件，不要在程式碼裡私自例外。

## Title bar

| 項目 | 規格值 | 說明 |
| --- | --- | --- |
| 視窗模式 | frameless：`frame: false` + `titleBarStyle: 'hidden'` | 分頁列可以貼到視窗頂邊，同時保留原生按鈕 |
| 視窗按鈕 | `titleBarOverlay`（Windows Controls Overlay，WCO） | minimize／maximize／close 由 DWM 繪製，不是 HTML |
| `titleBarOverlay.color` | `#00000000`（完全透明） | 按鈕區底色跟隨分頁列，淺色／深色都不會有一塊死色 |
| `titleBarOverlay.symbolColor` | `--theme-fg` 的即時值 | 由 renderer 經 `window-set-window-controls-color` 推送，換主題就要重推 |
| `titleBarOverlay.height` | `32` px（固定） | 必須等於分頁列列高，否則按鈕會垂直錯位 |
| 右側保留寬度 | `138` px（`.window-controls-spacer`） | 最右邊的分頁永遠不會被三粒按鈕蓋住 |
| 可拖曳區 | 分頁列空白處與標題列，`-webkit-app-region: drag` | 加上 `user-select: none`，避免拖窗時選中文字 |
| 不可拖曳區 | 所有 tab header、按鈕、輸入框、連結（`no-drag`） | 拖曳區會吞掉所有 pointer event，漏一個就變成「按唔到」 |
| 雙擊 | 最大化／還原；拖到螢幕頂或左右邊緣 = Snap | 由 WCO 與 DWM 免費提供，自畫按鈕要自己重做全部 |

`titleBarOverlay` 的 `height` 與 `--tabs-height` 是同一個數字（32），右邊永遠留 138 px；兩個數字
任何一個改動而另一個冇跟，WCO 按鈕就會蓋住最右邊的分頁或與分頁列錯位。這是 UI 回歸最常見的一種。

`appearance.frame === 'native'` 仍然是使用者的逃生門（系統標題列），但**不是預設**：預設一律
frameless，因為 SmartSSH 的分頁列本身就是標題列，開兩條 bar 等於浪費 32 px 兼且兩個 close 制。

## Mica / Acrylic

| 項目 | 規格值 | 說明 |
| --- | --- | --- |
| 使用效果 | **Acrylic**（`setBackgroundMaterial('acrylic')`） | 有真正的背景模糊，側欄與分頁列後面睇得見 |
| 啟用條件 | 只在 `appearance.vibrancy === true`，預設 `none`（不透明） | 預設關閉，省電兼避免遠端桌面環境的半透明問題 |
| 不用 Mica | `backgroundMaterial: 'mica'` 不在規格內 | Mica 只把桌面壁紙色調鍍落視窗背景，主體被 terminal 蓋滿時完全睇唔到 |
| Win11 判定 | build ≥ 22621（`isWindowsBuild(22621)`） | 低於此版本 Electron 的 `backgroundMaterial` 靜靜地冇效果 |
| Win10 fallback | glasstron `blurbehind`，再由主題提供不透明底色 | 舊機仍然有視覺層次，但唔會假裝有 Mica |
| 最終 fallback | 不透明 `--theme-bg`，並 log 一次 | material 失敗時寧願實色，也不要半透明黑字 |
| 禁止 | `transparent: true` + `backgroundMaterial` 同時使用 | layered window 會令 DWM material 畫唔出；要透明就用 `backgroundColor: '#00000000'` |

效能取捨：material 每一幀都要 GPU 合成，所以預設關閉；開啟後拖窗與 resize 時暫停（現有
`disableVibrancyWhileDragging`），靜止 50 ms 後才重新套用。DWM composition 關閉（部分 RDP、
基本顯示驅動）就直接落不透明 fallback，唔彈對話框、唔重試三次。

## Dark / Light

| 項目 | Dark | Light |
| --- | --- | --- |
| 預設模式 | 跟隨系統：`appearance.colorSchemeMode = 'auto'` | 同一設定，`platform.getTheme()` 回 `light` 時切換 |
| 視窗／terminal 底 | `--theme-bg`（當前 dark theme，預設 `#1D272D` 系） | `--theme-bg`（當前 light theme） |
| 分頁列與標題列 | `--theme-bg-more`（比 `--theme-bg` 高一階） | 同一 token，由 light theme 重新計算 |
| hover／分隔線 | `--theme-bg-more-2` | 同一 token |
| 主文字與 WCO 按鈕 | `--theme-fg` → `symbolColor` | `--theme-fg` → `symbolColor` |
| 非活躍分頁文字 | `--theme-fg-more` / `--theme-fg-more-2` | 同一組 token |

跟隨系統是預設，使用者可以明確 override 成 `dark` 或 `light`；override 之後**不再**跟隨系統，直到
改回 `auto`。判斷來源只有一個：`appearance.colorSchemeMode`，UI 不再自己讀 `prefers-color-scheme`。

對比度：分頁列、標題列與 WCO 圖示的前景／背景最少 3:1（UI component 門檻），正文最少 4.5:1；
主題引擎的實際下限是 `terminal.minimumContrastRatio`（預設 4），`themes.service.ts` 的
`ensureContrast()` 會逐對 `--theme-bg`/`--theme-fg` 調整。任何硬寫的 hex 都唔可以繞過這條路徑。

現時 `Window.setDarkMode()` 只處理 macOS；Windows 端換主題時必須重推
`window-set-window-controls-color`，否則 WCO 三粒按鈕會停留在上一個主題的顏色，在淺色背景上
變成幾乎睇唔見的低對比圖示。

## Tray

| 項目 | 規格值 |
| --- | --- |
| 圖示 | `assets/tray.png`，包含 16／20／24／32 px 版本，沿用 SmartSSH 品牌圖示 |
| Tooltip | `Smart SSH <version>` |
| 何時出現 | 只有「最少一個視窗被隱藏」時存在；視窗一顯示就 destroy，不常駐 |
| 左鍵 | `present()`：還原最小化、顯示、focus、moveTop |
| 右鍵選單（順序固定） | `Show Smart SSH`（預設項）→ `New Window` → 分隔線 → `Quit Smart SSH` |
| 關窗行為 | 關閉最後一個視窗 = 結束程式（`window-all-closed` → `app.quit()`），SSH session 一併結束 |
| 禁止 | 關窗後靜靜留在背景而 tray 無圖示、無提示；使用者會以為已退出但 session 仍然活著 |

`Tray` 物件必須存成 `Application` 的模組層成員（現有 `private tray?: Tray`）；一旦被 GC，圖示會
無聲消失，`tray.setContextMenu()` 之後亦無任何錯誤可查。

`hideTray` 設定（現有）意思是「不要建立 tray 圖示」，**不是** close-to-tray；規格不做 close-to-tray：
一個仍然持有 SSH session 卻沒有視窗的行程係安全風險，寧願關窗即退出。要背景常駐就用
`appearance.dock`（隱藏到 tray）那條既有路徑，使用者係明確開啟的。

## Window state

| 項目 | 規格值 |
| --- | --- |
| 儲存位置 | electron-config `window` store：`windowBoundaries` = `{x, y, width, height}`，`maximized` = boolean |
| 寫入時機 | resize／move 更新記憶體中的 bounds；`close` 事件寫入磁碟一次（不是每一幀寫） |
| 最大化 | 最大化時不覆寫 normal bounds，只記 `maximized: true`；還原時先 `show()` 再 `maximize()` |
| 還原檢查 | 用 `screen.getDisplayNearestPoint` 找最近螢幕；與所有 display 完全不相交時，以 primary 的 workArea 置中 |
| 尺寸 clamp | 不小於 400×300（現有 `minWidth`/`minHeight`），不大於目標 display 的 workArea |
| 多螢幕拔插 | 監聽 `display-removed` 與 `display-metrics-changed`，把視窗移回最近的可見 display；5 秒內必須仍然可見 |
| DPI | 只存 DIP（Electron bounds 本身是 DIP），不換算實體 pixel；跨 DPI 螢幕還原時位置重新 clamp |
| 量測模式 | 設了 `SMARTSSH_MEASURE_CASE`（或 `SMARTSSH_MEASURE` + `SMARTSSH_MEASURE_PATH`）時完全繞過 restore，固定視窗供驗收取證 |

多螢幕是最容易出錯的一段：拔走外接螢幕之後，舊座標可能落在一個已經唔存在的 display，視窗看起來
「開咗但唔見」；所以還原前必須做相交檢查，執行中亦要在 display 變更事件後再 clamp 一次。

DPI 陷阱：同一個 `{x, y}` 在 100% 與 150% 螢幕上代表不同實體位置；儲存 DIP、還原時按目標 display
重新驗證，比儲存 pixel 再換算可靠。分頁列高度 32 px 亦是 DIP，Windows scaling 由 Electron 處理。

## Decisions

- **用 WCO（`titleBarStyle: 'hidden'` + `titleBarOverlay`）而唔係 `frame: false` 自畫三粒按鈕**：原生按鈕免費得到 Snap Layouts、高對比模式與正確觸控目標，自畫要自己重做全部。
- **`titleBarOverlay.color` 透明、只推 `symbolColor`**：按鈕區跟隨分頁列底色，深淺兩個主題都唔會出現一塊死色，換 theme 只需重推一個值。
- **標題列高度固定 32 px、右側保留 138 px**：與 `--tabs-height` 同源，WCO 按鈕永遠唔會蓋住最右邊分頁，亦唔會隨 DPI 漂移。
- **只用 Acrylic，不用 Mica**：terminal 內容佔滿視窗，Mica 的壁紙色調只剩分頁列後面一條睇唔到；Acrylic 的背景模糊在側欄與分頁列真係睇得見。
- **material 預設關閉、只在 `appearance.vibrancy` 開啟**：GPU 合成成本唔應該由所有使用者承擔，遠端桌面與省電模式亦更容易出問題。
- **material 失敗即落不透明 `--theme-bg`**：半透明視窗配上深色文字係不可讀，實色 fallback 係唯一安全的失敗方式。
- **永遠不用 `transparent: true` 配 `backgroundMaterial`**：layered window 會令 DWM material 完全唔畫，改用 `backgroundColor: '#00000000'`。
- **Dark／Light 預設跟隨系統，單一判斷來源 `colorSchemeMode`**：Windows 11 使用者預期跟隨系統，UI 各處自行判斷 `prefers-color-scheme` 會出現半深半淺。
- **Windows 換主題時重推 WCO `symbolColor`**：現有 `setDarkMode()` 只覆蓋 macOS，唔補這一步，淺色主題的按鈕圖示會低對比到睇唔見。
- **關窗即退出，不做 close-to-tray**：持有 SSH session 的隱形行程係安全風險，關窗就應該斷線，背景常駐只經 `appearance.dock` 明確開啟。
- **只持久化 normal bounds + `maximized`，還原時對 connected display 做相交與 workArea clamp**：拔走螢幕後視窗不可以落在不存在的座標上，否則等於「開咗但唔見」。
- **bounds 在 close 寫一次、move/resize 只更新記憶體**：避免每個 drag frame 都寫 JSON，同時保留最後位置。

## Out of scope

- 不改 macOS 的 traffic light 位置與 vibrancy 類型，也不改 Linux 的 GTK 標題列；各自另有規格。
- 不做 Mica Alt、Tabbed Mica，或任何自訂 DWM backdrop；Acrylic 之外的效果一律不引入。
- 不跟隨 Windows 個人化 accent color 去染標題列；SmartSSH 用自家 `--theme-*` token。
- 不做 tray 的額外功能：通知、badge 數字、tray-only 模式、關窗最小化到 tray。
- 不改分頁列佈局（tab 寬度、overflow、拖放排序），只保證它與 WCO 按鈕保留位對齊。
- 不自畫 Snap Layouts flyout，也不攔截 maximize 按鈕的 hover；交給 DWM。
- 不改主題編輯器、per-tab 顏色、terminal 配色方案本身；token 數值由 theme 決定。
- 不改打包、簽章、更新器與任何 app 程式碼；這份文件與其檢查腳本只描述契約。
- 不量測 Windows 10 的視覺效果；Win10 只保證有 blurbehind fallback 或不透明 fallback。
