#include "audio_decoder.hpp"
#include "coreaudio_output.hpp"
#include "dsp_pipeline.hpp"
#include "json_util.hpp"
#include "loudness_analyzer.hpp"
#include "lpcm_stream_output.hpp"

#include <atomic>
#include <cerrno>
#include <chrono>
#include <cmath>
#include <csignal>
#include <iostream>
#include <memory>
#include <mutex>
#include <optional>
#include <sstream>
#include <string>
#include <thread>
#include <unistd.h>
#include <vector>

namespace mousa::audio {
namespace {

constexpr const char* kEngineVersion = "2.0.0";

std::mutex gStdoutMutex;
std::atomic<bool> gTerminateRequested{false};

void handleSignal(int) noexcept {
  gTerminateRequested.store(true, std::memory_order_release);
}

// 可被 SIGTERM/SIGINT 立即中断的 stdin 按行读取（配合 sigaction 无 SA_RESTART，确保退出前可靠释放 Hog Mode）
bool readStdinLineInterruptible(std::string& buffer, std::string& outLine) {
  while (true) {
    const size_t nl = buffer.find('\n');
    if (nl != std::string::npos) {
      outLine = buffer.substr(0, nl);
      if (!outLine.empty() && outLine.back() == '\r') outLine.pop_back();
      buffer.erase(0, nl + 1);
      return true;
    }
    if (gTerminateRequested.load(std::memory_order_acquire)) return false;
    char tmp[1024];
    const ssize_t n = ::read(STDIN_FILENO, tmp, sizeof(tmp));
    if (n > 0) {
      buffer.append(tmp, static_cast<size_t>(n));
    } else if (n == 0) {
      if (!buffer.empty()) {
        outLine = std::move(buffer);
        buffer.clear();
        if (!outLine.empty() && outLine.back() == '\r') outLine.pop_back();
        return true;
      }
      return false;
    } else if (errno == EINTR) {
      if (gTerminateRequested.load(std::memory_order_acquire)) return false;
    } else {
      return false;
    }
  }
}

void emitJsonLine(const std::string& line) {
  std::lock_guard<std::mutex> lock(gStdoutMutex);
  std::cout << line << '\n' << std::flush;
}

std::string serializeDevicesJson(const std::vector<CoreAudioDeviceInfo>& devices) {
  std::ostringstream os;
  os << '[';
  for (size_t i = 0; i < devices.size(); ++i) {
    const auto& d = devices[i];
    if (i > 0) os << ',';
    os << "{\"uid\":" << json::escape(d.uid)
       << ",\"name\":" << json::escape(d.name)
       << ",\"manufacturer\":" << json::escape(d.manufacturer)
       << ",\"transportType\":" << json::escape(d.transportType)
       << ",\"channels\":" << d.channels
       << ",\"sampleRates\":[";
    for (size_t r = 0; r < d.sampleRates.size(); ++r) {
      if (r > 0) os << ',';
      os << d.sampleRates[r];
    }
    os << "],\"activeSampleRate\":" << d.activeSampleRate
       << ",\"supportsIntegerMode\":" << (d.supportsIntegerMode ? "true" : "false")
       << ",\"supportsHogMode\":" << (d.supportsHogMode ? "true" : "false")
       << ",\"isDefault\":" << (d.isDefault ? "true" : "false") << '}';
  }
  os << ']';
  return os.str();
}

PeqFilterType parseFilterType(const std::string& s) {
  if (s == "low_shelf") return PeqFilterType::LowShelf;
  if (s == "high_shelf") return PeqFilterType::HighShelf;
  if (s == "low_pass") return PeqFilterType::LowPass;
  if (s == "high_pass") return PeqFilterType::HighPass;
  return PeqFilterType::Peaking;
}

PeqChannel parsePeqChannel(const std::string& s) {
  if (s == "left") return PeqChannel::Left;
  if (s == "right") return PeqChannel::Right;
  return PeqChannel::Stereo;
}

PeqBandSpec parsePeqBandSpec(const json::Value& b, PeqChannel defaultChannel = PeqChannel::Stereo) {
  PeqBandSpec spec;
  spec.channel = defaultChannel;
  if (const auto* x = b.get("enabled")) spec.enabled = x->asBool(true);
  if (const auto* x = b.get("type")) spec.type = parseFilterType(x->asString("peaking"));
  if (const auto* x = b.get("frequencyHz")) spec.frequencyHz = x->asDouble(1000.0);
  if (const auto* x = b.get("gainDb")) spec.gainDb = x->asDouble(0.0);
  if (const auto* x = b.get("q")) spec.q = x->asDouble(1.0);
  if (const auto* x = b.get("channel")) spec.channel = parsePeqChannel(x->asString("stereo"));
  return spec;
}

DspConfig parseDspConfig(const json::Value& obj) {
  DspConfig cfg;
  if (const auto* v = obj.get("pureDirect")) cfg.pureDirect = v->asBool(false);
  if (const auto* v = obj.get("peqEnabled")) cfg.peqEnabled = v->asBool(false);
  if (const auto* bands = obj.get("peqBands"); bands && bands->isArray()) {
    for (const auto& b : bands->asArray()) {
      cfg.peqBands.push_back(parsePeqBandSpec(b, PeqChannel::Stereo));
    }
  }
  if (const auto* v = obj.get("loudnessEnabled")) cfg.loudnessEnabled = v->asBool(false);
  if (const auto* v = obj.get("loudnessMode")) {
    cfg.loudnessMode = (v->asString() == "volume_dynamic") ? LoudnessMode::VolumeDynamic : LoudnessMode::SceneTier;
  }
  if (const auto* v = obj.get("loudnessTier")) {
    const auto s = v->asString();
    cfg.loudnessTier = (s == "night") ? LoudnessTier::Night : (s == "gentle" ? LoudnessTier::Gentle : LoudnessTier::Off);
  }
  auto parseCurve = [](const json::Value* cv, LoudnessCurveSpec def) {
    if (!cv || !cv->isObject()) return def;
    if (const auto* x = cv->get("bassFreqHz")) def.bassFreqHz = x->asDouble(def.bassFreqHz);
    if (const auto* x = cv->get("bassGainDb")) def.bassGainDb = x->asDouble(def.bassGainDb);
    if (const auto* x = cv->get("trebleFreqHz")) def.trebleFreqHz = x->asDouble(def.trebleFreqHz);
    if (const auto* x = cv->get("trebleGainDb")) def.trebleGainDb = x->asDouble(def.trebleGainDb);
    return def;
  };
  cfg.gentleCurve = parseCurve(obj.get("gentleCurve"), cfg.gentleCurve);
  cfg.nightCurve = parseCurve(obj.get("nightCurve"), cfg.nightCurve);
  if (const auto* v = obj.get("referenceVolumeDb")) cfg.referenceVolumeDb = v->asDouble(0.0);
  if (const auto* v = obj.get("maxAttenuationDb")) cfg.maxAttenuationDb = v->asDouble(-40.0);

  if (const auto* v = obj.get("headroomMode")) {
    cfg.headroomMode = (v->asString() == "manual") ? HeadroomMode::Manual : HeadroomMode::Auto;
  }
  if (const auto* v = obj.get("manualHeadroomDb")) cfg.manualHeadroomDb = v->asDouble(-3.0);
  if (const auto* v = obj.get("ditherMode")) {
    const auto s = v->asString();
    cfg.ditherMode = (s == "none") ? DitherMode::None : (s == "rpdf" ? DitherMode::Rpdf : DitherMode::Tpdf);
  }
  if (const auto* v = obj.get("volumeLevelingGainDb")) cfg.volumeLevelingGainDb = v->asDouble(0.0);
  if (const auto* v = obj.get("volumeLevelingEnabled")) {
    cfg.volumeLevelingEnabled = v->asBool(false);
  } else {
    cfg.volumeLevelingEnabled = std::abs(cfg.volumeLevelingGainDb) > 1e-6;
  }
  if (const auto* v = obj.get("sourceTruePeakDb")) {
    if (v->isNumber()) {
      cfg.sourceTruePeakDb = v->asDouble(0.0);
      cfg.hasSourceTruePeak = true;
    }
  }
  if (const auto* v = obj.get("softwareVolumeDb")) cfg.softwareVolumeDb = v->asDouble(0.0);
  if (const auto* v = obj.get("convolutionEnabled")) cfg.convolutionEnabled = v->asBool(false);
  if (const auto* v = obj.get("convolutionIrPath")) cfg.convolutionIrPath = v->asString();
  if (const auto* v = obj.get("convolutionPreGainDb")) cfg.convolutionPreGainDb = v->asDouble(0.0);
  if (const auto* rc = obj.get("roomCorrection"); rc && rc->isObject()) {
    if (const auto* v = rc->get("enabled")) cfg.roomCorrection.enabled = v->asBool(false);
    if (const auto* v = rc->get("bypassed")) cfg.roomCorrection.bypassed = v->asBool(false);
    if (const auto* v = rc->get("designDigest")) cfg.roomCorrection.designDigest = v->asString();
    if (const auto* v = rc->get("fixedHeadroomDb")) cfg.roomCorrection.fixedHeadroomDb = v->asDouble(0.0);
    if (const auto* lb = rc->get("leftBands"); lb && lb->isArray()) {
      for (const auto& b : lb->asArray()) {
        cfg.roomCorrection.leftBands.push_back(parsePeqBandSpec(b, PeqChannel::Left));
      }
    }
    if (const auto* rb = rc->get("rightBands"); rb && rb->isArray()) {
      for (const auto& b : rb->asArray()) {
        cfg.roomCorrection.rightBands.push_back(parsePeqBandSpec(b, PeqChannel::Right));
      }
    }
  }
  if (const auto* st = obj.get("studioTone"); st && st->isObject()) {
    cfg.studioTone.present = true;
    const bool directSource = st->get("directSource") ? st->get("directSource")->asBool(true) : true;
    cfg.studioTone.enabled = !directSource;
    if (const auto* v = st->get("comparingOriginal")) cfg.studioTone.comparingOriginal = v->asBool(false);
    if (const auto* v = st->get("levelMode")) {
      cfg.studioTone.levelMode = (v->asString() == "manual_linear") ? 1U : 0U;
    }
    if (const auto* v = st->get("preampDb")) cfg.studioTone.preampDb = v->asDouble(0.0);
    if (const auto* v = st->get("eqEnabled")) cfg.studioTone.eqEnabled = v->asBool(true);
    if (const auto* v = st->get("eqProportionalQ")) cfg.studioTone.eqProportionalQ = v->asBool(true);
    if (const auto* bands = st->get("bands"); bands && bands->isArray()) {
      const auto& arr = bands->asArray();
      const size_t n = std::min(arr.size(), kProToneMaxBands);
      for (size_t i = 0; i < n; ++i) {
        const auto& b = arr[i];
        ProToneBandSpec spec;
        if (const auto* x = b.get("enabled")) spec.enabled = x->asBool(true);
        if (const auto* x = b.get("type")) {
          const auto t = parseFilterType(x->asString("peaking"));
          spec.type = (t == PeqFilterType::LowShelf)    ? 1
                      : (t == PeqFilterType::HighShelf) ? 2
                      : (t == PeqFilterType::LowPass)   ? 3
                      : (t == PeqFilterType::HighPass)  ? 4
                                                        : 0;
        }
        if (const auto* x = b.get("frequencyHz")) spec.frequencyHz = x->asDouble(1000.0);
        if (const auto* x = b.get("gainDb")) spec.gainDb = x->asDouble(0.0);
        if (const auto* x = b.get("q")) spec.q = x->asDouble(1.414);
        cfg.studioTone.bands[i] = spec;
      }
    }
    if (const auto* v = st->get("clearBass")) cfg.studioTone.clearBass = v->asDouble(0.0);
    if (const auto* v = st->get("tiltDb")) cfg.studioTone.tiltDb = v->asDouble(0.0);
    if (const auto* v = st->get("vocalFocus")) cfg.studioTone.vocalFocus = v->asDouble(0.0);
    if (const auto* v = st->get("spatialStage")) cfg.studioTone.spatialStage = v->asDouble(0.0);
    if (const auto* v = st->get("transientPunch")) cfg.studioTone.transientPunch = v->asDouble(0.0);
    if (const auto* v = st->get("analogMode")) {
      const auto s = v->asString();
      cfg.studioTone.analogMode = (s == "tube") ? 1U : (s == "tape" ? 2U : (s == "vinyl" ? 3U : 0U));
    }
    if (const auto* v = st->get("analogDepth")) cfg.studioTone.analogDepth = v->asDouble(0.5);
    if (const auto* v = st->get("airAmount")) cfg.studioTone.airAmount = v->asDouble(0.0);
  }
  return cfg;
}

uint32_t applySampleRateCap(uint32_t srcRate, uint32_t capHz) noexcept {
  if (capHz == 0 || srcRate <= capHz) return srcRate;
  // Preserve 44.1k vs 48k integer family when downsampling to cap!
  const bool family441 = (srcRate % 44100 == 0);
  if (capHz == 48000) return family441 ? 44100 : 48000;
  if (capHz == 96000) return family441 ? 88200 : 96000;
  if (capHz == 192000) return family441 ? 176400 : 192000;
  if (capHz == 384000) return family441 ? 352800 : 384000;
  if (capHz == 768000) return family441 ? 705600 : 768000;
  return capHz;
}

class AudioEngineDaemon {
 public:
  AudioEngineDaemon() = default;
  ~AudioEngineDaemon() { stopPlayback(); }

