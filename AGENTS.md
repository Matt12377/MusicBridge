# Mousa / Music Bridge for Roon — 工程执行约定

> 2026-11-26 更新：项目已收口至统一 `main` 主干，采用**强底线 + 轻流程 + 实机闭环优先**的务实协作模式。历史 Codex 阶段的旧模型锁定与重度报告仪式不再强制执行；但所有安全边界、用户数据保护、架构不变量和自动化回归要求保持严格有效。

## 1. 工作流与分支策略

- **主干开发**：以 `/Volumes/LifeWeave/VSCode/MusicBridge` 的 `main` 为唯一真相源；iOS 端配套仓库同步保持单主干开发。
- **轻量分支**：新功能或独立修复按需拉短生命周期分支（如 `feat/*`、`fix/*`），验证通过后及时合并回 `main` 并清理不再使用的分支/worktree，不再无限累积永久 worktree。
- **精简记录**：不要求为常规改动编写百行八股报告或继续向历史 `project/STATUS.json` 追加大段日志（保留 `project/STATUS.json` 以兼容 `verify-control-plane`）。提交信息清楚说明改动范围、原因与验证结果即可；重大架构决策仍记录在 `docs/adr/`。
- **实机闭环优先**：自动化测试用来兜底和防止回归，但不以“合成测试通过”替代真实 Mac / Roon / iOS / 录音设备体验验收。涉及核心听歌链路或日常 Bug，应优先推进到实机可用闭环。

## 2. 安全红线（不可退让）

- **凭据隔离**：网易云 Cookie、Token、Tailscale/配对凭据、Roon session ID 只能经本地安全通道和桌面安全存储（Keychain / safeStorage）流动，禁止写入聊天、命令参数、Git、日志、报告、Renderer 或 Roon。
- **网络隔离**：
  - Control API（默认 `38501`）与默认 Stream Gateway（默认 `38502`）仅绑定 loopback。
  - Roon 局域网直连音频仅在显式开启时绑定指定 LAN IP 并做对端校验，禁止监听 `0.0.0.0` 或公网端口。
  - 移动端 HTTPS（默认 `45391`）仅绑定精确的 LAN / Tailscale IPv4 接口并保持 TLS pin + 六位 SRP 配对保护。
- **Electron 沙盒与 Fuses**：保持 `contextIsolation`、Preload 最小白名单（`verify-preload-dependencies` 仅 `require('electron')`）、CSP、sender/origin 校验及 `electronFuses` 设定，禁止为了省事放宽安全边界。
- **版权与合规边界**：网易云播放链路不下载、不落盘缓存、不落盘转码、不解灰、不绕过会员或地区限制（ADR-054 批准的纯内存 64-bit 实时 DSP 调音并以无损 LPCM 实时流送局域网 UPnP 网播不落盘文件，Pure Direct 下仍保持原流零解码透传）；CI 永远使用合成数据，不连接真实账号、真实 Roon 或真实录音设备。

## 3. 用户数据与架构不变量

- **用户资产零破坏**：禁止为了“清洁环境”删除用户的真实音乐文件、SQLite 数据库、实体收藏、照片、录音资产或本机 App Support 数据。
- **源文件只读默认**：普通扫描、播放、默认封面、录音读链均只读源文件；`library_write_enabled` 默认 OFF，仅在显式批准并走完 `localSourceWrites` 备份/journal/校验协议时才允许受控写回。
- **唯一所有者与队列**：本地库与收藏数据保持单一 SQLite Dataset Owner（UtilityProcess）与唯一播放队列权威；播放与前台目录读取优先于后台扫描，避免写锁抢占导致卡顿或 `409/503`。
- **视觉与 UI 基线**：保留连续封面模糊背景、手动浅/深色主题（默认浅色）、开放式封面墙、居中悬浮播放栏及虚拟列表精确行高合同；原型（`prototypes/`）示例数据不进入正式业务库。

## 4. 环境、外置构建与验证入口

项目使用 **macOS (arm64)**、**Node 22.x**、**固定 `pnpm@10.17.1`**、**Rust `1.95.0`**。为保护本机磁盘，所有开发编译与临时产物统一放在外置批准根 `/Volumes/LifeWeave/Developer/CommandLine/`。

```bash
# 1. 标准外置开发构建（同步到外置编译副本并编译 contracts / bridge-core / media-worker / desktop）
corepack pnpm@10.17.1 dev:desktop --build-only

# 2. 启动桌面开发实例（构建/复用外置产物并运行）
corepack pnpm@10.17.1 dev:desktop

# 3. 静态边界与控制面检查（在源码根目录执行）
node scripts/ci/verify-control-plane.mjs
node scripts/ci/verify-boundaries.mjs

# 4. 在外置编译副本中运行完整类型检查与测试（需指定外置 TMPDIR 与 MB_MEDIA_WORKER_BINARY）
corepack pnpm@10.17.1 run typecheck
corepack pnpm@10.17.1 --filter @music-bridge/contracts run test
corepack pnpm@10.17.1 --filter @music-bridge/desktop run test
corepack pnpm@10.17.1 --filter @music-bridge/desktop run test:security
corepack pnpm@10.17.1 --filter @music-bridge/bridge-core run test
```

> 依赖安装始终使用 `corepack pnpm@10.17.1 install --frozen-lockfile --ignore-scripts`，禁止直接放开全部第三方依赖安装脚本。

## 5. 按风险分级验证

- **文档 / 纯样式 / 局部低风险修改**：运行相关单测 + `typecheck` + `verify-boundaries`。
- **核心链路改动**（播放、Roon、本地大曲库扫描/SQLite、移动端协议/认证、安全边界）：必须运行受影响完整套件、安全测试、静态 Gate，并在合入或打包前完成对应的实机冒烟验证。
- **打包安装替换 / 远端强制变更 / 真实录音设备写操作**：执行前须取得 Owner 明确确认。
