#pragma once

#include "karaoke_dsp.hpp"

#include <CoreAudio/CoreAudio.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <cstdint>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

namespace mousa::karaoke {

struct AudioDeviceDescriptor {
  std::string uid;
  std::string name;
  std::string manufacturer;
  std::string transportType; // usb | builtin | thunderbolt | hdmi | virtual | bluetooth | other
  uint32_t activeSampleRateHz = 48000;
  std::vector<uint32_t> sampleRates;
  uint32_t inputChannels = 0;
  uint32_t outputChannels = 0;
  std::vector<std::string> inputChannelLabels;
  bool isDefaultInput = false;
  bool isDefaultOutput = false;
  bool isDuplexCapable = false;
  bool isVirtualOrLoopback = false;
  double inputLatencyMs = 0.0;
  double outputLatencyMs = 0.0;
  double estimatedRoundTripLatencyMs = 0.0;
};

struct SessionConfig {
  std::string outputDeviceUid; // empty => system default output
  std::string inputDeviceUid;  // empty => same as output if duplex, else system default input
  uint32_t inputChannelIndex = 0;
  uint32_t requestedSampleRateHz = 48000;
  std::string backingWavPath;
  std::string guideWavPath;      // optional
  std::string vocalAuditionPath; // optional pre-rendered wet vocal WAV for NDH 30 mix audition
  double backingGain = 1.0;
  double guideGain = 0.0;
  double vocalGain = 1.0;
  bool softwareMonitorEnabled = false; // default OFF for Apogee hardware direct monitoring
  double softwareMonitorGain = 0.6;
};

enum class SessionState : int {
  Idle = 0,
  Playing = 1,
  Paused = 2,
  CountIn = 3,
  Recording = 4,
};

struct SessionTelemetry {
  std::string state = "idle";
  double positionMs = 0.0;
  double durationMs = 0.0;
  uint32_t sampleRateHz = 48000;
  double inputPeakDbfs = -120.0;
  double outputPeakDbfs = -120.0;
  uint64_t clippedSamples = 0;
  uint64_t overflowCount = 0;
  double autoLatencyOffsetMs = 0.0;
  int countInRemaining = 0;
  bool duplexSameClock = false;
  bool hasInputActive = false;
};

struct StopRecordResult {
  bool ok = false;
  std::string error;
  std::string outputWavPath;
  uint32_t sampleRateHz = 48000;
  size_t recordedFrames = 0;
  double durationMs = 0.0;
  double peakDbfs = -120.0;
  double autoLatencyOffsetMs = 0.0;
  uint64_t clippedSamples = 0;
  uint64_t overflowCount = 0;
};

// Enumerates all macOS CoreAudio devices (input, output, and full-duplex) with channel labels and latency.
std::vector<AudioDeviceDescriptor> enumerateCoreAudioDevices();

// 校验 AudioStreamBasicDescription 是否为本机小端 32-bit Float 线性 PCM 格式
bool isNativeFloat32StreamFormat(const AudioStreamBasicDescription& fmt) noexcept;

// 无锁单生产者单消费者（SPSC）软件监听环形缓冲（2 的幂容量，RT 安全）
class MonitorSpscRing {
 public:
  static constexpr size_t kCapacity = 8192; // 2^13（~170 ms @ 48 kHz）
  static constexpr size_t kMask = kCapacity - 1;

  void reset() noexcept {
    head_.store(0, std::memory_order_release);
    tail_.store(0, std::memory_order_release);
  }

  // 生产者单帧写入；满时安全丢弃新帧，保持严格单写者不变式且绝不阻塞 RT
  bool push(float sample) noexcept {
    const size_t t = tail_.load(std::memory_order_relaxed);
    const size_t h = head_.load(std::memory_order_acquire);
    if ((t - h) >= kCapacity) return false;
    buf_[t & kMask] = sample;
    tail_.store(t + 1, std::memory_order_release);
    return true;
  }

