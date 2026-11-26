# 远程音频与 Tailscale 接入计划

状态：**总体计划待批准，未开始实施**。本文件不修改产品代码、不包含真实地址、凭据或 Tailscale 密钥。

> **2026-11-01 范围收敛（采纳 codex 方案）**：本轮先执行 [Roon 接入层专项计划](ROON_INTEGRATION_LAYER_PLAN.md)，只改 Mousa ↔ Roon 接入层，保留 Roon 和 Mac 媒体服务，采用局域网直连、移除同 LAN SSH 主路径，不重做播放系统。本文件中的 Tailscale 手机、播放队列、电源管理和 Core-on-mini 保留为独立后续，不混入本轮接入层改动。

## 1. 目标与非目标

### 目标

- Mac 上的 Mousa Core 继续读取 NAS 曲库，不迁移用户数据。
- mini 上的 Roon Core 通过**同一局域网直连**读取 Mac 的音频流，不再依赖 SSH 反向隧道。
- Roon 控制直接连接 mini，不再使用 SSH 本地转发。
- 手机在外部只通过 **Tailscale** 连接 Mac 听歌；不使用公网端口、端口映射或云中转。
- 同时解决已确认问题：`127.0.0.1` 音频地址不可达、30 秒取流超时、启动三次曲库准备、`EADDRINUSE` 重试、`replace-queue` 取消与 idle 队列、状态误导、播放期间 Mac 睡眠。
- 播放期间阻止 Mac 睡眠；停止播放或退出后释放。

### 非目标（本轮不做）

- 把 Mousa Core 整体迁移到 mini。虽然 NAS 双端可访问使其长期可行，但需要远程 UI 协议、数据/凭据迁移和部署体系，另立项目。
- 公网监听、路由器端口转发、UPnP、云 Relay、Cloudflare Tunnel。
- 把 Control API 开放到局域网或 Tailscale。
- 保留 SSH 作为同局域网主路径。SSH 仅作为跨网/安全优先场景的可选回退，默认关闭。

## 2. 已确认的断点

1. 当前 Core 是 local 模式，公开流地址为 `http://127.0.0.1:<local-port>`；Roon Core 在 mini。mini 解析 `127.0.0.1` 得到的是它自己，因此音频不可达。
2. 当前没有 SSH 进程；不是“隧道断了”，而是远程音频模式从未启用。30 秒超时与此高度一致，最终闭环仍需记录实际下发 URL 和 mini 侧取流结果。
3. `remote-core-development` 是开发入口：SSH 同时做 `-L`（控制）和 `-R`（音频反向），只有一次自动重连；启动顺序是先本地 Core、再隧道、再重启 Core、再完整核库，历史实测约 133 秒。
4. 手机移动服务目前只接受私有 IPv4：Tailscale 的 `100.64.0.0/10` 不在允许范围；Bonjour 明确排除 Tailscale；HTTPS Host 校验只接受允许的 IPv4，并拒绝 `X-Forwarded-*`。因此“手机直接连 Tailscale IP”需要单独适配，不能假定现有移动设置直接可用。
5. 播放队列替换是先写队列再启动；新意图会取消旧意图，可能留下“队列存在、状态 idle、没有当前曲目”的半应用状态。主播放按钮在无 `currentTrack` 时不会播放入口。

## 3. 目标链路

```text
                    ┌──────────────────────────────┐
                    │ 手机（外部 / 蜂窝网络）       │
                    │ Tailscale 客户端              │
                    └──────────────┬───────────────┘
                                   │ HTTPS（Tailscale 100.x）
                                   ▼
┌──────────────────────────────────────────────────────────────┐
│ Mac：Mousa Core + 手机 HTTPS 服务                             │
│  - 读 NAS 曲库                                                │
│  - Roon 音频流网关绑定指定 LAN IP                              │
│  - 手机 HTTPS 绑定 Tailscale IP                               │
│  - Control API 仍只听 loopback                                │
└───────────────┬───────────────────────────────┬──────────────┘
                │ 局域网 HTTP（Mac LAN IP）      │ NAS（SMB/AFP）
                ▼                               ▼
┌──────────────────────────────┐      ┌───────────────────────┐
│ mini：Roon Core              │      │ NAS：音乐文件          │
│  - 从 Mac LAN IP 取音频       │      └───────────────────────┘
│  - 输出到所选 Roon Zone       │
└──────────────────────────────┘
```

