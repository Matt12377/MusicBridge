# Mousa 本地曲库恢复调查（2026-11-15，进行中）

## 身份与范围

- Desktop 隔离分支：`codex/mobile-local-catalog-recovery-20261115`。
- Desktop base：`399f5ddc534a8baad9e857eb126a73a0a08cbcc4`。
- 最新实现提交：`d19b2ca99d7e70eb7b2a3972a29bde153d86dc04`（`fix(catalog): index bounded observation history fallback`，3 files、212+/3-），位于 `811e5979c118d8f74cbe462ee9cd395ded578a88` 之上；标准外置 build 与目标集成均已通过；启动前安全 preflight 阻止了 `--start`，d19 尚未部署。此前 `6e4cfe4ed6e656c3f4429fac61149c527259e123`、`07301d67989f5d00bec527cc4dc027d0ccb12bc3` 的实现身份保留。
- iOS 隔离分支：`codex/ios-local-library-recovery-20261115`；源码保持 `9c29167b6010b6521688eb3b798ed3edf6abf1de`，本轮未改动 iOS 源码，14P 仍安装 build 129。
- 仅测试 Owner 授权的 iPhone 14P；不再操作 Air。
- 当前进度为**d19 已提交/构建/定向集成通过，但因其他 worktree 实例占用端口，在启动前 preflight 被阻止；未部署、未新测 14P，用户全恢复 false**。811 已自行退出、原因未知，cold2/cold3 仍 seed fast503；其他工作区的 ready/零流不能当作本任务运行证明。待 Owner 确认切换，Root 未终止或替换该实例。
- 本报告是进行中的调查记录，不是任务完成、持续曲库恢复、真实播放、Owner 接受或发布 Gate；不将切换写成整体 ready。

## 已完成的设备恢复

1. 使用现有 Xcode 账号生成有效签名的同 bundle iOS 129；Owner 已完成开发者信任。
2. 免费签名配额明确失败后，按 Owner 单独授权仅移除旧 UI 测试 runner；其他应用保留。
3. Owner 已通过正常界面重新配对；不放宽证书、服务身份、环境或版本校验。
4. 历史多轮重启测试进程前均核对 14P 原有空队列，多次字节摘要一致；073 批次前核对 1 个原有 130-byte 文件、SHA 与原 manifest 一致，811 新批次前 Root 再次确认 130-byte 文件/hash 与原值全等。预检均不代替最终批次后的队列摘要复核。没有清除业务缓存、手工改数据库或重置 Keychain。
5. 未启动音频、未改变音量、未重启 Roon。最初切换至 073 前的旧 Mac 正常退出前只读核验为暂停且活动流为零；该历史状态不外推到后续运行产物，811 的 ready/idle/零流读数另列。

## 073 切换前的真实观测与反证（历史）