  // 生产者批量写入；返回实际写入帧数
  size_t pushBlock(const float* samples, size_t count, size_t stride = 1) noexcept {
    if (!samples || count == 0 || stride == 0) return 0;
    const size_t t = tail_.load(std::memory_order_relaxed);
    const size_t h = head_.load(std::memory_order_acquire);
    const size_t freeSpace = kCapacity - (t - h);
    const size_t toWrite = std::min(count, freeSpace);
    for (size_t i = 0; i < toWrite; ++i) {
      buf_[(t + i) & kMask] = samples[i * stride];
    }
    if (toWrite > 0) {
      tail_.store(t + toWrite, std::memory_order_release);
    }
    return toWrite;
  }

  // 消费者逐帧读取；欠载时返回 0.0f
  float popOrZero() noexcept {
    const size_t h = head_.load(std::memory_order_relaxed);
    const size_t t = tail_.load(std::memory_order_acquire);
    if (h == t) return 0.0f;
    const float v = buf_[h & kMask];
    head_.store(h + 1, std::memory_order_release);
    return v;
  }

  // 消费者端丢弃最旧的积压样本以控制监听延迟（仅消费者调用，保持严格 SPSC）
  size_t trimToMaxBuffered(size_t maxBuffered) noexcept {
    const size_t h = head_.load(std::memory_order_relaxed);
    const size_t t = tail_.load(std::memory_order_acquire);
    const size_t avail = t - h;
    if (avail <= maxBuffered) return 0;
    const size_t drop = avail - maxBuffered;
    head_.store(h + drop, std::memory_order_release);
    return drop;
  }

  size_t available() const noexcept {
    const size_t t = tail_.load(std::memory_order_acquire);
    const size_t h = head_.load(std::memory_order_acquire);
    return t - h;
  }

 private:
  std::array<float, kCapacity> buf_{};
  alignas(64) std::atomic<size_t> head_{0}; // 仅消费者（输出回调）修改
  alignas(64) std::atomic<size_t> tail_{0}; // 仅生产者（输入回调）修改
};

// Lock-free CoreAudio full-duplex karaoke playback & recording session.
// Supports same-device single-clock duplex (Apogee Symphony Desktop) as well as split input/output devices.
class KaraokeDuplexSession {
 public:
  KaraokeDuplexSession();
  ~KaraokeDuplexSession();
  KaraokeDuplexSession(const KaraokeDuplexSession&) = delete;
  KaraokeDuplexSession& operator=(const KaraokeDuplexSession&) = delete;

  bool load(const SessionConfig& cfg, std::string& error);
  bool reloadVocalAudition(const std::string& vocalWavPath, std::string& error);
  bool play(double startPositionMs, std::string& error);
  void pause();
  void resume();
  void seekMs(double positionMs);

  bool startRecord(double startPositionMs, int countInBeats, double bpm, std::string& error);
  StopRecordResult stopRecordAndSave(const std::string& saveRawWavPath);
  void stop();

  void setBackingGain(double linearGain) noexcept;
  void setGuideGain(double linearGain) noexcept;
  void setVocalGain(double linearGain) noexcept;
  void setSoftwareMonitor(bool enabled, double linearGain) noexcept;

  SessionTelemetry getTelemetry() const noexcept;

  // 单元测试辅助入口（不打开真实 CoreAudio 硬件，直接驱动同一条 RT 回调与 RCU 换槽路径）
  void loadBuffersForTest(PcmBuffer backingStereo, uint32_t sampleRateHz);
  void setStateForTest(SessionState state, uint64_t framePos = 0) noexcept;
  bool swapVocalAuditionForTest(PcmBuffer vocalStereo, std::string& error);
  void invokeInputCallbackForTest(const AudioBufferList* inInputData) noexcept;
  void invokeOutputCallbackForTest(AudioBufferList* outOutputData) noexcept;

 private:
  // 无锁双槽 RCU 试听人声槽位（配合单调代数与在途读者计数彻底消除 UAF）
  struct AuditionSlot {
    PcmBuffer buffer;
    std::atomic<const float*> dataPtr{nullptr};
    std::atomic<size_t> frameCount{0};
    std::atomic<uint32_t> inFlightReaders{0};
  };

