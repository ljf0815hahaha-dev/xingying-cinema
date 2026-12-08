# 影视聚合平台后端服务

基于 Node.js（>= 18，推荐 Node 24）构建的**零外部运行时依赖**影视聚合后端服务。整合 **路线 A（dduotv + WASM protobuf 解码 + 域名/凭据自愈）** 与 **路线 B（MacCMS v10 量子/暴风/非凡三源片库）**，具备两级缓存、源质量记忆、10 分钟失败冷却与直连地址可播性验证。

---

## 1. 快速开始（Windows 开箱即用）

无需 `npm install`。确保已安装 Node.js 18+ 且 `assets\web_app_wasm_bg.wasm`（45,747 字节）存在：

- **双击启动**：直接双击 [start.bat](file:///f:/player-64/start.bat)（自动设置 `chcp 65001` 防止中文乱码、检测端口占用、提示防火墙命令）。
- **命令行启动**：

```powershell
node cli.js serve
# 指定端口：
node cli.js serve --port 8850
```

- **健康检查**：双击 [health-check.bat](file:///f:/player-64/health-check.bat) 或运行 `node cli.js health`
- **线路预热**：双击 [warmup.bat](file:///f:/player-64/warmup.bat) 或运行 `node cli.js warmup`
- **运行单元测试**：

```powershell
npm test
```

---

## 2. 配置说明

配置优先级：**环境变量 > `config.local.json` > 内置默认值**（见 [src/config.js](file:///f:/player-64/src/config.js)）。

常用环境变量：

| 变量 | 说明 | 默认值 |
|---|---|---|
| `DD_PORT` | HTTP 服务监听端口 | `8849` |
| `DD_BASE` | 路线 A 指定基址（为空或失效时自动发现） | `""` |
| `DD_CACHE_DIR` | 数据与缓存目录（自动创建） | `./data` |
| `DD_LOG_LEVEL` | 日志级别：`error` / `warn` / `info` / `debug` | `info` |
| `DD_ADMIN_TOKEN` | `/admin/*` 接口鉴权 Token | `dd-admin-token` |
| `DD_HTTP_LOG` | 设为 `1` 开启底层 HTTP 请求耗时日志 | 关闭 |

也可以在项目根目录新建 `config.local.json`（已在 `.gitignore` 中忽略）覆盖任意字段。国内腾讯云部署模板见 [deploy/config.tencent.example.json](file:///f:/player-64/deploy/config.tencent.example.json) 与 [deploy/README-tencent.md](file:///f:/player-64/deploy/README-tencent.md)。

---

## 3. HTTP API 端点

所有接口均返回 JSON（`/image` 返回图片二进制），响应头包含 `Access-Control-Allow-Origin: *` 和 `X-Response-Time`。

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/health` | 双路线健康检查 + 源质量记忆状态 |
| `GET` | `/metrics` | 运行时长、请求计数、L1/L2 缓存命中率、内存占用 |
| `GET` | `/home` | 首页 4 分类、热搜与推荐（缓存 10 分钟） |
| `GET` | `/search?wd=&limit=` | 并行搜索 3 MacCMS + 1 dduotv，按片名去重合并（缓存 2 分钟） |
| `GET` | `/detail?id=` | 详情与线路清单，支持 `dd:` / `mac:` 前缀，附带 `quality` 与 `cooling`（缓存 5 分钟） |
| `GET` | `/play?id=&source=&episode=` | 两轮兜底解析可播地址（详情线路 → aggregate 站外池），**decode 绝不缓存** |
| `GET` | `/diagnose?id=` | 逐层诊断链路（详情 → 解析 → m3u8 → 子 m3u8 → 分片），兼容 `/api/diagnose` |
| `GET` | `/image?url=` | 图片防盗链代理 + 磁盘缓存（`data/images`），最大 5MB |
| `POST` | `/admin/refresh` | 手动强制刷新域名与 `web-sign` 凭据（需鉴权） |
| `GET` | `/admin/scores` | 查看所有线路的历史质量与冷却状态（需鉴权） |
| `GET` | `/admin/playrate?samples=10` | 测量所有 MacCMS 源端到端可播率百分比（需鉴权） |

`/admin/*` 鉴权方式任选其一：
- 请求头 `Authorization: Bearer <token>`
- 请求头 `X-Admin-Token: <token>`
- 查询参数 `?token=<token>`

---

## 4. CLI 命令一览

```powershell
node cli.js serve [--port 8849]
node cli.js health
node cli.js home
node cli.js search 仙逆
node cli.js detail dd:363
node cli.js play dd:363
node cli.js domains [force]
node cli.js warmup
node cli.js verify <url>
node cli.js crawl 量子 1 2
node cli.js playrate --all --samples 10
```

---

## 5. Windows 后台运行方案对比（NSSM vs PM2）

| 维度 | 方案 A：NSSM（Windows 原生服务） | 方案 B：PM2（Node 进程管理器） |
|---|---|---|
| 开机自启 | 原生支持，**无需用户登录桌面** | 需额外配置 `pm2-windows-startup` 或计划任务 |
| 依赖 | 仅需单个 `nssm.exe`（零 npm 包） | 需全局安装 `npm i -g pm2` |
| 日志与监控 | 写入 `data\service-out.log`（支持按体积轮转） | 内置 `pm2 logs` / `pm2 monit` 实时面板 |
| 推荐场景 | **Windows 长期无人值守服务器 / 生产主机（推荐）** | 开发机频繁重启、需要终端实时看日志与内存监控 |

- **使用 NSSM**：从 <https://nssm.cc/download> 下载并将 `win64\nssm.exe` 放到项目根目录，右键以管理员身份运行 [install-service.bat](file:///f:/player-64/install-service.bat)。
- **使用 PM2**：
  ```powershell
  npm install -g pm2
  npm run pm2:start
  npm run pm2:logs
  ```

---

## 6. Windows 防火墙放行

如需局域网或公网访问，请在管理员 PowerShell/CMD 执行：

```bat
netsh advfirewall firewall add rule name="DD-Media-API-8849" dir=in action=allow protocol=TCP localport=8849
```

---

## 7. 故障排查

1. **启动报缺少 `web_app_wasm_bg.wasm`**：确认 `assets\web_app_wasm_bg.wasm` 存在且大小为 45,747 字节；该文件是 `/play` 解码的硬依赖，缺失时会立即退出。
2. **端口被占用**：`start.bat` 与 `server.js` 均会明确提示占用情况；可通过 `set PORT=8850 && start.bat` 或 `node cli.js serve --port 8850` 切换端口。
3. **`CO4K` 线路报错 `PLATFORM_NOT_ALLOWED`**：该线路为 APP 专享业务限制，系统会自动将其记入 10 分钟冷却并切换至下一可用线路（如 `BBA` / `mgtv` / `bilibili`）。
4. **MacCMS 线路提示 `403 地域封锁`**：海外/非大陆出口 IP 会触发采集站 CDN 地域封锁，属正常现象；部署到国内腾讯云后运行 `playrate-check.bat` 验证即可恢复。
5. **上游域名失效或 `web-sign` 轮换**：服务遇到 456/458 或网络失败会自动触发多路径域名发现并提取新凭据重试一次，无需重启；也可调用 `POST /admin/refresh` 主动刷新。
