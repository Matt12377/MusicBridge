# Mousa / Music Bridge for Roon 版本记录

## 5.2.0（Mousa 5.2）· 2026 年 12 月 4 日

- 从「设置 → 音乐库 → CoverDrop 工作台」管理整库。缺图专辑可按勾选、跨页筛选或整库建立批次。每个版本分别选图，可以跳过、停止、继续以及重试失败项目。
- 在本地专辑卡或详情点「补封面」，也可以直接拖入图片。在线候选先显示名称，逐张补上预览。封面在明确保存后生效。
- 在曲目行点「补歌词」只查该曲。专辑另有补齐缺词入口。纯文本和同步歌词分别识别，含未检查歌曲的缺词专辑也会出现在筛选结果里。显示缺失、待检查数量及离线最近状态。
- 整库歌词任务分配五个来源并逐曲记录结果。支持繁简中文比对、受限文件名补全与串烧匹配。保存歌词仍须开启源文件写入，已有同名文件受保护。
- CUE 支持 WMAv1、WMAv2 的 ASF 整轨输入，自动模式将解码结果保存为 24 位 FLAC。生成到用户选择的独立目录。专辑维护支持在 Finder 中定位原文件。

## 5.1.0（Mousa 5.1）

此版本从 5.0 播放里程碑继续开发，累计交付桌面录音工作台、实体收藏与配套 iOS 拍照入库改进。Mac 移动接口按完整专辑分页返回曲目和收藏状态；本地歌词支持带 hash、sign、qq、total 元数据行的 LRC。iOS 配套构建号为 146。原有 `v5.0` 标签和构建 144 用于回退。

## 5.0.0（Mousa 5.0）· 2026 年 12 月 1 日

用户使用 iPhone Duo 连接 M2 Max，分别通过局域网直连和 5G 上的 Tailscale 播放多首歌曲，并确认刘德华《情感的禁区》的同步歌词正常显示。

Mac 与 iOS 的冻结标签均为 `v5.0`，配套 iOS 构建号为 144。

## `0.1.0-beta.2` 状态（重建基线中，未发布）

- 工作区版本已推进到 `0.1.0-beta.2`，但 **beta.2 尚无任何已构建候选**：没有 DMG、没有 hash、没有签名/公证结果、没有 Owner 验收结论。
- beta.2 处于重新建基线阶段：TASK-033/034/035 已通过 PR #1（合并提交 `8948aead451e38dddaf7d94756bbebdee946c6b0`）进入 main，CI 测试分层由 TASK-036 修复。
- 后续 beta.2 候选必须从唯一冻结 SHA 重建 DMG、重新计算 hash、重新审查 Fuses、签名、安装冒烟并重做 Owner 验收；待执行清单见 `reports/BETA2_REBASELINE_CHECKLIST.md`。
- 以下 `0.1.0-beta.1` 章节为历史记录，原样保留。

## 状态

这是 Apple silicon `arm64` 的内部 Beta 候选，不是公开发行版。当前没有自动更新，也没有创建 GitHub Release。Developer ID 签名、公证和 staple 尚未配置，因此不能把本候选当作可公开分发的 Gatekeeper 包。

## 本候选包含

- 本地 Electron Desktop shell、Bridge Core utility process 和受限 Preload API。
- Roon 配对、Zone 选择、Provider QR 登录和 safeStorage 登录恢复路径。
- 搜索、Liked、Playlist 分页、队列、Previous/Next/Stop、自然结束推进。
- Now Playing 元数据、封面、请求/实际质量、歌词和诊断导出。
- 菜单栏 Tray、关闭窗口隐藏、重新激活同一窗口和有界退出清理。
- 仅本机 loopback 的控制/流服务；未加入代理、随机 IP、解灰、下载、缓存或转码。

## 构建身份

- App 版本：`0.1.0-beta.1`
- Bundle ID：`com.musicbridge.roon`
- 架构：`arm64`
- 产物：`MusicBridge-0.1.0-beta.1-arm64.dmg`
- 产物 hash、ASAR hash、Fuse、签名和安装冒烟证据见 `reports/TASK-040_RESULT.md` 与 `reports/V1_BETA_ACCEPTANCE.md`。

## 已验证范围

- 冻结锁文件安装、workspace verify、桌面 Playwright 5/5、启动/Crash Gate、safeStorage Gate、诊断导出、loopback/安全开关和 ASAR 内容扫描通过。
- 之前的 Owner 实机证据确认了 QR 登录重启恢复以及两首歌曲自然完整、Signal Path 为无损；这些证据不替代最终 Beta DMG 在真实 Core Mac 上的重复验收。

## 使用前提

- 只在 Owner 控制的 Apple silicon macOS 测试机上使用。
- Provider 凭据只通过 App 的安全登录路径提供，不写入命令、Git、报告或日志。
- 真实 Roon/Provider/Zone 验收必须按 `reports/V1_OWNER_ACCEPTANCE.md` 逐项记录，不需要把账号资料或凭据发给开发者。
