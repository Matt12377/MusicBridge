#include "coreaudio_duplex.hpp"

#include <CoreFoundation/CoreFoundation.h>

#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <cstring>
#include <set>

namespace mousa::karaoke {
namespace {

constexpr double kPi = 3.14159265358979323846;

std::string cfStringToStd(CFStringRef str) {
  if (!str) return {};
  const CFIndex len = CFStringGetLength(str);
  const CFIndex maxSize = CFStringGetMaximumSizeForEncoding(len, kCFStringEncodingUTF8) + 1;
  std::string out(static_cast<size_t>(maxSize), '\0');
  if (!CFStringGetCString(str, out.data(), maxSize, kCFStringEncodingUTF8)) return {};
  out.resize(std::strlen(out.c_str()));
  return out;
}

std::string getStringProp(AudioObjectID obj,
                          AudioObjectPropertySelector sel,
                          AudioObjectPropertyScope scope = kAudioObjectPropertyScopeGlobal,
                          AudioObjectPropertyElement elem = kAudioObjectPropertyElementMain) {
  AudioObjectPropertyAddress addr{sel, scope, elem};
  if (!AudioObjectHasProperty(obj, &addr)) return {};
  CFStringRef val = nullptr;
  UInt32 size = sizeof(val);
  if (AudioObjectGetPropertyData(obj, &addr, 0, nullptr, &size, &val) != noErr || !val) return {};
  std::string out = cfStringToStd(val);
  CFRelease(val);
  return out;
}

uint32_t getUint32Prop(AudioObjectID obj,
                       AudioObjectPropertySelector sel,
                       AudioObjectPropertyScope scope = kAudioObjectPropertyScopeGlobal,
                       AudioObjectPropertyElement elem = kAudioObjectPropertyElementMain,
                       uint32_t fallback = 0) {
  AudioObjectPropertyAddress addr{sel, scope, elem};
  if (!AudioObjectHasProperty(obj, &addr)) return fallback;
  UInt32 val = 0;
  UInt32 size = sizeof(val);
  if (AudioObjectGetPropertyData(obj, &addr, 0, nullptr, &size, &val) != noErr) return fallback;
  return val;
}

std::string transportTypeToString(uint32_t t) {
  switch (t) {
    case kAudioDeviceTransportTypeUSB: return "usb";
    case kAudioDeviceTransportTypeBuiltIn: return "builtin";
    case kAudioDeviceTransportTypeThunderbolt: return "thunderbolt";
    case kAudioDeviceTransportTypeHDMI:
    case kAudioDeviceTransportTypeDisplayPort: return "hdmi";
    case kAudioDeviceTransportTypeVirtual:
    case kAudioDeviceTransportTypeAggregate: return "virtual";
    case kAudioDeviceTransportTypeBluetooth:
    case kAudioDeviceTransportTypeBluetoothLE: return "bluetooth";
    default: return "other";
  }
}

bool containsCaseInsensitive(const std::string& hay, const std::string& needle) {
  auto low = [](unsigned char c) { return static_cast<char>(c >= 'A' && c <= 'Z' ? c - 'A' + 'a' : c); };
  std::string h(hay.size(), '\0'), n(needle.size(), '\0');
  std::transform(hay.begin(), hay.end(), h.begin(), low);
  std::transform(needle.begin(), needle.end(), n.begin(), low);
  return h.find(n) != std::string::npos;
}

uint32_t countScopeChannels(AudioObjectID devId, AudioObjectPropertyScope scope, std::vector<std::string>* labelsOut = nullptr) {
  AudioObjectPropertyAddress cfgAddr{
      kAudioDevicePropertyStreamConfiguration,
      scope,
      kAudioObjectPropertyElementMain,
  };
  UInt32 cfgSize = 0;
  if (AudioObjectGetPropertyDataSize(devId, &cfgAddr, 0, nullptr, &cfgSize) != noErr || cfgSize == 0) return 0;
  std::vector<uint8_t> raw(cfgSize);
  auto* abl = reinterpret_cast<AudioBufferList*>(raw.data());
  if (AudioObjectGetPropertyData(devId, &cfgAddr, 0, nullptr, &cfgSize, abl) != noErr) return 0;

  uint32_t total = 0;
  for (UInt32 b = 0; b < abl->mNumberBuffers; ++b) {
    for (UInt32 c = 0; c < abl->mBuffers[b].mNumberChannels; ++c) {
      ++total;
      if (labelsOut) {
        std::string lbl = getStringProp(devId, kAudioObjectPropertyElementName, scope, total);
        if (lbl.empty()) lbl = (scope == kAudioObjectPropertyScopeInput ? "Input " : "Output ") + std::to_string(total);
        labelsOut->push_back(std::move(lbl));
      }
    }
  }
  return total;
}

uint32_t queryScopeLatencyFrames(AudioObjectID devId, AudioObjectPropertyScope scope) {
  uint32_t total = 0;
  total += getUint32Prop(devId, kAudioDevicePropertyLatency, scope, kAudioObjectPropertyElementMain, 0);
  total += getUint32Prop(devId, kAudioDevicePropertySafetyOffset, scope, kAudioObjectPropertyElementMain, 0);
  total += getUint32Prop(devId, kAudioDevicePropertyBufferFrameSize, scope, kAudioObjectPropertyElementMain, 0);

  AudioObjectPropertyAddress streamsAddr{
      kAudioDevicePropertyStreams,
      scope,
      kAudioObjectPropertyElementMain,
  };
  UInt32 sz = 0;
  if (AudioObjectGetPropertyDataSize(devId, &streamsAddr, 0, nullptr, &sz) == noErr && sz >= sizeof(AudioStreamID)) {
    std::vector<AudioStreamID> streams(sz / sizeof(AudioStreamID));
    if (AudioObjectGetPropertyData(devId, &streamsAddr, 0, nullptr, &sz, streams.data()) == noErr && !streams.empty()) {
      total += getUint32Prop(streams[0], kAudioStreamPropertyLatency, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain, 0);
    }
  }
  return total;
}

AudioObjectID getDefaultDevice(bool isInput) {
  AudioObjectPropertyAddress addr{
      isInput ? kAudioHardwarePropertyDefaultInputDevice : kAudioHardwarePropertyDefaultOutputDevice,
      kAudioObjectPropertyScopeGlobal,
      kAudioObjectPropertyElementMain,
  };
  AudioObjectID id = kAudioObjectUnknown;
  UInt32 sz = sizeof(id);
  if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, 0, nullptr, &sz, &id) != noErr) {
    return kAudioObjectUnknown;
  }
  return id;
}