  struct PlayJob {
    std::string sessionId;
    std::string mediaUrl;
    std::string formatHint;
    std::string localFilePath;
    std::string ffmpegPath;
    std::string outputMode; // "coreaudio" | "lpcm-stream"
    std::string deviceUid;
    bool exclusiveMode = true;
    bool integerMode = true;
    bool dopEnabled = true;
    uint32_t resyncDelayMs = 150;
    uint32_t maxSampleRateHz = 0;
    uint16_t lpcmPort = 0;
    std::string lpcmStreamId;
    std::string lpcmFormat = "wav"; // "wav" | "flac"
    std::string lpcmPacingMode = "realtime"; // "realtime" | "burst_cache"
    uint64_t startPositionMs = 0;
    uint64_t endPositionMs = 0;
    bool hasDsp = false;
    DspConfig dsp;
    // Audit D01: Separate track-specific loudness/peak facts from live device DSP state!
    bool isQueuedNext = false;
    double trackLevelingGainDb = 0.0;
    bool hasTrackSourceTruePeak = false;
    double trackSourceTruePeakDb = 0.0;
  };

  PlayJob parseJob(const json::Value& cmd) const {
    PlayJob job;
    job.sessionId = cmd.get("sessionId") ? cmd.get("sessionId")->asString() : "sess";
    job.mediaUrl = cmd.get("mediaUrl") ? cmd.get("mediaUrl")->asString() : "";
    job.formatHint = cmd.get("formatHint") ? cmd.get("formatHint")->asString() : "";
    job.localFilePath = cmd.get("localFilePath") ? cmd.get("localFilePath")->asString() : "";
    job.ffmpegPath = cmd.get("ffmpegPath") ? cmd.get("ffmpegPath")->asString() : "";
    job.outputMode = cmd.get("outputMode") ? cmd.get("outputMode")->asString("coreaudio") : "coreaudio";
    job.deviceUid = cmd.get("deviceUid") ? cmd.get("deviceUid")->asString("default") : "default";
    job.exclusiveMode = cmd.get("exclusiveMode") ? cmd.get("exclusiveMode")->asBool(true) : true;
    job.integerMode = cmd.get("integerMode") ? cmd.get("integerMode")->asBool(true) : true;
    job.dopEnabled = cmd.get("dopEnabled") ? cmd.get("dopEnabled")->asBool(true) : true;
    job.resyncDelayMs = cmd.get("resyncDelayMs") ? static_cast<uint32_t>(std::max<int64_t>(0, cmd.get("resyncDelayMs")->asInt64(150))) : 150;
    job.maxSampleRateHz = cmd.get("maxSampleRateHz") ? static_cast<uint32_t>(std::max<int64_t>(0, cmd.get("maxSampleRateHz")->asInt64(0))) : 0;
    job.lpcmPort = cmd.get("lpcmPort") ? static_cast<uint16_t>(std::clamp<int64_t>(cmd.get("lpcmPort")->asInt64(0), 0, 65535)) : 0;
    job.lpcmStreamId = cmd.get("lpcmStreamId") ? cmd.get("lpcmStreamId")->asString() : job.sessionId;
    job.lpcmFormat = cmd.get("lpcmFormat") ? cmd.get("lpcmFormat")->asString("wav") : "wav";
    job.lpcmPacingMode = cmd.get("lpcmPacingMode") ? cmd.get("lpcmPacingMode")->asString("realtime") : "realtime";
    job.startPositionMs = cmd.get("startPositionMs") ? static_cast<uint64_t>(std::max<int64_t>(0, cmd.get("startPositionMs")->asInt64(0))) : 0;
    job.endPositionMs = cmd.get("endPositionMs") ? static_cast<uint64_t>(std::max<int64_t>(0, cmd.get("endPositionMs")->asInt64(0))) : 0;
    if (const auto* dsp = cmd.get("dsp"); dsp && dsp->isObject()) {
      job.hasDsp = true;
      job.dsp = parseDspConfig(*dsp);
      job.trackLevelingGainDb = job.dsp.volumeLevelingGainDb;
      job.hasTrackSourceTruePeak = job.dsp.hasSourceTruePeak;
      job.trackSourceTruePeakDb = job.dsp.sourceTruePeakDb;
    }
    if (const auto* v = cmd.get("effectiveLevelingDb"); v && v->isNumber()) {
      job.trackLevelingGainDb = v->asDouble(0.0);
    }
    if (const auto* v = cmd.get("sourceTruePeakDb"); v && v->isNumber()) {
      job.hasTrackSourceTruePeak = true;
      job.trackSourceTruePeakDb = v->asDouble(0.0);
    }
    return job;
  }

