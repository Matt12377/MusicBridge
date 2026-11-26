# 开发快速入门

本仓库为 **Mousa（Music Bridge for Roon）** 统一主干仓库（`/Volumes/LifeWeave/VSCode/MusicBridge`）。

## 1. 环境准备

确认运行在 macOS (arm64) 且外置盘 `/Volumes/LifeWeave` 已挂载：

```bash
node --version                       # 需为 v22.x
corepack pnpm@10.17.1 --version      # 需为 10.17.1
rustc --version                      # 需为 1.95.0（用于 native/media-worker 与 rust-core）
```

安装依赖（始终禁用依赖脚本）：

```bash
corepack pnpm@10.17.1 install --frozen-lockfile --ignore-scripts
```

## 2. 构建与启动桌面端

为避免在源码目录或系统盘产生大体积编译产物，官方开发脚本会将当前工作区同步至 `/Volumes/LifeWeave/Developer/CommandLine/worktrees/musicbridge-dev-*/workspace` 后构建：

```bash
# 仅构建（含 contracts、bridge-core、Rust media-worker、fixed metadata worker、Electron desktop）
corepack pnpm@10.17.1 dev:desktop --build-only

# 构建并启动桌面应用（访问本机真实配置与服务，非隔离测试）
corepack pnpm@10.17.1 dev:desktop

# 直接复用已构建的外置产物启动（无源码变动时）
corepack pnpm@10.17.1 start:desktop
```

> 根目录 `dev` / `start` 启动的是 Headless Core，不打开桌面窗口。

## 3. 运行类型检查与自动化测试

静态检查可在源码根目录直接运行：

```bash
node scripts/ci/verify-control-plane.mjs
node scripts/ci/verify-boundaries.mjs
```

完整类型检查与单元测试建议在 `dev:desktop --build-only` 生成的外置编译副本目录中执行（并设置外置 `TMPDIR` 与 `MB_MEDIA_WORKER_BINARY`）：

```bash
EXT_WS=$(node -e "import('./scripts/desktop-dev-workspace.mjs').then(m => console.log(m.desktopBuildPaths(process.cwd()).workspace))")
export TMPDIR=$(mktemp -d /Volumes/LifeWeave/Developer/CommandLine/tmp/mb-test-XXXXXX)
export MB_MEDIA_WORKER_BINARY="$EXT_WS/native/media-worker/bin/darwin-arm64/musicbridge-media-worker"

cd "$EXT_WS"
corepack pnpm@10.17.1 run typecheck
corepack pnpm@10.17.1 --filter @music-bridge/contracts run test
corepack pnpm@10.17.1 --filter @music-bridge/desktop run test
corepack pnpm@10.17.1 --filter @music-bridge/desktop run test:security
corepack pnpm@10.17.1 --filter @music-bridge/bridge-core run test
```

## 4. 开发准则

开始修改前请先阅读 [AGENTS.md](AGENTS.md)：核心红线是**凭据零泄漏、网络边界清晰、用户原始文件零破坏、实机闭环优先**。
