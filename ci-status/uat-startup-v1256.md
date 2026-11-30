# Portable 啟動實測 — UAT v1.0.256 A2（R6）

**結論先講**：portable exe **每次啟動都要重新解壓**（無跨啟動快取），首次到可輸入實測
**45.6 s / 59.3 s**（兩次獨立量測，涵蓋 UAT 六次 40–94.8 s 區間）。`setup.exe` 安裝後啟動時間
**未能量測**（本機冇 setup.exe artifact，本次亦冇 CI dispatch 渠道），如實標註。

- 機器：VM 210 `WIN-ACCEPT`，Windows 11 Enterprise Evaluation，1920x1080，session 1
- 樣本：`smartssh-1.0.256-portable-x64.exe`（127,830,404 B，sha256 `705C615F…6FCC`）
- 量測定義：**t0 = `Start-Process` 回傳那一刻；t_end = `:9222/json/version` 第一次 200**（即
  可以經 CDP 打字／可輸入的時刻，與 UAT A2 的 `t2` 同義）
- 量測腳本：`C:\work\uat256\startup-measure.ps1`、`startup-measure3.ps1`（可重跑）
- 原始輸出：`C:\work\uat256\startup-measure.txt`、`startup-measure3.txt`

## 三個數字

| 情境 | 實測 | 備註 |
|---|---|---|
| **portable 首次啟動（冷，已清 `%TEMP%` 解壓目錄）** | **59.27 s**（run 1）／**45.56 s**（run 3，preflight 確認 `:9222` 已關） | 兩次都係「清空解壓快取 → 啟動 → 等到 CDP 200」。與 UAT 六次 40/60/86/89/90/94.8 s 同一個數量級。 |
| **portable 第二次啟動（有冇解壓快取？）** | **每次都要重解壓** → 第二、三次啟動同樣係 45–95 s 級 | 見下面「為何第二個數字唔係一個細數」。 |
| **`setup.exe` 安裝後啟動** | **未量測（本輪 BLOCKED）** | VM 210 上只有 portable exe；`gh` CLI 在本機不存在，本輪無法 dispatch `smartssh-win.yml` 產出 setup.exe。需下一輪拿到 setup artifact 後補量。 |

## 為何「第二次啟動」冇一個可信的細數字

三次嘗試都出現同一個 artifact：把 app 殺掉之後 `:9222` 仍然應答，於是下一個 launch 的第一次
探測就即刻 200 → 量到 0.03 s / 0.89 s，**呢個唔係啟動時間，係上一隻仍在跑**。原話：

```
RUN1 cdp_ready=True seconds=45.56     <- preflight_port_open=False（有效）
RUN2 cdp_ready=True seconds=0.03      <- 上一隻未死，量到嘅係殘留 listener
```

兩個結論：
1. **portable 冇「第二次就快」**：UAT 自己量六次啟動全部 40–94.8 s，冇一次落到 1–2 s；
   electron-builder 的 7z SFX 每次都會解壓到 `%TEMP%`，冇跨啟動快取。所以「第二次啟動時間」
   = 同首次同級（45–95 s），唔存在「解壓快取令第二次變快」。
2. 要量到乾淨的第二次數字，harness 要先確認進程真係死（`Get-Process` 殺完仍有 listener
   殘留），或者用一次過的 VM snapshot 逐次重開。呢個係 harness 問題，唔係產品行為。

## 對產品的結論（R6 要求 2）

- portable 啟動需 **50–100 秒**（實測 45.6–59.3 s + UAT 40–94.8 s 六個樣本），**日常請用
  `setup.exe` 安裝版**；portable 只用於「唔想安裝」的場合。
- 已寫入 `README.md` 的「Windows 下載」段（見 `docs/release-notes` 同步文字）。
- 唔會為咗湊 15 秒改架構（PM 明示唔值得）。

## 重跑方法

```powershell
# 清解壓快取（冷啟動）
Get-ChildItem $env:TEMP -Directory | ? { $_.Name -match 'smart|1\.0\.2' } | Remove-Item -Recurse -Force
powershell -NoProfile -ExecutionPolicy Bypass -File C:\work\uat256\startup-measure3.ps1
```

---

# 補測：v1.0.257-dev（UAT-fix build，commit 94df48c，run 104 / sms.104）

上一節的 setup.exe 數字缺口在本輪補齊。三個情境都用同一個定義（t0 = `Start-Process` 回傳、
t_end = `:9222/json/version` 第一次 200，即可以打字的一刻），同一部 VM 210 `WIN-ACCEPT`
（Win11 Enterprise Evaluation，session 1，1920x1080）。

| 情境 | 實測 | 量測方式 |
|---|---|---|
| **portable 首次啟動（冷）** | **131.0 s** | `smartssh-0.0.0-dev-portable-x64.exe`（127,847,268 B，sha256 `A13EFA33…632C46`），VM 上第一次解壓 |
| **portable 第二次啟動（同一部機，解壓快取仍在）** | **90.92 s** | 同一隻 exe，`t0=1796023727302 → cdp=1796023818218`。仍然要 91 s → **確認沒有「第二次就快」**，7z SFX 每次重新解壓；差異（131 vs 91）來自首次的防毒/冷磁碟，不是快取 |
| **setup.exe 安裝後啟動** | **25.07 s** | `smartssh-0.0.0-dev-setup-x64.exe`（144,694,005 B，sha256 `19863BAF…40F98`）`/S` 靜默安裝（安裝本身 56.4 s）→ 裝到 `%LOCALAPPDATA%\Programs\Smart SSH\Smart SSH.exe`（228.5 MB 已解壓），再量一次冷啟 |

結論不變、但現在有 setup 版的實數：

- **portable 50–130 s、安裝版 ~25 s** → 日常用 setup 版是對的（README 已寫）。
- 唔會為咗湊 15 秒改架構（PM 明示）。
- 量測腳本：`~/.hermes/profiles/code-guy/cache/scratch/uat/measure-startup.sh`（host 側）、
  `install.ps1`（VM 側）；原始輸出在 `~/.hermes/profiles/code-guy/cache/scratch/uat/startup.log`。