  void handlePlay(const json::Value& cmd) {
    stopPlayback();

    PlayJob job = parseJob(cmd);
    if (job.hasDsp) {
      std::lock_guard<std::mutex> lock(dspMutex_);
      dspConfig_ = job.dsp;
      dsp_.updateConfig(dspConfig_);
    }
    {
      std::lock_guard<std::mutex> lock(outMutex_);
      nextGaplessJob_.reset();
    }

    stopFlag_.store(false, std::memory_order_release);
    paused_.store(false, std::memory_order_release);
    seekPendingMs_.store(-1, std::memory_order_release);
    lpcmBurstCache_.store(job.lpcmPacingMode == "burst_cache", std::memory_order_release);
    worker_ = std::thread([this, job = std::move(job)]() { runPlaybackLoop(job); });
  }

  // Enqueues the next track for true 0 ms CoreAudio Gapless handover (reusing Hog Mode & hardware clock!)
  void handleQueueNext(const json::Value& cmd) {
    PlayJob nextJob = parseJob(cmd);
    nextJob.isQueuedNext = true;
    std::lock_guard<std::mutex> lock(outMutex_);
    nextGaplessJob_ = std::move(nextJob);
  }

  void handleUpdateQueuedLeveling(const json::Value& cmd) {
    const std::string sid = cmd.get("sessionId") ? cmd.get("sessionId")->asString() : "";
    std::lock_guard<std::mutex> lock(outMutex_);
    if (!nextGaplessJob_.has_value()) return;
    if (!sid.empty() && nextGaplessJob_->sessionId != sid) return;
    if (const auto* v = cmd.get("effectiveLevelingDb"); v && v->isNumber()) {
      nextGaplessJob_->trackLevelingGainDb = v->asDouble(0.0);
    }
    if (const auto* v = cmd.get("sourceTruePeakDb"); v && v->isNumber()) {
      nextGaplessJob_->hasTrackSourceTruePeak = true;
      nextGaplessJob_->trackSourceTruePeakDb = v->asDouble(0.0);
    } else if (const auto* v = cmd.get("clearSourceTruePeak"); v && v->asBool(false)) {
      nextGaplessJob_->hasTrackSourceTruePeak = false;
      nextGaplessJob_->trackSourceTruePeakDb = 0.0;
    }
  }

  void handleCancelNext() {
    std::lock_guard<std::mutex> lock(outMutex_);
    nextGaplessJob_.reset();
  }

  void handleUpdateDsp(const json::Value& cmd) {
    if (const auto* pm = cmd.get("lpcmPacingMode"); pm && pm->isString()) {
      lpcmBurstCache_.store(pm->asString() == "burst_cache", std::memory_order_release);
    }
    const auto* dsp = cmd.get("dsp");
    if (!dsp || !dsp->isObject()) return;
    std::lock_guard<std::mutex> lock(dspMutex_);
    dspConfig_ = parseDspConfig(*dsp);
    dsp_.updateConfig(dspConfig_);
  }

  void handlePause() {
    paused_.store(true, std::memory_order_release);
    std::string sid;
    {
      std::lock_guard<std::mutex> lock(outMutex_);
      if (activeCoreAudio_) activeCoreAudio_->setPaused(true);
      sid = currentSessionId_;
    }
    if (!sid.empty()) emitState("paused", sid);
  }

  void handleResume() {
    paused_.store(false, std::memory_order_release);
    std::string sid;
    {
      std::lock_guard<std::mutex> lock(outMutex_);
      if (activeCoreAudio_) activeCoreAudio_->setPaused(false);
      sid = currentSessionId_;
    }
    if (!sid.empty()) emitState("playing", sid);
  }

  void handleSeek(uint64_t positionMs) {
    seekPendingMs_.store(static_cast<int64_t>(positionMs), std::memory_order_release);
  }

  void handleResetClips() {
    dsp_.resetClipCounter();
  }

  void stopPlayback() {
    stopFlag_.store(true, std::memory_order_release);
    {
      std::lock_guard<std::mutex> lock(outMutex_);
      nextGaplessJob_.reset();
      if (activeDecoder_) activeDecoder_->cancel();
      if (activeLpcmOut_) activeLpcmOut_->cancel();
    }
    if (worker_.joinable()) worker_.join();
    {
      std::lock_guard<std::mutex> lock(outMutex_);
      currentSessionId_.clear();
    }
  }

 private:
  void emitState(const std::string& state, const std::string& sessionId) {
    std::ostringstream os;
    os << "{\"event\":\"state\",\"sessionId\":" << json::escape(sessionId)
       << ",\"state\":" << json::escape(state) << '}';
    emitJsonLine(os.str());
  }

  void emitError(const std::string& sessionId, const std::string& message) {
    std::ostringstream os;
    os << "{\"event\":\"error\",\"sessionId\":" << json::escape(sessionId)
       << ",\"message\":" << json::escape(message) << '}';
    emitJsonLine(os.str());
  }