关键区分：

- **Roon 播放**：mini 是取流方，必须访问 Mac 的 **LAN IP**；不经过 Tailscale。
- **手机直接播放**：手机是取流方，访问 Mac 的 **Tailscale IP**；不经过 Roon，也不经过局域网监听。
- **Roon 控制**：Mac 直接连接 mini 的 Roon 控制端口；控制 API 不出 loopback。

## 4. 安全模型

- Control API：继续只绑定 `127.0.0.1`，不因本计划开放。
- Roon 音频网关：
  - 只在显式启用的“可信局域网音频”模式下绑定**指定 LAN IP**，不绑定 `0.0.0.0`。
  - 对端 IP allowlist 只允许配对 mini；配合每流高熵 token。
  - 只在远程 Roon 模式且播放需要时开启；停止播放后按现有 registry 规则撤销 token。
  - 不做公网映射、UPnP、NAT-PMP；不写入路由器。
- 手机 HTTPS：
  - 只绑定 Mac 的 Tailscale IPv4（后续可选 MagicDNS 名称），不绑定 LAN/公网。
  - 继续使用现有 TLS 身份、证书指纹和设备配对；不关闭 Host 校验、不信任 `X-Forwarded-*`。
  - Tailscale ACL 只允许 Owner 的手机访问 Mac 的指定端口；不启用 subnet router/exit node 暴露整段局域网。
  - Tailscale 密钥、设备凭据不进入 Git、报告、日志、Renderer。
- 默认关闭：两个新模式都必须由 Owner 在设置中显式启用，并在状态栏显示当前边界。
- 需要一份 ADR 记录“音频网关离开 loopback”的例外；未获批准前不实现。

## 5. 任务拆分

### RA-000：临时模式守卫（可先于完整传输改造）

- 在播放或启动时检测：Roon Core 不在本机，而公开流地址仍是 loopback。
- 直接阻止播放并提示“请启用局域网音频/检查 Mac 与 mini 的网络”，不再发出不可达 URL 后等 30 秒超时。
- 只做守卫与提示，不改变现有传输；可作为完整方案落地前的小补丁。
- 测试：远程 Roon + loopback 被拒绝；本机 Roon + loopback 仍允许；错误信息不含内部 URL/token。

### RA-001：ADR 与安全边界

- 产出 `docs/adr/ADR-REMOTE-AUDIO-TRANSPORT.md`：LAN 音频例外、peer allowlist、token、Tailscale 手机路径、失败回退、默认关闭。
- 明确“控制 loopback、Roon 音频 LAN、手机 Tailscale”三张网不混用。
- 不写产品代码。

### RA-002：Core 音频传输模式

- 新增配置合同：`audioTransport: 'loopback' | 'trusted-lan'`、`advertisedHost`、`allowedPeer`。
- `packages/bridge-core/src/config/config.ts`：`BRIDGE_STREAM_HOST` 仅在 trusted-lan 模式允许指定 LAN IP；继续拒绝通配地址和公网地址。
- `packages/bridge-core/src/stream/gateway.ts`：绑定指定 host；按 `socket.remoteAddress` 做 peer allowlist；token 校验保持；拒绝非白名单来源，不返回内部信息。
- 远程 Roon + loopback 音频时阻止启动播放，返回明确错误，而不是 30 秒超时。
- 测试：配置校验、绑定地址、peer 白名单、token、错误路径；合成请求不依赖真实 LAN。

### RA-003：Roon 控制直连，移除同 LAN SSH

- 同 LAN 路径不再启动 `/usr/bin/ssh`；Roon 控制沿用现有发现/直连。
- `remote-core-development` 保留为可选回退，默认不参与同 LAN 启动；ADR 说明适用场景。
- 测试：trusted-lan 模式启动后无 SSH 子进程；控制仍可达；SSH 回退测试保留但不进入主路径。

