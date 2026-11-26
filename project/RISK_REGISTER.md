# WAVE-3 风险登记

## Mousa 4.1 渐进音乐库第四项（2026-11-15）

| ID | 风险 | 当前控制 | 关闭条件 |
|---|---|---|---|
| MOUSA-PL-04-IO | 慢盘、并行 Range、不明媒体归属或真实 Roon/录音负载下，不能从单一 playing 状态推断安全扫描能力 | 原前台关键期预算 0；同代所有权、无 NEXT 工作、唯一实际 token/首字节资格稳定至少 2000ms 后最多一槽；逐读原票据、总容量、统一 Source claims 与实际 quiet 保留，未知继续暂缓，不承诺两秒必恢复或无条件边播边扫 | 在另获授权的具体真实环境/成品使用接受中验证；软件 Gate、loopback body、SDK 确认或 Electron 启动不能替代听感、真实设备/HAL 或录音负载证明，详见[第四项报告](../reports/MOUSA_4_1_PROGRESSIVE_LIBRARY_PLAYBACK_2026-11-15.md) |
| MOUSA-PL-04-EVIDENCE | 将最大预算当剩余空槽/读许可会自取消；把诊断 parse/start、尾部受控门闩或小样本计时误写成真实解析/8万首起声证明 | 非授权预算不扣自身票据，硬 acquire 不放宽；Native 真正请求并经原 FD 读字节后才做撤权 Gate；原冻结八槽/Reader八槽独立证明实际一槽128项；Runtime Reader一槽、尾部新FD前计时、64项后合格请求及稳定续扫明确分场景，并纳入标准CI | 后续改调度/解析/授权须保留标准实际 Rust、FD/EBADF、原 Runtime、零票据稳定窗、手动控制及 Owner 反向帧保护；真实80k扫描→音频端到端另取证，不能拼接两个独立专项作性能承诺 |
| MOUSA-PL-04-MPC8 | 第三项已成对复现的可选 MPC8 PARSE_FAILED 在本项相同固定 Worker 上仍使原严格五族 Gate 为8 accepted/2 rejected | 保留原10 accepted/0 rejected期望及唯一深层失败，不 skip/降期望、不改本任务外 parser，不签发新格式资格；其余208项深层保护、标准Core及桌面通过 | 后续独立修复、实际五族重新资格通过前不标绿；[原风险与基线证据](../reports/MOUSA_4_1_PROGRESSIVE_LIBRARY_AUDIT_2026-11-15.md)继续有效 |

## Mousa 4.1 渐进音乐库第三项（2026-11-15）

| ID | 风险 | 当前控制 | 关闭条件 |
|---|---|---|---|
| MOUSA-PL-03-COLD | 80,000 条历史库的首次完整冷核和首次专辑成员目录仍有可见成本 | 原事务两域核验合成实测约 27.806→14.385 秒；完整冷 repository 17.558 秒、之后首 100 张查询 6.884 秒分开报告；独立壳可用，关键审计、恢复与原 COMMIT 不前移，暖开用原内容/实现绑定缓存 | 不清 OS 缓存的合成计时不冒充用户库体验；后续优化先测量并保留全局 guard、原恢复及唯一 Owner 边界，不以部分核验提前取得播放资格 |
| MOUSA-PL-03-MPC8 | 扩展五族资格 Gate 的 MPC8 合成输入在未改优化基线与候选的相同固定媒体二进制上均 PARSE_FAILED | 保留原 10 条全 accepted 标准及 1 项失败，不 skip/降期望、不新增格式资格；其余 208 项深层保护通过，可支持族原 Main/claims/搬迁/冷读独立验证；普通扫描/源写边界不扩展 | 后续独立修复并重跑实际五族 Gate 前，不标为通过或完整格式资格；本项只交付关键启动保护，详见[报告](../reports/MOUSA_4_1_PROGRESSIVE_LIBRARY_AUDIT_2026-11-15.md) |

WAVE-2 历史风险保留在 `docs/07_RISK_REGISTER.md`。本文件只登记 V1 Beta 完成链新增或重新升高的风险。