  void emitTelemetry(const PlayJob& job, const DecodedStreamInfo& info, uint64_t durationMs,
                     const CoreAudioOpenFacts* caFacts, uint32_t outSampleRate, bool bitPerfect,
                     bool dopActive, uint64_t positionMs) {
    const auto t = dsp_.getTelemetry();
    std::ostringstream os;
    os << "{\"event\":\"telemetry\",\"sessionId\":" << json::escape(job.sessionId)
       << ",\"backend\":" << json::escape(job.outputMode == "lpcm-stream" ? "upnp" : "coreaudio")
       << ",\"deviceName\":" << json::escape(caFacts ? caFacts->deviceName : "UPnP Renderer")
       << ",\"inputFormat\":" << json::escape(info.formatLabel +
                                              (info.sourceBitsPerSample > 0
                                                   ? (" " + std::to_string(info.sourceBitsPerSample) + "-bit / ")
                                                   : " / ") +
                                              std::to_string(info.sourceSampleRateHz) + " Hz")
       << ",\"outputFormat\":" << json::escape(
              job.outputMode == "lpcm-stream"
                  ? ((job.lpcmFormat == "flac" ? "24-bit FLAC / " : "24-bit LPCM / ") + std::to_string(outSampleRate) + " Hz")
                  : (dopActive
                         ? ("DoP DSD (" + std::to_string(outSampleRate) + " Hz Integer)")
                         : ((caFacts && caFacts->integerModeActive ? "CoreAudio Integer " : "CoreAudio Float ") +
                            std::to_string(caFacts ? caFacts->bitsPerChannel : 32) + "-bit / " +
                            std::to_string(outSampleRate) + " Hz")))
       << ",\"inputSampleRateHz\":" << info.sourceSampleRateHz
       << ",\"outputSampleRateHz\":" << outSampleRate
       << ",\"sourceBitsPerSample\":" << info.sourceBitsPerSample
       << ",\"outputBitsPerSample\":" << (job.outputMode == "lpcm-stream" ? 24U : (caFacts ? caFacts->bitsPerChannel : 32U))
       << ",\"sourceIsLossless\":" << (info.isLossless ? "true" : "false")
       << ",\"durationMs\":" << durationMs
       << ",\"positionMs\":" << positionMs
       << ",\"bitPerfect\":" << (bitPerfect ? "true" : "false")
       << ",\"exclusiveActive\":" << ((caFacts && caFacts->exclusiveActive) ? "true" : "false")
       << ",\"integerModeActive\":" << ((caFacts && caFacts->integerModeActive) ? "true" : "false")
       << ",\"dopActive\":" << (dopActive ? "true" : "false")
       << ",\"peqActive\":" << ((dopActive ? false : t.peqActive) ? "true" : "false")
       << ",\"loudnessActive\":" << ((dopActive ? false : t.loudnessActive) ? "true" : "false")
       << ",\"studioToneActive\":" << ((dopActive ? false : t.studioToneActive) ? "true" : "false")
       << ",\"convolutionActive\":" << ((dopActive ? false : t.convolutionActive) ? "true" : "false")
       << ",\"roomCorrectionActive\":" << ((dopActive ? false : t.roomCorrectionActive) ? "true" : "false")
       << ",\"roomCorrectionDesignDigest\":" << (t.roomCorrectionDesignDigest.empty() ? "null" : json::escape(t.roomCorrectionDesignDigest))
       << ",\"roomCorrectionExecutionDigest\":" << (t.roomCorrectionExecutionDigest.empty() ? "null" : json::escape(t.roomCorrectionExecutionDigest))
       << ",\"roomCorrectionFixedLatencyFrames\":" << t.roomCorrectionFixedLatencyFrames
       << ",\"appliedHeadroomDb\":" << json::formatDouble(dopActive ? 0.0 : t.appliedHeadroomDb)
       << ",\"appliedLevelingDb\":" << json::formatDouble(dopActive ? 0.0 : t.appliedLevelingDb)
       << ",\"limiterReductionDb\":" << json::formatDouble(dopActive ? 0.0 : t.limiterReductionDb)
       << ",\"peakDbLeft\":" << json::formatDouble(t.peakDbLeft)
       << ",\"peakDbRight\":" << json::formatDouble(t.peakDbRight)
       << ",\"clippedSamples\":" << t.clippedSamples << '}';
    emitJsonLine(os.str());
  }

  void runPlaybackLoop(PlayJob initialJob) {
    CoreAudioOutput sharedCaOut;
    CoreAudioOpenFacts sharedCaFacts{};
    bool caStarted = false;

    struct SharedCaGuard {
      AudioEngineDaemon* self;
      CoreAudioOutput* ca;
      ~SharedCaGuard() {
        {
          std::lock_guard<std::mutex> lock(self->outMutex_);
          self->activeCoreAudio_ = nullptr;
        }
        ca->close();
      }
    } caGuard{this, &sharedCaOut};

    std::optional<PlayJob> currentJob = std::move(initialJob);
    while (currentJob.has_value() && !stopFlag_.load(std::memory_order_acquire) &&
           !gTerminateRequested.load(std::memory_order_acquire)) {
      const PlayJob job = std::move(*currentJob);
      currentJob.reset();

      // Audit D01: NEVER reload stale queued DSP/volume/mute settings on gapless promotion!
      // Live device state (softwareVolumeDb, pureDirect, PEQ, loudness, convolution, headroom)
      // stays authoritative in dspConfig_; only track-specific leveling & source true peak swap in.
      if (job.isQueuedNext) {
        std::lock_guard<std::mutex> lock(dspMutex_);
        const bool allowLeveling = dspConfig_.volumeLevelingEnabled &&
                                   (dspConfig_.studioTone.present || !dspConfig_.pureDirect);
        dspConfig_.volumeLevelingGainDb = allowLeveling ? job.trackLevelingGainDb : 0.0;
        dspConfig_.hasSourceTruePeak = job.hasTrackSourceTruePeak;
        dspConfig_.sourceTruePeakDb = job.trackSourceTruePeakDb;
        dsp_.updateConfig(dspConfig_);
      }
      {
        std::lock_guard<std::mutex> lock(outMutex_);
        currentSessionId_ = job.sessionId;
      }

      const bool naturalEnd = runSingleTrack(job, sharedCaOut, sharedCaFacts, caStarted);
      if (!naturalEnd || stopFlag_.load(std::memory_order_acquire) || gTerminateRequested.load(std::memory_order_acquire)) {
        break;
      }

      // Check if a Gapless next track was queued before draining the CoreAudio ring!
      {
        std::lock_guard<std::mutex> lock(outMutex_);
        if (nextGaplessJob_.has_value()) {
          currentJob = std::move(nextGaplessJob_);
          nextGaplessJob_.reset();
        }
      }

      if (currentJob.has_value()) {
        // Audit D03: Emit explicit atomic gapless promotion event so adapter & queue controller
        // promote B cleanly without tearing down control or double-starting B!
        if (!stopFlag_.load(std::memory_order_acquire) && !gTerminateRequested.load(std::memory_order_acquire)) {
          std::ostringstream os;
          os << "{\"event\":\"track_promoted\",\"fromSessionId\":" << json::escape(job.sessionId)
             << ",\"toSessionId\":" << json::escape(currentJob->sessionId) << '}';
          emitJsonLine(os.str());
        }
      } else {
        // No Gapless next track: drain CoreAudio ring buffer cleanly while keeping telemetry & seek alive!
        if (job.outputMode == "coreaudio" && sharedCaOut.isOpen()) {
          if (!caStarted && sharedCaOut.bufferedFrames() > 0) {
            sharedCaOut.start();
            caStarted = true;
          }
          while (!stopFlag_.load(std::memory_order_acquire) &&
                 !gTerminateRequested.load(std::memory_order_acquire) &&
                 !sharedCaOut.hasHardwareError() &&
                 sharedCaOut.bufferedFrames() > 0) {
            std::this_thread::sleep_for(std::chrono::milliseconds(15));
          }
          // Wait ~25ms for final HAL DMA buffer to finish playing out cleanly
          if (!stopFlag_.load(std::memory_order_acquire)) {
            std::this_thread::sleep_for(std::chrono::milliseconds(25));
          }
        }
        if (!stopFlag_.load(std::memory_order_acquire) && !gTerminateRequested.load(std::memory_order_acquire)) {
          std::ostringstream os;
          os << "{\"event\":\"ended\",\"sessionId\":" << json::escape(job.sessionId) << '}';
          emitJsonLine(os.str());
        }
      }
    }
  }

