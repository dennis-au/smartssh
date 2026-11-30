# SmartSSH relay 部署 runbook

**目的**：把 `smartssh/hermes/serveRelay.mjs` 由「有人手動跑嘅裸 node」變成一個開機自動起、死咗自動復活嘅 systemd user service，並且可以由 Windows 版 SmartSSH（另一個 VM）經 Cloudflare tunnel 用公網 HTTPS 打到。

**範圍**：只講 relay 嘅 host 側（Linux）部署 + Cloudflare ingress + Windows 端接駁。產品程式碼一行都唔改。

**唔係**：唔講 app build／release（見 `docs/` 其他文件），唔講 SSH 本身。

```
Windows VM 210 (SmartSSH 1.0.251, 無 SSH tunnel 參與 app 路徑)
   └─ HTTPS ─→ https://smartssh.dentools.dev
                 └─ Cloudflare tunnel 9e92332f-e0f1-428a-aa11-fc9084983a9f
                      └─ http://127.0.0.1:8787
                           └─ systemd --user: smartssh-relay.service
                                └─ node smartssh/hermes/serveRelay.mjs (bearer token from a 0600 file)
```

---

## 1. 前置需求（Prerequisites）

| 項目 | 實測值（2026-11-29） |
|---|---|
| Host | Rocky Linux 10（`6.12.0-264.17.1.el10_3.x86_64`），user `hermes`，uid 1000 |
| Node | `/home/hermes/.hermes/tools/node-26.12.1-linux-x64/bin/node`（**用絕對路徑**：systemd 嘅 PATH 冇呢個） |
| Repo | `/home/hermes/repos/snapshot`（`WorkingDirectory` 指去 `.../smartssh`） |
| Relay 程式 | `smartssh/hermes/serveRelay.mjs`（`smartssh/relay/server.mjs` 只係 module，冇 main；跑錯會即刻 exit） |
| Token 檔 | `~/.config/smartssh/relay.env`（0600，內容 `RELAY_TOKEN=<48 hex>`） |
| Profile 檔 | `~/.config/smartssh/profiles/*.json` + `*.token`（今次 10 個 profile） |
| Tunnel | Cloudflare remotely-managed tunnel `9e92332f-e0f1-428a-aa11-fc9084983a9f`，account `0eb6f08ec79136696b30343bfd9fe09b` |
| Cloudflared（host） | `~/.local/bin/cloudflared`，行緊係 `cloudflared-hermes.service`（同一條 tunnel 兩個 hostname） |
| Linger | `loginctl show-user hermes -p Linger` 必須 `Linger=yes`，否則 reboot 後 user manager 唔會起 |

檢查（read-only）：

```bash
loginctl show-user hermes -p Linger        # 要 Linger=yes
ls -l ~/.config/smartssh/relay.env          # 要 -rw------- 
ls -l ~/.config/smartssh/profiles/ | wc -l  # token + json 成對
```

冇 linger 就（要 root）：

```bash
sudo loginctl enable-linger hermes
```

---

## 2. 生成 token（Token）

一個 relay 用**一條** bearer token，10 個 profile 共用；client 只係帶 `Authorization: Bearer <token>`。

```bash
# 1) 生成（48 hex chars），直接寫入 0600 檔，唔會出現在 argv / shell history
umask 077
printf 'RELAY_TOKEN=%s\n' "$(openssl rand -hex 24)" > ~/.config/smartssh/relay.env
chmod 600 ~/.config/smartssh/relay.env

# 2) 檢查（只顯示長度，永不 print 值）
awk -F= '/^RELAY_TOKEN=/{print "len=" length($2)}' ~/.config/smartssh/relay.env
```

規則：