- 切换前 Mac 可见本地库存为 9,366 张专辑、75,212 条曲目；没有按标题合并或重绑定旧引用。这不是新运行产物的全量枚举结果。
- 历史一次保持前台的真实 iOS 运行成功发布全部 9,366 张专辑，并继续发布至少 4,500 条曲目。该次观察有权威目录证明，但不是全曲目枚举、持续恢复或本次切换成功的证明。
- 历史至少一张真实封面完成 HTTP 200、解码和模型发布；这不是全部封面 Gate，也不是新 Mac 上的复测结果。
- 切换前最后已收集的 14P 独立只读批次显式使用 `source=local`，专辑种子请求约 67.45ms 收到 503 BUSY，批次总计约 68.0ms；批次未进入详情、曲目或封面步骤。这是切换前结果，与下述073 Mac `cold-1` 的 409/`sourceChanged` 分开记录。
- 同次运行的普通曲库仍可能回退到只读投影，并出现目录业务 GET 的 503。诊断中 `connectionIdentity` 在此处复用为业务重试预算观测，不是服务身份请求；正常 restore 的 getServer/基本能力仍成功。因此不能把此前专辑完整发布写成故障已修复，也不能据此宣称身份恢复失败。
- 正常曲库首个业务请求约 10 秒失败，随后独立批次才出现快速拒绝；已延长采样窗口并直接覆盖 Main 私有 RPC 截止、HTTP catch 和认证 admission，避免只采到取消或内部类型探测异常。
- 运行时闭集状态抽样：移动预热未 pending/failed，Dataset Owner 读取未撤销，SQL actor 已打开且未 closed/fatal/exited、无等待者或预约。它们只排除采样当时这些分支。
- Main 捕获到部分 503 由对端关闭后的取消或 before-send 取消产生；不能把这些预期取消当作正常目录失败的根因。另有 Owner 返回错误和安全错误映射路径，仍需定位原始拒绝点。
- `development` 是可被正式客户端接受的 wire 环境，不代表 mock。没有修改来源选择或放宽环境校验。
- 以上失败批次与拒绝链来自切换前运行。随后通过原 App 正常退出并启动新 frozen 开发产物完成受控切换；切换本身不是局部修复效果或原始 503 因果证明。

## 前两项既有局部修复（6e4cfe4e / 073，恢复效果未证）

切换前的实时 CPU 样本显示私有信封的二进制校验在 Main/Owner 路径中重复进行每个字节索引的 JS 正则与数字转换。

[私有协议字节守卫](../packages/bridge-core/src/mobile/owner-protocol.ts) 现在：

- 以 `types.isUint8Array` 证明原生类型，继续拒绝 Buffer、子类原型、SharedArrayBuffer 和空/超限数据。
- 原生 Uint8Array 拥有连续且不可删除的字节索引；检查自有键数量即可拒绝额外字符串、隐藏属性及 Symbol，不再逐个解析数字键。
- 仍调用 `Reflect.ownKeys`，没有宣称整体变成 O(1) 或消除所有分配开销。
- 同时修复仅伪造原型即可把其他 TypedArray 误当原生字节的缺口。
- 不改变凭据格式、加密、认证重试、身份校验、目录来源或播放资格。

[定向回归](../packages/bridge-core/test/mbm001/owner-protocol.test.ts) 用合成数据记录每字节键访问次数，并覆盖伪造原型、隐藏字符串/Symbol getter、分离缓冲和原有拒绝边界。

协议守卫修复已随新 frozen 开发产物启动；首轮073 Mac `cold-1` 仍在 local seed 失败，观测为 409/`sourceChanged`。错误码与耗时变化不证明性能修复的因果效果，也不能据此声称原始 503 根因已经解决。

### 同水位成员容器的重复复制

- 切换前的完整启动采样确认：Main 私有 RPC 确实到达 10 秒截止并返回 unknown；之后 Owner 对 listAlbums/listTracks 返回 503 BUSY（retryable=false）。未采到认证 closing/fatal 准入点；持久化异常类也被私有 RPC 传输共用，不能据异常类名推定登录损坏。
- Owner 的第一次 SQL 作业抽样仍为 opened/audited、未 closed/fatal/exited，等待者为零；后续拒绝明确出现在 SQL reserve 分支。该分支还包含关闭和满额条件，45 秒补采没有命中它，尚不能把“队列满”写成已测事实。
- Owner 的真实热点为 `retainedMembership`。闭集样本确认缓存有 7,021 项、物理点未变、无事务；原实现仍遍历复制全部成员。整窗 CPU 大部分空闲，不据此声称整机饱和或唯一故障根因。
- [成员容器优化](../packages/bridge-core/src/collection/local-album-browser/artwork-read-port.ts) 仍先核同作者、组织和原完整连续物理证明；仅当已证明没有脏目录时共享原成员容器。同步 scope 不可重入，失败仍清空整份保留池；Root/Source 首末实读、撤权、退役、预算和修订屏障全部保留。
- [新增回归](../packages/bridge-core/test/v4/local-album-membership-cache.test.ts) 在独立合成子进程测真实实现：三个 scope 的成员遍历从 18 次变为 0，而两个根的首末真实授权读取仍是 12 次。子 runner 清除父 runner 的内部二进制通道，并同时验证真实 TAP 通过数和完成标记，防止只看退出码的空跑。
- 073 对应源码先前已通过 132 项保护回归，Node 22 和实际 Electron Node 各 132 通过、零失败/跳过、exit 0；其完整 Core test-types、Desktop/e2e types、development build 与静态边界/控制面检查均已 exit 0。这些结果作为 073 历史验证保留，不冒充 811 的新验证；073 与 811 各自的实机首轮均仍失败，真实目录恢复未证。
- `raw503CauseEstablished=false`。SQL reserve 拒绝已见，但容量满额与 closed 分支哪项触发未实测；7,021 成员同水位反复复制热点已证，不等于整机饱和，也不能将其认定为唯一 503 根因。

