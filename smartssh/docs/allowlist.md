# SSH 目標白名單（`SMARTSSH_ALLOWED_TARGETS`）

SmartSSH 只會連去、亦只會執行指令於使用者自己列出的 SSH 目標。這份白名單由 app 側讀取，
不需要改 relay、不需要改 profile，也不需要重新編譯。

## 設定

| 項目 | 值 |
| --- | --- |
| 變數 | `SMARTSSH_ALLOWED_TARGETS` |
| 格式 | `host:port[:user]`，逗號分隔；`host` 單獨寫等於 port 22 |
| 例子 | `10.0.0.5:22:root,db.internal:2222,localhost` |
| 空白／未設定 | **全部拒絕**（fail-closed） |

```
SMARTSSH_ALLOWED_TARGETS=10.0.0.5:22:root,db.internal:2222
```

- 未設定、空字串、只有逗號 → **一個目標都不准**。這是刻意的預設：白名單打錯字或漏寫，
  結果是「連不上」，不會是「乜都連得」。
- 解析不到的 entry（例如 `:22`、`host:abc`、未加括號的 IPv6）會被丟棄，並在
  `parseAllowlist().invalid` 回報原因；它**不會**變成萬用字元。
- 白名單是 app 啟動時讀的環境變數；改完要重開 app。

## 比對規則（正規化）

| 規則 | 行為 |
| --- | --- |
| host 大小寫 | 不敏感（`DB.Internal` = `db.internal`） |
| port | 省略 = `22`；目標與白名單兩邊都一樣處理 |
| `localhost` / `127.0.0.1` | 視為同一個 host（統一成 `127.0.0.1`） |
| user | 完全相符才算（Unix user name 分大小寫）；entry 寫了 user 就只授權該 user |
| entry 冇寫 user | 授權該 host:port 的任何 user |
| 目標冇寫 user | 只可以被「冇寫 user」的 entry 覆蓋 |

`user@host` 與 `host` 分開判定：`10.0.0.5:22:root` 不代表 `10.0.0.5:22` 也放行。

## 兩個生效點

1. **建立 SSH tab 時**（`tabby-ssh/src/components/sshTab.component.ts`）
   目標不在白名單 → 不會建立 session（jump host 一樣受檢），terminal 會用紅字寫出原因，
   同時彈一個 notification。理由句一定包含目標與變數名，例如：

   > 目標 hermes@prod.example:22 不在 SSH 目標白名單（SMARTSSH_ALLOWED_TARGETS）內，已拒絕。

2. **收到 relay proposal 時**（`smartssh/app/relayWork.mjs`）
   該 tab 的目標不在白名單 → proposal 不會交去 bar，app 會即時
   `POST /v1/proposal/<id>/reject`，`reason` 以 `target_not_allowed` 開頭，例如：

   ```
   target_not_allowed: hermes@prod.example:22 not in SMARTSSH_ALLOWED_TARGETS
   ```

   如果 relay 連不上，proposal 一樣不會執行（拒絕是本地決定），只是 reject 送不出去。

`local` tab（本機 terminal）都一樣：relay proposal 要 acting 於某個 tab 時，該 tab 的目標
（本機是 `local`）必須在白名單內，否則一樣拒絕。

## 程式位置

| 檔案 | 角色 |
| --- | --- |
| `smartssh/core/allowlist.mjs` | 純函數：解析、正規化、`checkTarget()` 判定、可讀理由句 |
| `smartssh/app/relayWork.mjs` | proposal 入口的 gate + auto-reject |
| `tabby-ssh/src/components/sshTab.component.ts` | 建立 SSH session 前的 gate + UI 原因 |
| `smartssh/verify/allowlist.test.mjs` | 單元測試、wire 測試、mutant 測試 |

## 測試

```sh
node smartssh/verify/allowlist.test.mjs
node smartssh/verify/test-all.mjs
```

`allowlist.test.mjs` 的 mutant 段會故意把檢查拿掉（空名單放行、proposal 唔 reject），
再要求原本的斷言變成失敗；如果拿掉檢查之後測試仍然綠，這個 suite 自己會紅。
