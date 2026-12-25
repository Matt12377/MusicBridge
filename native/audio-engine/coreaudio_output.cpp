#include "coreaudio_output.hpp"

#include <CoreFoundation/CoreFoundation.h>
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <set>
#include <thread>
#include <unistd.h>

namespace mousa::audio {
namespace {

AudioObjectPropertyAddress makeAddr(AudioObjectPropertySelector selector,
                                    AudioObjectPropertyScope scope = kAudioObjectPropertyScopeGlobal) noexcept {
  return {selector, scope, kAudioObjectPropertyElementMain};
}

template <typename T>
bool getProp(AudioObjectID obj, AudioObjectPropertySelector sel, AudioObjectPropertyScope scope, T& out) noexcept {
  const auto addr = makeAddr(sel, scope);
  UInt32 size = sizeof(T);
  return AudioObjectGetPropertyData(obj, &addr, 0, nullptr, &size, &out) == noErr && size == sizeof(T);
}

std::string cfToStdString(CFStringRef cf) {
  if (!cf) return {};
  const CFIndex len = CFStringGetLength(cf);
  if (len <= 0) return {};
  const CFIndex maxSize = CFStringGetMaximumSizeForEncoding(len, kCFStringEncodingUTF8) + 1;
  std::string out(static_cast<size_t>(maxSize), '\0');
  if (!CFStringGetCString(cf, out.data(), maxSize, kCFStringEncodingUTF8)) return {};
  out.resize(std::strlen(out.c_str()));
  return out;
}

std::string getStringProp(AudioObjectID obj, AudioObjectPropertySelector sel) {
  CFStringRef ref = nullptr;
  if (!getProp(obj, sel, kAudioObjectPropertyScopeGlobal, ref) || !ref) return {};
  std::string s = cfToStdString(ref);
  CFRelease(ref);
  return s;
}

std::string transportName(UInt32 transport) {
  switch (transport) {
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

uint32_t countOutputChannels(AudioObjectID device) {
  const auto addr = makeAddr(kAudioDevicePropertyStreamConfiguration, kAudioDevicePropertyScopeOutput);
  UInt32 size = 0;
  if (AudioObjectGetPropertyDataSize(device, &addr, 0, nullptr, &size) != noErr || size < sizeof(AudioBufferList)) {
    return 0;
  }
  std::vector<uint8_t> raw(size);
  if (AudioObjectGetPropertyData(device, &addr, 0, nullptr, &size, raw.data()) != noErr) return 0;
  const auto* list = reinterpret_cast<const AudioBufferList*>(raw.data());
  uint32_t total = 0;
  for (UInt32 i = 0; i < list->mNumberBuffers; ++i) {
    total += list->mBuffers[i].mNumberChannels;
  }
  return total;
}

std::vector<AudioStreamID> getOutputStreams(AudioObjectID device) {
  const auto addr = makeAddr(kAudioDevicePropertyStreams, kAudioDevicePropertyScopeOutput);
  UInt32 size = 0;
  if (AudioObjectGetPropertyDataSize(device, &addr, 0, nullptr, &size) != noErr || size < sizeof(AudioStreamID)) {
    return {};
  }
  std::vector<AudioStreamID> streams(size / sizeof(AudioStreamID));
  if (AudioObjectGetPropertyData(device, &addr, 0, nullptr, &size, streams.data()) != noErr) return {};
  return streams;
}

std::vector<uint32_t> getSupportedSampleRates(AudioObjectID device) {
  static constexpr uint32_t kStandardRates[] = {44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000, 705600, 768000};
  const auto addr = makeAddr(kAudioDevicePropertyAvailableNominalSampleRates, kAudioObjectPropertyScopeGlobal);
  UInt32 size = 0;
  if (AudioObjectGetPropertyDataSize(device, &addr, 0, nullptr, &size) != noErr || size == 0) return {};
  std::vector<AudioValueRange> ranges(size / sizeof(AudioValueRange));
  if (AudioObjectGetPropertyData(device, &addr, 0, nullptr, &size, ranges.data()) != noErr) return {};

  std::set<uint32_t> rates;
  for (const auto& r : ranges) {
    if (std::abs(r.mMinimum - r.mMaximum) < 1.0) {
      const uint32_t v = static_cast<uint32_t>(std::llround(r.mMinimum));
      if (v >= 8000 && v <= 768000) rates.insert(v);
    } else {
      for (uint32_t stdRate : kStandardRates) {
        if (stdRate >= r.mMinimum - 0.5 && stdRate <= r.mMaximum + 0.5) rates.insert(stdRate);
      }
    }
  }
  return {rates.begin(), rates.end()};
}

std::vector<AudioStreamRangedDescription> getPhysicalFormats(AudioStreamID stream) {
  const auto addr = makeAddr(kAudioStreamPropertyAvailablePhysicalFormats, kAudioObjectPropertyScopeGlobal);
  UInt32 size = 0;
  if (AudioObjectGetPropertyDataSize(stream, &addr, 0, nullptr, &size) != noErr || size == 0) return {};
  std::vector<AudioStreamRangedDescription> list(size / sizeof(AudioStreamRangedDescription));
  if (AudioObjectGetPropertyData(stream, &addr, 0, nullptr, &size, list.data()) != noErr) return {};
  return list;
}

bool streamSupportsIntegerFormat(AudioStreamID stream) {
  for (const auto& item : getPhysicalFormats(stream)) {
    const auto& f = item.mFormat;
    if (f.mFormatID == kAudioFormatLinearPCM &&
        (f.mFormatFlags & kAudioFormatFlagIsSignedInteger) != 0 &&
        (f.mFormatFlags & kAudioFormatFlagIsFloat) == 0 &&
        (f.mFormatFlags & kAudioFormatFlagIsBigEndian) == 0) {
      return true;
    }
  }
  return false;
}

uint32_t bytesPerFrameForFormat(HalWireFormat fmt) noexcept {
  switch (fmt) {
    case HalWireFormat::Float32: return 8;
    case HalWireFormat::Int32: return 8;
    case HalWireFormat::Int24In32Lo: return 8;
    case HalWireFormat::Int24Packed: return 6;
    case HalWireFormat::Int16: return 4;
  }
  return 8;
}

// 立体声帧安全下混为单声道帧（无越界，覆盖全部线格式）
void downmixStereoFrameToMono(const uint8_t* src, uint8_t* dst, HalWireFormat fmt) noexcept {
  switch (fmt) {
    case HalWireFormat::Float32: {
      float l = 0.0f, r = 0.0f;
      std::memcpy(&l, src, 4);
      std::memcpy(&r, src + 4, 4);
      const float m = 0.5f * (l + r);
      std::memcpy(dst, &m, 4);
      return;
    }
    case HalWireFormat::Int32: {
      int32_t l = 0, r = 0;
      std::memcpy(&l, src, 4);
      std::memcpy(&r, src + 4, 4);
      const int32_t m = static_cast<int32_t>((static_cast<int64_t>(l) + static_cast<int64_t>(r)) / 2);
      std::memcpy(dst, &m, 4);
      return;
    }
    case HalWireFormat::Int24In32Lo: {
      uint32_t rawL = 0, rawR = 0;
      std::memcpy(&rawL, src, 4);
      std::memcpy(&rawR, src + 4, 4);
      int32_t l = static_cast<int32_t>(rawL & 0x00FFFFFFU);
      int32_t r = static_cast<int32_t>(rawR & 0x00FFFFFFU);
      if (l & 0x800000) l |= ~0xFFFFFF;
      if (r & 0x800000) r |= ~0xFFFFFF;
      const uint32_t m = static_cast<uint32_t>((l + r) / 2) & 0x00FFFFFFU;
      std::memcpy(dst, &m, 4);
      return;
    }
    case HalWireFormat::Int24Packed: {
      int32_t l = static_cast<int32_t>(src[0]) | (static_cast<int32_t>(src[1]) << 8) | (static_cast<int32_t>(src[2]) << 16);
      int32_t r = static_cast<int32_t>(src[3]) | (static_cast<int32_t>(src[4]) << 8) | (static_cast<int32_t>(src[5]) << 16);
      if (l & 0x800000) l |= ~0xFFFFFF;
      if (r & 0x800000) r |= ~0xFFFFFF;
      const int32_t m = (l + r) / 2;
      dst[0] = static_cast<uint8_t>(m & 0xFF);
      dst[1] = static_cast<uint8_t>((m >> 8) & 0xFF);
      dst[2] = static_cast<uint8_t>((m >> 16) & 0xFF);
      return;
    }
    case HalWireFormat::Int16: {
      int16_t l = 0, r = 0;
      std::memcpy(&l, src, 2);
      std::memcpy(&r, src + 2, 2);
      const int16_t m = static_cast<int16_t>((static_cast<int32_t>(l) + static_cast<int32_t>(r)) / 2);
      std::memcpy(dst, &m, 2);
      return;
    }
  }
}

} // namespace

std::vector<CoreAudioDeviceInfo> listCoreAudioOutputDevices() {
  std::vector<CoreAudioDeviceInfo> result;
  AudioObjectID defaultOut = kAudioObjectUnknown;
  getProp(kAudioObjectSystemObject, kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectPropertyScopeGlobal, defaultOut);

  const auto addr = makeAddr(kAudioHardwarePropertyDevices);
  UInt32 size = 0;
  if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &addr, 0, nullptr, &size) != noErr || size == 0) {
    return result;
  }
  std::vector<AudioObjectID> ids(size / sizeof(AudioObjectID));
  if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, 0, nullptr, &size, ids.data()) != noErr) {
    return result;
  }

  for (AudioObjectID dev : ids) {
    UInt32 alive = 0;
    if (!getProp(dev, kAudioDevicePropertyDeviceIsAlive, kAudioObjectPropertyScopeGlobal, alive) || alive == 0) continue;
    const uint32_t channels = countOutputChannels(dev);
    if (channels == 0) continue;
    const std::string uid = getStringProp(dev, kAudioDevicePropertyDeviceUID);
    if (uid.empty()) continue;

    CoreAudioDeviceInfo info;
    info.uid = uid;
    info.name = getStringProp(dev, kAudioObjectPropertyName);
    if (info.name.empty()) info.name = "音频输出设备";
    info.manufacturer = getStringProp(dev, kAudioObjectPropertyManufacturer);
    UInt32 transport = 0;
    getProp(dev, kAudioDevicePropertyTransportType, kAudioObjectPropertyScopeGlobal, transport);
    info.transportType = transportName(transport);
    info.channels = channels;
    info.sampleRates = getSupportedSampleRates(dev);
    Float64 activeRate = 44100.0;
    if (getProp(dev, kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, activeRate)) {
      info.activeSampleRate = static_cast<uint32_t>(std::llround(activeRate));
    }
    const auto hogAddr = makeAddr(kAudioDevicePropertyHogMode);
    Boolean hogSettable = false;
    info.supportsHogMode = AudioObjectHasProperty(dev, &hogAddr) &&
                           AudioObjectIsPropertySettable(dev, &hogAddr, &hogSettable) == noErr && hogSettable;
    const auto streams = getOutputStreams(dev);
    info.supportsIntegerMode = !streams.empty() && streamSupportsIntegerFormat(streams[0]);
    info.isDefault = (dev == defaultOut);
    result.push_back(std::move(info));
  }
  return result;
}