- token **唔入 unit 檔明文、唔入 argv**（`/proc/<pid>/cmdline` 全世界讀得）。用 `EnvironmentFile=` 交入去。
- `serveRelay.mjs` 嘅優先次序：`--token-file` > `RELAY_TOKEN` env > `~/.config/smartssh/relay_token`。呢個 runbook 用 env（即 `EnvironmentFile=`）。
- 換 token = 改 `relay.env` + `systemctl --user restart smartssh-relay.service`，**同時**要更新每個 client（Windows 端 Settings，見第 6 節）。舊 token 即刻失效，冇 graceful window。

---

## 3. systemd user unit 全文（Unit）

`~/.config/systemd/user/smartssh-relay.service`（**mode 0600**）：

```ini
[Unit]
Description=SmartSSH relay — loopback 127.0.0.1:8787, bearer token from a 0600 EnvironmentFile (no SSH tunnel)
Documentation=file:///home/hermes/repos/snapshot/docs/runbooks/relay-deploy.md
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/home/hermes/repos/snapshot/smartssh
# The bearer token is read from a mode-0600 EnvironmentFile (RELAY_TOKEN=...), so it never appears
# in argv (argv is world-readable in /proc) nor in this unit file. A missing/unreadable file makes
# the service fail loudly instead of starting an unauthenticated relay.
EnvironmentFile=/home/hermes/.config/smartssh/relay.env
Environment=HOME=/home/hermes
ExecStart=/home/hermes/.hermes/tools/node-26.12.1-linux-x64/bin/node /home/hermes/repos/snapshot/smartssh/hermes/serveRelay.mjs --port 8787 --host 127.0.0.1
Restart=always
RestartSec=3
NoNewPrivileges=yes
PrivateTmp=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
RestrictSUIDSGID=yes
LockPersonality=yes

[Install]
WantedBy=default.target
```

安裝：

```bash
chmod 600 ~/.config/systemd/user/smartssh-relay.service
systemctl --user daemon-reload
systemctl --user enable --now smartssh-relay.service
systemctl --user is-enabled smartssh-relay.service   # enabled
systemctl --user is-active  smartssh-relay.service   # active
```

**如果 `systemctl --user` 話** `Failed to connect to user scope bus via local transport: Connection refused`：

- 原因係 `/run/user/1000/systemd/private` stale（socket 檔在、listener 已經死）。`busctl --user` 仍然通（走 `/run/user/1000/bus`），所以可以照用 D-Bus 做同一件事，例如：
  ```bash
  busctl --user call org.freedesktop.systemd1 /org/freedesktop/systemd1 \
    org.freedesktop.systemd1.Manager RestartUnit ss smartssh-relay.service replace
  ```
- 真正修法係重起 user manager（**會斷開該 user 所有 unit，包括 cloudflared / dashboard，要揀時間做**）：
  ```bash
  sudo systemctl restart user@1000.service
  ```

### 殺進程實測（Restart=always 有冇用）

```bash
systemctl --user show -p MainPID --value smartssh-relay.service
kill -9 <MainPID>                                        # 模擬 crash，唔係 systemctl stop
sleep 4
systemctl --user is-active smartssh-relay.service        # active
systemctl --user show -p MainPID -p NRestarts smartssh-relay.service
```

2026-11-29 實測：MainPID 1939975 → kill -9 → 約 3–4 秒後自動起返，新 MainPID 1940057，`NRestarts=1`，loopback `/v1/profiles` 即刻 200。
（`systemctl stop/restart` 之後 `NRestarts` 會歸零，呢個數字只計「非正常死亡」——所以 restart 完見到 0 唔等於冇自動復活。）

---

## 4. Cloudflare ingress 片段（Ingress）

同一條 tunnel 已經載住 `drawio.` 同 `hermes.`，加 `smartssh.` **唔可以覆蓋**原有兩條；順序重要，`http_status:404` 一定係最後一條 catch-all。