AudioObjectID findDeviceByUid(const std::string& uid) {
  if (uid.empty()) return kAudioObjectUnknown;
  AudioObjectPropertyAddress addr{
      kAudioHardwarePropertyDevices,
      kAudioObjectPropertyScopeGlobal,
      kAudioObjectPropertyElementMain,
  };
  UInt32 size = 0;
  if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &addr, 0, nullptr, &size) != noErr || size == 0) {
    return kAudioObjectUnknown;
  }
  std::vector<AudioObjectID> ids(size / sizeof(AudioObjectID));
  if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, 0, nullptr, &size, ids.data()) != noErr) {
    return kAudioObjectUnknown;
  }
  for (AudioObjectID id : ids) {
    if (getStringProp(id, kAudioDevicePropertyDeviceUID) == uid) return id;
  }
  return kAudioObjectUnknown;
}

uint32_t getNominalSampleRate(AudioObjectID devId) {
  Float64 sr = 0.0;
  UInt32 sz = sizeof(sr);
  AudioObjectPropertyAddress addr{
      kAudioDevicePropertyNominalSampleRate,
      kAudioObjectPropertyScopeGlobal,
      kAudioObjectPropertyElementMain,
  };
  if (AudioObjectGetPropertyData(devId, &addr, 0, nullptr, &sz, &sr) == noErr && sr > 0.0) {
    return static_cast<uint32_t>(std::llround(sr));
  }
  return 48000;
}

double linearToDbfs(double amp) noexcept {
  if (amp <= 1e-6) return -120.0;
  return 20.0 * std::log10(amp);
}

} // namespace

std::vector<AudioDeviceDescriptor> enumerateCoreAudioDevices() {
  std::vector<AudioDeviceDescriptor> out;
  AudioObjectPropertyAddress addr{
      kAudioHardwarePropertyDevices,
      kAudioObjectPropertyScopeGlobal,
      kAudioObjectPropertyElementMain,
  };
  UInt32 size = 0;
  if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &addr, 0, nullptr, &size) != noErr || size == 0) {
    return out;
  }
  std::vector<AudioObjectID> ids(size / sizeof(AudioObjectID));
  if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, 0, nullptr, &size, ids.data()) != noErr) {
    return out;
  }

  const AudioObjectID defIn = getDefaultDevice(true);
  const AudioObjectID defOut = getDefaultDevice(false);

  for (AudioObjectID devId : ids) {
    std::vector<std::string> inLabels;
    const uint32_t inCh = countScopeChannels(devId, kAudioObjectPropertyScopeInput, &inLabels);
    const uint32_t outCh = countScopeChannels(devId, kAudioObjectPropertyScopeOutput, nullptr);
    if (inCh == 0 && outCh == 0) continue;

    AudioDeviceDescriptor d;
    d.uid = getStringProp(devId, kAudioDevicePropertyDeviceUID);
    d.name = getStringProp(devId, kAudioObjectPropertyName);
    d.manufacturer = getStringProp(devId, kAudioObjectPropertyManufacturer);
    d.transportType = transportTypeToString(
        getUint32Prop(devId, kAudioDevicePropertyTransportType, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain, 0));
    d.activeSampleRateHz = getNominalSampleRate(devId);
    d.inputChannels = inCh;
    d.outputChannels = outCh;
    d.inputChannelLabels = std::move(inLabels);
    d.isDefaultInput = (devId == defIn);
    d.isDefaultOutput = (devId == defOut);
    d.isDuplexCapable = (inCh > 0 && outCh > 0);
    d.isVirtualOrLoopback =
        (d.transportType == "virtual") ||
        containsCaseInsensitive(d.name, "loopback") ||
        containsCaseInsensitive(d.name, "blackhole") ||
        containsCaseInsensitive(d.name, "soundflower") ||
        containsCaseInsensitive(d.name, "aggregate");

    AudioObjectPropertyAddress rangesAddr{
        kAudioDevicePropertyAvailableNominalSampleRates,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain,
    };
    UInt32 rSize = 0;
    if (AudioObjectGetPropertyDataSize(devId, &rangesAddr, 0, nullptr, &rSize) == noErr && rSize >= sizeof(AudioValueRange)) {
      std::vector<AudioValueRange> ranges(rSize / sizeof(AudioValueRange));
      if (AudioObjectGetPropertyData(devId, &rangesAddr, 0, nullptr, &rSize, ranges.data()) == noErr) {
        std::set<uint32_t> rates;
        const std::array<uint32_t, 6> stdRates = {44100, 48000, 88200, 96000, 176400, 192000};
        for (const auto& rg : ranges) {
          for (uint32_t c : stdRates) {
            if (c >= rg.mMinimum - 1.0 && c <= rg.mMaximum + 1.0) rates.insert(c);
          }
        }
        d.sampleRates.assign(rates.begin(), rates.end());
      }
    }

    const double sr = static_cast<double>(std::max<uint32_t>(d.activeSampleRateHz, 44100));
    if (inCh > 0) {
      d.inputLatencyMs = (static_cast<double>(queryScopeLatencyFrames(devId, kAudioObjectPropertyScopeInput)) * 1000.0) / sr;
    }
    if (outCh > 0) {
      d.outputLatencyMs = (static_cast<double>(queryScopeLatencyFrames(devId, kAudioObjectPropertyScopeOutput)) * 1000.0) / sr;
    }
    d.estimatedRoundTripLatencyMs = d.inputLatencyMs + d.outputLatencyMs;
    out.push_back(std::move(d));
  }
  return out;
}