## 073 开发运行产物切换与其首轮实机结果（历史）

- 切换前 9 份 native build metadata 字节一致。原 launcher `75439`、Main `75491`、Core `75496` 已经原 App 正常 quit 全部退出；[正常退出闭集回执](</Volumes/LifeWeave/Developer/CommandLine/tmp/mb-14p-library-20261115-ogskqk52/mac-07301d67-normal-quit.json>) 记录退出请求 exit 0、三者均已退出，且退出前暂停、活动流零、Inspector 已关闭。暂停结论只适用于原运行产物。
- 新 [frozen 开发 workspace](</Volumes/LifeWeave/Developer/CommandLine/worktrees/musicbridge-dev-9643e9d8e00c/workspace>) 已用 `--start` 复用本次 build；launcher `28947`、Main `28990`、Core `28996` 已核属新产物，继续使用同一 LAN 端口 `45391`。
- 新 Core 已可读，活动流为零。首次过早探测旧端口时没有 listener，随后已出现 `38501` 和 `38502`；首次缺少 listener 不能写成已证 fatal，也不以端口出现替代整体 ready。
- [新运行闭集证明](</Volumes/LifeWeave/Developer/CommandLine/tmp/mb-14p-library-20261115-ogskqk52/mac-07301d67-running-proof.json>) 已由 Root 核验：上述新进程链归属正确、同一私有 LAN listener、Core 活动流零、`9229` Inspector 已关闭，且未请求新音频。新 `roonConnectionState=discovering`、`roonTransportState=null` 已按内部枚举识别，不是 paused；此状态本身不能证明 fatal 或认证故障，也不代表整体 ready。该次 `9229closed` 只代表 running proof 的时点；Root 随后三次短期 loopback Inspector 闭集 probe 均已结束，且逐次实际复核 `9229closed`/零活动流。它们不是永久关闭证明，最终交付前清理仍须复核。没有操作或重启 Roon。
- [批次前队列闭集回执](</Volumes/LifeWeave/Developer/CommandLine/tmp/mb-14p-library-20261115-ogskqk52/14p-queue-before-07301d67-batch.json>) 记录 1 个原有文件、130 bytes、与原 manifest 一致；Root 同时确认 SHA 一致。随后原 build 129 以三项诊断 flags（无 hold、无音频）经 `--terminate-existing` 冷启，launch exit 0。冷启成功不等于目录请求、详情、曲目或封面通过。
- 073 Mac `cold-1` 的三份闭集文件已复制，Root 确认三者均与切换前副本哈希不同。[batch 闭集](</Volumes/LifeWeave/Developer/CommandLine/tmp/mb-14p-library-20261115-ogskqk52/14p-129-mac-07301d67-cold-1/catalog-batch-events.json>) 为 schema 1、observed 7、dropped 0：本次 fresh seed 固定 `cursor=nil`，HTTP 409 observed 的 `elapsedMs=828.897375`（该事件 `code=none`），随后 httpResponse failed/`sourceChanged` 为 830.326125ms，album 逻辑失败 831.233ms，整批失败 831.587291ms（约 0.832s）；无 detail、tracks 或 artwork 成功，后续详情/封面 5 样本阶段未启动。这是新运行产物的失败，不是旧快 503，也不是恢复。后续有限 probe 已取得下节所列的部分精确拒绝点与写入链；不按错误码或提前失败耗时归因性能修复，也不认定原 503 根因已解决。
- 同批 [content 闭集](</Volumes/LifeWeave/Developer/CommandLine/tmp/mb-14p-library-20261115-ogskqk52/14p-129-mac-07301d67-cold-1/content-artwork-events.json>) 经 `ios-evidence` 独立只读核对并由 Root 转交：observed 479、suppressed 401、truncated 0。seq 101 发布 `projection=true`/`authoritative=false` 的 9,366 张专辑/2,200 条曲目；seq 121 为 failed、`projection=true`、Scope 曲目数 100。后者是日志 Scope 计数，不能据此断言可见 UI 必然退到 100 条。`hasMore=true`、`trackHasMore=true`，未出现 75,212 全曲目、非 projection 的完整终态。
- 普通 album 首请求到 HTTP 409 约 873.93ms，failed publish 约 876.64ms，与独立 batch 的计时分开；提前失败不等于性能已通过。`trackCatalog` 仅见 cancelled，不能把 album 的 409 填作它的响应。其他路径 likedPlaylistTracks（seq 221）及 artwork（seq 350）仍为 503/`busy`，不能写成新运行全程零 503。
- 同批 [restore 闭集](</Volumes/LifeWeave/Developer/CommandLine/tmp/mb-14p-library-20261115-ogskqk52/14p-129-mac-07301d67-cold-1/restore-connection-events.json>) 经 `ios-evidence` 独立只读核对并由 Root 转交：52 events、6 attempts、dropped 0；4 次 getServer、refresh、capabilities 的 headers/decoded 均为 HTTP 200，refresh intent/result 持久化成功，3 次 identityComparison 均 success 且 `serverIdMatched=true`。本闭集未见 401/403 或身份拒绝；这不是完整真实账号、曲库恢复或 Owner 验收 Gate，也不作为重配对、清缓存或扩大 409 重试的理由。
- 本次为开发产物构建与启动切换，不是 Mac 产品安装或发布；未新增 iOS 改动或安装，14P 仍为 build 129。最终批次后的队列摘要和临时调试清理仍须后续复核。