```json
{
  "config": {
    "ingress": [
      { "service": "http://127.0.0.1:8099", "hostname": "drawio.dentools.dev" },
      { "service": "http://127.0.0.1:9120", "hostname": "hermes.dentools.dev" },
      { "hostname": "smartssh.dentools.dev", "service": "http://127.0.0.1:8787" },
      { "service": "http_status:404" }
    ],
    "warp-routing": { "enabled": false }
  }
}
```

寫入（token 由 `.env` 讀，唔會 print）：

```bash
ACCT=0eb6f08ec79136696b30343bfd9fe09b
TUN=9e92332f-e0f1-428a-aa11-fc9084983a9f

# 先讀返現有 config，確認冇漏 (read-only)
./cf.sh "/accounts/$ACCT/cfd_tunnel/$TUN/configurations" | python3 -m json.tool

# 再 PUT 完整 config（一定要成個 ingress 交，唔係 append）
./cf.sh "/accounts/$ACCT/cfd_tunnel/$TUN/configurations" \
  -X PUT -H 'Content-Type: application/json' --data @cf-put-ingress.json
```

改完等 5–10 秒，cloudflared（`cloudflared-hermes.service`）會收 remote config，**唔需要重啟**；如果 60 秒後仍然 502/1033，先 `systemctl --user restart cloudflared-hermes.service`。

DNS：`smartssh.dentools.dev` 要有一條 CNAME 指去 `<tunnel-id>.cfargotunnel.com`（proxied）。

---

## 5. 四道驗証關卡（全部要有實測值，唔可以「應該通」）

### 關卡 1 — 本機 401（無 token 一定唔准入）

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/v1/profiles
# 期望：401
```

### 關卡 2 — 本機 200 + 10 個 profile（token 有效、store 讀得到）

```bash
curl -s -H "Authorization: Bearer $(cat ~/.config/smartssh/profiles/project-manager.token)" \
  http://127.0.0.1:8787/v1/profiles | python3 -c 'import json,sys;d=json.load(sys.stdin);print("profiles=",len(d["profiles"]))'
# 期望：profiles= 10
```

> 只准交 token 落 HTTP header。**唔准** `echo $TOKEN`、唔准 `curl -v`、唔准入 log。

### 關卡 3 — 公網 HTTP/2 200（tunnel + TLS + ingress 三段都對）

```bash
curl -s -o /dev/null -w 'no_token=%{http_code} http=%{http_version}\n' https://smartssh.dentools.dev/v1/profiles
# 期望：no_token=401 http=2

curl -s -o /dev/null -w 'token=%{http_code} http=%{http_version}\n' \
  -H "Authorization: Bearer $(cat ~/.config/smartssh/profiles/project-manager.token)" \
  https://smartssh.dentools.dev/v1/profiles
# 期望：token=200 http=2
```

`http=2` 係關鍵：Cloudflare 邊緣行 HTTP/2；如果係 `1.1`，你多數打中咗另一個 host 或者冇行 Cloudflare proxy。

### 關卡 4 — Windows guest（VM 210）用公網 HTTPS 打到 200

```powershell
# 在 VM 210（hermes@192.168.0.32）跑，唔用 ssh -L，唔用 127.0.0.1
$tok = ([IO.File]::ReadAllText('C:\work\relay-e2e-w22\token')).Trim()
$base = 'https://smartssh.dentools.dev'

try { $r1 = Invoke-WebRequest "$base/v1/profiles" -UseBasicParsing -TimeoutSec 15; "no_token=" + [int]$r1.StatusCode }
catch { "no_token=" + [int]$_.Exception.Response.StatusCode }        # 期望 401