// --- CoreAudioOutput ---

CoreAudioOutput::CoreAudioOutput() = default;
CoreAudioOutput::~CoreAudioOutput() { close(); }

OSStatus CoreAudioOutput::devicePropertyListener(AudioObjectID inObjectID, UInt32 inNumberAddresses,
                                                 const AudioObjectPropertyAddress* inAddresses,
                                                 void* inClientData) noexcept {
  auto* self = static_cast<CoreAudioOutput*>(inClientData);
  if (!self || !inAddresses) return noErr;
  for (UInt32 i = 0; i < inNumberAddresses; ++i) {
    if (inAddresses[i].mSelector == kAudioDevicePropertyDeviceIsAlive) {
      UInt32 alive = 0;
      if (!getProp(inObjectID, kAudioDevicePropertyDeviceIsAlive, kAudioObjectPropertyScopeGlobal, alive) || alive == 0) {
        self->hardwareFault_.store(true, std::memory_order_release);
      }
    } else if (inAddresses[i].mSelector == kAudioDevicePropertyNominalSampleRate) {
      if (self->accepting_.load(std::memory_order_acquire)) {
        Float64 nowRate = 0.0;
        if (getProp(inObjectID, kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, nowRate)) {
          const uint32_t rounded = static_cast<uint32_t>(std::llround(nowRate));
          if (rounded != self->facts_.actualSampleRateHz) {
            self->hardwareFault_.store(true, std::memory_order_release);
          }
        }
      }
    }
  }
  return noErr;
}

