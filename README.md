# Mousa（Music Bridge for Roon）

在 macOS 上统一管理**本地大音乐库、网易云音乐与 Roon 播放**，支持 **iPhone（局域网 / Tailscale）远程听歌**，并集成**实体磁带收藏与录音工作流**的桌面音乐工作台。

> 当前累计版本为 Mousa 5.1，包含录音与收藏增量。Mousa 5.0 已于 2026 年 12 月 1 日冻结，适用于 macOS arm64。Mac 与 iOS 仓库均使用 `v5.0` 标签。

## 核心能力

| 领域 | 当前实现 | 边界说明 |
| --- | --- | --- |
| **本地音乐库** | 渐进式大曲库加载（100 张/批）、冷启动有界审计、播放优先动态扫描预算、本地 FLAC/WAV 歌词与内嵌/目录封面 | 源文件默认严格只读；受控源写默认 OFF |
| **网易云 + Roon 播放** | 网易云登录/歌单/推荐 → 本机无转码临时流网关 → Roon Audio Input；同局域网直连 Roon Core；设备原生音量与实际音质展示 | 不下载、不缓存、不转码、不解灰；不绕过版权或会员限制 |
| **iPhone 移动端接入** | LAN + Tailscale IPv4 双 HTTPS 入口（默认端口 `45391`）、六位 SRP 配对码、共享设备身份、队列与音频流 | 与独立 iOS 仓协同；不暴露公网端口 |
| **歌词** | 网易云歌词、本地音频标签/LRC 歌词、跨源匹配与手动关联、Roon Web Display 接入 | Web Display 属于非公开接口，按边界降级 |
| **实物收藏与录音** | 空白磁带库存、实体音乐库、参考目录/Excel 导入、母版与介质规划、录音执行资产、Digital Replica 与 J-Card | 正式录音输出与 Gate B 需真机独立验收 |
| **桌面体验** | Electron 43 + Vue 3 + Pinia，全窗口封面模糊背景、手动浅/深色主题、虚拟列表、安全熔丝与诊断 | 原型（`prototypes/`）数据不进入正式业务库 |

## 仓库结构

```text
apps/desktop/         Electron Main / Preload / Vue 3 Renderer、桌面测试与打包配置
packages/bridge-core/ 核心服务：本地大曲库、Roon、网易云、流网关、移动端后端、收藏、歌词、录音
packages/contracts/   跨进程与移动端共享类型合同、IPC 与运行时校验器
native/               原生模块：media-worker、rust-core、local-audio-tags(TagLib)、library-watch(FSEvents)、output-*
scripts/              外置开发构建入口（dev-desktop.mjs）、CI 静态边界检查与工具脚本
docs/                 架构决策（ADR）、产品说明与跨端交接文档
project/              风险登记、计划草案与历史状态元数据
```

## 快速开发入口

环境要求：**macOS (arm64)**、**Node.js 22.x**、**固定 `pnpm@10.17.1`**、**Rust `1.95.0`**，且外置卷 `/Volumes/LifeWeave` 已挂载。

```bash
# 安装依赖（禁用第三方脚本）
corepack pnpm@10.17.1 install --frozen-lockfile --ignore-scripts

# 标准外置开发构建（同步到 /Volumes/LifeWeave/Developer/CommandLine/worktrees/ 下构建）
corepack pnpm@10.17.1 dev:desktop --build-only

# 启动桌面开发实例
corepack pnpm@10.17.1 dev:desktop

# 静态门禁检查
node scripts/ci/verify-control-plane.mjs
node scripts/ci/verify-boundaries.mjs
```

更完整的测试与验证命令请见 [START_HERE.md](START_HERE.md) 与 [AGENTS.md](AGENTS.md)。

## M2 Max 升级与回滚保留

M2 Max 的正式升级统一使用 [原位升级入口](scripts/deploy/README.md)。先执行 `corepack pnpm@10.17.1 run deploy:m2:check` 只读核验。获得本次安装授权并通过发布检查后，使用 `corepack pnpm@10.17.1 run deploy:m2 /绝对路径/Mousa-版本-构建号.zip`。升级工具核实新版服务、曲库、账号和完整回滚点后，自动清除本轮暂存和验证副本，保留刚替换下来的版本。异常中断使用 `deploy:m2:resume` 重新核验。

## 安全原则

- Control API（`38501`）与默认 Stream Gateway（`38502`）仅绑定 loopback。
- Provider 凭据仅走桌面安全保险库，不进入 Renderer、日志、报告或 Git。
- CI 与自动测试只使用合成数据，不接触真实账号、真实 Roon 或用户原始音乐文件。

## 文档导航

- [开发快速入门](START_HERE.md) · [工程执行约定](AGENTS.md)
- [已知问题](KNOWN_ISSUES.md) · [本地数据与隐私](PRIVACY_LOCAL_DATA.md) · [发布记录](RELEASE_NOTES.md)
- [风险登记](project/RISK_REGISTER.md) · [Roon 接入层计划](project/ROON_INTEGRATION_LAYER_PLAN.md) · [远程音频与 Tailscale 计划](project/REMOTE_AUDIO_AND_TAILSCALE_PLAN.md)