$r2 = Invoke-WebRequest "$base/v1/profiles" -UseBasicParsing -TimeoutSec 15 -Headers @{ Authorization = "Bearer $tok" }
"token=" + [int]$r2.StatusCode + " profiles=" + ($r2.Content | ConvertFrom-Json).profiles.Count
# 期望：token=200 profiles=10
```

2026-11-29 實測（VM 210，app 1.0.251）：`gate4_no_token=401`、`gate4_with_token=200 profiles=10 server=cloudflare`。

**四關全綠** 才算 relay 部署完。任何一關紅 = 停手查，唔好上 Windows 端改 Settings 遮住個問題。

---

## 6. Windows 端 Settings 步驟（Saved settings 壓過環境變數）

app 嘅 relay 設定係**兩層**，而**存落 Settings 嘅值優先**：

- 程式碼：`resolveRelayConfig()` = `overrides.baseUrl ?? env.SMARTSSH_RELAY_URL`，而 `overrides` 係由 `relayOverrideFromSettings()` 嚟；即係**一旦 Settings 存咗完整嘅 (relay_url + token)，環境變數就完全被忽略**。
- 所以「我改咗 `SMARTSSH_RELAY_URL` 但 app 仍然去舊 relay」= 正常，唔係 bug。

步驟（app 內）：

1. 開 SmartSSH → 右下角 **Settings**。
2. **Hermes** 一節：
   - Relay URL：`https://smartssh.dentools.dev`
   - Token：貼 48 hex 字元（**只可以 printable ASCII，冇空格／換行**，貼錯會有錯誤訊息而且唔會存任何嘢）
   - Profile：揀返對應 profile（例如 `project-manager`）
   - 按 **儲存**。
3. Settings 檔案位置（Windows）：`%USERPROFILE%\.smartssh\hermes-settings.json`（token 另存一個 0600/A​CL 檔；**唔好**手改 JSON 入 token）。
4. 驗：store 落嘅檔案存在、app 內 chip 顯示已連線、然後在 app 開一個 tab → Hermes 側 `list_tabs` 應該見到該 tab。

**Headless / CI 例外**：如果 Settings **未配置完整**，`relayOverrideFromSettings()` 會回 `{}`（唔係空字串），咁 `SMARTSSH_RELAY_URL` / `RELAY_TOKEN` 環境變數就照舊生效。要行 headless 就唔好先存 Settings。

---

## 7. 回滾（Rollback）

按「改動由細到大」倒序做，每步做完驗一次關卡 1–2：

1. **只係 app 連唔到**（relay 本身健康）
   - Settings → Hermes → 改回舊 relay URL / token，或清除 token（保留 profile 選擇）。
   - 或者臨時用環境變數：關 app → `set SMARTSSH_RELAY_URL=...` → 開 app（記住：Settings 完整時環境變數無效，要先清 Settings）。
2. **relay service 有問題**
   ```bash
   systemctl --user stop smartssh-relay.service
   systemctl --user disable smartssh-relay.service
   # 臨時手動起（同一條命令，方便睇 stderr）：
   /home/hermes/.hermes/tools/node-26.12.1-linux-x64/bin/node \
     /home/hermes/repos/snapshot/smartssh/hermes/serveRelay.mjs --port 8787 --host 127.0.0.1
   ```
3. **tunnel ingress 改壞**（其他 hostname 都死）
   ```bash
   ./cf.sh "/accounts/$ACCT/cfd_tunnel/$TUN/configurations" \
     -X PUT -H 'Content-Type: application/json' --data @cf-tunnel-config-before.json
   ```
   `cf-tunnel-config-before.json` = 改動前嘅完整 config（今次係只有 `drawio.` + `hermes.` + 404 catch-all）。
4. **token 洩漏**
   - 重生成 `relay.env` → `systemctl --user restart` → 更新 Windows Settings 嘅 token → 驗關卡 2–4。
   - 舊 token 立即失效；記得檢查有冇其他 client（CI / 其他 profile）仲用舊 token。

回滾完 **唔好** 留低第二個 relay 在跑（`ss -tln | grep 8787` 只應該見到一個 PID）。

---

## 8. 已知陷阱（Known traps）