KaraokeDuplexSession::KaraokeDuplexSession() {
  // 262144-sample lock-free SPSC ring (~5.46 seconds headroom at 48kHz)
  constexpr size_t kRingSize = 1u << 18;
  recordRing_.assign(kRingSize, 0.0f);
  ringMask_ = kRingSize - 1;
}

KaraokeDuplexSession::~KaraokeDuplexSession() {
  stop();
}

bool KaraokeDuplexSession::load(const SessionConfig& cfg, std::string& error) {
  stop();
  config_ = cfg;

  PcmBuffer rawBacking;
  if (!readWavFile(cfg.backingWavPath, rawBacking, error)) return false;

  // Resolve target devices (non-Hog shared mode so Apogee Control + hardware direct monitoring remain intact)
  outputDeviceId_ = cfg.outputDeviceUid.empty() ? getDefaultDevice(false) : findDeviceByUid(cfg.outputDeviceUid);
  if (outputDeviceId_ == kAudioObjectUnknown) outputDeviceId_ = getDefaultDevice(false);

  if (!cfg.inputDeviceUid.empty()) {
    inputDeviceId_ = findDeviceByUid(cfg.inputDeviceUid);
  } else if (outputDeviceId_ != kAudioObjectUnknown && countScopeChannels(outputDeviceId_, kAudioObjectPropertyScopeInput) > 0) {
    inputDeviceId_ = outputDeviceId_;
  } else {
    inputDeviceId_ = getDefaultDevice(true);
  }

  // Follow hardware active sample rate so we NEVER fight Apogee's master clock
  sampleRateHz_ = (outputDeviceId_ != kAudioObjectUnknown)
                      ? getNominalSampleRate(outputDeviceId_)
                      : (cfg.requestedSampleRateHz > 0 ? cfg.requestedSampleRateHz : 48000);
  if (sampleRateHz_ < 44100 || sampleRateHz_ > 192000) sampleRateHz_ = 48000;

  backing_ = resampleAndConvert(rawBacking, sampleRateHz_, 2);

  guide_ = PcmBuffer{};
  if (!cfg.guideWavPath.empty()) {
    PcmBuffer rawGuide;
    std::string guideErr;
    if (readWavFile(cfg.guideWavPath, rawGuide, guideErr)) {
      guide_ = resampleAndConvert(rawGuide, sampleRateHz_, 2);
    }
  }

  vocalAudition_ = PcmBuffer{};
  vocalAuditionPtr_.store(nullptr, std::memory_order_release);
  vocalAuditionFrames_.store(0, std::memory_order_release);
  if (!cfg.vocalAuditionPath.empty()) {
    std::string vocErr;
    (void)reloadVocalAudition(cfg.vocalAuditionPath, vocErr);
  }

  inputChannelIndex_ = cfg.inputChannelIndex;
  targetBackingGain_.store(static_cast<float>(std::clamp(cfg.backingGain, 0.0, 4.0)), std::memory_order_relaxed);
  targetGuideGain_.store(static_cast<float>(std::clamp(cfg.guideGain, 0.0, 4.0)), std::memory_order_relaxed);
  targetVocalGain_.store(static_cast<float>(std::clamp(cfg.vocalGain, 0.0, 4.0)), std::memory_order_relaxed);
  softwareMonitorOn_.store(cfg.softwareMonitorEnabled, std::memory_order_relaxed);
  softwareMonitorGain_.store(static_cast<float>(std::clamp(cfg.softwareMonitorGain, 0.0, 2.0)), std::memory_order_relaxed);
  smoothBackingGain_ = targetBackingGain_.load(std::memory_order_relaxed);
  smoothGuideGain_ = targetGuideGain_.load(std::memory_order_relaxed);
  smoothVocalGain_ = targetVocalGain_.load(std::memory_order_relaxed);

  sameClockDuplex_ = (outputDeviceId_ != kAudioObjectUnknown && outputDeviceId_ == inputDeviceId_);
  const uint32_t outLat = (outputDeviceId_ != kAudioObjectUnknown) ? queryScopeLatencyFrames(outputDeviceId_, kAudioObjectPropertyScopeOutput) : 0;
  const uint32_t inLat = (inputDeviceId_ != kAudioObjectUnknown) ? queryScopeLatencyFrames(inputDeviceId_, kAudioObjectPropertyScopeInput) : 0;
  estimatedLatencyMs_ = (static_cast<double>(outLat + inLat) * 1000.0) / static_cast<double>(sampleRateHz_);

  playFramePos_.store(0, std::memory_order_release);
  state_.store(static_cast<int>(SessionState::Idle), std::memory_order_release);
  return true;
}

