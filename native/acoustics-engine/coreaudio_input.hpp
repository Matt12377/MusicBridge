#pragma once

#include <CoreAudio/CoreAudio.h>
#include <atomic>
#include <cstdint>
#include <string>
#include <vector>

namespace mousa::acoustics {

struct InputStreamInfo {
  uint32_t streamIndex = 0;
  uint32_t startingChannel = 0;
  uint32_t channelCount = 0;
  bool isInterleaved = true;
  std::vector<std::string> channelLabels;
};

struct InputDeviceInfo {
  std::string uid;
  std::string name;
  std::string manufacturer;
  std::string transportType; // usb | builtin | thunderbolt | hdmi | virtual | bluetooth | other
  std::vector<uint32_t> sampleRates;
  uint32_t activeSampleRateHz = 0;
  uint32_t totalChannels = 0;
  std::vector<InputStreamInfo> streams;
  std::string mappingVersion;
  bool isLikelyLoopbackOrVirtual = false;
};

struct CaptureSessionStats {
  uint32_t sampleRateHz = 48000;
  uint64_t totalFramesCaptured = 0;
  uint64_t overflowCount = 0;
  uint64_t timestampGapCount = 0;
  uint64_t clippedSamples = 0;
  double inputPeakDbfs = -120.0;
};

// Enumerates all macOS CoreAudio input devices with exact physical stream & channel layout.
std::vector<InputDeviceInfo> enumerateCoreAudioInputDevices();

// 校验 AudioStreamBasicDescription 是否为本机小端 32-bit Float 线性 PCM 格式
bool isNativeFloat32StreamFormat(const AudioStreamBasicDescription& fmt) noexcept;

// Lock-free real-time CoreAudio input recorder (zero heap alloc / zero mutex / zero I/O inside IOProc!).
// Handles both Interleaved and Non-Interleaved AudioBufferList layouts (RME UCX II, Apogee Symphony Desktop, USB mics).
class CoreAudioInputCapture {
 public:
  CoreAudioInputCapture();
  ~CoreAudioInputCapture();
  CoreAudioInputCapture(const CoreAudioInputCapture&) = delete;
  CoreAudioInputCapture& operator=(const CoreAudioInputCapture&) = delete;

  bool openAndStart(const std::string& deviceUid,
                    uint32_t physicalChannelIndex,
                    int32_t optionalRefChannelIndex,
                    uint32_t requestedSampleRateHz,
                    size_t maxDurationSeconds,
                    std::string& error);
  void stop();
  bool isRunning() const noexcept { return running_.load(std::memory_order_acquire); }

  // Drains all captured samples safely on worker thread (never blocks IOProc).
  void drain(std::vector<double>& mainOut, std::vector<double>* refOut = nullptr);
  CaptureSessionStats getStats() const noexcept;

 private:
  static OSStatus ioProc(AudioObjectID inDevice,
                         const AudioTimeStamp* inNow,
                         const AudioBufferList* inInputData,
                         const AudioTimeStamp* inInputTime,
                         AudioBufferList* outOutputData,
                         const AudioTimeStamp* inOutputTime,
                         void* inClientData);

  void handleInputBuffers(const AudioBufferList* inInputData, const AudioTimeStamp* inInputTime) noexcept;

  AudioObjectID deviceId_ = kAudioObjectUnknown;
  AudioDeviceIOProcID procId_ = nullptr;
  uint32_t sampleRateHz_ = 48000;
  uint32_t targetChannel_ = 0;
  int32_t refChannel_ = -1;

  // Pre-allocated single-producer single-consumer lock-free ring buffers
  std::vector<float> mainRing_;
  std::vector<float> refRing_;
  size_t ringMask_ = 0;
  std::atomic<uint64_t> writePos_{0};
  std::atomic<uint64_t> readPos_{0};

  std::atomic<bool> running_{false};
  std::atomic<uint64_t> totalFrames_{0};
  std::atomic<uint64_t> overflowCount_{0};
  std::atomic<uint64_t> timestampGaps_{0};
  std::atomic<uint64_t> clippedSamples_{0};
  std::atomic<double> peakAbs_{0.0};
  double lastSampleTime_ = -1.0;
};

} // namespace mousa::acoustics
