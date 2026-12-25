#pragma once

#include <CoreAudio/AudioHardware.h>
#include <atomic>
#include <cstdint>
#include <string>
#include <vector>

namespace mousa::audio {

struct CoreAudioDeviceInfo {
  std::string uid;
  std::string name;
  std::string manufacturer;
  std::string transportType; // usb | builtin | thunderbolt | hdmi | virtual | bluetooth | other
  uint32_t channels = 2;
  std::vector<uint32_t> sampleRates;
  uint32_t activeSampleRate = 44100;
  bool supportsIntegerMode = false;
  bool supportsHogMode = false;
  bool isDefault = false;
};

std::vector<CoreAudioDeviceInfo> listCoreAudioOutputDevices();

enum class HalWireFormat {
  Float32,
  Int32,       // 32-bit signed integer OR 24-in-32 left-aligned (high-aligned)
  Int24In32Lo, // 24-in-32 low-aligned ([23:0])
  Int24Packed,
  Int16,
};

struct CoreAudioOpenRequest {
  std::string deviceUid;
  uint32_t targetSampleRateHz = 44100;
  bool exclusiveMode = true;
  bool integerMode = true;
  bool dopMode = false;
  uint32_t resyncDelayMs = 150;
};

struct CoreAudioOpenFacts {
  std::string deviceName;
  uint32_t actualSampleRateHz = 44100;
  uint32_t bitsPerChannel = 32;
  HalWireFormat wireFormat = HalWireFormat::Float32;
  bool exclusiveActive = false;
  bool integerModeActive = false;
  bool dopActive = false;
};

// Real-time lock-free CoreAudio HAL driver supporting:
// - Exclusive Hog Mode (kAudioDevicePropertyHogMode)
// - Automatic hardware sample-rate switching (kAudioDevicePropertyNominalSampleRate)
// - Physical Integer Mode negotiation (with strict alignment & endianness validation)
// - Both Interleaved AND Non-Interleaved multi-channel studio interfaces (RME UCX II / ADI-2/4 / Apogee)
// - Valid DoP 0x05/0xFA + 0x6969 idle/silence frames on resync/pause/underrun
// - Strictly single-writer lock-free SPSC ring buffer (consumer-driven atomic flush)
// - Hardware hot-unplug & external clock change monitoring
// - True Gapless stream reuse across matching format tracks
class CoreAudioOutput {
 public:
  CoreAudioOutput();
  ~CoreAudioOutput();
  CoreAudioOutput(const CoreAudioOutput&) = delete;
  CoreAudioOutput& operator=(const CoreAudioOutput&) = delete;

  bool open(const CoreAudioOpenRequest& req, CoreAudioOpenFacts& facts, std::string& error);
  bool matchesOpenFormat(const CoreAudioOpenRequest& req) const;
  void close();

  bool start();
  void setPaused(bool paused) noexcept;
  // Strictly lock-free SPSC-safe flush (consumer executes readPos_ update on next IOProc or immediately if stopped).
  void flushRing() noexcept;

  // Write interleaved stereo bytes matching facts.wireFormat. Returns frames written.
  size_t writeInterleavedBytes(const uint8_t* bytes, size_t frames) noexcept;
  size_t writableFrames() const noexcept;
  size_t bufferedFrames() const noexcept;
  size_t targetPrefillFrames() const noexcept;
  // 按时长计算的起播预填充帧数（覆盖 44.1 kHz ~ 768 kHz 与 DoP，避免高采样率起播欠载）
  size_t startupPrefillFrames() const noexcept;
  uint64_t framesPlayed() const noexcept { return playedFrames_.load(std::memory_order_acquire); }
  bool isOpen() const noexcept { return ioProcId_ != nullptr; }
  bool hasHardwareError() const noexcept { return hardwareFault_.load(std::memory_order_acquire); }

  const CoreAudioOpenFacts& facts() const noexcept { return facts_; }

 private:
  static OSStatus ioProcCallback(AudioObjectID inDevice, const AudioTimeStamp* inNow,
                                 const AudioBufferList* inInputData, const AudioTimeStamp* inInputTime,
                                 AudioBufferList* outOutputData, const AudioTimeStamp* inOutputTime,
                                 void* inClientData) noexcept;
  static OSStatus devicePropertyListener(AudioObjectID inObjectID, UInt32 inNumberAddresses,
                                         const AudioObjectPropertyAddress* inAddresses,
                                         void* inClientData) noexcept;

  void writeSilenceToOutput(AudioBufferList* outOutputData, size_t startFrame, size_t frameCount,
                            uint32_t sampleBytes, bool nonInterleaved, uint32_t outCh) noexcept;
  bool acquireHogMode(AudioObjectID device);
  void releaseHogMode();
  bool switchSampleRate(AudioObjectID device, uint32_t desiredRate, uint32_t& actualRate);
  bool negotiateIntegerFormat(AudioStreamID stream, uint32_t sampleRate, bool exclusiveMode, bool preferInteger,
                              bool requireIntegerForDop, HalWireFormat& wireFormat, uint32_t& bits);

  static constexpr size_t kRingCapacityFrames = 131072; // 2^17（768 kHz 下提供 ~170 ms 环形缓冲）
  static constexpr size_t kRingMask = kRingCapacityFrames - 1;

  AudioObjectID deviceId_ = kAudioObjectUnknown;
  AudioStreamID streamId_ = kAudioObjectUnknown;
  AudioDeviceIOProcID ioProcId_ = nullptr;
  bool started_ = false;
  bool hogOwned_ = false;
  bool listenersInstalled_ = false;
  bool hasSavedPhysicalFormat_ = false;
  AudioStreamBasicDescription savedPhysicalFormat_{};
  std::string openedDeviceUid_;
  std::string resolvedDeviceUid_; // 实际打开设备的物理 UID（确保 "default" 跟随系统默认设备切换）
  CoreAudioOpenRequest openedReq_{};
  CoreAudioOpenFacts facts_;
  uint32_t frameBytes_ = 8;

  std::vector<uint8_t> ring_;
  // SPSC invariants: readPos_ ONLY written by IOProc (or when stopped); writePos_ ONLY written by producer.
  std::atomic<uint64_t> readPos_{0};
  std::atomic<uint64_t> writePos_{0};
  std::atomic<uint64_t> flushTargetPos_{0};
  std::atomic<uint32_t> flushReqGen_{0};
  std::atomic<uint32_t> flushAckGen_{0};
  std::atomic<uint64_t> playedFrames_{0};
  std::atomic<bool> paused_{false};
  std::atomic<bool> accepting_{false};
  std::atomic<bool> hardwareFault_{false};
  std::atomic<uint32_t> resyncSilenceRemaining_{0};
  uint8_t dopIdleToggle_ = 0; // only accessed on RT IOProc thread
};

} // namespace mousa::audio