bool KaraokeDuplexSession::reloadVocalAudition(const std::string& vocalWavPath, std::string& error) {
  const int prevState = state_.load(std::memory_order_acquire);
  if (prevState == static_cast<int>(SessionState::Recording) || prevState == static_cast<int>(SessionState::CountIn)) {
    error = "录音进行中无法切换试听人声轨";
    return false;
  }
  const bool wasPlaying = (prevState == static_cast<int>(SessionState::Playing));
  if (wasPlaying) state_.store(static_cast<int>(SessionState::Paused), std::memory_order_release);
  vocalAuditionPtr_.store(nullptr, std::memory_order_release);
  vocalAuditionFrames_.store(0, std::memory_order_release);
  // Brief yield so any in-flight IOProc finishes before vector reallocation
  std::this_thread::sleep_for(std::chrono::milliseconds(15));

  if (vocalWavPath.empty()) {
    vocalAudition_ = PcmBuffer{};
  } else {
    PcmBuffer raw;
    if (!readWavFile(vocalWavPath, raw, error)) {
      if (wasPlaying) state_.store(static_cast<int>(SessionState::Playing), std::memory_order_release);
      return false;
    }
    vocalAudition_ = resampleAndConvert(raw, sampleRateHz_, 2);
    vocalAuditionFrames_.store(vocalAudition_.frameCount(), std::memory_order_relaxed);
    vocalAuditionPtr_.store(vocalAudition_.samples.data(), std::memory_order_release);
  }
  if (wasPlaying) state_.store(static_cast<int>(SessionState::Playing), std::memory_order_release);
  return true;
}

bool KaraokeDuplexSession::ensureDevicesStarted(bool needInput, std::string& error) {
  if (outputDeviceId_ == kAudioObjectUnknown) {
    error = "未找到可用的 CoreAudio 输出设备";
    return false;
  }
  if (needInput && inputDeviceId_ == kAudioObjectUnknown) {
    error = "未找到可用的 CoreAudio 输入设备（请先连接 Apogee 或麦克风）";
    return false;
  }

  if (!outputRunning_) {
    OSStatus st = AudioDeviceCreateIOProcID(outputDeviceId_, duplexIoProc, this, &outputProcId_);
    if (st != noErr || !outputProcId_) {
      error = "注册 CoreAudio 输出回调失败 (OSStatus " + std::to_string(st) + ")";
      return false;
    }
    st = AudioDeviceStart(outputDeviceId_, outputProcId_);
    if (st != noErr) {
      AudioDeviceDestroyIOProcID(outputDeviceId_, outputProcId_);
      outputProcId_ = nullptr;
      error = "启动 CoreAudio 输出设备失败 (OSStatus " + std::to_string(st) + ")";
      return false;
    }
    outputRunning_ = true;
  }

  if (needInput && !sameClockDuplex_ && !splitInputRunning_) {
    OSStatus st = AudioDeviceCreateIOProcID(inputDeviceId_, splitInputIoProc, this, &splitInputProcId_);
    if (st != noErr || !splitInputProcId_) {
      error = "注册 CoreAudio 输入回调失败 (OSStatus " + std::to_string(st) + ")";
      return false;
    }
    st = AudioDeviceStart(inputDeviceId_, splitInputProcId_);
    if (st != noErr) {
      AudioDeviceDestroyIOProcID(inputDeviceId_, splitInputProcId_);
      splitInputProcId_ = nullptr;
      error = "启动 CoreAudio 输入设备失败 (OSStatus " + std::to_string(st) + ")";
      return false;
    }
    splitInputRunning_ = true;
  }
  return true;
}

void KaraokeDuplexSession::stopDevices() {
  if (splitInputRunning_ && inputDeviceId_ != kAudioObjectUnknown && splitInputProcId_) {
    AudioDeviceStop(inputDeviceId_, splitInputProcId_);
    AudioDeviceDestroyIOProcID(inputDeviceId_, splitInputProcId_);
    splitInputProcId_ = nullptr;
    splitInputRunning_ = false;
  }
  if (outputRunning_ && outputDeviceId_ != kAudioObjectUnknown && outputProcId_) {
    AudioDeviceStop(outputDeviceId_, outputProcId_);
    AudioDeviceDestroyIOProcID(outputDeviceId_, outputProcId_);
    outputProcId_ = nullptr;
    outputRunning_ = false;
  }
}