## 073 上的有限闭集拒绝链（不是恢复验收）

- Root 在 073 运行期间完成三次各 45s 的有限闭集 probe，均 exit 0，并逐次独立实际复核 `9229closed`/活动流 0。回执中的 `cleanupRequested` 或静态点 `resolved` 仅是请求/绑定元数据，不单独当作端口已闭或实际命中的证据。该三窗均属 073，不能用这些旧样本认定当前 811 的拒绝原因。
- [snapshot-reason 回执](</Volumes/LifeWeave/Developer/CommandLine/tmp/mb-14p-library-20261115-ogskqk52/mac-07301d67-snapshot-reason.json>) 在 Owner `assertCapturedFrame` 的采样构建位置 6752 捕获 3 次 `dataVersionMatched=true`、`totalChangesMatched=false`；同窗另有 3 次 owner-revision mismatch。因此不能把局部 stamp 样本外推为全程逻辑 revision 稳定。该窗没有 SQL reserve 拒绝命中，不证明切换前的容量/closed 或旧 queue 根因。
- [write-origin 回执](</Volumes/LifeWeave/Developer/CommandLine/tmp/mb-14p-library-20261115-ogskqk52/mac-07301d67-write-origin.json>) 的实际主库 TEMP 审计有 8 个 `catalog=true` 样本；Root 结合静态位置确认目录写链为 `applyReplaceAsset`/`applyObserveMetadata` → `scan.privateCommitBatch` → `commitFenced` → `withLocalFactsMutation`。queue-upsert/commit 只完成点位绑定，未见命中；此前 auth、附属数据库或 refresh 增代等猜测不能写成已证原因。这些观察只限定此次窗口与命中路径，不改写旧 503 的因果边界。
- [scan-reason 回执](</Volumes/LifeWeave/Developer/CommandLine/tmp/mb-14p-library-20261115-ogskqk52/mac-07301d67-scan-reason.json>) 未重启 14P，只观察既有扫描：4 个样本为 `signatureMatched=false`，而 `parserMatched`/`sourceRootMatched`/`rootRevisionMatched` 均为 true，`running=true`、`cueBatch=true`；`batchItems=13`、`batchCompletes=false`。visited 72,680 / accepted 71,245 / rejected 1,435 是既有扫描累计计数，不是 9,366/75,212 曲库发布、全扫描完成或用户恢复证明。只记录匹配布尔，不记录实际签名、媒体 ID 或音乐路径，也不推断音频正文变化或 parser 升级。