  // Returns true on natural EOF, false on stop/error.
  bool runSingleTrack(const PlayJob& job, CoreAudioOutput& caOut, CoreAudioOpenFacts& caFacts, bool& startedAudio) {
    emitState("preparing", job.sessionId);

    auto decoder = std::make_unique<AudioDecoder>();
    {
      std::lock_guard<std::mutex> lock(outMutex_);
      activeDecoder_ = decoder.get();
    }
    struct DecoderGuard {
      AudioEngineDaemon* self;
      ~DecoderGuard() {
        std::lock_guard<std::mutex> lock(self->outMutex_);
        self->activeDecoder_ = nullptr;
      }
    } decGuard{this};

    std::string err;
    if (!decoder->openLoopbackUrl(job.mediaUrl, job.formatHint, err, job.localFilePath, job.ffmpegPath, job.startPositionMs)) {
      if (!stopFlag_.load(std::memory_order_acquire)) emitError(job.sessionId, err);
      return false;
    }

    if (job.startPositionMs > 0 || job.endPositionMs > 0) {
      decoder->setSegmentBounds(job.startPositionMs, job.endPositionMs);
    }

    const auto info = decoder->info();
    const uint64_t trackDurationMs = decoder->effectiveDurationMs();

    auto wantDopNow = [&]() -> bool {
      std::lock_guard<std::mutex> lock(dspMutex_);
      // 统一校验 DoP 条件：排除软件音量衰减、房间校正、Pro Studio Tone 以及 Direct Source 独立音量平衡
      return shouldUseDopForDsp(dspConfig_, job.outputMode == "coreaudio", info.isDsd,
                                job.dopEnabled, info.dopSampleRateHz, job.maxSampleRateHz);
    };

    DopNegotiationState dopState;
    bool useDop = shouldAttemptDop(dopState, wantDopNow());
    uint32_t desiredRate = useDop
                               ? info.dopSampleRateHz
                               : applySampleRateCap(info.pcmSampleRateHz, job.maxSampleRateHz);

    LpcmStreamOutput lpcmOut;
    uint32_t actualOutRate = desiredRate;
    bool activeDop = false;
    bool reusedCoreAudioDevice = false;

    auto openOrReuseCoreAudio = [&](bool dopFlag, uint32_t rateHz) -> bool {
      CoreAudioOpenRequest caReq;
      caReq.deviceUid = job.deviceUid;
      caReq.targetSampleRateHz = rateHz;
      caReq.exclusiveMode = job.exclusiveMode;
      caReq.integerMode = job.integerMode;
      caReq.dopMode = dopFlag;
      caReq.resyncDelayMs = job.resyncDelayMs;

      if (caOut.matchesOpenFormat(caReq)) {
        // True Gapless reuse: zero stop, zero Hog Mode release, zero DAC relay click!
        caFacts = caOut.facts();
        actualOutRate = caFacts.actualSampleRateHz;
        activeDop = caFacts.dopActive;
        reusedCoreAudioDevice = true;
        return true;
      }

      reusedCoreAudioDevice = false;

      {
        std::lock_guard<std::mutex> lock(outMutex_);
        activeCoreAudio_ = nullptr;
      }
      caOut.close();
      startedAudio = false;
      if (!caOut.open(caReq, caFacts, err)) {
        emitError(job.sessionId, err);
        return false;
      }
      actualOutRate = caFacts.actualSampleRateHz;
      activeDop = caFacts.dopActive;
      {
        std::lock_guard<std::mutex> lock(outMutex_);
        activeCoreAudio_ = &caOut;
      }
      return true;
    };

    if (job.outputMode == "coreaudio") {
      if (!openOrReuseCoreAudio(useDop, desiredRate)) return false;
      recordDopNegotiationOutcome(dopState, useDop, activeDop);
      if (useDop && !activeDop) {
        // DAC declined DoP -> switch once to PCM target rate (no infinite reopen loop!)
        useDop = false;
        const uint32_t pcmDesired = applySampleRateCap(info.pcmSampleRateHz, job.maxSampleRateHz);
        if (actualOutRate != pcmDesired) {
          desiredRate = pcmDesired;
          if (!openOrReuseCoreAudio(false, desiredRate)) return false;
        }
      }
    } else {
      // Close any previously open CoreAudio handle if switching to UPnP
      if (caOut.isOpen()) {
        std::lock_guard<std::mutex> lock(outMutex_);
        activeCoreAudio_ = nullptr;
        caOut.close();
        startedAudio = false;
      }
      const uint64_t segDurationMs = trackDurationMs;
      const uint64_t estFrames = (segDurationMs > 0)
                                     ? static_cast<uint64_t>(std::llround(
                                           static_cast<double>(segDurationMs) * static_cast<double>(desiredRate) / 1000.0))
                                     : 0ULL;
      const auto streamFmt = (job.lpcmFormat == "flac") ? LpcmStreamFormat::Flac : LpcmStreamFormat::Wav;
      if (!lpcmOut.open(job.lpcmPort, job.lpcmStreamId, desiredRate, estFrames, streamFmt, err)) {
        emitError(job.sessionId, err);
        return false;
      }
      {
        std::lock_guard<std::mutex> lock(outMutex_);
        activeLpcmOut_ = &lpcmOut;
      }
      actualOutRate = desiredRate;
    }

    struct LpcmGuard {
      AudioEngineDaemon* self;
      LpcmStreamOutput* lpcm;
      ~LpcmGuard() {
        {
          std::lock_guard<std::mutex> lock(self->outMutex_);
          self->activeLpcmOut_ = nullptr;
        }
        lpcm->close();
      }
    } lpcmGuard{this, &lpcmOut};

    MasteringResampler64 resampler;
    if (!activeDop) {
      resampler.configure(info.pcmSampleRateHz, actualOutRate);
      // 同采样率无缝切歌且复用同一 CoreAudio 设备时保留 IIR/卷积/保护器状态，避免曲目边界瞬态断裂
      const bool preserveGaplessDspState =
          job.isQueuedNext && reusedCoreAudioDevice && dsp_.isPreparedForSampleRate(actualOutRate);
      if (!preserveGaplessDspState) {
        dsp_.prepare(actualOutRate);
        dsp_.resetState();
      }
    }

    constexpr size_t kChunkFrames = 1024; // ~23 ms @ 44.1k -> ultra-low-latency PEQ/Loudness tuning!
    std::vector<double> bufL(kChunkFrames);
    std::vector<double> bufR(kChunkFrames);
    std::vector<double> resL;
    std::vector<double> resR;
    std::vector<uint8_t> wireBytes(kChunkFrames * 16);
    std::vector<int32_t> dopBuf(kChunkFrames * 2);

    auto lastEmit = std::chrono::steady_clock::now();
    uint64_t baseSeekMs = 0;
    uint64_t playedAtSeek = (job.outputMode == "coreaudio") ? caOut.framesPlayed() : 0;
    bool lpcmPaceStarted = false;
    bool lpcmWasBurstCache = lpcmBurstCache_.load(std::memory_order_acquire);
    auto lpcmPaceOrigin = std::chrono::steady_clock::now();
    uint64_t lpcmFramesSent = 0;
    uint64_t lpcmPaceBaseFrames = 0;
    // Lead buffer for UPnP lpcm-stream: >= 1.5s AND >= 524 KiB (clears MPD's 400 KiB buffer_before_play
    // immediately at 44.1 kHz while capping huge renderer RAM caches like Aurender N200 to ~1.5-2.0s so
    // live 64-bit DSP & A/B compare respond smoothly mid-track instead of finishing the whole track in <1s!).
    const uint64_t lpcmLeadFrames =
        (actualOutRate > 0)
            ? std::max<uint64_t>((static_cast<uint64_t>(actualOutRate) * 3ULL) / 2ULL, 524288ULL / 6ULL)
            : 88200ULL;

    auto computeCurrentBitPerfect = [&]() -> bool {
      if (activeDop) return true;
      if (job.outputMode == "coreaudio") {
        const bool isFloat = (caFacts.wireFormat == HalWireFormat::Float32);
        return dsp_.isBitPerfectOutput(isFloat, info.sourceBitsPerSample, caFacts.bitsPerChannel, info.isLossless) &&
               !resampler.active() && caFacts.exclusiveActive && caFacts.integerModeActive &&
               caFacts.actualSampleRateHz == info.sourceSampleRateHz && !info.isDsd;
      }
      // UPnP lpcm-stream always quantizes to 24-bit packed LPCM: 32-bit or lossy sources are NOT bit-perfect!
      return dsp_.isBitPerfectOutput(false, info.sourceBitsPerSample, 24U, info.isLossless) &&
             !resampler.active() && !info.isDsd;
    };

    auto currentPosMs = [&]() -> uint64_t {
      if (job.outputMode == "coreaudio" && actualOutRate > 0) {
        const uint64_t curPlayed = caOut.framesPlayed();
        const uint64_t delta = (curPlayed >= playedAtSeek) ? (curPlayed - playedAtSeek) : 0;
        return baseSeekMs + (delta * 1000ULL) / actualOutRate;
      }
      return decoder->currentPositionMs();
    };

    auto pushProcessedBlock = [&](double* procL, double* procR, size_t procFrames) -> bool {
      if (procFrames == 0) return true;

      if (job.outputMode != "coreaudio") {
        // Real-time 1.0x pacing BEFORE DSP so every frame is processed with the very latest live DSP parameters
        // right before it enters the renderer's ~1.5-2.0s playback buffer; when lpcmBurstCache_ is enabled
        // ("整曲预缓存 / 发烧静默"), un-pace immediately to burst-fill Aurender N200's SSD/RAM cache at full LAN speed!
        const bool burstNow = lpcmBurstCache_.load(std::memory_order_acquire);
        if (!burstNow) {
          if (!lpcmPaceStarted || lpcmWasBurstCache) {
            lpcmPaceStarted = true;
            lpcmPaceOrigin = std::chrono::steady_clock::now();
            lpcmPaceBaseFrames = lpcmFramesSent;
          }
          const uint64_t sinceBase =
              (lpcmFramesSent >= lpcmPaceBaseFrames) ? (lpcmFramesSent - lpcmPaceBaseFrames) : 0ULL;
          if (actualOutRate > 0 && sinceBase > lpcmLeadFrames) {
            const uint64_t pacedFrames = sinceBase - lpcmLeadFrames;
            const auto targetElapsed = std::chrono::microseconds(
                (pacedFrames * 1000000ULL) / static_cast<uint64_t>(actualOutRate));
            while (!stopFlag_.load(std::memory_order_acquire) &&
                   !gTerminateRequested.load(std::memory_order_acquire) &&
                   !lpcmBurstCache_.load(std::memory_order_acquire)) {
              if (paused_.load(std::memory_order_acquire)) {
                const auto pt0 = std::chrono::steady_clock::now();
                std::this_thread::sleep_for(std::chrono::milliseconds(15));
                lpcmPaceOrigin += (std::chrono::steady_clock::now() - pt0);
                continue;
              }
              const auto now = std::chrono::steady_clock::now();
              const auto elapsed = now - lpcmPaceOrigin;
              if (elapsed >= targetElapsed) break;
              const auto remainUs =
                  std::chrono::duration_cast<std::chrono::microseconds>(targetElapsed - elapsed);
              std::this_thread::sleep_for(std::min(remainUs, std::chrono::microseconds(15000)));
            }
            if (stopFlag_.load(std::memory_order_acquire) ||
                gTerminateRequested.load(std::memory_order_acquire)) {
              return false;
            }
          }
        }
        lpcmWasBurstCache = lpcmBurstCache_.load(std::memory_order_acquire);
      }

      dsp_.processInPlace(procL, procR, procFrames);

      if (job.outputMode == "coreaudio") {
        size_t bytesPerFrame = 8;
        if (caFacts.wireFormat == HalWireFormat::Int32 || caFacts.wireFormat == HalWireFormat::Int24In32Lo) {
          wireBytes.resize(procFrames * 8);
          dsp_.quantizeToS32(procL, procR, procFrames, reinterpret_cast<int32_t*>(wireBytes.data()),
                             caFacts.bitsPerChannel);
          bytesPerFrame = 8;
        } else if (caFacts.wireFormat == HalWireFormat::Int24Packed) {
          wireBytes.resize(procFrames * 6);
          dsp_.quantizeToS24Packed(procL, procR, procFrames, wireBytes.data());
          bytesPerFrame = 6;
        } else if (caFacts.wireFormat == HalWireFormat::Int16) {
          wireBytes.resize(procFrames * 4);
          dsp_.quantizeToS16(procL, procR, procFrames, reinterpret_cast<int16_t*>(wireBytes.data()));
          bytesPerFrame = 4;
        } else {
          wireBytes.resize(procFrames * 8);
          dsp_.quantizeToF32(procL, procR, procFrames, reinterpret_cast<float*>(wireBytes.data()));
          bytesPerFrame = 8;
        }

        size_t written = 0;
        while (written < procFrames && !stopFlag_.load(std::memory_order_acquire) &&
               !gTerminateRequested.load(std::memory_order_acquire)) {
          if (caOut.hasHardwareError()) {
            emitError(job.sessionId, "音频硬件输出流发生异常中断");
            return false;
          }
          // Remain responsive to Seek while waiting for ring space or paused!
          if (seekPendingMs_.load(std::memory_order_acquire) >= 0) return true;
          if (paused_.load(std::memory_order_acquire)) {
            std::this_thread::sleep_for(std::chrono::milliseconds(10));
            continue;
          }
          const size_t n = caOut.writeInterleavedBytes(wireBytes.data() + written * bytesPerFrame, procFrames - written);
          written += n;
          if (written < procFrames) std::this_thread::sleep_for(std::chrono::milliseconds(4));
        }
        return true;
      }

      wireBytes.resize(procFrames * 6);
      dsp_.quantizeToS24Packed(procL, procR, procFrames, wireBytes.data());
      const auto writeStart = std::chrono::steady_clock::now();
      if (!lpcmOut.writeS24Packed(wireBytes.data(), procFrames)) {
        if (!stopFlag_.load(std::memory_order_acquire)) {
          emitError(job.sessionId, "UPnP 音频流下游已断开");
        }
        return false;
      }
      const auto writeDur = std::chrono::steady_clock::now() - writeStart;
      // If downstream renderer paused externally (TCP backpressure > 300ms), shift pacing origin so resume won't burst.
      if (writeDur > std::chrono::milliseconds(300)) {
        lpcmPaceOrigin += writeDur;
      }
      lpcmFramesSent += procFrames;
      return true;
    };

    emitState("playing", job.sessionId);
    emitTelemetry(job, info, trackDurationMs, job.outputMode == "coreaudio" ? &caFacts : nullptr,
                  actualOutRate, computeCurrentBitPerfect(), activeDop, baseSeekMs);

    bool hitEof = false;
    while (!stopFlag_.load(std::memory_order_acquire) && !gTerminateRequested.load(std::memory_order_acquire)) {
      if (job.outputMode == "coreaudio" && caOut.hasHardwareError()) {
        emitError(job.sessionId, "音频硬件输出流发生异常中断");
        return false;
      }

      // Live Pure Direct <-> DSP switch on DSD source: cleanly reconfigure DoP <-> 64-bit FIR PCM at current position!
      // Remembers DoP fallback per device/config so a non-DoP DAC never loops re-opens!
      if (job.outputMode == "coreaudio" && info.isDsd) {
        const bool shouldDop = shouldAttemptDop(dopState, wantDopNow());
        if (shouldDop != activeDop) {
          const uint64_t resumePos = currentPosMs();
          useDop = shouldDop;
          desiredRate = useDop ? info.dopSampleRateHz : applySampleRateCap(info.pcmSampleRateHz, job.maxSampleRateHz);
          if (!openOrReuseCoreAudio(useDop, desiredRate)) return false;
          recordDopNegotiationOutcome(dopState, useDop, activeDop);
          if (useDop && !activeDop) {
            useDop = false;
            const uint32_t pcmDesired = applySampleRateCap(info.pcmSampleRateHz, job.maxSampleRateHz);
            if (actualOutRate != pcmDesired) {
              desiredRate = pcmDesired;
              if (!openOrReuseCoreAudio(false, desiredRate)) return false;
            }
          }
          decoder->seekMs(resumePos);
          baseSeekMs = resumePos;
          playedAtSeek = caOut.framesPlayed();
          if (!activeDop) {
            resampler.configure(info.pcmSampleRateHz, actualOutRate);
            dsp_.prepare(actualOutRate);
            dsp_.resetState();
          }
          emitTelemetry(job, info, trackDurationMs, &caFacts, actualOutRate, computeCurrentBitPerfect(), activeDop, baseSeekMs);
        }
      }

      const int64_t seekReq = seekPendingMs_.exchange(-1, std::memory_order_acq_rel);
      if (seekReq >= 0) {
        if (decoder->seekMs(static_cast<uint64_t>(seekReq))) {
          if (job.outputMode == "coreaudio") {
            caOut.flushRing();
            playedAtSeek = caOut.framesPlayed();
          }
          baseSeekMs = static_cast<uint64_t>(seekReq);
          resampler.reset();
          dsp_.resetState();
          // Emit immediate telemetry even when paused so UI progress bar updates instantaneously!
          emitTelemetry(job, info, trackDurationMs, job.outputMode == "coreaudio" ? &caFacts : nullptr,
                        actualOutRate, computeCurrentBitPerfect(), activeDop, baseSeekMs);
        }
      }

      if (paused_.load(std::memory_order_acquire)) {
        const auto pt0 = std::chrono::steady_clock::now();
        std::this_thread::sleep_for(std::chrono::milliseconds(15));
        if (lpcmPaceStarted) {
          lpcmPaceOrigin += (std::chrono::steady_clock::now() - pt0);
        }
        continue;
      }

      // Keep post-DSP ring buffer near ~75 ms for ultra-snappy <80 ms real-time PEQ/Loudness tuning!
      if (job.outputMode == "coreaudio" && caOut.bufferedFrames() >= caOut.targetPrefillFrames()) {
        if (!startedAudio) {
          if (!caOut.start()) {
            emitError(job.sessionId, "启动 CoreAudio 硬件输出失败");
            return false;
          }
          startedAudio = true;
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(6));
      } else {
        if (activeDop) {
          const size_t got = decoder->readDopS32Frames(dopBuf.data(), kChunkFrames);
          if (got == 0) {
            hitEof = true;
            break;
          }
          if (caFacts.wireFormat == HalWireFormat::Int32 || caFacts.wireFormat == HalWireFormat::Int24In32Lo) {
            size_t written = 0;
            while (written < got && !stopFlag_.load(std::memory_order_acquire)) {
              if (seekPendingMs_.load(std::memory_order_acquire) >= 0) break;
              if (paused_.load(std::memory_order_acquire)) {
                std::this_thread::sleep_for(std::chrono::milliseconds(10));
                continue;
              }
              const size_t n = caOut.writeInterleavedBytes(
                  reinterpret_cast<const uint8_t*>(dopBuf.data() + written * 2), got - written);
              written += n;
              if (written < got) std::this_thread::sleep_for(std::chrono::milliseconds(4));
            }
          } else if (caFacts.wireFormat == HalWireFormat::Int24Packed) {
            wireBytes.resize(got * 6);
            for (size_t i = 0; i < got * 2; ++i) {
              const uint32_t w = static_cast<uint32_t>(dopBuf[i]);
              wireBytes[i * 3 + 0] = static_cast<uint8_t>((w >> 8) & 0xFF);
              wireBytes[i * 3 + 1] = static_cast<uint8_t>((w >> 16) & 0xFF);
              wireBytes[i * 3 + 2] = static_cast<uint8_t>((w >> 24) & 0xFF);
            }
            size_t written = 0;
            while (written < got && !stopFlag_.load(std::memory_order_acquire)) {
              if (seekPendingMs_.load(std::memory_order_acquire) >= 0) break;
              if (paused_.load(std::memory_order_acquire)) {
                std::this_thread::sleep_for(std::chrono::milliseconds(10));
                continue;
              }
              const size_t n = caOut.writeInterleavedBytes(wireBytes.data() + written * 6, got - written);
              written += n;
              if (written < got) std::this_thread::sleep_for(std::chrono::milliseconds(4));
            }
          }
        } else {
          const size_t got = decoder->readDoubleFrames(bufL.data(), bufR.data(), kChunkFrames);
          if (got == 0) {
            hitEof = true;
            break;
          }

          double* procL = bufL.data();
          double* procR = bufR.data();
          size_t procFrames = got;

          if (resampler.active()) {
            resampler.process(bufL.data(), bufR.data(), got, resL, resR);
            procL = resL.data();
            procR = resR.data();
            procFrames = resL.size();
          }

          if (!pushProcessedBlock(procL, procR, procFrames)) return false;
        }

        if (job.outputMode == "coreaudio" && !startedAudio && caOut.bufferedFrames() >= caOut.startupPrefillFrames()) {
          if (!caOut.start()) {
            emitError(job.sessionId, "启动 CoreAudio 硬件输出失败");
            return false;
          }
          startedAudio = true;
        }
      }

      const auto now = std::chrono::steady_clock::now();
      if (now - lastEmit >= std::chrono::milliseconds(200)) {
        lastEmit = now;
        emitTelemetry(job, info, trackDurationMs, job.outputMode == "coreaudio" ? &caFacts : nullptr,
                      actualOutRate, computeCurrentBitPerfect(), activeDop, currentPosMs());
      }
    }

    // Natural EOF: flush MasteringResampler64 tail AND drain PartitionedConvolver64 tail (when not gapless-chaining!)
    if (hitEof && !activeDop && !stopFlag_.load(std::memory_order_acquire) && !gTerminateRequested.load(std::memory_order_acquire)) {
      if (resampler.active()) {
        resampler.flush(resL, resR);
        if (!resL.empty()) {
          if (!pushProcessedBlock(resL.data(), resR.data(), resL.size())) return false;
        }
      }
      bool hasQueuedNext = false;
      {
        std::lock_guard<std::mutex> lock(outMutex_);
        hasQueuedNext = nextGaplessJob_.has_value();
      }
      // 无下一首无缝队列时冲刷卷积器完整延迟与尾音；若正在无缝衔接则由下一首连续喂入以防插入静音缝隙
      const size_t drainFrames = (job.outputMode == "coreaudio" && hasQueuedNext)
                                     ? 0
                                     : std::max(dsp_.latencyFrames(), dsp_.tailDrainFrames());
      if (drainFrames > 0) {
        std::vector<double> zL(kChunkFrames, 0.0), zR(kChunkFrames, 0.0);
        size_t remaining = drainFrames;
        while (remaining > 0 && !stopFlag_.load(std::memory_order_acquire) &&
               !gTerminateRequested.load(std::memory_order_acquire)) {
          const size_t take = std::min(remaining, kChunkFrames);
          std::fill(zL.begin(), zL.begin() + static_cast<ptrdiff_t>(take), 0.0);
          std::fill(zR.begin(), zR.begin() + static_cast<ptrdiff_t>(take), 0.0);
          if (!pushProcessedBlock(zL.data(), zR.data(), take)) return false;
          remaining -= take;
        }
      }
      if (job.outputMode == "lpcm-stream") {
        lpcmOut.finish();
      }
    }

    return hitEof;
  }

