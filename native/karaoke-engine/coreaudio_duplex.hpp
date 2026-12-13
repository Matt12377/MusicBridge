#pragma once

#include "karaoke_dsp.hpp"

#include <CoreAudio/CoreAudio.h>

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

 private:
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
  PcmBuffer vocalAudition_;
  // Active audition swap is only performed while paused/stopped or via atomic pointer swap
  std::atomic<const float*> vocalAuditionPtr_{nullptr};
  std::atomic<size_t> vocalAuditionFrames_{0};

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
  std::atomic<float> lastMonitorSample_{0.0f};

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