## 811 扫描协调修正（已提交/构建/切换，实机首轮仍失败）

- 实现提交为 `811e5979c118d8f74cbe462ee9cd395ded578a88`，变更 5 个代码/测试文件。前台 catalog 整体读取前真正 quiet 扫描，使用 RAM 引用 hold / 最后 5s 调度 grace；保留原 jobs、自动恢复及所有 source/stamp 首末 guard，不放宽 409 重试，不使用 fake 缓存。
- Mac-review 静态复审先发现 `artistBackfill` 不在 `runs` 中、仍可能有在途主库写入；Root 补 Domain 计数、`suspend` 真正 join、`isBusy` 与最后 resume。随后又发现 watch `invalidate.start` 会把 busy 误判成监听 fatal；Root 改为 `privateAfterForeground` 的无 timer waiter，最后一个前台读取归还时唤醒，close 唤醒后仍由 `assertEntry` 拒绝写入。补齐两读者/watch/close 测试后，静态复审无剩余阻断；这不等于实机目录通过。
- 初期 pipeline TDD 仍按历史原始结果保留：“红 6/8（2 项缺 API）”；中间夹具过早等待 abort 产生 cancelled 2，不算 green；显式等待 Reader blocked 后局部 8/8、cancelled 0。
- 真正同字节核对的完整冻结依赖环境中，6 套验证共 89/89，Node 22 与实际 Electron Node 24 各运行一次，均 0 failed / 0 cancelled / 0 skipped。Node 22 输出为 TAP；Electron Node 24 使用默认 spec reporter，Root 按末尾 `ℹ` 统计确认 89，不将其伪称 TAP。
- 早先 94 项中的 36 pass / 58 fail、26 项中的 24 pass / 2 fail，经 Root 确认为预备依赖环境（tsx / compiled dist / TMPDIR / fresh-binding）未就绪；保留失败记录，不将它们算作通过或与后续 89 混算。另一个跨代码修订的长矩阵已被 Root 停止，不作为验证结果。
- 811 的全 Core 源码与 tests 严格 types、control-plane、boundaries 均 exit 0；标准外置 development build 为 19.58s、exit 0，Electron 43.4。额外 4 套艺人补读：Node 22 已记 29/29、0 failed/cancelled/skipped、exit 0；Root 本轮确认实际 Electron Node 24 的 29 项绿测亦有效，双运行时结果复用，不与 89 相加或外推实机。

## 811 开发运行切换与其新 `cold-1` 失败