void KaraokeDuplexSession::startDrainThread() {
  stopDrainThread();
  drainStop_.store(false, std::memory_order_release);
  drainThread_ = std::thread([this]() {
    while (!drainStop_.load(std::memory_order_acquire)) {
      const uint64_t w = ringWritePos_.load(std::memory_order_acquire);
      uint64_t r = ringReadPos_.load(std::memory_order_relaxed);
      if (w > r) {
        const size_t avail = static_cast<size_t>(w - r);
        std::lock_guard<std::mutex> lk(takeMutex_);
        const size_t oldSz = recordedTake_.size();
        recordedTake_.resize(oldSz + avail);
        for (size_t i = 0; i < avail; ++i) {
          const float s = recordRing_[static_cast<size_t>((r + i) & ringMask_)];
          recordedTake_[oldSz + i] = s;
          recordedPeakAbs_ = std::max(recordedPeakAbs_, static_cast<double>(std::fabs(s)));
        }
        ringReadPos_.store(w, std::memory_order_release);
      } else {
        std::this_thread::sleep_for(std::chrono::milliseconds(8));
      }
    }
    // Final drain
    const uint64_t w = ringWritePos_.load(std::memory_order_acquire);
    uint64_t r = ringReadPos_.load(std::memory_order_relaxed);
    if (w > r) {
      const size_t avail = static_cast<size_t>(w - r);
      std::lock_guard<std::mutex> lk(takeMutex_);
      const size_t oldSz = recordedTake_.size();
      recordedTake_.resize(oldSz + avail);
      for (size_t i = 0; i < avail; ++i) {
        const float s = recordRing_[static_cast<size_t>((r + i) & ringMask_)];
        recordedTake_[oldSz + i] = s;
        recordedPeakAbs_ = std::max(recordedPeakAbs_, static_cast<double>(std::fabs(s)));
      }
      ringReadPos_.store(w, std::memory_order_release);
    }
  });
}

void KaraokeDuplexSession::stopDrainThread() {
  drainStop_.store(true, std::memory_order_release);
  if (drainThread_.joinable()) drainThread_.join();
}

bool KaraokeDuplexSession::play(double startPositionMs, std::string& error) {
  if (backing_.frameCount() == 0) {
    error = "尚未加载伴奏音轨";
    return false;
  }
  const uint64_t startFrame = static_cast<uint64_t>(
      std::clamp<int64_t>(static_cast<int64_t>(std::llround((startPositionMs / 1000.0) * sampleRateHz_)),
                          0, static_cast<int64_t>(backing_.frameCount())));
  playFramePos_.store(startFrame, std::memory_order_release);
  if (!ensureDevicesStarted(false, error)) return false;
  state_.store(static_cast<int>(SessionState::Playing), std::memory_order_release);
  return true;
}

void KaraokeDuplexSession::pause() {
  const int st = state_.load(std::memory_order_acquire);
  if (st == static_cast<int>(SessionState::Playing)) {
    state_.store(static_cast<int>(SessionState::Paused), std::memory_order_release);
  }
}

void KaraokeDuplexSession::resume() {
  const int st = state_.load(std::memory_order_acquire);
  if (st == static_cast<int>(SessionState::Paused)) {
    state_.store(static_cast<int>(SessionState::Playing), std::memory_order_release);
  }
}

void KaraokeDuplexSession::seekMs(double positionMs) {
  const uint64_t target = static_cast<uint64_t>(
      std::clamp<int64_t>(static_cast<int64_t>(std::llround((positionMs / 1000.0) * sampleRateHz_)),
                          0, static_cast<int64_t>(backing_.frameCount())));
  playFramePos_.store(target, std::memory_order_release);
}

bool KaraokeDuplexSession::startRecord(double startPositionMs, int countInBeats, double bpm, std::string& error) {
  if (backing_.frameCount() == 0) {
    error = "尚未加载伴奏音轨";
    return false;
  }
  state_.store(static_cast<int>(SessionState::Idle), std::memory_order_release);
  stopDrainThread();

  {
    std::lock_guard<std::mutex> lk(takeMutex_);
    recordedTake_.clear();
    recordedTake_.reserve(static_cast<size_t>(sampleRateHz_) * 300ULL);
    recordedPeakAbs_ = 0.0;
  }
  ringWritePos_.store(0, std::memory_order_release);
  ringReadPos_.store(0, std::memory_order_release);
  clippedSamples_.store(0, std::memory_order_relaxed);
  overflowCount_.store(0, std::memory_order_relaxed);

  const uint64_t startFrame = static_cast<uint64_t>(
      std::clamp<int64_t>(static_cast<int64_t>(std::llround((startPositionMs / 1000.0) * sampleRateHz_)),
                          0, static_cast<int64_t>(backing_.frameCount())));
  playFramePos_.store(startFrame, std::memory_order_release);
  recStartBackingFrame_.store(startFrame, std::memory_order_release);

  const double safeBpm = std::clamp(bpm > 30.0 ? bpm : 100.0, 50.0, 200.0);
  const int beats = std::clamp(countInBeats, 0, 8);
  const uint64_t beatFrames = static_cast<uint64_t>(std::llround((60.0 / safeBpm) * static_cast<double>(sampleRateHz_)));
  countInBeatFrames_.store(std::max<uint64_t>(4800, beatFrames), std::memory_order_relaxed);
  countInTotalBeats_.store(beats, std::memory_order_relaxed);
  countInTotalFrames_.store(static_cast<uint64_t>(beats) * beatFrames, std::memory_order_relaxed);
  countInElapsedFrames_.store(0, std::memory_order_release);

  if (!ensureDevicesStarted(true, error)) return false;
  startDrainThread();

  state_.store(beats > 0 ? static_cast<int>(SessionState::CountIn) : static_cast<int>(SessionState::Recording),
               std::memory_order_release);
  return true;
}

