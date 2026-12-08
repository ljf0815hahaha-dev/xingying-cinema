# 星影聚合 iOS 原生 `.ipa` 构建与全自动续签指南（iPhone & iPad）

本目录是专为 `https://luopanpan.cn` 打造的**原生 SwiftUI + AVPlayer iOS 客户端**（零浏览器地址栏、真横屏全屏、原生硬件音量/亮度调节、长按 2x 快进、左右滑无卡顿跳转、全屏选集与切线路抽屉）。

---

## 第一步：免费云端编译产出 `XingYingCinema.ipa`（无需 Mac）

1. 在 GitHub 新建一个私有（Private）或公开仓库，把本项目推送上去（必须包含 `ios-app/` 和 `.github/workflows/build-ios-ipa.yml`）。
2. 打开 GitHub 仓库 → **Actions** → 点击 **Build iOS IPA (XingYingCinema)** → 点击 **Run workflow**。
3. 等待约 2 分钟编译完成，在页面底部的 **Artifacts** 里下载 **`XingYingCinema-iOS-IPA`**，解压得到 **`XingYingCinema.ipa`**。

---

## 第二步：用 SideStore 安装到 iPhone / iPad（只需首次连电脑一次）

SideStore 是目前最成熟的免费自签方案：首次用 Windows 电脑配对安装后，**以后彻底脱离电脑，手机/平板连 Wi-Fi 即可自己续签**。

1. 手机/平板在 App Store 免费下载 **StosVPN**（或 WireGuard，按 SideStore 官网最新指引）。
2. 在 Windows 电脑上按官方教程安装 **AltServer** + **SideStore**：<https://sidestore.io/>
   - 仅此一次需要用数据线把 iPhone / iPad 连到电脑，把 SideStore 安装进设备并导入配对文件（Pairing File）。
3. 拔掉数据线！在手机/平板上打开 **StosVPN** 开关，打开 **SideStore** → 左上角 `+` → 选择刚才下载传到手机的 **`XingYingCinema.ipa`** → 签入并安装完成。

---

## 第三步：配置 iOS「快捷指令」实现 100% 全自动续签（再也不用管 7 天掉签）

配置好后，iPhone / iPad 会在你睡觉充电时自动续签，永远不会过期：

1. 打开 iPhone / iPad 自带的 **「快捷指令（Shortcuts）」** App → 底部切到 **「自动化」** → 点右上角 `+`。
2. 选择触发条件：**「特定时间」** → 设为例如 **每天凌晨 03:30** → 选 **「立即运行」**（关闭「运行时通知」更安静）。
3. 添加以下 4 个动作（按顺序）：
   1. **连接 StosVPN**（搜索 `StosVPN` → 选择连接）
   2. **等待** `3 秒`
   3. **Refresh All Apps**（搜索 `SideStore` → 选择 `Refresh All Apps`）
   4. **断开 StosVPN**
4. 点「完成」保存。iPad 上做同样一遍配置即可两台设备永久自动续签。