1. **relay 唔可以跑在 Windows guest 上。** `--host 127.0.0.1` 係設計：relay 只對本機開，對外由 tunnel 做 TLS。搬去 Windows 就變成「Windows 自己係 relay host」，profile store、token 檔權限、`systemctl` 全部唔同，而且 VM 210 重開就冇咗。
2. **唔可以用 `ssh -L` 冒充 loopback。** 「app 打 127.0.0.1:8787，其實經 ssh tunnel 去 host」呢條路已經否決：app 路徑要求純 HTTPS relay、冇 SSH 參與。要驗「app 真係經公網」，睇 tunnel 兩邊（Cloudflare 有 request、relay 見到 `cf-connecting-ip`），唔係睇 `ss -tln`。
3. **pve 冇 ffmpeg、host 冇 unzip。** 錄影 frame 係 pve 上嘅 PPM；轉 PNG 要拉返 host 用 PIL（`/usr/bin/python3` 有 PIL 13），或者用 ffmpeg（`/home/hermes/.hermes/tools/ffmpeg-9.0.1-linux-x64/bin/`）。解 zip 用 python `zipfile`，唔好指望 `unzip`。
4. **時間軸只用 timings.txt 的實測幀間隔。** `qmp_rec.py` 嘅 interval 係「跑完一張就 sleep」，所以實際間隔 = 指定值 + 寫檔時間。今次標稱 0.12 s，實測平均 **133.2 ms/幀**（另一次標稱 0.40 s → 實測 412.58 ms、227 幀 = 2.4238 fps）。標記（marks）同 frame 索引都係 pve 時鐘，唔可以直接同 guest/host 時間比。
5. **guest 時鐘會飄。** 2026-11-29 18:27 HKT 實測：host `1795948044836` vs test01 `1795948029724` → test01 慢 **15.1 秒**。所以「terminal 裡面 `date -u` 嘅時間」唔可以用嚟排事件次序，要排就用 pve marks。
6. **`systemctl --user` 可以用但 private socket 會 stale。** 見到 `Failed to connect to user scope bus via local transport: Connection refused` 唔等於 unit 死咗：先 `busctl --user` 驗（通常通），再用第 3 節嘅 D-Bus 命令或重起 `user@1000.service`。
7. **app 嘅 bar 有幾粒掣冇接線（產品 bug，1.0.251 實測）。** `tabby-terminal/src/components/baseTerminalTab.component.pug` 只綁 `(approve)` 同 `(reject)`；`(dismiss)`（收）、`(expand)`（全文）、`(ctrl_c)`、`(retry)`、`(ask_again)` 全部冇 handler。後果：**批准完之後 bar 停在 `exited` 狀態嘅「收」掣按極都唔消失**，而 `proposalService.propose()` 見到 `state !== null` 就回 `{queued:false, reason:'busy'}` → **同一個 tab 唔會再收第二個 proposal**，除非重開 app。做 demo / 連續測試要預咗「一個 app instance 只示範一次」，或者先修 pug 綁定。
8. **`EnvironmentFile` 一定要存在。** 用咗 `EnvironmentFile=`（冇 `-` 前綴）就係 fail-closed：漏檔 = service 起唔到並報錯，好過靜靜起一個冇 auth 嘅 relay。

---

## 9. relay 重啟＝in-memory state 清空（I2 / UAT v1.0.256）

> 呢一節係因為 v1.0.256 的 UAT I1/I2 而寫：relay 一重啟，`/v1/tabs` 就變 `{"tabs":[]}`，而當時
> 嘅 app **唔會自己重註冊**，tab 由始至終冇再出現，用戶要整個 app 重開。v1.0.257 起 app 有
> heartbeat + 自動重連（見下），但「重啟會清 state」呢個事實永遠成立。

### 影響（重啟一刻發生咩事）