- 旧 073 Main `28990` / Core `28996` 在零活动流、无新播放条件下，经 `NSRunningApplication` 正常 quit；原托管 job 正常 exit 0，未 force-kill。
- [811 running proof](</Volumes/LifeWeave/Developer/CommandLine/tmp/mb-14p-library-20261115-ogskqk52/mac-811e5979-running-proof.json>) 记录新 Main `59994` / Core `60000`，Roon `ready`、transport `idle`、活动流 0、Inspector 已关闭、同一私有 LAN listener、未请求新音频。Root 另已实际读取新 Core `38501`/`38502`、Main 原 LAN `45391`；关闭结论只限该次回执，后续有限观测与最终清理需另核，不写永久关闭或整体 ready。
- 14P 仍为 build 129，新 `811 cold-1` 前原 130-byte 队列文件/hash 与原值全等；以原三项诊断 flags 冷启，无 Air、无 audio。该预检不代替批次后的最终队列复核。
- 新 [811 batch 闭集](</Volumes/LifeWeave/Developer/CommandLine/tmp/mb-14p-library-20261115-ogskqk52/14p-129-mac-811e5979-cold-1/catalog-batch-events.json>) 为 schema 1、`diagnosticDefaultEnabled=false`、observed 7、dropped 0。seed HTTP 409 observed 为 1419.652667ms（该事件 `code=none`），httpResponse failed/`sourceChanged` 为 1420.978417ms，album 逻辑失败 1422.069209ms，整批失败 1426.791834ms；详情、曲目、封面阶段均未开始。这不是“结果未定”或恢复成功。
- 收到该轮失败结果时，Root 未再修改产品源码或发起新播放，正在继续限定观测 811 的新拒绝条件；尚不能把 073 的扫描主写原因套作 811 的已证原因。双运行时 89 与额外 29 项离线绿测均不改变用户全恢复 false，也不是结案、真实账号 CI 或 Owner 接受。

## d19 最新补记（已提交、未部署）

- Node 22 定向第二轮 9/9、0 failed/cancelled/skipped、exit 0，本轮复用；此前红轮 7 项为 1 pass/6 fail，首轮 9 项为 8 pass/1 fail，后者因无 CAST 的表达式索引未被 SQLite 使用，失败保留。最终 CAST partial index 配合原 eq AND 等价 CAST eq，在定向测试的真实 SQLite 计划中自动命中 expression + rowid 开区间。9 项覆盖原 SQL 等价、类型/开区间/201 边界、旧 34 完整旧行、readonly 缺席、错误同名含 case、rollback、新建索引禁旧 cache/既有索引可复用；Mac-review 静态复审通过。
- schema 34、原四个 required index、32MiB 预算及身份/stamp/Source 保护不动；仅 Owner 原 BEGIN 内建 optional 派生索引，无手动 DB 编辑。标准外置 build exit 0；同字节 Frozen Electron43/Node24 的 index9 + startup-audit-cache + mobile-sql-owner-isolation + mobile-selected 共 54/54、0 failed/cancelled/skipped、exit 0。Core src+tests typesResolved、control-plane、boundaries 均 0；先前 types 的 `MODULE_NOT_FOUND` 为 TypeScript 根 symlink 执行路径错误，纠正后才记通过。本次验证限 startup/index/readonly/migration，不外推部署或恢复。
- 批准的只读 [聚合回执](</Volumes/LifeWeave/Developer/CommandLine/tmp/mb-14p-library-20261115-ogskqk52/mac-811e5979-db-aggregate-only.json>) 与 [capture 聚合回执](</Volumes/LifeWeave/Developer/CommandLine/tmp/mb-14p-library-20261115-ogskqk52/mac-811e5979-db-capture-aggregate-only.json>) 均 child exit 0：全历史 tracks 156,773 / observations 305,192 / catalog ledger 771,821 / management ledger 152；管理 commit 的 binding/operation/capture/job 为 12/20/22/0。终点 memo 估算 70,583,016 bytes 不是 capture 时点证据；原 fallback 的 EXISTS ledger 侧计划走 rowid 范围、未用其 id 索引。phase1/4 samples/约 75ms 可能是 cache restore，不能写作 45 秒 catalog 重放或恢复计数。
- 811 托管 launcher 自行 exit 0，Root 未请求 quit/force-kill；退出观测时 Main 59994/Core 60000 及其 38501/45391/9229 消失。Root 仅报日志 `PublicIpcError` ×2 / `INVENTORY_UNAVAILABLE`，原因未知，无 OOM/fatal 实证。14P cold2/cold3 seed fast503 为 105.872083ms / 107.298041ms，均 schema1/default false/7 events/drop0、下游未开始；cold3 三诊断已 collect，无完整恢复证明。
- 随后的安全 preflight 发现其他 worktree runtime 95024 已占用 38501/45391（Launcher82179/Main82235/Core82241；Root 读数 ready/streams0/9229closed，sourceRoot 非本任务）。标准 `--start` 根本未执行，无新 d19 实例或新 14P 复测；Root 未终止/替换该未经本轮确认的实例，待 Owner 确认切换，不拿它冒充 d19。

