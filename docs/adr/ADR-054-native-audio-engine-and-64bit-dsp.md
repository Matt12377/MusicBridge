# ADR-054：Mousa 独立原生发烧音频引擎、64-bit DSP 调音台与 UPnP 网播输出

日期：2026-12-08  
状态：已批准并实施（Route 1 全阶段）

## 背景与目标

Mousa 此前桌面端常规本地曲库与网易云播放完全依赖 Roon Audio Input（`ADR-MBRS-003`、`ADR-MOUSA41-ROON-LAN-MEDIA`）。为了让发烧音频用户在不淘汰既有 Roon 终身授权、Aurender N200 转盘与 RME ADI-2/4 Pro SE / UCX II / Apogee Symphony Desktop 硬件的前提下，获得**独立高保真播放能力、64-bit 浮点可视化调音（PEQ / Loudness / REW 房间卷积）以及 EBU R128 统一响度**，引入独立原生音频引擎与多输出后端架构。

## 关键架构决策

1. **隔离的原生 C++20 音频引擎（`native/audio-engine/`）**
   - 保持现有磁带录音 Gate B 认证模块（`native/output-device/`、`native/output-helper/`）100% 零改动，不破坏既有 `sourceSha256` pin 与 Gate B 证据。
   - 新增独立 `native/audio-engine/`（仅链接 Apple 系统框架 `CoreAudio`、`AudioToolbox`、`CoreFoundation`、`Accelerate`，零第三方运行库依赖），由 `bridge-core` 托管子进程，彻底隔离 Electron Renderer / V8 GC。
   - 支持双输出模式：
     - **本机 CoreAudio HAL 直出**：`kAudioDevicePropertyHogMode` 独占、逐曲自动切换 `kAudioDevicePropertyNominalSampleRate`、物理整数格式协商（Integer Mode）、切采样率静音防爆音（Resync Delay）、原生 DSF/DFF 1-bit DSD 识别（Pure Direct 走 DoP，开启 DSP 时经 64-bit 多相 FIR 抽取转 PCM）以及无锁 SPSC 环形缓冲实时回调。
     - **内存实时 24-bit LPCM/WAV 流输出**：供 UPnP 网播（如 Aurender N200）经受控 LAN 媒体通道拉取，实现与本机直出一致的 64-bit DSP 能力；开启 Pure Direct 时本地无损源文件可直接透传给网播。

2. **64-bit 双精度浮点 DSP 管线**
   - 顺序：`EBU R128 统一响度增益` → `自动/手动 Headroom 余量衰减` → `10 段 Transposed Direct Form II Biquad PEQ` → `Accelerate vDSP 64-bit 分段 FFT Overlap-Add 房间卷积（REW .wav IR）` → `Fletcher-Munson Loudness（支持专为前级旋钮设计的场景分档模式与软件音量动态联动模式）` → `软件音量（前级控音默认 0 dB 满幅）` → `TPDF / RPDF 高精度抖动量化至 24/32-bit 整数 PCM`。
   - 所有实时参数更新使用原子切换与 20 ms 逐采样平滑过渡，杜绝拉动曲线时的爆音与拉链噪声；开启 `Pure Direct` 时 100% 旁路全部浮点运算。

3. **统一多后端路由（`CompositeOutputPort`）**
   - 在 `bridge-core` 层实现 `CompositeOutputPort` 兼容既有 `RoonPort` 契约，将三类区域统一纳入 Mousa 队列、播放状态、歌词同步、手机端控制与播放器区域选择器：
     - 既有 Roon Zone（保持原行为不变）
     - `mousa-dac:<uid>`（本机 CoreAudio HAL 硬件设备）
     - `mousa-upnp:<udn>`（局域网 UPnP / DLNA Media Renderer，如 Aurender N200，支持 SSDP 自动发现与手动 IP 绑定）

4. **EBU R128 统一响度与只读源文件不变量**
   - 原生引擎提供 `--analyze-loudness` 只读分析模式（ITU-R BS.1770-4 K-加权 + 400 ms 重叠窗口双门限 + 4 倍过采样 True Peak）。
   - 分析结果仅存储在 Mousa 私有 SQLite 响度缓存表，严格不写回用户音频源文件；后台扫描严格低优先级并让位于前台播放与主库扫描。

5. **安全与合规边界**
   - 网易云音频流严格在易失内存中实时解码与处理，不下载、不落盘缓存、不保存转码文件。
   - UPnP 媒体监听仅绑定明确选定的局域网私有 IPv4 地址（绝不绑定 `0.0.0.0`），并强制对端 IP 白名单（仅放行已发现/已配对网播 IP）与单次随机令牌校验。
   - REW 卷积 `.wav` 脉冲响应文件仅允许通过 Electron Main 原生文件对话框导入至 Mousa 受控私有目录，Renderer 永不传递任意本地路径。