| ID | 风险 | 当前控制 | 触发后的处理 |
|---|---|---|---|
| R-011 | Provider 固定 wrapper 响应形状随版本漂移 | 固定 `4.40.1`、直接 wrapper contract tests、禁止静默升级 | 先更新契约与夹具，再由 Owner 放行 Provider 版本变更 |
| R-012 | CI 或诊断输出秘密 | 静态秘密/URL/query 扫描、合成凭据、日志布尔 Gate | 立即停止发布链，删除泄漏载荷并重跑扫描 |
| R-013 | Renderer 安全边界被 UI 迭代破坏 | Preload 白名单、CSP、sender/origin 校验和 Electron security tests | 阻断 UI/打包任务，修复后重新执行安全 Gate |
| R-014 | Core 或流资源在崩溃/退出后残留 | utilityProcess restart/fail-closed、退出清理、30 首稳定性 Gate | 先关闭资源泄漏再进入 Beta |
| R-015 | macOS 签名/公证条件缺失 | 未签名 arm64 fallback、`SIGNING_CREDENTIALS_PENDING` 明确记录 | 允许内部 Beta candidate，不宣称公开可分发 |
| R-016 | Lyrics 时序或 stale 响应污染当前播放 | generation、track identity、LRU 上限、无伪造 word sync | 保留静态歌词或 unavailable，不回退到不受控上游 |
| R-017 | 本地与 NetEase 同名/同歌手仍可能不是同一录音，元数据无法证明真实听感同步 | 五轴硬拒绝、录音簇、CONFIRMED/MANUAL 才展示、短期候选会话 | 用 Owner 真实样本验证；不得将 Synthetic 结果写成真实录音验收 |
| R-018 | 跨源歌词真实 Provider/Roon 和 Owner 产品接受尚未完成 | Owner 于 2026-08-27 明确授权先集成 main；TASK-047 真实矩阵保留为 carryover，不能标记 complete | v3 继续保留真实样本与同步验收，不将集成授权当作产品验收通过 |
| R-019 | 标题中的编号或符号使本地歌词匹配漏召回；宽泛清洗又可能造成误匹配 | 只完成现有生产函数的合成对照，尚未实现新清洗规则；原始标题和稳定签名保持不变 | 先核对本地与网易云完整标题，再为有界清洗建立正例及误匹配 RED，保留歌手、版本、时长和歧义约束 |

## WAVE-5 新增风险

| ID | 风险 | 当前控制 | 关闭条件 |
|---|---|---|---|
| R-020 | TASK-066 普通冷启2秒ready与完整数据库/候选扫描可能在大库或慢盘超时 | TASK078完整启动期限调整为每次60秒（最多重试一次），48专项和独立审查通过；普通IPC仍2秒；固定app03包history-small与objects-small各10次首次启动/UI最大0.782/2.498秒、正常退出无残留（mock-keychain、OS缓存未清），最大联合规模与完整恢复仍待，不覆盖旧库 | TASK-078/Gate E以实际规模合成库测量并统一冷启超时策略；发布前关闭 |
| R-021 | 历史 TASK073/TASK078 应用包正常 Quit 15 秒超时仅 Main 残留 | 2026-11-26 在统一 `main`（`7a7819f5`）上新增仅在 `localWorkbenchShutdownConfirmed` 确认后生效的 `will-quit` 3 秒 `unref` 兜底；实测新打包生产版 `/Applications/Mousa.app`（`app.asar` SHA-256 `e074e3ab...`）在隔离真实 system-keychain 下 `NSRunningApplication.terminate()` 1 秒内 `exit code 0` 干净退出，以及真实 7.5 万首大库开发实例 1 秒内优雅退出并释放全部端口 | 软件包与真实 system-keychain 正常退出闭环已通过（待用户日常长期使用确认后可归档） |
| R-022 | 隔离FakeDriver的join/静止保证不能直接移植为真实HAL保证 | 新生命周期内核不链接应用或现有helper；Driver须封闭新派发并等待全部回调，超时不释放；只报告合成76断言及sanitizer证据 | 明确真实设备与配置/故障操作授权，实现并核验实际HAL屏障，按Gate B独立测量输出端无声及停止时限；不能用ACK、进程退出或源码编译代替 |
| R-023 | Attempt/Record/Print 历史与对象闭包累计增长可能拖慢停止、检索、冷启和恢复 | TASK078已完成有界对象证书、receipt/预算增量校验与完整回退：history-limit正式generation/measure/queued-stop通过，objects-small cold/backup/full-recovery/queued-stop及Print write通过；10/25/50 objects非正式阶梯近线性。正式objects-limit window-02按“计划写入+10GiB余量”准入时短缺7,007,517,084B，未签发且不重放旧窗口；joint正式窗口继续等待。全部软件结果不冒充真实driver或输出端测量 | 提供安全存储准入后按新UUID顺序完成objects-limit generation/measure/queued-stop与joint正式窗口；真实设备接入后独立执行Gate B，不以软件ACK/close替代输出端停止 |

## Rust Core 原型风险