bool CoreAudioOutput::acquireHogMode(AudioObjectID device) {
  const auto addr = makeAddr(kAudioDevicePropertyHogMode);
  Boolean settable = false;
  if (!AudioObjectHasProperty(device, &addr) ||
      AudioObjectIsPropertySettable(device, &addr, &settable) != noErr || !settable) {
    return false;
  }
  pid_t myPid = ::getpid();
  if (AudioObjectSetPropertyData(device, &addr, 0, nullptr, sizeof(myPid), &myPid) != noErr) {
    return false;
  }
  pid_t owner = -1;
  UInt32 sz = sizeof(owner);
  if (AudioObjectGetPropertyData(device, &addr, 0, nullptr, &sz, &owner) == noErr && owner == myPid) {
    hogOwned_ = true;
    return true;
  }
  return false;
}

void CoreAudioOutput::releaseHogMode() {
  if (!hogOwned_ || deviceId_ == kAudioObjectUnknown) return;
  const auto addr = makeAddr(kAudioDevicePropertyHogMode);
  pid_t releasePid = -1;
  AudioObjectSetPropertyData(deviceId_, &addr, 0, nullptr, sizeof(releasePid), &releasePid);
  hogOwned_ = false;
}

bool CoreAudioOutput::switchSampleRate(AudioObjectID device, uint32_t desiredRate, uint32_t& actualRate) {
  Float64 current = 0.0;
  if (getProp(device, kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, current)) {
    actualRate = static_cast<uint32_t>(std::llround(current));
    if (actualRate == desiredRate) return true;
  }

  const auto supported = getSupportedSampleRates(device);
  uint32_t chosen = desiredRate;
  if (!supported.empty() && std::find(supported.begin(), supported.end(), desiredRate) == supported.end()) {
    uint32_t best = supported.back();
    uint32_t bestDiff = UINT32_MAX;
    for (uint32_t r : supported) {
      if (r >= desiredRate && (r % desiredRate) == 0) {
        best = r;
        bestDiff = 0;
        break;
      }
      const uint32_t diff = (r > desiredRate) ? (r - desiredRate) : (desiredRate - r);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = r;
      }
    }
    chosen = best;
  }

  const auto addr = makeAddr(kAudioDevicePropertyNominalSampleRate);
  Float64 target = static_cast<Float64>(chosen);
  if (AudioObjectSetPropertyData(device, &addr, 0, nullptr, sizeof(target), &target) != noErr) {
    return false;
  }

  for (int attempt = 0; attempt < 75; ++attempt) {
    Float64 nowRate = 0.0;
    if (getProp(device, kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, nowRate) &&
        static_cast<uint32_t>(std::llround(nowRate)) == chosen) {
      actualRate = chosen;
      return true;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(20));
  }
  if (getProp(device, kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, current)) {
    actualRate = static_cast<uint32_t>(std::llround(current));
  }
  return actualRate == chosen;
}