  bool swapVocalAuditionBuffer(PcmBuffer&& nextBuffer, std::string& error);
  static bool waitSlotReadersDrain(AuditionSlot& slot, uint32_t timeoutMs) noexcept;
  static OSStatus duplexIoProc(AudioObjectID inDevice,
                               const AudioTimeStamp* inNow,
                               const AudioBufferList* inInputData,
                               const AudioTimeStamp* inInputTime,
                               AudioBufferList* outOutputData,
                               const AudioTimeStamp* inOutputTime,
                               void* inClientData);

  static OSStatus splitInputIoProc(AudioObjectID inDevice,
                                   const AudioTimeStamp* inNow,
                                   const AudioBufferList* inInputData,
                                   const AudioTimeStamp* inInputTime,
                                   AudioBufferList* outOutputData,
                                   const AudioTimeStamp* inOutputTime,
                                   void* inClientData);

  void processInputCallback(const AudioBufferList* inInputData) noexcept;
  void processOutputCallback(AudioBufferList* outOutputData) noexcept;
  bool ensureDevicesStarted(bool needInput, std::string& error);
  void stopDevices();
  void startDrainThread();
  void stopDrainThread();

  SessionConfig config_;
  PcmBuffer backing_;
  PcmBuffer guide_;
  // 双槽 RCU 人声试听缓冲：RT 回调无锁递增在途计数，写端仅在旧槽计数归零后才释放旧内存
  AuditionSlot auditionSlots_[2];
  std::atomic<uint64_t> activeAuditionGen_{0};
  std::mutex auditionWriteMutex_;

  AudioObjectID outputDeviceId_ = kAudioObjectUnknown;
  AudioObjectID inputDeviceId_ = kAudioObjectUnknown;
  AudioDeviceIOProcID outputProcId_ = nullptr;
  AudioDeviceIOProcID splitInputProcId_ = nullptr;
  bool sameClockDuplex_ = false;
  bool outputRunning_ = false;
  bool splitInputRunning_ = false;
  uint32_t sampleRateHz_ = 48000;
  uint32_t inputChannelIndex_ = 0;
  double estimatedLatencyMs_ = 0.0;

  // Lock-free playback & gain controls
  std::atomic<int> state_{static_cast<int>(SessionState::Idle)};
  std::atomic<uint64_t> playFramePos_{0};
  std::atomic<float> targetBackingGain_{1.0f};
  std::atomic<float> targetGuideGain_{0.0f};
  std::atomic<float> targetVocalGain_{1.0f};
  std::atomic<bool> softwareMonitorOn_{false};
  std::atomic<float> softwareMonitorGain_{0.6f};

  // Smooth gains (touched ONLY inside output IOProc)
  float smoothBackingGain_ = 1.0f;
  float smoothGuideGain_ = 0.0f;
  float smoothVocalGain_ = 1.0f;

  // Count-in click state (touched inside output IOProc)
  std::atomic<uint64_t> countInTotalFrames_{0};
  std::atomic<uint64_t> countInElapsedFrames_{0};
  std::atomic<uint64_t> countInBeatFrames_{24000};
  std::atomic<int> countInTotalBeats_{4};
  std::atomic<uint64_t> recStartBackingFrame_{0};

  // Lock-free SPSC recording ring buffer
  std::vector<float> recordRing_;
  size_t ringMask_ = 0;
  std::atomic<uint64_t> ringWritePos_{0};
  std::atomic<uint64_t> ringReadPos_{0};
  // 无锁 SPSC 软件监听环形缓冲（逐帧透传，替代单点 lastMonitorSample_）
  MonitorSpscRing monitorRing_;

  // Telemetry atomics
  std::atomic<float> inputPeakAbs_{0.0f};
  std::atomic<float> outputPeakAbs_{0.0f};
  std::atomic<uint64_t> clippedSamples_{0};
  std::atomic<uint64_t> overflowCount_{0};

  // Background ring drainer into recordedTake_
  std::atomic<bool> drainStop_{false};
  std::thread drainThread_;
  std::mutex takeMutex_;
  std::vector<float> recordedTake_;
  double recordedPeakAbs_ = 0.0;
};

} // namespace mousa::karaoke