## 验证

本次文档为 L0，仅核事实与 diff，不重跑构建/测试；d19 新验证仅限上述边界。既有 89 与艺人 29 的双运行时有效结果复用、不机械重复、不混算或外推实机；旧 132 和 25.55s build 仍属 073 历史。

### 811 既有有效结果（复用；运行证明为退出前）

| 检查 | 结果 | 证据边界 |
| --- | --- | --- |
| 完整冻结环境 6 套，Node 22 | 89/89，0 failed/cancelled/skipped，exit 0；TAP | 同字节核对后的独立工程运行，不是真实账号 CI |
| 同组 6 套，实际 Electron Node 24 | 89/89，0 failed/cancelled/skipped，exit 0；默认 spec 末尾 `ℹ` 统计 | 不是 TAP，也不是实机恢复 |
| 额外 4 套艺人补读，Node 22 / 实际 Electron Node 24 | 各 29/29，既有有效结果复用 | 单独记账，不重跑、不与 89 相加或外推实机 |
| 全 Core 源码 + tests 严格 types / control-plane / boundaries | 各 exit 0 | 离线类型与工程边界，不是目录验收 |
| 标准外置 development build | 19.58s，exit 0，Electron 43.4 | 已切换开发运行，不是 Mac 产品安装或发布 |
| Mac-review 静态复审 | 两类在途写/监听 busy 问题补正及两读/watch/close 测试后无阻断 | 不能据静态无阻断声称实机已修复 |
| 811 退出前的运行证明 | 当时 Main 59994 / Core 60000；ready/idle、0 流、9229closed | 后来已自行退出，不是当前在线状态；最终清理另核 |
| 811 `cold-1` 14P 无声批次 | schema 1/default false/7 事件/drop 0；HTTP 409 observed 1419.652667ms；映射失败 1420.978417ms；逻辑失败 1422.069209ms；整批失败 1426.791834ms | 详情/曲目/封面均未开始，用户全恢复 false；811 拒绝原因继续定位，不套用 073 写链 |

### 历史与不纳入通过的运行