StopRecordResult KaraokeDuplexSession::stopRecordAndSave(const std::string& saveRawWavPath) {
  StopRecordResult res;
  res.sampleRateHz = sampleRateHz_;
  res.autoLatencyOffsetMs = estimatedLatencyMs_;

  state_.store(static_cast<int>(SessionState::Idle), std::memory_order_release);
  std::this_thread::sleep_for(std::chrono::milliseconds(20));
  stopDrainThread();

  std::vector<float> raw;
  {
    std::lock_guard<std::mutex> lk(takeMutex_);
    raw = std::move(recordedTake_);
    res.peakDbfs = linearToDbfs(recordedPeakAbs_);
  }

  res.clippedSamples = clippedSamples_.load(std::memory_order_relaxed);
  res.overflowCount = overflowCount_.load(std::memory_order_relaxed);

  // Align raw vocal directly to backing frame 0 using auto hardware round-trip latency compensation
  const uint64_t startFrame = recStartBackingFrame_.load(std::memory_order_acquire);
  const int64_t latencyFrames = static_cast<int64_t>(std::llround((estimatedLatencyMs_ / 1000.0) * static_cast<double>(sampleRateHz_)));
  const size_t trimLead = (latencyFrames > 0 && static_cast<size_t>(latencyFrames) < raw.size())
                              ? static_cast<size_t>(latencyFrames)
                              : 0;
  const size_t usableFrames = raw.size() > trimLead ? (raw.size() - trimLead) : 0;

  PcmBuffer alignedMono;
  alignedMono.sampleRateHz = sampleRateHz_;
  alignedMono.channels = 1;
  alignedMono.samples.assign(static_cast<size_t>(startFrame) + usableFrames, 0.0f);
  if (usableFrames > 0) {
    std::memcpy(alignedMono.samples.data() + startFrame, raw.data() + trimLead, usableFrames * sizeof(float));
  }

  std::string err;
  if (!writeWav24File(saveRawWavPath, alignedMono, err)) {
    res.error = err;
    return res;
  }

  res.ok = true;
  res.outputWavPath = saveRawWavPath;
  res.recordedFrames = alignedMono.frameCount();
  res.durationMs = alignedMono.durationMs();
  return res;
}

void KaraokeDuplexSession::stop() {
  state_.store(static_cast<int>(SessionState::Idle), std::memory_order_release);
  stopDrainThread();
  stopDevices();
  playFramePos_.store(0, std::memory_order_release);
  inputPeakAbs_.store(0.0f, std::memory_order_relaxed);
  outputPeakAbs_.store(0.0f, std::memory_order_relaxed);
}

void KaraokeDuplexSession::setBackingGain(double linearGain) noexcept {
  targetBackingGain_.store(static_cast<float>(std::clamp(linearGain, 0.0, 4.0)), std::memory_order_relaxed);
}

void KaraokeDuplexSession::setGuideGain(double linearGain) noexcept {
  targetGuideGain_.store(static_cast<float>(std::clamp(linearGain, 0.0, 4.0)), std::memory_order_relaxed);
}

void KaraokeDuplexSession::setVocalGain(double linearGain) noexcept {
  targetVocalGain_.store(static_cast<float>(std::clamp(linearGain, 0.0, 4.0)), std::memory_order_relaxed);
}

void KaraokeDuplexSession::setSoftwareMonitor(bool enabled, double linearGain) noexcept {
  softwareMonitorOn_.store(enabled, std::memory_order_relaxed);
  softwareMonitorGain_.store(static_cast<float>(std::clamp(linearGain, 0.0, 2.0)), std::memory_order_relaxed);
}

SessionTelemetry KaraokeDuplexSession::getTelemetry() const noexcept {
  SessionTelemetry t;
  const int st = state_.load(std::memory_order_acquire);
  switch (static_cast<SessionState>(st)) {
    case SessionState::Playing: t.state = "playing"; break;
    case SessionState::Paused: t.state = "paused"; break;
    case SessionState::CountIn: t.state = "count_in"; break;
    case SessionState::Recording: t.state = "recording"; break;
    default: t.state = "idle"; break;
  }
  t.sampleRateHz = sampleRateHz_;
  t.positionMs = (static_cast<double>(playFramePos_.load(std::memory_order_acquire)) * 1000.0) / static_cast<double>(sampleRateHz_);
  t.durationMs = backing_.durationMs();
  t.inputPeakDbfs = linearToDbfs(inputPeakAbs_.load(std::memory_order_relaxed));
  t.outputPeakDbfs = linearToDbfs(outputPeakAbs_.load(std::memory_order_relaxed));
  t.clippedSamples = clippedSamples_.load(std::memory_order_relaxed);
  t.overflowCount = overflowCount_.load(std::memory_order_relaxed);
  t.autoLatencyOffsetMs = estimatedLatencyMs_;
  t.duplexSameClock = sameClockDuplex_;
  t.hasInputActive = (inputDeviceId_ != kAudioObjectUnknown);
  if (st == static_cast<int>(SessionState::CountIn)) {
    const uint64_t beatF = std::max<uint64_t>(1, countInBeatFrames_.load(std::memory_order_relaxed));
    const uint64_t tot = countInTotalFrames_.load(std::memory_order_relaxed);
    const uint64_t el = countInElapsedFrames_.load(std::memory_order_relaxed);
    t.countInRemaining = (tot > el) ? static_cast<int>((tot - el + beatF - 1) / beatF) : 0;
  }
  return t;
}