| 對象 | 後果 |
|---|---|
| `tabs` | **全部清空**。所有已註冊 tab 消失，`GET /v1/tabs` 回 `{"tabs":[]}`；Hermes 側 `list_tabs` 見唔到任何 tab，直到 app 重新註冊。 |
| `contexts` / `contextText` | 清空。未讀嘅 retained text 直接冇咗（本來就係 120 s 一次性，重啟等於立即過期，**唔會**有任何殘留可讀）。 |
| `proposals` / pending proposal | 清空。重啟前 `proposed` 嘅提案**永久失效**：之後 `POST /v1/proposal/<id>/reject` 或 `command.dispatch` 一律 `410 proposal_dead`。安全方向上係 fail-closed（唔會誤執行），但 Hermes 要重新提案。 |
| `executions`（idempotency） | 清空。同一個 `Idempotency-Key` 重放會被當成新請求——所以重啟之後**唔好**用舊 key 重試 dispatch，要重新提案。 |
| app（v1.0.257+） | 4 s 心跳收到 `404 not_found`（或者 inbox 連線失敗）→ 進入 offline chip → 指數退避重連（1s/2s/4s/8s，上限 15s）→ 重連成功即**自動重新註冊 + 重推一次 context**。全過程唔需要用戶操作。 |
| app（≤ v1.0.256） | 冇心跳、冇重試 → tab 永遠唔會返嚟，**必須**重開 app。 |

### 正確步驟

1. 記錄重啟前狀態（方便事後對數）：
   ```bash
   curl -s -H "Authorization: Bearer $(sed -n 's/^RELAY_TOKEN=//p' ~/.config/smartssh/relay.env)" \
     http://127.0.0.1:8787/v1/tabs | python3 -m json.tool
   ```
2. 重啟 relay：
   ```bash
   systemctl --user restart smartssh-relay.service
   systemctl --user is-active smartssh-relay.service   # 要 active
   ```
3. **唔使重開 app**：等 app 自動重連（v1.0.257+）。預期時序 = 下一個心跳（≤5 s）＋ 退避一級（首跳 1 s），
   即正常情況下 **≤ 10 s** 內 tab 會重新出現。
   - 如果 app 係 ≤ v1.0.256，或者 30 s 後仍然冇 tab：**重啟 desktop app**（關窗再開），佢會重新註冊。
4. 重啟後 Hermes 手上的舊 `proposal_id` 一律當失效：重新提案，唔要重試舊 id。

### 驗證指令

```bash
TOKEN=$(sed -n 's/^RELAY_TOKEN=//p' ~/.config/smartssh/relay.env)

# (a) relay 活住、有 auth
curl -s -o /dev/null -w 'no_token=%{http_code}\n' http://127.0.0.1:8787/v1/tabs      # 401
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8787/v1/tabs | python3 -m json.tool
#   重啟後即刻：{"tabs": []}；app 重連後：tab 返嚟，而且 last_seen 係新鮮（age <= 5 s）

# (b) 心跳真係有走（v1.0.257+）：同一個 tab 隔 6 秒睇兩次，last_seen 要變、heartbeat_count 要加
for i in 1 2; do
  curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8787/v1/tabs \
    | python3 -c 'import json,sys; [print(t["tab_id"], "last_seen=",t["last_seen"], "beats=",t.get("heartbeat_count")) for t in json.load(sys.stdin)["tabs"]]'
  sleep 6
done

# (c) context 真係重推咗（唔係只有註冊）
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8787/v1/tabs/<TAB_ID>/context | python3 -m json.tool
#   期望 200 + line_count/range；404 = 只有註冊、context 未推

# (d) 舊 proposal 真係死咗（fail-closed，唔會誤執行）
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"reason":"after_restart"}' \
  http://127.0.0.1:8787/v1/proposal/<OLD_ID>/reject       # 期望 410
```

2026-11-30 實測（VM 210，relay `systemctl --user restart` 停 8 秒）：詳見
`ci-status/uat-fix-<sha8>.json` 的 `R1`/`R2` 兩項，以及上面 (a)–(d) 的實際輸出。
