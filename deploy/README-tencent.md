# 国内腾讯云部署指南（第二阶段）

本文档用于将本后端服务从 Windows 本地迁移至国内腾讯云 Linux 服务器，以消除 MacCMS 源的海外 `403 The region has been denied` 地域封锁。

---

## 1. 环境准备

- 操作系统：Ubuntu 22.04+ / Debian 12+ / CentOS Stream 9+
- Node.js：>= 18（推荐 Node 22/24 LTS），零外部依赖，无需 `npm install`
- 确认 `assets/web_app_wasm_bg.wasm`（45,747 字节）已随项目上传

复制腾讯云推荐配置模板：

```bash
cp deploy/config.tencent.example.json config.local.json
# 修改 ADMIN_TOKEN 为随机强密钥
```

也支持全部通过环境变量注入：

```bash
export DD_PORT=8849
export DD_BASE=""
export DD_CACHE_DIR=/var/lib/dd-media-api/data
export DD_LOG_LEVEL=info
export DD_ADMIN_TOKEN="your-strong-secret-token"
```

---

## 2. 安全组与防火墙端口

| 端口 | 协议 | 用途 | 建议 |
|---|---|---|---|
| `80` / `443` | TCP | Nginx 反向代理（对外） | 对公网开放 |
| `8849` | TCP | Node 后端服务 | **仅监听 `127.0.0.1`**，不直接对公网暴露 |

---

## 3. 进程守护（systemd 或 pm2 二选一）

### 方案 A：systemd（推荐 Linux 生产环境）

创建 `/etc/systemd/system/dd-media-api.service`：

```ini
[Unit]
Description=DD Media Aggregator API
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/dd-media-api
ExecStart=/usr/bin/node /opt/dd-media-api/cli.js serve
Restart=always
RestartSec=3
Environment=DD_PORT=8849
Environment=DD_LOG_LEVEL=info
Environment=DD_ADMIN_TOKEN=REPLACE_ME

[Install]
WantedBy=multi-user.target
```

启用并启动：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now dd-media-api
sudo systemctl status dd-media-api
```

### 方案 B：pm2

```bash
npm run pm2:start
pm2 save
pm2 startup
```

---

## 4. Nginx 反向代理配置示例

```nginx
server {
    listen 80;
    server_name api.example.com;

    location / {
        proxy_pass http://127.0.0.1:8849;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 65s;
    }

    # 图片代理可额外开启 Nginx 缓存或延长浏览器缓存
    location /image {
        proxy_pass http://127.0.0.1:8849/image;
        proxy_read_timeout 25s;
    }
}
```

---

## 5. 验证国内 MacCMS 源可播率

部署完成后，在服务器上验证地域封锁是否消失：

1. **CLI 抽样测试全部源（share 页 → m3u8 → 分片）**：

```bash
node cli.js playrate --all --samples 10
```

2. **单条直连地址验证**：

```bash
node cli.js verify "https://v.lzcdn31.com/..."
```

3. **通过管理端点获取可播率 JSON 报告**：

```bash
curl -H "X-Admin-Token: REPLACE_ME" "http://127.0.0.1:8849/admin/playrate?samples=10"
```