  std::mutex dspMutex_;
  DspConfig dspConfig_;
  DspPipeline64 dsp_;

  std::mutex outMutex_;
  CoreAudioOutput* activeCoreAudio_ = nullptr;
  AudioDecoder* activeDecoder_ = nullptr;
  LpcmStreamOutput* activeLpcmOut_ = nullptr;
  std::string currentSessionId_;
  std::optional<PlayJob> nextGaplessJob_;

  std::atomic<bool> stopFlag_{false};
  std::atomic<bool> paused_{false};
  std::atomic<bool> lpcmBurstCache_{false};
  std::atomic<int64_t> seekPendingMs_{-1};
  std::thread worker_;
};

int runAnalyzeLoudness(int argc, char** argv) {
  const std::string filePath(argv[2]);
  uint64_t startMs = 0;
  uint64_t endMs = 0;
  std::string ffmpegPath;
  for (int i = 3; i + 1 < argc; i += 2) {
    const std::string flag(argv[i]);
    const std::string val(argv[i + 1]);
    if (flag == "--start-ms") {
      try { startMs = std::stoull(val); } catch (...) {}
    } else if (flag == "--end-ms") {
      try { endMs = std::stoull(val); } catch (...) {}
    } else if (flag == "--ffmpeg") {
      ffmpegPath = val;
    }
  }

  AudioDecoder dec;
  std::string err;
  // 传入 startMs 令 FFmpeg 管道一步到位定位 CUE 起点，避免先开 0ms 再 seek 二次拉起 FFmpeg
  if (!dec.openLocalFile(filePath, err, ffmpegPath, startMs)) {
    std::cout << "{\"ok\":false,\"error\":" << json::escape(err) << "}\n";
    return 1;
  }
  if (startMs > 0 || endMs > 0) {
    dec.setSegmentBounds(startMs, endMs);
  }
  const auto info = dec.info();
  EbuR128Analyzer analyzer(info.pcmSampleRateHz, info.channels == 1);
  constexpr size_t kChunk = 8192;
  std::vector<double> l(kChunk), r(kChunk);
  while (!gTerminateRequested.load(std::memory_order_acquire)) {
    const size_t n = dec.readDoubleFrames(l.data(), r.data(), kChunk);
    if (n == 0) break;
    analyzer.process(l.data(), r.data(), n);
  }
  const auto res = analyzer.finalize();
  const uint64_t durMs = (info.pcmSampleRateHz > 0)
                             ? (res.totalFrames * 1000ULL) / info.pcmSampleRateHz
                             : dec.effectiveDurationMs();
  std::cout << "{\"ok\":true,\"integratedLufs\":" << json::formatDouble(res.integratedLufs)
            << ",\"truePeakDbtp\":" << json::formatDouble(res.truePeakDbtp)
            << ",\"sampleRateHz\":" << info.sourceSampleRateHz
            << ",\"channels\":" << info.channels
            << ",\"durationMs\":" << durMs
            << ",\"blockHistogram\":[";
  for (size_t i = 0; i < res.blockHistogram.size(); ++i) {
    if (i > 0) std::cout << ',';
    std::cout << '[' << res.blockHistogram[i].first << ',' << res.blockHistogram[i].second << ']';
  }
  std::cout << "]}\n";
  return 0;
}

int runInspectIr(const std::string& wavPath) {
  WavIrData ir;
  std::string err;
  if (!loadWavImpulseResponse(wavPath, ir, err)) {
    std::cout << "{\"ok\":false,\"error\":" << json::escape(err) << "}\n";
    return 1;
  }
  std::cout << "{\"ok\":true,\"sampleRateHz\":" << ir.sampleRateHz
            << ",\"channels\":" << ir.channels
            << ",\"frames\":" << ir.ll.size()
            << ",\"maxFreqGainDb\":" << json::formatDouble(ir.maxFreqGainDb) << "}\n";
  return 0;
}

} // namespace
} // namespace mousa::audio