bool CoreAudioOutput::negotiateIntegerFormat(AudioStreamID stream, uint32_t sampleRate, bool exclusiveMode,
                                             bool preferInteger, bool requireIntegerForDop,
                                             HalWireFormat& wireFormat, uint32_t& bits) {
  AudioStreamBasicDescription currentPhys{};
  if (getProp(stream, kAudioStreamPropertyPhysicalFormat, kAudioObjectPropertyScopeGlobal, currentPhys)) {
    savedPhysicalFormat_ = currentPhys;
    hasSavedPhysicalFormat_ = true;
  }

  if (preferInteger || requireIntegerForDop) {
    const auto formats = getPhysicalFormats(stream);
    const AudioStreamBasicDescription* best = nullptr;
    int bestScore = -1;
    const bool allowNonMixable = exclusiveMode || requireIntegerForDop;
    for (const auto& item : formats) {
      const auto& f = item.mFormat;
      if (f.mFormatID != kAudioFormatLinearPCM) continue;
      if (f.mChannelsPerFrame < (requireIntegerForDop ? 2U : 1U)) continue;
      if ((f.mFormatFlags & kAudioFormatFlagIsBigEndian) != 0) continue; // Reject big-endian
      if (sampleRate < item.mSampleRateRange.mMinimum - 1.0 || sampleRate > item.mSampleRateRange.mMaximum + 1.0) continue;
      const bool isInt = (f.mFormatFlags & kAudioFormatFlagIsSignedInteger) != 0 &&
                         (f.mFormatFlags & kAudioFormatFlagIsFloat) == 0;
      if (!isInt) continue;
      const bool isNonMixable = (f.mFormatFlags & kAudioFormatFlagIsNonMixable) != 0;
      if (isNonMixable && !allowNonMixable) continue; // Never hijack system audio when exclusiveMode == false!
      const bool isPacked = (f.mFormatFlags & kAudioFormatFlagIsPacked) != 0;
      const bool isNonInterleaved = (f.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0;
      const uint32_t sampleSlotBytes = isNonInterleaved ? f.mBytesPerFrame : (f.mBytesPerFrame / std::max<uint32_t>(1, f.mChannelsPerFrame));
      if (requireIntegerForDop && f.mBitsPerChannel < 24) continue;

      int score = 0;
      if (isNonMixable) score += 100;
      if (!isNonInterleaved) score += 5;
      if (f.mBitsPerChannel == 32 && sampleSlotBytes == 4) score += 40;
      else if (f.mBitsPerChannel == 24 && isPacked && sampleSlotBytes == 3) score += 35;
      else if (f.mBitsPerChannel == 24 && sampleSlotBytes == 4) {
        score += ((f.mFormatFlags & kAudioFormatFlagIsAlignedHigh) != 0) ? 32 : 28;
      } else if (f.mBitsPerChannel == 16 && sampleSlotBytes == 2) {
        score += 10;
      } else {
        continue;
      }
      if (score > bestScore) {
        bestScore = score;
        best = &f;
      }
    }

    if (best) {
      AudioStreamBasicDescription target = *best;
      target.mSampleRate = static_cast<Float64>(sampleRate);
      const auto physAddr = makeAddr(kAudioStreamPropertyPhysicalFormat);
      if (AudioObjectSetPropertyData(stream, &physAddr, 0, nullptr, sizeof(target), &target) == noErr) {
        // Poll up to 160 ms until virtual format settles cleanly
        for (int attempt = 0; attempt < 16; ++attempt) {
          AudioStreamBasicDescription checkVirt{};
          if (getProp(stream, kAudioStreamPropertyVirtualFormat, kAudioObjectPropertyScopeGlobal, checkVirt) &&
              (checkVirt.mFormatFlags & kAudioFormatFlagIsSignedInteger) != 0 &&
              (checkVirt.mFormatFlags & kAudioFormatFlagIsFloat) == 0) {
            break;
          }
          std::this_thread::sleep_for(std::chrono::milliseconds(10));
        }
      }
    }
  }

  AudioStreamBasicDescription virt{};
  if (!getProp(stream, kAudioStreamPropertyVirtualFormat, kAudioObjectPropertyScopeGlobal, virt)) {
    wireFormat = HalWireFormat::Float32;
    bits = 32;
    return false;
  }

  const bool isInt = (virt.mFormatFlags & kAudioFormatFlagIsSignedInteger) != 0 &&
                     (virt.mFormatFlags & kAudioFormatFlagIsFloat) == 0 &&
                     (virt.mFormatFlags & kAudioFormatFlagIsBigEndian) == 0;
  const bool isNonInterleaved = (virt.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0;
  const uint32_t sampleSlotBytes = isNonInterleaved
                                       ? virt.mBytesPerFrame
                                       : (virt.mBytesPerFrame / std::max<uint32_t>(1, virt.mChannelsPerFrame));
  if (isInt) {
    if (virt.mBitsPerChannel == 32 && sampleSlotBytes == 4) {
      wireFormat = HalWireFormat::Int32;
      bits = 32;
      return true;
    }
    if (virt.mBitsPerChannel == 24 && sampleSlotBytes == 3) {
      wireFormat = HalWireFormat::Int24Packed;
      bits = 24;
      return true;
    }
    if (virt.mBitsPerChannel == 24 && sampleSlotBytes == 4) {
      const bool alignedHigh = (virt.mFormatFlags & kAudioFormatFlagIsAlignedHigh) != 0;
      wireFormat = alignedHigh ? HalWireFormat::Int32 : HalWireFormat::Int24In32Lo;
      bits = 24;
      return true;
    }
    if (virt.mBitsPerChannel == 16 && sampleSlotBytes == 2) {
      wireFormat = HalWireFormat::Int16;
      bits = 16;
      return true;
    }
  }

  wireFormat = HalWireFormat::Float32;
  bits = 32;
  return false;
}

bool CoreAudioOutput::matchesOpenFormat(const CoreAudioOpenRequest& req) const {
  if (!isOpen() || hasHardwareError()) return false;
  // 当请求 "default" 时实时解析当前系统默认输出设备 UID，确保切换系统默认设备时能正确重新打开
  std::string targetUid = req.deviceUid;
  if (targetUid.empty() || targetUid == "default") {
    AudioObjectID currentDefault = kAudioObjectUnknown;
    if (!getProp(kAudioObjectSystemObject, kAudioHardwarePropertyDefaultOutputDevice,
                 kAudioObjectPropertyScopeGlobal, currentDefault) ||
        currentDefault == kAudioObjectUnknown || currentDefault != deviceId_) {
      return false;
    }
    targetUid = getStringProp(currentDefault, kAudioDevicePropertyDeviceUID);
  }
  if (targetUid.empty() || resolvedDeviceUid_ != targetUid) return false;

  return facts_.actualSampleRateHz == req.targetSampleRateHz &&
         openedReq_.exclusiveMode == req.exclusiveMode &&
         openedReq_.integerMode == req.integerMode &&
         facts_.dopActive == req.dopMode;
}

bool CoreAudioOutput::open(const CoreAudioOpenRequest& req, CoreAudioOpenFacts& facts, std::string& error) {
  close();

  AudioObjectID device = kAudioObjectUnknown;
  if (req.deviceUid.empty() || req.deviceUid == "default") {
    getProp(kAudioObjectSystemObject, kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectPropertyScopeGlobal, device);
  } else {
    CFStringRef cfUid = CFStringCreateWithCString(kCFAllocatorDefault, req.deviceUid.c_str(), kCFStringEncodingUTF8);
    if (!cfUid) {
      error = "设备 UID 无效";
      return false;
    }
    const auto addr = makeAddr(kAudioHardwarePropertyTranslateUIDToDevice);
    UInt32 size = sizeof(device);
    const OSStatus st = AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, sizeof(cfUid), &cfUid, &size, &device);
    CFRelease(cfUid);
    if (st != noErr || device == kAudioObjectUnknown) {
      error = "找不到指定的 CoreAudio 输出设备";
      return false;
    }
  }

  const auto streams = getOutputStreams(device);
  if (streams.empty()) {
    error = "所选设备没有可用的音频输出流";
    return false;
  }
  const uint32_t outputChannels = countOutputChannels(device);
  if (outputChannels == 0) {
    error = "所选设备没有可用的音频输出声道";
    return false;
  }

  deviceId_ = device;
  streamId_ = streams[0];
  openedDeviceUid_ = req.deviceUid;
  resolvedDeviceUid_ = getStringProp(device, kAudioDevicePropertyDeviceUID);
  openedReq_ = req;
  facts = {};
  facts.deviceName = getStringProp(device, kAudioObjectPropertyName);

  // 1. Acquire Hog Mode (Exclusive) BEFORE changing sample rate / integer format
  if (req.exclusiveMode) {
    facts.exclusiveActive = acquireHogMode(device);
  }

  // 2. Switch hardware nominal sample rate
  Float64 rateBefore = 0.0;
  getProp(device, kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, rateBefore);
  uint32_t actualRate = req.targetSampleRateHz;
  if (!switchSampleRate(device, req.targetSampleRateHz, actualRate)) {
    // Re-read actual hardware rate so resampler can adapt accurately
    Float64 fallbackRate = 0.0;
    if (getProp(device, kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, fallbackRate) && fallbackRate >= 8000.0) {
      actualRate = static_cast<uint32_t>(std::llround(fallbackRate));
    }
  }
  facts.actualSampleRateHz = actualRate;
  const bool rateChanged = static_cast<uint32_t>(std::llround(rateBefore)) != actualRate;

  // 3. Negotiate Integer Mode (mandatory for DoP bit-transparency; DoP 仅支持双声道及以上设备)
  const bool allowDop = req.dopMode && outputChannels >= 2;
  facts.integerModeActive = negotiateIntegerFormat(streamId_, actualRate, req.exclusiveMode, req.integerMode,
                                                   allowDop, facts.wireFormat, facts.bitsPerChannel);
  facts.dopActive = allowDop && facts.integerModeActive &&
                    (facts.wireFormat == HalWireFormat::Int32 || facts.wireFormat == HalWireFormat::Int24In32Lo ||
                     facts.wireFormat == HalWireFormat::Int24Packed) &&
                    facts.actualSampleRateHz == req.targetSampleRateHz;

  frameBytes_ = bytesPerFrameForFormat(facts.wireFormat);
  ring_.assign(kRingCapacityFrames * frameBytes_, 0);
  readPos_.store(0, std::memory_order_relaxed);
  writePos_.store(0, std::memory_order_relaxed);
  flushTargetPos_.store(0, std::memory_order_relaxed);
  flushReqGen_.store(0, std::memory_order_relaxed);
  flushAckGen_.store(0, std::memory_order_relaxed);
  playedFrames_.store(0, std::memory_order_relaxed);
  paused_.store(false, std::memory_order_relaxed);
  hardwareFault_.store(false, std::memory_order_relaxed);
  dopIdleToggle_ = 0;

  const uint32_t delayMs = rateChanged ? req.resyncDelayMs : std::min<uint32_t>(req.resyncDelayMs, 20);
  resyncSilenceRemaining_.store(static_cast<uint32_t>((static_cast<uint64_t>(actualRate) * delayMs) / 1000ULL),
                                std::memory_order_relaxed);

  // 4. Register hot-unplug & external clock listeners
  const auto aliveAddr = makeAddr(kAudioDevicePropertyDeviceIsAlive);
  const auto rateAddr = makeAddr(kAudioDevicePropertyNominalSampleRate);
  AudioObjectAddPropertyListener(deviceId_, &aliveAddr, devicePropertyListener, this);
  AudioObjectAddPropertyListener(deviceId_, &rateAddr, devicePropertyListener, this);
  listenersInstalled_ = true;

  // 5. Create real-time CoreAudio IOProc
  const OSStatus st = AudioDeviceCreateIOProcID(deviceId_, ioProcCallback, this, &ioProcId_);
  if (st != noErr || !ioProcId_) {
    error = "创建 CoreAudio IOProc 失败（OSStatus " + std::to_string(st) + "）";
    close();
    return false;
  }

  facts_ = facts;
  return true;
}

bool CoreAudioOutput::start() {
  if (!ioProcId_ || deviceId_ == kAudioObjectUnknown) return false;
  if (started_) return true;
  accepting_.store(true, std::memory_order_release);
  if (AudioDeviceStart(deviceId_, ioProcId_) != noErr) {
    accepting_.store(false, std::memory_order_release);
    return false;
  }
  started_ = true;
  return true;
}

void CoreAudioOutput::setPaused(bool paused) noexcept {
  paused_.store(paused, std::memory_order_release);
}

void CoreAudioOutput::flushRing() noexcept {
  const uint64_t target = writePos_.load(std::memory_order_acquire);
  if (!started_) {
    readPos_.store(target, std::memory_order_release);
    return;
  }
  // Consumer-driven lock-free SPSC flush: producer publishes flushTargetPos_ and bumps flushReqGen_.
  // IOProc advances readPos_ = flushTargetPos_ atomically on its own thread -> ZERO data race!
  flushTargetPos_.store(target, std::memory_order_release);
  const uint32_t gen = flushReqGen_.fetch_add(1, std::memory_order_acq_rel) + 1;
  // Wait briefly (up to 40 ms) for IOProc callback to acknowledge flush before producer resumes writing
  for (int i = 0; i < 20; ++i) {
    if (flushAckGen_.load(std::memory_order_acquire) == gen) break;
    if (hardwareFault_.load(std::memory_order_acquire)) break;
    std::this_thread::sleep_for(std::chrono::milliseconds(2));
  }
}

void CoreAudioOutput::close() {
  accepting_.store(false, std::memory_order_release);
  if (listenersInstalled_ && deviceId_ != kAudioObjectUnknown) {
    const auto aliveAddr = makeAddr(kAudioDevicePropertyDeviceIsAlive);
    const auto rateAddr = makeAddr(kAudioDevicePropertyNominalSampleRate);
    AudioObjectRemovePropertyListener(deviceId_, &aliveAddr, devicePropertyListener, this);
    AudioObjectRemovePropertyListener(deviceId_, &rateAddr, devicePropertyListener, this);
    listenersInstalled_ = false;
  }
  if (started_ && ioProcId_ && deviceId_ != kAudioObjectUnknown) {
    AudioDeviceStop(deviceId_, ioProcId_);
    started_ = false;
  }
  if (ioProcId_ && deviceId_ != kAudioObjectUnknown) {
    AudioDeviceDestroyIOProcID(deviceId_, ioProcId_);
    ioProcId_ = nullptr;
  }
  if (hasSavedPhysicalFormat_ && streamId_ != kAudioObjectUnknown) {
    const auto physAddr = makeAddr(kAudioStreamPropertyPhysicalFormat);
    AudioObjectSetPropertyData(streamId_, &physAddr, 0, nullptr, sizeof(savedPhysicalFormat_), &savedPhysicalFormat_);
    hasSavedPhysicalFormat_ = false;
  }
  releaseHogMode();
  deviceId_ = kAudioObjectUnknown;
  streamId_ = kAudioObjectUnknown;
  openedDeviceUid_.clear();
  resolvedDeviceUid_.clear();
}

size_t CoreAudioOutput::targetPrefillFrames() const noexcept {
  // 保持约 40 ms 缓冲（含 705.6/768 kHz 高采样率时需 30,720 帧，避免小上限引发高采样欠载）
  const size_t approx = static_cast<size_t>((static_cast<uint64_t>(facts_.actualSampleRateHz) * 40ULL) / 1000ULL);
  return std::clamp<size_t>(approx, 1536, 32768);
}

size_t CoreAudioOutput::startupPrefillFrames() const noexcept {
  // 按时长预填充约 30 ms（768 kHz 下 23,040 帧，彻底消除固定 1024 帧仅 1.33 ms 起播欠载）
  const size_t approx = static_cast<size_t>((static_cast<uint64_t>(facts_.actualSampleRateHz) * 30ULL) / 1000ULL);
  return std::clamp<size_t>(approx, 1024, targetPrefillFrames());
}

size_t CoreAudioOutput::bufferedFrames() const noexcept {
  const uint64_t w = writePos_.load(std::memory_order_acquire);
  const uint64_t r = readPos_.load(std::memory_order_acquire);
  return (w >= r) ? static_cast<size_t>(w - r) : 0;
}

size_t CoreAudioOutput::writableFrames() const noexcept {
  const size_t used = bufferedFrames();
  return (used < kRingCapacityFrames) ? (kRingCapacityFrames - used - 1) : 0;
}

size_t CoreAudioOutput::writeInterleavedBytes(const uint8_t* bytes, size_t frames) noexcept {
  if (!bytes || frames == 0 || ring_.empty()) return 0;
  const uint64_t r = readPos_.load(std::memory_order_acquire);
  const uint64_t w = writePos_.load(std::memory_order_relaxed);
  const size_t used = (w >= r) ? static_cast<size_t>(w - r) : 0;
  const size_t avail = (used < kRingCapacityFrames) ? (kRingCapacityFrames - used - 1) : 0;
  const size_t toWrite = std::min(frames, avail);
  if (toWrite == 0) return 0;

  const size_t idx = static_cast<size_t>(w & kRingMask);
  const size_t first = std::min(toWrite, kRingCapacityFrames - idx);
  if (facts_.wireFormat == HalWireFormat::Int24In32Lo) {
    // Convert high-aligned int32 [31:8] supplied by quantizeToS32 / DoP into low-aligned [23:0]
    auto writeShifted = [&](size_t dstOffsetFrames, size_t srcOffsetFrames, size_t count) {
      const auto* src32 = reinterpret_cast<const int32_t*>(bytes) + srcOffsetFrames * 2;
      auto* dst32 = reinterpret_cast<int32_t*>(ring_.data()) + dstOffsetFrames * 2;
      for (size_t i = 0; i < count * 2; ++i) {
        dst32[i] = static_cast<int32_t>(static_cast<uint32_t>(src32[i]) >> 8);
      }
    };
    writeShifted(idx, 0, first);
    if (toWrite > first) writeShifted(0, first, toWrite - first);
  } else {
    std::memcpy(ring_.data() + idx * frameBytes_, bytes, first * frameBytes_);
    if (toWrite > first) {
      std::memcpy(ring_.data(), bytes + first * frameBytes_, (toWrite - first) * frameBytes_);
    }
  }
  writePos_.store(w + toWrite, std::memory_order_release);
  return toWrite;
}

void CoreAudioOutput::writeSilenceToOutput(AudioBufferList* outOutputData, size_t startFrame, size_t frameCount,
                                           uint32_t sampleBytes, bool nonInterleaved, uint32_t outCh) noexcept {
  if (frameCount == 0) return;

  if (!facts_.dopActive) {
    if (nonInterleaved) {
      for (UInt32 ch = 0; ch < 2 && ch < outOutputData->mNumberBuffers; ++ch) {
        auto* dst = static_cast<uint8_t*>(outOutputData->mBuffers[ch].mData);
        if (dst) std::memset(dst + startFrame * sampleBytes, 0, frameCount * sampleBytes);
      }
    } else {
      auto* dst = static_cast<uint8_t*>(outOutputData->mBuffers[0].mData);
      const size_t stride = outCh * sampleBytes;
      if (dst) std::memset(dst + startFrame * stride, 0, frameCount * stride);
    }
    return;
  }

  // Valid DoP silence frames: alternating 0x05 / 0xFA marker + 0x6969 DSD silence payload (preserves RME DoP lock!)
  for (size_t i = 0; i < frameCount; ++i) {
    const uint8_t marker = (dopIdleToggle_++ & 1U) ? 0xFAU : 0x05U;
    uint8_t sampleBuf[4]{};
    if (facts_.wireFormat == HalWireFormat::Int32) {
      const uint32_t w = (static_cast<uint32_t>(marker) << 24) | 0x00696900U;
      std::memcpy(sampleBuf, &w, 4);
    } else if (facts_.wireFormat == HalWireFormat::Int24In32Lo) {
      const uint32_t w = (static_cast<uint32_t>(marker) << 16) | 0x00006969U;
      std::memcpy(sampleBuf, &w, 4);
    } else { // Int24Packed (little-endian: 0x69, 0x69, marker)
      sampleBuf[0] = 0x69U;
      sampleBuf[1] = 0x69U;
      sampleBuf[2] = marker;
    }

    const size_t f = startFrame + i;
    if (nonInterleaved) {
      if (outOutputData->mNumberBuffers >= 2 && outOutputData->mBuffers[0].mData && outOutputData->mBuffers[1].mData) {
        auto* dstL = static_cast<uint8_t*>(outOutputData->mBuffers[0].mData);
        auto* dstR = static_cast<uint8_t*>(outOutputData->mBuffers[1].mData);
        std::memcpy(dstL + f * sampleBytes, sampleBuf, sampleBytes);
        std::memcpy(dstR + f * sampleBytes, sampleBuf, sampleBytes);
      }
    } else if (outOutputData->mBuffers[0].mData && outCh >= 1) {
      auto* dst = static_cast<uint8_t*>(outOutputData->mBuffers[0].mData) + f * outCh * sampleBytes;
      std::memcpy(dst, sampleBuf, sampleBytes);
      if (outCh >= 2) {
        std::memcpy(dst + sampleBytes, sampleBuf, sampleBytes);
      }
      if (outCh > 2) {
        std::memset(dst + 2 * sampleBytes, 0, (outCh - 2) * sampleBytes);
      }
    }
  }
}

OSStatus CoreAudioOutput::ioProcCallback(AudioObjectID, const AudioTimeStamp*, const AudioBufferList*,
                                         const AudioTimeStamp*, AudioBufferList* outOutputData,
                                         const AudioTimeStamp*, void* inClientData) noexcept {
  auto* self = static_cast<CoreAudioOutput*>(inClientData);
  if (!outOutputData || outOutputData->mNumberBuffers == 0) return noErr;

  auto zeroAll = [&]() {
    for (UInt32 b = 0; b < outOutputData->mNumberBuffers; ++b) {
      if (outOutputData->mBuffers[b].mData && outOutputData->mBuffers[b].mDataByteSize > 0) {
        std::memset(outOutputData->mBuffers[b].mData, 0, outOutputData->mBuffers[b].mDataByteSize);
      }
    }
  };

  if (!self) {
    zeroAll();
    return noErr;
  }

  // Handle pending consumer-driven SPSC flush immediately (even while paused!)
  const uint32_t reqGen = self->flushReqGen_.load(std::memory_order_acquire);
  if (reqGen != self->flushAckGen_.load(std::memory_order_relaxed)) {
    const uint64_t target = self->flushTargetPos_.load(std::memory_order_acquire);
    self->readPos_.store(target, std::memory_order_release);
    self->flushAckGen_.store(reqGen, std::memory_order_release);
  }

  // Detect Interleaved vs Non-Interleaved buffer layout (supports RME Fireface UCX II / Apogee Symphony Desktop!)
  const uint32_t sampleBytes = self->frameBytes_ / 2;
  if (sampleBytes == 0) {
    zeroAll();
    self->hardwareFault_.store(true, std::memory_order_release);
    return noErr;
  }

  const bool nonInterleaved = (outOutputData->mNumberBuffers >= 2 && outOutputData->mBuffers[0].mNumberChannels == 1);
  size_t totalFrames = 0;
  uint32_t outCh = 2;

  if (nonInterleaved) {
    auto& b0 = outOutputData->mBuffers[0];
    auto& b1 = outOutputData->mBuffers[1];
    if (!b0.mData || !b1.mData || b0.mDataByteSize == 0 || b0.mDataByteSize != b1.mDataByteSize ||
        (b0.mDataByteSize % sampleBytes) != 0) {
      zeroAll();
      self->hardwareFault_.store(true, std::memory_order_release);
      return noErr;
    }
    totalFrames = b0.mDataByteSize / sampleBytes;
    // Silence extra channels (Ch 3..N) cleanly
    for (UInt32 b = 2; b < outOutputData->mNumberBuffers; ++b) {
      if (outOutputData->mBuffers[b].mData && outOutputData->mBuffers[b].mDataByteSize > 0) {
        std::memset(outOutputData->mBuffers[b].mData, 0, outOutputData->mBuffers[b].mDataByteSize);
      }
    }
  } else {
    auto& buf = outOutputData->mBuffers[0];
    if (!buf.mData || buf.mDataByteSize == 0) return noErr;
    for (UInt32 b = 1; b < outOutputData->mNumberBuffers; ++b) {
      if (outOutputData->mBuffers[b].mData && outOutputData->mBuffers[b].mDataByteSize > 0) {
        std::memset(outOutputData->mBuffers[b].mData, 0, outOutputData->mBuffers[b].mDataByteSize);
      }
    }
    outCh = buf.mNumberChannels;
    if (outCh == 0 || (outCh == 1 && self->facts_.dopActive) || (buf.mDataByteSize % (outCh * sampleBytes)) != 0) {
      zeroAll();
      self->hardwareFault_.store(true, std::memory_order_release);
      return noErr;
    }
    totalFrames = buf.mDataByteSize / (outCh * sampleBytes);
  }

  // Paused or stopping: emit valid silence (DoP 0x05/0xFA+0x6969 if DoP active!)
  if (!self->accepting_.load(std::memory_order_acquire) || self->paused_.load(std::memory_order_acquire)) {
    self->writeSilenceToOutput(outOutputData, 0, totalFrames, sampleBytes, nonInterleaved, outCh);
    return noErr;
  }

  // Resync silence guard on sample rate switch
  uint32_t sil = self->resyncSilenceRemaining_.load(std::memory_order_relaxed);
  if (sil > 0) {
    const uint32_t consume = static_cast<uint32_t>(std::min<size_t>(sil, totalFrames));
    self->resyncSilenceRemaining_.store(sil - consume, std::memory_order_relaxed);
    self->writeSilenceToOutput(outOutputData, 0, totalFrames, sampleBytes, nonInterleaved, outCh);
    return noErr;
  }

  const uint64_t r = self->readPos_.load(std::memory_order_relaxed);
  const uint64_t w = self->writePos_.load(std::memory_order_acquire);
  const size_t avail = (w >= r) ? static_cast<size_t>(w - r) : 0;
  const size_t toRead = std::min(totalFrames, avail);

  if (nonInterleaved) {
    auto* dstL = static_cast<uint8_t*>(outOutputData->mBuffers[0].mData);
    auto* dstR = static_cast<uint8_t*>(outOutputData->mBuffers[1].mData);
    for (size_t i = 0; i < toRead; ++i) {
      const size_t idx = static_cast<size_t>((r + i) & kRingMask);
      const uint8_t* src = self->ring_.data() + idx * self->frameBytes_;
      std::memcpy(dstL + i * sampleBytes, src, sampleBytes);
      std::memcpy(dstR + i * sampleBytes, src + sampleBytes, sampleBytes);
    }
  } else {
    auto* dst = static_cast<uint8_t*>(outOutputData->mBuffers[0].mData);
    if (outCh == 1) {
      // 单声道输出设备安全下混（立体声 L/R -> 单声道均值），杜绝越界写
      for (size_t i = 0; i < toRead; ++i) {
        const size_t idx = static_cast<size_t>((r + i) & kRingMask);
        const uint8_t* src = self->ring_.data() + idx * self->frameBytes_;
        downmixStereoFrameToMono(src, dst + i * sampleBytes, self->facts_.wireFormat);
      }
    } else if (outCh == 2) {
      if (toRead > 0) {
        const size_t idx = static_cast<size_t>(r & kRingMask);
        const size_t first = std::min(toRead, kRingCapacityFrames - idx);
        std::memcpy(dst, self->ring_.data() + idx * self->frameBytes_, first * self->frameBytes_);
        if (toRead > first) {
          std::memcpy(dst + first * self->frameBytes_, self->ring_.data(), (toRead - first) * self->frameBytes_);
        }
      }
    } else {
      const size_t dstStride = outCh * sampleBytes;
      for (size_t i = 0; i < toRead; ++i) {
        const size_t idx = static_cast<size_t>((r + i) & kRingMask);
        uint8_t* frameDst = dst + i * dstStride;
        std::memcpy(frameDst, self->ring_.data() + idx * self->frameBytes_, self->frameBytes_);
        std::memset(frameDst + self->frameBytes_, 0, dstStride - self->frameBytes_);
      }
    }
  }

  if (toRead > 0) {
    self->readPos_.store(r + toRead, std::memory_order_release);
    self->playedFrames_.fetch_add(toRead, std::memory_order_release);
    if (self->facts_.dopActive) {
      self->dopIdleToggle_ = static_cast<uint8_t>((self->dopIdleToggle_ + toRead) & 1U);
    }
  }
  if (toRead < totalFrames) {
    self->writeSilenceToOutput(outOutputData, toRead, totalFrames - toRead, sampleBytes, nonInterleaved, outCh);
  }
  return noErr;
}

} // namespace mousa::audio