OSStatus KaraokeDuplexSession::duplexIoProc(AudioObjectID,
                                            const AudioTimeStamp*,
                                            const AudioBufferList* inInputData,
                                            const AudioTimeStamp*,
                                            AudioBufferList* outOutputData,
                                            const AudioTimeStamp*,
                                            void* inClientData) {
  auto* self = static_cast<KaraokeDuplexSession*>(inClientData);
  if (self->sameClockDuplex_ && inInputData) {
    self->processInputCallback(inInputData);
  }
  if (outOutputData) {
    self->processOutputCallback(outOutputData);
  }
  return noErr;
}

OSStatus KaraokeDuplexSession::splitInputIoProc(AudioObjectID,
                                                const AudioTimeStamp*,
                                                const AudioBufferList* inInputData,
                                                const AudioTimeStamp*,
                                                AudioBufferList*,
                                                const AudioTimeStamp*,
                                                void* inClientData) {
  auto* self = static_cast<KaraokeDuplexSession*>(inClientData);
  if (inInputData) self->processInputCallback(inInputData);
  return noErr;
}

void KaraokeDuplexSession::processInputCallback(const AudioBufferList* inInputData) noexcept {
  // Strictly lock-free, zero-allocation real-time path
  uint32_t chOffset = 0;
  const float* srcPtr = nullptr;
  uint32_t stride = 1;
  size_t frames = 0;

  for (UInt32 b = 0; b < inInputData->mNumberBuffers; ++b) {
    const AudioBuffer& ab = inInputData->mBuffers[b];
    const uint32_t chCount = ab.mNumberChannels;
    if (chCount == 0 || !ab.mData) continue;
    if (inputChannelIndex_ >= chOffset && inputChannelIndex_ < chOffset + chCount) {
      const uint32_t localCh = inputChannelIndex_ - chOffset;
      srcPtr = static_cast<const float*>(ab.mData) + localCh;
      stride = chCount;
      frames = ab.mDataByteSize / (sizeof(float) * chCount);
      break;
    }
    chOffset += chCount;
  }

  // Fallback to channel 0 if requested channel index exceeds active stream count
  if (!srcPtr && inInputData->mNumberBuffers > 0 && inInputData->mBuffers[0].mData && inInputData->mBuffers[0].mNumberChannels > 0) {
    srcPtr = static_cast<const float*>(inInputData->mBuffers[0].mData);
    stride = inInputData->mBuffers[0].mNumberChannels;
    frames = inInputData->mBuffers[0].mDataByteSize / (sizeof(float) * stride);
  }
  if (!srcPtr || frames == 0) return;

  const bool rec = (state_.load(std::memory_order_acquire) == static_cast<int>(SessionState::Recording));
  uint64_t w = ringWritePos_.load(std::memory_order_relaxed);
  const uint64_t r = ringReadPos_.load(std::memory_order_acquire);
  const size_t ringCap = recordRing_.size();

  float blockPeak = 0.0f;
  uint64_t clips = 0;
  uint64_t overflows = 0;
  float lastMon = 0.0f;

  for (size_t i = 0; i < frames; ++i) {
    const float s = srcPtr[i * stride];
    const float a = std::fabs(s);
    if (a > blockPeak) blockPeak = a;
    if (a >= 0.999f) ++clips;
    lastMon = s;
    if (rec) {
      if ((w - r) < ringCap - 1) {
        recordRing_[static_cast<size_t>(w & ringMask_)] = s;
        ++w;
      } else {
        ++overflows;
      }
    }
  }

  if (rec) ringWritePos_.store(w, std::memory_order_release);
  lastMonitorSample_.store(lastMon, std::memory_order_relaxed);
  // Smooth decay for input peak meter
  const float prevPk = inputPeakAbs_.load(std::memory_order_relaxed);
  inputPeakAbs_.store(std::max(blockPeak, prevPk * 0.85f), std::memory_order_relaxed);
  if (clips > 0) clippedSamples_.fetch_add(clips, std::memory_order_relaxed);
  if (overflows > 0) overflowCount_.fetch_add(overflows, std::memory_order_relaxed);
}