### RA-004：启动生命周期

- 在首次 `owner.prepare` 之前确定音频模式（loopback / trusted-lan）和目标 host，不再“本地启动 → 隧道 → 重启 → 再核库”。
- Mac 端口保留：Core 在准备曲库前实际监听所选 control/stream 端口，Gateway 绑定前才释放；冲突快速失败，避免 15 秒准备后才发现 `EADDRINUSE`。
- 单次 `owner.prepare`；移动准备保持后台，不阻塞基本播放。
- 启动日志记录所选 transport/host/peer/port（脱敏）与首个错误码。
- 测试：占用端口快速失败、单次准备、无模式重启、现有 startup gate/Electron 重启 Gate 保持通过。

### RA-005：播放意图与队列

- 渲染层统一播放意图编号：只有最新意图的错误显示；旧意图的 `CANCELLED` 静默或转为“已由更新的请求接管”。
- “播放全部”在启动期间显示“正在准备”，防止连续点击生成多个替换请求。
- idle 且队列有项目时，主播放按钮直接播放当前队列索引；没有 `currentTrack` 不再无操作。
- 远程音频不可达时，播放前预检并给出明确错误；不把 30 秒超时当普通失败。
- 测试：两次快速播放全部、旧取消不弹错、idle 队列可播、远程地址不可达快速失败。

### RA-006：电源管理

- 播放中或远程音频启用且有活动流时，使用 Electron `powerSaveBlocker` 或等价机制阻止空闲睡眠；停止播放、关闭远程音频、退出时释放。
- 合盖睡眠属于系统策略，需单独记录；不承诺合盖仍播放。
- 测试：播放期间阻止、停止释放、崩溃/退出清理。

### RA-007：手机 Tailscale 接入

- 移动设置新增 transport：`lan` / `tailscale`（默认 lan，Tailscale 显式启用）。
- 允许将 Mac 的 Tailscale IPv4（`100.64.0.0/10`）作为移动监听 host；与私有 LAN IPv4 分开校验，不把 CGNAT 当普通 LAN。
- TLS 身份 SAN、`allowedHosts`、连接 baseURL、配对 QR 同步支持该 host；不通过 Bonjour 广播 Tailscale 地址。
- 保持 HTTPS Host 严格 IPv4 校验，不使用反向代理，不信任 `X-Forwarded-*`；手机直接连接 `https://<tailscale-ip>:<port>`。
- 区分两种手机用法：①手机直接取流播放（手机 → Tailscale → Mac 移动 HTTPS）；②手机只作为 Roon 遥控器（手机 → Tailscale → Mac 控制，音频仍是 Mac → mini 局域网，最终在 Roon Zone 出声）。RA-007 先覆盖 ①；②沿用 RA-002 的 LAN 音频，不需要手机取流。
- Tailscale ACL/文档：只允许 Owner 手机到该端口；不使用公网映射。
- 证书 host 变化会导致既有手机需要重新配对；计划在设置中明确提示，并保留 LAN 配对作为回退。是否支持 LAN 与 Tailscale 双 host 证书作为后续项。
- 测试：合成 Tailscale 地址校验、TLS SAN、Host allowlist、无 Bonjour 广播、重新配对提示；真机外网验收另列。

### RA-008：状态、诊断与文档

- 设置/播放栏显示：`Roon 音频：局域网直连 / 未启用`、`手机：Tailscale / 未连接`、对端和设备（脱敏），不再把“准备曲库”显示为“连接 Core”。
- 诊断导出增加：transport、advertised host/port、peer、stream preflight 结果、最后播放失败 code/reason；不输出 token、完整 URL、凭据、Roon session。
- 更新运行手册与隐私说明；区分自动测试、合成 Electron、真实 Mac/mini/手机验收。

### RA-009：真实验收