| 检查 | 结果 | 证据边界 |
| --- | --- | --- |
| 协议守卫 TDD（历史） | 原有 2 项通过、新增 2 项按预期失败；修复后 4/4 通过 | 合成 TDD，不是真实设备 |
| 073 Node 22 / 当时实际 Electron Node | 各 132 通过，0 failed/skipped，exit 0 | 历史保护回归，不冒充 811 新结果 |
| 073 Core test-types / Desktop types / e2e types / boundary / control-plane | 各 exit 0；development build 25.55s、exit 0 | 历史类型与构建结果 |
| 073 有限闭集 probe | 3 × 45s，各 exit 0；逐次 9229closed / 0 流 | 只证明对应窗口，不决定 811 拒绝原因 |
| 扫描协调局部 pipeline TDD（历史） | 初红 6/8（2 缺 API）；中间 cancelled 2 不算绿；修正后 8/8、cancelled 0 | 后续完整冻结验证单列为 89，不混算 |
| 预备环境 94 / 26 与停止的长矩阵 | 36 pass/58 fail；24 pass/2 fail；另一个跨修订长矩阵由 Root 停止 | 预备依赖未就绪的失败保留；停止矩阵不计结果，不伪称 green |
| 协议守卫实现提交前差异检查 | `git diff --check` exit 0 | 历史检查，不是最终交付复核 |
| 073 切换前最后 14P 批次 | local seed 503 约 67.45ms；整批约 68.0ms | 未执行的后续阶段不算通过 |
| 073 `cold-1` batch | schema 1，7 事件/0 丢弃；HTTP 409 observed 828.897375ms；映射失败 830.326125ms；逻辑失败 831.233ms；整批失败 831.587291ms | 无后续阶段成功，不混作 811 新结果 |
| 073 `cold-1` content | observed 479 / suppressed 401 / truncated 0；9,366/2,200 为 projection、非 authoritative；普通 album 873.93ms 到 409 / 876.64ms failed publish | Scope 100 不等于 UI 必退 100；75,212 非 projection 完整终态未证；该次其他路径仍 503/busy |
| 073 `cold-1` restore | 52 events / 6 attempts / drop 0；4 getServer + refresh + capabilities 均 headers/decoded 200；持久化及 3 次身份比较成功 | 该历史闭集未见 401/403/身份拒绝，不扩大为 811 或完整验收 |

## 仍待完成

- 等待 Owner 确认切换，由 Root 再执行受控启动与实机复测；d19 build/目标集成/types/静态均通过，但 `--start` 未执行、无新实例或新 14P 结果，不等于部署或恢复。
- 811 已退出，退出原因、cold2/cold3 fast503 精确因果及此前 `SourceChanged` 仍未证；不套用 073 旧写链，也不推断 OOM/fatal。历史 503 分开保留，不重配对、清缓存或扩大重试；最终队列摘要、调试清理及完整目录/分页仍待核。
- 确认快速 503 的原始抛出/拒绝分支，区分取消、认证读取、Owner 及目录映射故障，继续核清 SQL reserve 的容量/closed 条件；不预设两项局部优化已解决它。
- 根据新实测与明确拒绝链决定是否仍需最小修复；保护测试和开发产物切换本身都不构成 503 因果结论。
- 完成真实目录详情、当前引用的封面及可播资格读取核验。
- 全曲目续页、最近播放引用和特定专辑的恢复尚未验收。
- 实际发声需遵守 Owner 的音频授权边界；目前未进行。
- 本轮临时调试仅采集闭集布尔、计数、静态函数位置和枚举，不读取凭据、请求正文或异常正文；最终断点/异常暂停状态/loopback 检查器关闭须再次复核。
- 没有 main 合并、Mac 产品安装、发布或 Owner 接受；未恢复 Air 操作、未发声、未写音乐源文件或手工改 DB。本次切换未新增配对，也没有 TLS/身份校验绕过。

## 交付身份

- 实现提交与最终报告提交分开；当前仅为进行中记录，报告尚未提交。
- 报告提交身份待 Root 后续单独记录；查询方式为 `git log -1 -- reports/MOUSA_LOCAL_LIBRARY_RECOVERY_2026-11-15.md`，不能把该命令当作已产生的报告提交。
- 机器状态位于 [任务状态](../project/STATUS.json) 的 `mousaLocalLibraryRecovery20261115`：d19 已提交/构建/定向集成通过；其他 worktree 占用导致启动前 preflight 阻止，未部署、未新测 14P，待 Owner 切换确认；用户全恢复 false，调查不结案。
- 下一独立任务基线尚未开放；普通分支推送及最终远端 HEAD 复核需单独记录，不能推定已完成。