| ID | 风险 | 当前控制 | 后续准入条件 |
|---|---|---|---|
| R-024 | 多次分页拼接会混入不同时间的库存事实，旧快照也不能代表实时库 | RUST-002/003 原子完整导出与实例内版本探测保持；RUST-004 增加显式 5,000 型号/8 MiB 原子完整快照，分块仅传输已捕获事实 | 超过新预算、自动失效推送与正式应用启用另立范围；合成实际两库/Rust 证据不代替真实用户库与 Owner 验收 |
| R-025 | 跨语言 JSON 往返或迟到回执改变事实/生命周期判断 | 固定顺序和 DTO，严格 JSON/枚举/Unicode 子集，负零归一化；身份、单调期限、序列及预算围栏；ACK 与自然退出共同决定关闭成功 | 扩展新命令前补齐实际 Rust 二进制差分、异常和关闭证据；写入迁移另行证明事务、幂等与 unknown 语义 |
| R-026 | 开发二进制 pin 被误认作应用分发或 OS 权限隔离 | 显式绝对路径/SHA-256、无继承凭据环境；源码没有文件/网络/数据库能力，生产默认未接入；仅记录合成软件 Gate | 默认启用或打包前另行验证包内资源、签名、平台权限及安装；本期不宣称 OS 沙盒、真实账号/设备或 Owner 验收通过 |

| R-027 | Node 后续写入、切库、刷新或关闭使 Rust 快照及迟到结果失效 | RUST-003 同连接版本令牌、版本化原子导出、前后探测、generation 围栏及启动前候选登记；两轮审查和最终软件/Rust Gate 通过 | 实际两库/Rust 差分、晚到/unknown/关闭故障和完整源码门禁通过；正式启用仍另验 |
| R-028 | 忽略版本探测与刷新成本而误判 Rust 读取收益 | RUST-003 记录完整 warm Node/Rust 调用与两次探测、整段刷新/自然退出，不改变默认 Node | 依据固定源码与规模的完整测量决定下一计算热点；不得只引用裸 Native 耗时 |
| R-029 | 大快照缺块、跨块重复或上传取消被误认为完整读取 | RUST-004 独立大 profile，manifest、128 型号/块、精确累计 ACK、规范/原始字节及全部 commitBoot；候选立即封闭且收口当前块再自然 close | 最终固定源码的真实 5,000 全页/筛选差分、部分关闭/崩溃与自动 Gate；分块不代表整库零内存或硬 RSS 上限 |
| R-030 | 索引改变 Unicode/库存重叠/总数/顺序，或换代仍引用旧事实 | RUST-005 每代一次有界行投影与有序 posting，最小候选复核全部 AND；保留独立线性 oracle、完整 DTO 深比较与版本/代次围栏 | 四种规模真实 SQLite/Rust 差分、写后换代、构建/完整调用成本及固定源码 Gate；不以结构有界宣称硬 RSS 已验 |
| R-031 | Core 提前 ready、丢失来源私有能力或漏关已启动/迟到 Rust 候选 | RUST-006 可选组合已通过 19 步 Rust 与 6 步软件 Gate、两轮独审；可信显式参数、owned Node / borrowed router、整体期限与提前关闭回归，默认六参数保持 | 实际 Core worker / Node owner / Rust 的多规模差分、失败收口和自然退出，固定源码自动 Gate；Electron、打包签名和生产默认准入另验 |

| R-032 | 纯读取撤销 Rust 导致接入失效，或主机能力扩大到公开 IPC/数据库生命周期 | RUST-007 精确六命令纯读审计、原代次围栏；第八可信同步 callback 只交付冻结 refresh/invalidate/getStatus，Core 继续拥有关闭；22 步 Rust 与 6 步软件 Gate 通过 | 合成两库实际 Core/Node/Rust 初始化、混合读、写后显式刷新及关闭竞态；完整 Main/outbox 后台初始化与 Electron/生产启用仍待验证 |

## RUST-011 离线候选包资源

- 只证明macOS arm64资源身份、实际最终包签名、最终资源协议及原默认Node启动；完整包内可选Rust路由未纳入本期。

## RUST-013 原控件与持久账本证据

- 首轮实际六次运行发现公共请求ID与Rust传输ID的验收关联错误，以及自然退出时Core观察stdout丢尾；原Main关闭ACK实际存在。保留原失败，只按真实事件与完整依赖重新准入，不从退出码补造ACK。
- SQLite参照必须从不可变副本重新读行并重建全部型号的数量与时长；日志/收据/SQL/成本重封装须先有无修改通过对照，再证明具体串改被拒绝。
- 26型号Main往返包含候选观察与同步日志开销，固定DOM输入为isTrusted=false，Renderer完整DTO未独立观察。正式用户刷新/可选启用、规模收益、真实账号/设备及安装发布分别保留证据边界。
- 本地ad-hoc签名不是Developer ID、公证、正式安装或发布，x64/universal及生产默认启用保持后续。
- Fuse会重新深签bundle；最终native SHA/CDHash/manifest pin需在所有签名后复核，保留源缓存，准入失败不能重新信任邻接清单。