- Mac + mini 同 LAN：Roon 取流、NAS 本地曲库、网易云、选 Zone、重复播放/切歌。
- 手机蜂窝 + Tailscale：浏览、播放、暂停、切歌；关闭 Tailscale 后明确失败；不暴露公网端口。
- 无 SSH 进程；Control 仍 loopback；LAN 音频端口只对 mini 可达；手机端口只对 Tailscale 可达。
- 启动：单次曲库准备；无 `EADDRINUSE` 重试；记录实际耗时。
- 电源：播放期间不睡眠；停止后恢复。
- 队列：连续“播放全部”无 CANCELLED 弹错；idle 队列可播放。
- 证据与退出码写入报告；真实凭据/设备不入 CI、不入报告。

## 6. 顺序与依赖

```text
RA-000 临时模式守卫（可选先行）
  └─ RA-001 ADR
       └─ RA-002 Core LAN 音频
       ├─ RA-003 控制直连/去 SSH
       ├─ RA-004 启动生命周期
       │    └─ RA-005 播放意图
       │         └─ RA-006 电源
       └─ RA-007 Tailscale 手机
            └─ RA-008 状态/诊断
                 └─ RA-009 真实验收
```

每个任务独立分支、实现提交、报告提交和自动 Gate；下一任务从上一任务最终 HEAD 创建。RA-002/003/004 可并行准备设计，但写文件范围分开，避免同时改同一文件。

## 7. 验收标准

- mini 从 Mac 的 LAN 地址成功取流；30 秒超时消失。
- 同 LAN 路径无 SSH；控制直连 Roon 正常。
- 手机仅通过 Tailscale 可播放；外网关闭 Tailscale 后不可达；无公网监听。
- 启动不再因端口冲突整轮重跑；单次曲库准备。
- 快速连续播放不再出现“播放操作已被更新的请求取代”；队列 idle 时主播放按钮可开始播放。
- 播放期间 Mac 不休眠；停止后释放。
- 控制 API 仍只 loopback；音频网关与手机服务都只绑定显式地址；无凭据/地址泄漏。

## 8. 风险与回退

| 风险 | 缓解 |
| --- | --- |
| Mac LAN IP 变化 | 固定 DHCP/静态地址；应用检测 host 变化并更新；播放前重新核验 |
| macOS 防火墙阻止 mini | 首次启用时提示放行；提供自检；真实验收记录 |
| Roon 来源 IP 不是预期 mini 地址 | allowlist 支持单个 mini IP + 受控子网回退；记录实际 peer |
| Tailscale 100.x 被移动身份拒绝 | RA-007 单独允许 CGNAT 段，不混入 LAN；证书/配对迁移 |
| 手机 Tailscale 关闭/ACL 错误 | 明确失败与状态；不在局域网广播 Tailscale 地址 |
| 证书 host 变化需重新配对 | 设置提示；保留 LAN 配对；双 host 证书作为后续 |
| Mac 睡眠 | 播放/远程音频期间阻止；合盖策略单独记录 |
| Roon 缓存旧流地址 | transport/host 变化时停止旧流、撤销 token、重新开始 |
| 安全边界回退 | 默认关闭；feature flag；ADR；关闭后恢复 loopback-only |
| 失败导致无法播放 | 保留 SSH/loopback 作为显式回退，不自动静默切换 |

## 9. 待确认

1. Mac 的 LAN 地址是否固定（静态 IP 或 DHCP 保留）；mini 的 LAN 地址是否固定。
2. 手机平台（iOS/Android）与 Tailscale 使用方式：直接 `100.x` IP，还是 MagicDNS 名称；是否接受首次/变更后重新配对。
3. Tailscale tailnet 是否只有 Owner 设备；是否允许 ACL 只放行手机到 Mac 指定端口。
4. 是否同意分阶段实施：先 RA-002/003/004 让 Roon 局域网播放恢复，再 RA-007 手机 Tailscale，最后 RA-005/006/008。
5. 执行前确认模型/会话符合 `AGENTS.md` 的 `gpt-6.1-sol/max`，或 Owner 明确授权当前会话继续。

## 10. 明确不做

- 不把音频网关绑定 `0.0.0.0`。
- 不为手机或 Roon 配置公网端口映射。
- 不把 Control API、诊断、凭据暴露到 LAN/Tailscale。
- 不在本轮迁移 Core 到 mini。
- 不把“自动测试通过”写成真实 Mac/mini/手机验收。