void KaraokeDuplexSession::processOutputCallback(AudioBufferList* outOutputData) noexcept {
  // Determine frame count and zero all channels first (critical on multi-channel studio interfaces!)
  size_t frames = 0;
  for (UInt32 b = 0; b < outOutputData->mNumberBuffers; ++b) {
    AudioBuffer& ab = outOutputData->mBuffers[b];
    if (ab.mData && ab.mDataByteSize > 0) {
      std::memset(ab.mData, 0, ab.mDataByteSize);
      if (frames == 0 && ab.mNumberChannels > 0) {
        frames = ab.mDataByteSize / (sizeof(float) * ab.mNumberChannels);
      }
    }
  }
  if (frames == 0) return;

  const int st = state_.load(std::memory_order_acquire);
  if (st == static_cast<int>(SessionState::Idle) || st == static_cast<int>(SessionState::Paused)) {
    const float prevPk = outputPeakAbs_.load(std::memory_order_relaxed);
    outputPeakAbs_.store(prevPk * 0.7f, std::memory_order_relaxed);
    return;
  }

  // Locate output L/R pointers (supports both interleaved stereo/multi-ch and non-interleaved streams)
  float* outL = nullptr;
  float* outR = nullptr;
  uint32_t strideL = 1;
  uint32_t strideR = 1;
  if (outOutputData->mNumberBuffers >= 1 && outOutputData->mBuffers[0].mData) {
    if (outOutputData->mBuffers[0].mNumberChannels >= 2) {
      outL = static_cast<float*>(outOutputData->mBuffers[0].mData);
      outR = outL + 1;
      strideL = outOutputData->mBuffers[0].mNumberChannels;
      strideR = strideL;
    } else {
      outL = static_cast<float*>(outOutputData->mBuffers[0].mData);
      strideL = 1;
      if (outOutputData->mNumberBuffers >= 2 && outOutputData->mBuffers[1].mData) {
        outR = static_cast<float*>(outOutputData->mBuffers[1].mData);
        strideR = 1;
      } else {
        outR = outL;
        strideR = 1;
      }
    }
  }
  if (!outL) return;

  float blockPeak = 0.0f;

  // Handle Count-In Metronome Beats before entering Recording
  if (st == static_cast<int>(SessionState::CountIn)) {
    uint64_t el = countInElapsedFrames_.load(std::memory_order_relaxed);
    const uint64_t tot = countInTotalFrames_.load(std::memory_order_relaxed);
    const uint64_t beatF = std::max<uint64_t>(1, countInBeatFrames_.load(std::memory_order_relaxed));
    const double sr = static_cast<double>(sampleRateHz_);

    for (size_t i = 0; i < frames; ++i) {
      if (el >= tot) {
        state_.store(static_cast<int>(SessionState::Recording), std::memory_order_release);
        break;
      }
      const uint64_t posInBeat = el % beatF;
      const uint64_t beatIdx = el / beatF;
      float click = 0.0f;
      const uint64_t clickLen = static_cast<uint64_t>(0.022 * sr);
      if (posInBeat < clickLen) {
        const double freq = (beatIdx == 0) ? 1320.0 : 880.0;
        const double env = 1.0 - (static_cast<double>(posInBeat) / static_cast<double>(clickLen));
        click = static_cast<float>(std::sin(2.0 * kPi * freq * (static_cast<double>(posInBeat) / sr)) * env * 0.25);
      }
      outL[i * strideL] = click;
      if (outR != outL) outR[i * strideR] = click;
      blockPeak = std::max(blockPeak, std::fabs(click));
      ++el;
    }
    countInElapsedFrames_.store(el, std::memory_order_release);
    outputPeakAbs_.store(std::max(blockPeak, outputPeakAbs_.load(std::memory_order_relaxed) * 0.85f), std::memory_order_relaxed);
    return;
  }

  // Playing or Recording: stream backing + smooth guide + optional audition vocal
  const size_t totalFrames = backing_.frameCount();
  const size_t guideFrames = guide_.frameCount();
  const float* audPtr = (st == static_cast<int>(SessionState::Playing))
                            ? vocalAuditionPtr_.load(std::memory_order_acquire)
                            : nullptr;
  const size_t audFrames = audPtr ? vocalAuditionFrames_.load(std::memory_order_relaxed) : 0;

  const float tgtB = targetBackingGain_.load(std::memory_order_relaxed);
  const float tgtG = targetGuideGain_.load(std::memory_order_relaxed);
  const float tgtV = targetVocalGain_.load(std::memory_order_relaxed);
  const bool swMon = (st == static_cast<int>(SessionState::Recording)) && softwareMonitorOn_.load(std::memory_order_relaxed);
  const float swMonGain = softwareMonitorGain_.load(std::memory_order_relaxed);
  const float monSample = swMon ? lastMonitorSample_.load(std::memory_order_relaxed) * swMonGain : 0.0f;

  uint64_t pos = playFramePos_.load(std::memory_order_acquire);
  for (size_t i = 0; i < frames; ++i) {
    smoothBackingGain_ += (tgtB - smoothBackingGain_) * 0.005f;
    smoothGuideGain_ += (tgtG - smoothGuideGain_) * 0.005f;
    smoothVocalGain_ += (tgtV - smoothVocalGain_) * 0.005f;

    if (pos >= totalFrames) {
      if (st == static_cast<int>(SessionState::Playing)) {
        state_.store(static_cast<int>(SessionState::Idle), std::memory_order_release);
      }
      break;
    }

    float l = backing_.samples[pos * 2] * smoothBackingGain_;
    float r = backing_.samples[pos * 2 + 1] * smoothBackingGain_;
    if (guideFrames > 0 && pos < guideFrames && smoothGuideGain_ > 1e-4f) {
      l += guide_.samples[pos * 2] * smoothGuideGain_;
      r += guide_.samples[pos * 2 + 1] * smoothGuideGain_;
    }
    if (audPtr && pos < audFrames && smoothVocalGain_ > 1e-4f) {
      l += audPtr[pos * 2] * smoothVocalGain_;
      r += audPtr[pos * 2 + 1] * smoothVocalGain_;
    }
    if (swMon) {
      l += monSample;
      r += monSample;
    }
    l = std::clamp(l, -0.999f, 0.999f);
    r = std::clamp(r, -0.999f, 0.999f);
    outL[i * strideL] = l;
    if (outR != outL) outR[i * strideR] = r;
    blockPeak = std::max(blockPeak, std::max(std::fabs(l), std::fabs(r)));
    ++pos;
  }
  playFramePos_.store(pos, std::memory_order_release);
  outputPeakAbs_.store(std::max(blockPeak, outputPeakAbs_.load(std::memory_order_relaxed) * 0.85f), std::memory_order_relaxed);
}

} // namespace mousa::karaoke
