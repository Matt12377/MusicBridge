#include "coreaudio_input.hpp"
#include "acoustics_dsp.hpp"

#include <CoreFoundation/CoreFoundation.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <set>
#include <sstream>
#include <thread>

namespace mousa::acoustics {
namespace {

std::string cfStringToStd(CFStringRef str) {
  if (!str) return {};
  const CFIndex len = CFStringGetLength(str);
  const CFIndex maxSize = CFStringGetMaximumSizeForEncoding(len, kCFStringEncodingUTF8) + 1;
  std::string out(static_cast<size_t>(maxSize), '\0');
  if (!CFStringGetCString(str, out.data(), maxSize, kCFStringEncodingUTF8)) {
    return {};
  }
  out.resize(std::strlen(out.c_str()));
  return out;
}

std::string getStringProp(AudioObjectID obj, AudioObjectPropertySelector sel,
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

size_t nextPow2Ring(size_t n) noexcept {
  size_t p = 1024;
  while (p < n) p <<= 1;
  return p;
}

AudioStreamBasicDescription makeFloat32VirtualFormat(const AudioStreamBasicDescription& base,
                                                     bool nonInterleaved) noexcept {
  AudioStreamBasicDescription f{};
  f.mSampleRate = base.mSampleRate;
  f.mFormatID = kAudioFormatLinearPCM;
  f.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked |
                   (nonInterleaved ? kAudioFormatFlagIsNonInterleaved : 0U);
  f.mBitsPerChannel = 32;
  f.mChannelsPerFrame = std::max<UInt32>(1U, base.mChannelsPerFrame);
  f.mFramesPerPacket = 1;
  f.mBytesPerFrame = nonInterleaved ? 4U : (4U * f.mChannelsPerFrame);
  f.mBytesPerPacket = f.mBytesPerFrame;
  return f;
}

// 启动 IOProc 前强制校验/切换目标输入流虚拟格式为 32-bit Float，防止整型 PCM 被按 float* 误读
bool ensureInputStreamsFloat32(AudioObjectID deviceId,
                               uint32_t targetChannel,
                               int32_t refChannel,
                               std::string& error) {
  AudioObjectPropertyAddress streamsAddr{
      kAudioDevicePropertyStreams,
      kAudioObjectPropertyScopeInput,
      kAudioObjectPropertyElementMain,
  };
  UInt32 sz = 0;
  if (AudioObjectGetPropertyDataSize(deviceId, &streamsAddr, 0, nullptr, &sz) != noErr ||
      sz < sizeof(AudioStreamID)) {
    error = "输入设备没有可用的 CoreAudio 输入流。";
    return false;
  }
  std::vector<AudioStreamID> streams(sz / sizeof(AudioStreamID));
  if (AudioObjectGetPropertyData(deviceId, &streamsAddr, 0, nullptr, &sz, streams.data()) != noErr ||
      streams.empty()) {
    error = "读取输入设备 CoreAudio 流列表失败。";
    return false;
  }

  auto validateOrSwitchStream = [&](AudioStreamID stream) -> bool {
    AudioObjectPropertyAddress virtAddr{
        kAudioStreamPropertyVirtualFormat,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain,
    };
    AudioStreamBasicDescription virt{};
    UInt32 vSize = sizeof(virt);
    if (AudioObjectGetPropertyData(stream, &virtAddr, 0, nullptr, &vSize, &virt) != noErr) {
      error = "无法读取输入音频流虚拟格式（VirtualFormat）。";
      return false;
    }
    if (isNativeFloat32StreamFormat(virt)) return true;

    // 优先保持原交错方式尝试切换为 32-bit Float，失败则尝试另一种布局
    const bool origNonInterleaved = (virt.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0;
    const std::array<bool, 2> layouts = {origNonInterleaved, !origNonInterleaved};
    for (bool nonInterleaved : layouts) {
      AudioStreamBasicDescription desired = makeFloat32VirtualFormat(virt, nonInterleaved);
      if (AudioObjectSetPropertyData(stream, &virtAddr, 0, nullptr, sizeof(desired), &desired) == noErr) {
        for (int attempt = 0; attempt < 8; ++attempt) {
          AudioStreamBasicDescription check{};
          UInt32 cSize = sizeof(check);
          if (AudioObjectGetPropertyData(stream, &virtAddr, 0, nullptr, &cSize, &check) == noErr &&
              isNativeFloat32StreamFormat(check)) {
            return true;
          }
          std::this_thread::sleep_for(std::chrono::milliseconds(5));
        }
      }
    }
    error = "输入音频流虚拟格式不是 32-bit Float 且无法切换，已拒绝启动以避免 PCM 误解析。";
    return false;
  };

  size_t validatedCount = 0;
  for (AudioStreamID stream : streams) {
    AudioObjectPropertyAddress startChAddr{
        kAudioStreamPropertyStartingChannel,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain,
    };
    AudioObjectPropertyAddress virtAddr{
        kAudioStreamPropertyVirtualFormat,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain,
    };
    UInt32 startCh1Based = 0;
    UInt32 scSize = sizeof(startCh1Based);
    AudioStreamBasicDescription virt{};
    UInt32 vSize = sizeof(virt);
    bool needed = true;
    if (AudioObjectGetPropertyData(stream, &startChAddr, 0, nullptr, &scSize, &startCh1Based) == noErr &&
        startCh1Based >= 1 &&
        AudioObjectGetPropertyData(stream, &virtAddr, 0, nullptr, &vSize, &virt) == noErr &&
        virt.mChannelsPerFrame > 0) {
      const uint32_t beginCh = startCh1Based - 1;
      const uint32_t endCh = beginCh + virt.mChannelsPerFrame;
      const bool coversMain = (targetChannel >= beginCh && targetChannel < endCh);
      const bool coversRef = (refChannel >= 0 && static_cast<uint32_t>(refChannel) >= beginCh &&
                              static_cast<uint32_t>(refChannel) < endCh);
      needed = coversMain || coversRef;
    }
    if (!needed) continue;
    if (!validateOrSwitchStream(stream)) return false;
    ++validatedCount;
  }

  // 若未能按通道范围匹配到流，兜底校验全部输入流
  if (validatedCount == 0) {
    for (AudioStreamID stream : streams) {
      if (!validateOrSwitchStream(stream)) return false;
    }
  }
  return true;
}

} // namespace

bool isNativeFloat32StreamFormat(const AudioStreamBasicDescription& fmt) noexcept {
  if (fmt.mFormatID != kAudioFormatLinearPCM) return false;
  if ((fmt.mFormatFlags & kAudioFormatFlagIsFloat) == 0) return false;
  if ((fmt.mFormatFlags & kAudioFormatFlagIsBigEndian) != 0) return false;
  if (fmt.mBitsPerChannel != 32 || fmt.mChannelsPerFrame == 0) return false;
  const bool nonInterleaved = (fmt.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0;
  const uint32_t expectedBytesPerFrame = nonInterleaved ? 4U : (4U * fmt.mChannelsPerFrame);
  return fmt.mBytesPerFrame == expectedBytesPerFrame;
}

std::vector<InputDeviceInfo> enumerateCoreAudioInputDevices() {
  std::vector<InputDeviceInfo> out;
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

  for (AudioObjectID devId : ids) {
    AudioObjectPropertyAddress cfgAddr{
        kAudioDevicePropertyStreamConfiguration,
        kAudioObjectPropertyScopeInput,
        kAudioObjectPropertyElementMain,
    };
    UInt32 cfgSize = 0;
    if (AudioObjectGetPropertyDataSize(devId, &cfgAddr, 0, nullptr, &cfgSize) != noErr || cfgSize == 0) continue;
    std::vector<uint8_t> cfgRaw(cfgSize);
    auto* abl = reinterpret_cast<AudioBufferList*>(cfgRaw.data());
    if (AudioObjectGetPropertyData(devId, &cfgAddr, 0, nullptr, &cfgSize, abl) != noErr) continue;

    uint32_t totalCh = 0;
    for (UInt32 b = 0; b < abl->mNumberBuffers; ++b) {
      totalCh += abl->mBuffers[b].mNumberChannels;
    }
    if (totalCh == 0) continue;

    InputDeviceInfo info;
    info.uid = getStringProp(devId, kAudioDevicePropertyDeviceUID);
    info.name = getStringProp(devId, kAudioObjectPropertyName);
    info.manufacturer = getStringProp(devId, kAudioObjectPropertyManufacturer);
    info.totalChannels = totalCh;

    UInt32 transport = 0;
    UInt32 tSize = sizeof(transport);
    AudioObjectPropertyAddress tAddr{
        kAudioDevicePropertyTransportType,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain,
    };
    if (AudioObjectGetPropertyData(devId, &tAddr, 0, nullptr, &tSize, &transport) == noErr) {
      info.transportType = transportTypeToString(transport);
    } else {
      info.transportType = "other";
    }

    Float64 activeSr = 0.0;
    UInt32 srSize = sizeof(activeSr);
    AudioObjectPropertyAddress srAddr{
        kAudioDevicePropertyNominalSampleRate,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain,
    };
    if (AudioObjectGetPropertyData(devId, &srAddr, 0, nullptr, &srSize, &activeSr) == noErr && activeSr > 0.0) {
      info.activeSampleRateHz = static_cast<uint32_t>(std::llround(activeSr));
    }

    AudioObjectPropertyAddress rangesAddr{
        kAudioDevicePropertyAvailableNominalSampleRates,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain,
    };
    UInt32 rSize = 0;
    if (AudioObjectGetPropertyDataSize(devId, &rangesAddr, 0, nullptr, &rSize) == noErr && rSize >= sizeof(AudioValueRange)) {
      std::vector<AudioValueRange> ranges(rSize / sizeof(AudioValueRange));
      if (AudioObjectGetPropertyData(devId, &rangesAddr, 0, nullptr, &rSize, ranges.data()) == noErr) {
        std::set<uint32_t> rateSet;
        const std::array<uint32_t, 6> stdRates = {44100, 48000, 88200, 96000, 176400, 192000};
        for (const auto& rg : ranges) {
          for (uint32_t cand : stdRates) {
            if (cand >= rg.mMinimum - 1.0 && cand <= rg.mMaximum + 1.0) rateSet.insert(cand);
          }
        }
        info.sampleRates.assign(rateSet.begin(), rateSet.end());
      }
    }

    // Enumerate exact input streams & channel labels (RME UCX II / Apogee Symphony Desktop multi-channel)
    uint32_t runningCh = 0;
    std::ostringstream mapSig;
    mapSig << info.uid << "|" << info.totalChannels;
    for (UInt32 b = 0; b < abl->mNumberBuffers; ++b) {
      InputStreamInfo st;
      st.streamIndex = b;
      st.startingChannel = runningCh;
      st.channelCount = abl->mBuffers[b].mNumberChannels;
      st.isInterleaved = (abl->mBuffers[b].mNumberChannels > 1);
      for (uint32_t c = 0; c < st.channelCount; ++c) {
        const uint32_t chNum1Based = runningCh + c + 1;
        std::string label = getStringProp(devId, kAudioObjectPropertyElementName, kAudioObjectPropertyScopeInput, chNum1Based);
        if (label.empty()) label = "Input " + std::to_string(chNum1Based);
        st.channelLabels.push_back(label);
        mapSig << "|" << b << ":" << (runningCh + c) << ":" << label;
      }
      runningCh += st.channelCount;
      info.streams.push_back(std::move(st));
    }

    const std::string sigStr = mapSig.str();
    info.mappingVersion = sha256Hex(reinterpret_cast<const uint8_t*>(sigStr.data()), sigStr.size()).substr(0, 12);
    info.isLikelyLoopbackOrVirtual =
        (info.transportType == "virtual") ||
        containsCaseInsensitive(info.name, "loopback") ||
        containsCaseInsensitive(info.name, "blackhole") ||
        containsCaseInsensitive(info.name, "soundflower") ||
        containsCaseInsensitive(info.name, "aggregate");
    out.push_back(std::move(info));
  }
  return out;
}

CoreAudioInputCapture::CoreAudioInputCapture() = default;
CoreAudioInputCapture::~CoreAudioInputCapture() { stop(); }

bool CoreAudioInputCapture::openAndStart(const std::string& deviceUid,
                                         uint32_t physicalChannelIndex,
                                         int32_t optionalRefChannelIndex,
                                         uint32_t requestedSampleRateHz,
                                         size_t maxDurationSeconds,
                                         std::string& error) {
  stop();
  deviceId_ = findDeviceByUid(deviceUid);
  if (deviceId_ == kAudioObjectUnknown) {
    error = "未找到指定的 CoreAudio 输入设备 UID：" + deviceUid;
    return false;
  }

  // Verify channel bounds against actual live input stream configuration
  AudioObjectPropertyAddress cfgAddr{
      kAudioDevicePropertyStreamConfiguration,
      kAudioObjectPropertyScopeInput,
      kAudioObjectPropertyElementMain,
  };
  UInt32 cfgSize = 0;
  if (AudioObjectGetPropertyDataSize(deviceId_, &cfgAddr, 0, nullptr, &cfgSize) != noErr || cfgSize == 0) {
    error = "无法读取输入设备通道配置。";
    return false;
  }
  std::vector<uint8_t> cfgRaw(cfgSize);
  auto* abl = reinterpret_cast<AudioBufferList*>(cfgRaw.data());
  if (AudioObjectGetPropertyData(deviceId_, &cfgAddr, 0, nullptr, &cfgSize, abl) != noErr) {
    error = "读取输入设备通道配置失败。";
    return false;
  }
  uint32_t totalCh = 0;
  for (UInt32 b = 0; b < abl->mNumberBuffers; ++b) totalCh += abl->mBuffers[b].mNumberChannels;
  if (physicalChannelIndex >= totalCh) {
    error = "所选物理输入通道超出设备当前通道总数。";
    return false;
  }
  if (optionalRefChannelIndex >= 0 &&
      (static_cast<uint32_t>(optionalRefChannelIndex) >= totalCh ||
       static_cast<uint32_t>(optionalRefChannelIndex) == physicalChannelIndex)) {
    error = "回环参考通道非法或与话筒通道冲突。";
    return false;
  }

  // Read/verify nominal sample rate (attempt gentle set if needed; verify actual)
  Float64 activeSr = 0.0;
  UInt32 srSize = sizeof(activeSr);
  AudioObjectPropertyAddress srAddr{
      kAudioDevicePropertyNominalSampleRate,
      kAudioObjectPropertyScopeGlobal,
      kAudioObjectPropertyElementMain,
  };
  if (AudioObjectGetPropertyData(deviceId_, &srAddr, 0, nullptr, &srSize, &activeSr) == noErr) {
    if (requestedSampleRateHz > 0 && std::abs(activeSr - static_cast<double>(requestedSampleRateHz)) > 1.0) {
      Float64 targetSr = static_cast<Float64>(requestedSampleRateHz);
      AudioObjectSetPropertyData(deviceId_, &srAddr, 0, nullptr, sizeof(targetSr), &targetSr);
      AudioObjectGetPropertyData(deviceId_, &srAddr, 0, nullptr, &srSize, &activeSr);
    }
  }
  if (activeSr < 8000.0) {
    error = "无法确认输入设备有效采样率。";
    return false;
  }
  sampleRateHz_ = static_cast<uint32_t>(std::llround(activeSr));
  targetChannel_ = physicalChannelIndex;
  refChannel_ = optionalRefChannelIndex;

  // Pre-allocate lock-free ring buffer completely OFF the audio thread
  const size_t capFrames = nextPow2Ring(static_cast<size_t>(sampleRateHz_) * std::max<size_t>(4, maxDurationSeconds));
  mainRing_.assign(capFrames, 0.0f);
  if (refChannel_ >= 0) refRing_.assign(capFrames, 0.0f);
  else refRing_.clear();
  ringMask_ = capFrames - 1;
  writePos_.store(0, std::memory_order_release);
  readPos_.store(0, std::memory_order_release);
  totalFrames_.store(0, std::memory_order_release);
  overflowCount_.store(0, std::memory_order_release);
  timestampGaps_.store(0, std::memory_order_release);
  clippedSamples_.store(0, std::memory_order_release);
  peakAbs_.store(0.0, std::memory_order_release);
  lastSampleTime_ = -1.0;

  // 启动 IOProc 前校验/切换输入流为 32-bit Float，禁止整型 PCM 按 float* 误解析
  if (!ensureInputStreamsFloat32(deviceId_, targetChannel_, refChannel_, error)) {
    deviceId_ = kAudioObjectUnknown;
    return false;
  }

  if (AudioDeviceCreateIOProcID(deviceId_, &CoreAudioInputCapture::ioProc, this, &procId_) != noErr || !procId_) {
    error = "创建 CoreAudio 输入 IOProc 失败（请检查 macOS 麦克风权限）。";
    deviceId_ = kAudioObjectUnknown;
    return false;
  }
  running_.store(true, std::memory_order_release);
  if (AudioDeviceStart(deviceId_, procId_) != noErr) {
    running_.store(false, std::memory_order_release);
    AudioDeviceDestroyIOProcID(deviceId_, procId_);
    procId_ = nullptr;
    deviceId_ = kAudioObjectUnknown;
    error = "启动 CoreAudio 输入设备采集失败。";
    return false;
  }
  return true;
}

void CoreAudioInputCapture::stop() {
  if (deviceId_ != kAudioObjectUnknown && procId_ != nullptr) {
    running_.store(false, std::memory_order_release);
    AudioDeviceStop(deviceId_, procId_);
    AudioDeviceDestroyIOProcID(deviceId_, procId_);
  }
  procId_ = nullptr;
  deviceId_ = kAudioObjectUnknown;
}

OSStatus CoreAudioInputCapture::ioProc(AudioObjectID,
                                       const AudioTimeStamp*,
                                       const AudioBufferList* inInputData,
                                       const AudioTimeStamp* inInputTime,
                                       AudioBufferList*,
                                       const AudioTimeStamp*,
                                       void* inClientData) {
  auto* self = static_cast<CoreAudioInputCapture*>(inClientData);
  if (self && self->running_.load(std::memory_order_acquire) && inInputData) {
    self->handleInputBuffers(inInputData, inInputTime);
  }
  return noErr;
}

void CoreAudioInputCapture::handleInputBuffers(const AudioBufferList* inInputData,
                                               const AudioTimeStamp* inInputTime) noexcept {
  // Locate the buffer & stride for targetChannel_ (and optional refChannel_) across Interleaved OR Non-Interleaved ABL!
  const float* mainPtr = nullptr;
  uint32_t mainStride = 1;
  uint32_t frames = 0;

  const float* refPtr = nullptr;
  uint32_t refStride = 1;

  uint32_t chOffset = 0;
  for (UInt32 b = 0; b < inInputData->mNumberBuffers; ++b) {
    const AudioBuffer& buf = inInputData->mBuffers[b];
    if (!buf.mData || buf.mNumberChannels == 0) continue;
    const uint32_t bufFrames = buf.mDataByteSize / (sizeof(float) * buf.mNumberChannels);
    if (targetChannel_ >= chOffset && targetChannel_ < chOffset + buf.mNumberChannels) {
      const uint32_t localCh = targetChannel_ - chOffset;
      mainPtr = static_cast<const float*>(buf.mData) + localCh;
      mainStride = buf.mNumberChannels;
      frames = bufFrames;
    }
    if (refChannel_ >= 0 && static_cast<uint32_t>(refChannel_) >= chOffset &&
        static_cast<uint32_t>(refChannel_) < chOffset + buf.mNumberChannels) {
      const uint32_t localCh = static_cast<uint32_t>(refChannel_) - chOffset;
      refPtr = static_cast<const float*>(buf.mData) + localCh;
      refStride = buf.mNumberChannels;
    }
    chOffset += buf.mNumberChannels;
  }
  if (!mainPtr || frames == 0) return;

  // Check sample-time continuity strictly inside callback (zero locking)
  if (inInputTime && (inInputTime->mFlags & kAudioTimeStampSampleTimeValid)) {
    const double curT = inInputTime->mSampleTime;
    if (lastSampleTime_ >= 0.0) {
      const double expectedDelta = static_cast<double>(frames);
      if (std::abs((curT - lastSampleTime_) - expectedDelta) > 1.5) {
        timestampGaps_.fetch_add(1, std::memory_order_relaxed);
      }
    }
    lastSampleTime_ = curT;
  }

  const uint64_t rPos = readPos_.load(std::memory_order_acquire);
  uint64_t wPos = writePos_.load(std::memory_order_relaxed);
  const uint64_t capacity = static_cast<uint64_t>(ringMask_ + 1);
  if ((wPos - rPos) + frames > capacity) {
    // Bounded ring overflow: record failure evidence instead of silently dropping old frames!
    overflowCount_.fetch_add(1, std::memory_order_relaxed);
    return;
  }

  double localPeak = peakAbs_.load(std::memory_order_relaxed);
  uint64_t clips = 0;
  for (uint32_t i = 0; i < frames; ++i) {
    const float s = mainPtr[i * mainStride];
    const size_t slot = static_cast<size_t>((wPos + i) & ringMask_);
    mainRing_[slot] = s;
    if (refPtr && !refRing_.empty()) {
      refRing_[slot] = refPtr[i * refStride];
    }
    const double a = std::abs(static_cast<double>(s));
    if (a > localPeak) localPeak = a;
    if (a >= 0.999) ++clips;
  }

  writePos_.store(wPos + frames, std::memory_order_release);
  totalFrames_.fetch_add(frames, std::memory_order_relaxed);
  peakAbs_.store(localPeak, std::memory_order_relaxed);
  if (clips > 0) clippedSamples_.fetch_add(clips, std::memory_order_relaxed);
}

void CoreAudioInputCapture::drain(std::vector<double>& mainOut, std::vector<double>* refOut) {
  const uint64_t wPos = writePos_.load(std::memory_order_acquire);
  uint64_t rPos = readPos_.load(std::memory_order_relaxed);
  if (wPos <= rPos) return;
  const uint64_t avail = wPos - rPos;
  const size_t oldSize = mainOut.size();
  mainOut.resize(oldSize + static_cast<size_t>(avail));
  if (refOut && !refRing_.empty()) refOut->resize(oldSize + static_cast<size_t>(avail));
  for (uint64_t i = 0; i < avail; ++i) {
    const size_t slot = static_cast<size_t>((rPos + i) & ringMask_);
    mainOut[oldSize + static_cast<size_t>(i)] = static_cast<double>(mainRing_[slot]);
    if (refOut && !refRing_.empty()) {
      (*refOut)[oldSize + static_cast<size_t>(i)] = static_cast<double>(refRing_[slot]);
    }
  }
  readPos_.store(wPos, std::memory_order_release);
}

CaptureSessionStats CoreAudioInputCapture::getStats() const noexcept {
  CaptureSessionStats s;
  s.sampleRateHz = sampleRateHz_;
  s.totalFramesCaptured = totalFrames_.load(std::memory_order_relaxed);
  s.overflowCount = overflowCount_.load(std::memory_order_relaxed);
  s.timestampGapCount = timestampGaps_.load(std::memory_order_relaxed);
  s.clippedSamples = clippedSamples_.load(std::memory_order_relaxed);
  const double p = peakAbs_.load(std::memory_order_relaxed);
  s.inputPeakDbfs = (p > 1e-12) ? (20.0 * std::log10(p)) : -120.0;
  return s;
}

} // namespace mousa::acoustics