int main(int argc, char** argv) {
  std::signal(SIGPIPE, SIG_IGN);
  {
    // 使用 sigaction 且不设 SA_RESTART，确保 SIGTERM/SIGINT 立刻打断阻塞 stdin 读并释放 CoreAudio Hog Mode
    struct sigaction sa{};
    sa.sa_handler = mousa::audio::handleSignal;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = 0;
    ::sigaction(SIGTERM, &sa, nullptr);
    ::sigaction(SIGINT, &sa, nullptr);
  }

  if (argc >= 2) {
    const std::string arg1(argv[1]);
    if (arg1 == "--list-devices") {
      const auto devices = mousa::audio::listCoreAudioOutputDevices();
      std::cout << "{\"ok\":true,\"version\":" << mousa::json::escape(mousa::audio::kEngineVersion)
                << ",\"devices\":" << mousa::audio::serializeDevicesJson(devices) << "}\n";
      return 0;
    }
    if (arg1 == "--analyze-loudness" && argc >= 3) {
      return mousa::audio::runAnalyzeLoudness(argc, argv);
    }
    if (arg1 == "--inspect-ir" && argc >= 3) {
      return mousa::audio::runInspectIr(argv[2]);
    }
  }

  mousa::audio::AudioEngineDaemon daemon;
  mousa::audio::emitJsonLine(std::string("{\"event\":\"ready\",\"version\":") +
                             mousa::json::escape(mousa::audio::kEngineVersion) + "}");

  std::string stdinBuf;
  std::string line;
  while (!mousa::audio::gTerminateRequested.load(std::memory_order_acquire) &&
         mousa::audio::readStdinLineInterruptible(stdinBuf, line)) {
    if (line.empty()) continue;
    mousa::json::Value cmd;
    mousa::json::Parser parser(line);
    if (!parser.parse(cmd) || !cmd.isObject()) continue;
    const auto* opVal = cmd.get("op");
    if (!opVal || !opVal->isString()) continue;
    const std::string op = opVal->asString();

    if (op == "ping") {
      mousa::audio::emitJsonLine("{\"event\":\"pong\"}");
    } else if (op == "list_devices") {
      const auto devices = mousa::audio::listCoreAudioOutputDevices();
      mousa::audio::emitJsonLine("{\"event\":\"devices\",\"devices\":" +
                                 mousa::audio::serializeDevicesJson(devices) + "}");
    } else if (op == "play") {
      daemon.handlePlay(cmd);
    } else if (op == "queue_next") {
      daemon.handleQueueNext(cmd);
    } else if (op == "update_queued_leveling") {
      daemon.handleUpdateQueuedLeveling(cmd);
    } else if (op == "cancel_next") {
      daemon.handleCancelNext();
    } else if (op == "update_dsp") {
      daemon.handleUpdateDsp(cmd);
    } else if (op == "pause") {
      daemon.handlePause();
    } else if (op == "resume") {
      daemon.handleResume();
    } else if (op == "seek") {
      const auto pos = cmd.get("positionMs") ? static_cast<uint64_t>(std::max<int64_t>(0, cmd.get("positionMs")->asInt64(0))) : 0ULL;
      daemon.handleSeek(pos);
    } else if (op == "stop") {
      daemon.stopPlayback();
      mousa::audio::emitJsonLine("{\"event\":\"stopped\"}");
    } else if (op == "reset_clips") {
      daemon.handleResetClips();
    } else if (op == "shutdown") {
      daemon.stopPlayback();
      break;
    }
  }

  daemon.stopPlayback();
  return 0;
}
