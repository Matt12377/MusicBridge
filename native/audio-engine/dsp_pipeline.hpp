#pragma once

#include "pro_tone_dsp.hpp"

#include <Accelerate/Accelerate.h>
#include <AudioToolbox/AudioToolbox.h>
#include <array>
#include <atomic>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

namespace mousa::audio {

enum class PeqFilterType {
  Peaking,
  LowShelf,
  HighShelf,
  LowPass,
  HighPass,
};

enum class PeqChannel {
  Stereo,
  Left,
  Right,
};

struct PeqBandSpec {
  bool enabled = true;
  PeqFilterType type = PeqFilterType::Peaking;
  double frequencyHz = 1000.0;
  double gainDb = 0.0;
  double q = 1.0;
  PeqChannel channel = PeqChannel::Stereo;
};

struct RoomCorrectionConfig {
  bool enabled = false;
  bool bypassed = false;
  std::string designDigest;
  double fixedHeadroomDb = 0.0;
  std::vector<PeqBandSpec> leftBands;
  std::vector<PeqBandSpec> rightBands;
};

enum class LoudnessMode {
  SceneTier,
  VolumeDynamic,
};

enum class LoudnessTier {
  Off,
  Gentle,
  Night,
};

struct LoudnessCurveSpec {
  double bassFreqHz = 85.0;
  double bassGainDb = 3.0;
  double trebleFreqHz = 9500.0;
  double trebleGainDb = 1.5;
};

enum class HeadroomMode {
  Auto,
  Manual,
};

enum class DitherMode {
  Tpdf,
  Rpdf,
  None,
};

struct DspConfig {
  bool pureDirect = false;

  bool peqEnabled = false;
  std::vector<PeqBandSpec> peqBands;

  bool loudnessEnabled = false;
  LoudnessMode loudnessMode = LoudnessMode::SceneTier;
  LoudnessTier loudnessTier = LoudnessTier::Off;
  LoudnessCurveSpec gentleCurve{85.0, 3.0, 9500.0, 1.5};
  LoudnessCurveSpec nightCurve{95.0, 6.0, 9000.0, 3.0};
  double referenceVolumeDb = 0.0;
  double maxAttenuationDb = -40.0;

  HeadroomMode headroomMode = HeadroomMode::Auto;
  double manualHeadroomDb = -3.0;
  DitherMode ditherMode = DitherMode::Tpdf;

  // Effective per-track EBU R128 leveling gain (dB), pre-computed with True Peak clipping guard.
  bool volumeLevelingEnabled = false;
  double volumeLevelingGainDb = 0.0;
  // Optional measured track True Peak (dBTP) for joint leveling + EQ/convolution auto-headroom budgeting.
  double sourceTruePeakDb = 0.0;
  bool hasSourceTruePeak = false;
  double softwareVolumeDb = 0.0;

  bool convolutionEnabled = false;
  std::string convolutionIrPath;
  double convolutionPreGainDb = 0.0;

  // Mousa 7.0 Room Correction (independent L/R 64-bit TDF-II PEQ, mutually exclusive with legacy tone/conv/loudness).
  RoomCorrectionConfig roomCorrection;

  // Mousa 7.8 Unified 64-bit Pro Studio Tone (100% parity with iOS MBPhoneTone / MBPhoneAudio).
  ProToneParams studioTone;
};

struct DspTelemetry {
  double appliedHeadroomDb = 0.0;
  double appliedLevelingDb = 0.0;
  double peakDbLeft = -120.0;
  double peakDbRight = -120.0;
  double limiterReductionDb = 0.0;
  uint64_t clippedSamples = 0;
  bool convolutionActive = false;
  bool peqActive = false;
  bool loudnessActive = false;
  bool studioToneActive = false;
  bool roomCorrectionActive = false;
  std::string roomCorrectionDesignDigest;
  std::string roomCorrectionExecutionDigest;
  size_t roomCorrectionFixedLatencyFrames = 0;
};

struct BiquadCoeffs {
  double b0 = 1.0;
  double b1 = 0.0;
  double b2 = 0.0;
  double a1 = 0.0;
  double a2 = 0.0;

  bool operator==(const BiquadCoeffs& o) const noexcept {
    return b0 == o.b0 && b1 == o.b1 && b2 == o.b2 && a1 == o.a1 && a2 == o.a2;
  }
};

struct BiquadState {
  double z1 = 0.0;
  double z2 = 0.0;
  void reset() noexcept { z1 = 0.0; z2 = 0.0; }
};

BiquadCoeffs computeBiquadCoeffs(PeqFilterType type, double sampleRate, double freqHz, double gainDb, double q) noexcept;
bool isBiquadStableAndFinite(const BiquadCoeffs& c) noexcept;
double evaluateBiquadMagnitudeDb(const BiquadCoeffs& c, double sampleRate, double freqHz) noexcept;
std::string computeRoomPeqExecutionDigest(uint32_t sampleRateHz, double fixedHeadroomDb,
                                          const std::vector<BiquadCoeffs>& leftCoeffs,
                                          const std::vector<BiquadCoeffs>& rightCoeffs);

// Apple AudioToolbox Mastering-grade 64-bit stereo streaming sample-rate converter (>140 dB SNR).
class MasteringResampler64 {
 public:
  MasteringResampler64();
  ~MasteringResampler64();
  MasteringResampler64(const MasteringResampler64&) = delete;
  MasteringResampler64& operator=(const MasteringResampler64&) = delete;

  bool configure(uint32_t srcRate, uint32_t dstRate);
  bool active() const noexcept { return srcRate_ > 0 && dstRate_ > 0 && srcRate_ != dstRate_ && converter_ != nullptr; }
  void process(const double* inL, const double* inR, size_t inFrames,
               std::vector<double>& outL, std::vector<double>& outR);
  void flush(std::vector<double>& outL, std::vector<double>& outR);
  void reset();
  void close();

 private:
  static OSStatus inputDataProc(AudioConverterRef inConverter, UInt32* ioNumberDataPackets,
                                AudioBufferList* ioData, AudioStreamPacketDescription** outPacketDesc,
                                void* inUserData);
  void pullAvailable(std::vector<double>& outL, std::vector<double>& outR);

  AudioConverterRef converter_ = nullptr;
  uint32_t srcRate_ = 0;
  uint32_t dstRate_ = 0;
  std::vector<double> inInterleaved_;
  size_t inReadFrame_ = 0;
  size_t inTotalFrames_ = 0;
  std::vector<double> outInterleaved_;
  bool flushing_ = false;
};

struct WavIrData {
  uint32_t sampleRateHz = 0;
  uint32_t channels = 0; // 1 (mono), 2 (stereo LL/RR), or 4 (true-stereo LL/LR/RL/RR)
  std::vector<double> ll;
  std::vector<double> rr;
  std::vector<double> lr; // non-empty only when channels == 4
  std::vector<double> rl; // non-empty only when channels == 4
  double maxFreqGainDb = 0.0;
};

bool loadWavImpulseResponse(const std::string& path, WavIrData& out, std::string& error);
std::vector<double> resampleIrSinc(const std::vector<double>& input, uint32_t srcRate, uint32_t dstRate);
double estimateIrMaxGainDb(const WavIrData& ir);

// 64-bit IEEE double-precision uniformly partitioned FFT overlap-add convolver using Apple Accelerate vDSP.
// Supports both standard stereo (2 paths) and 4-channel True-Stereo (LL, LR, RL, RR).
class PartitionedConvolver64 {
 public:
  static constexpr size_t kBlockSize = 4096;
  static constexpr size_t kFftSize = kBlockSize * 2;
  static constexpr size_t kLog2N = 13; // 2^13 = 8192

  PartitionedConvolver64();
  ~PartitionedConvolver64();
  PartitionedConvolver64(const PartitionedConvolver64&) = delete;
  PartitionedConvolver64& operator=(const PartitionedConvolver64&) = delete;

  bool load(const std::vector<double>& irLL, const std::vector<double>& irRR,
            const std::vector<double>& irLR = {}, const std::vector<double>& irRL = {});
  void clear();
  void reset();
  bool active() const noexcept { return numPartitions_ > 0; }
  size_t tailFrames() const noexcept { return numPartitions_ > 0 ? (numPartitions_ * kBlockSize) : 0; }

  void processBlock(double* left, double* right, size_t frames);

 private:
  struct IrSpectra {
    std::vector<std::vector<double>> real;
    std::vector<std::vector<double>> imag;
  };
  struct InputFdl {
    std::vector<std::vector<double>> fdlReal;
    std::vector<std::vector<double>> fdlImag;
    std::vector<double> inputBuf;
    size_t fdlPos = 0;
  };

  void loadIrSpectra(IrSpectra& dst, const std::vector<double>& ir);
  void fftInputBlock(InputFdl& fdl);
  void macSpectra(const InputFdl& fdl, const IrSpectra& ir);
  void ifftAndOverlap(std::vector<double>& overlapBuf, std::vector<double>& outputBuf);
  void processPartitionPair();

  FFTSetupD fftSetup_ = nullptr;
  size_t numPartitions_ = 0;
  bool trueStereo_ = false;
  size_t inputFill_ = 0;
  size_t outputRead_ = 0;
  size_t outputAvail_ = 0;

  InputFdl inL_;
  InputFdl inR_;
  IrSpectra irLL_;
  IrSpectra irRR_;
  IrSpectra irLR_;
  IrSpectra irRL_;
  std::vector<double> overlapL_;
  std::vector<double> overlapR_;
  std::vector<double> outputL_;
  std::vector<double> outputR_;

  std::vector<double> workTime_;
  std::vector<double> accumReal_;
  std::vector<double> accumImag_;
};

// High-quality xoshiro256** PRNG for TPDF/RPDF dither.
class DitherRng {
 public:
  explicit DitherRng(uint64_t seed = 0x9e3779b97f4a7c15ULL);
  double nextUniform() noexcept; // [-1.0, 1.0)
  double nextTpdf() noexcept;    // triangular [-1.0, 1.0)
 private:
  uint64_t nextU64() noexcept;
  std::array<uint64_t, 4> s_{};
};

class DspPipeline64 {
 public:
  DspPipeline64();

  void prepare(uint32_t sampleRateHz);
  bool isPreparedForSampleRate(uint32_t sampleRateHz) const noexcept;
  void updateConfig(const DspConfig& config);
  void resetState();
  void resetClipCounter();

  // Returns true if any DSP stage or dither modifies the audio stream.
  bool isProcessingActive() const noexcept;
  bool isBitPerfectOutput(bool isFloatWire, uint32_t sourceBitsPerSample = 0,
                          uint32_t outputBitsPerSample = 0, bool sourceIsLossless = true) const noexcept;
  size_t latencyFrames() const noexcept;
  // 非无缝切歌 EOF 时用于完整冲刷长 IR 卷积尾音的帧数（带合理时长上限）
  size_t tailDrainFrames() const noexcept;

  // Process stereo 64-bit double buffers in place. Thread-safe with updateConfig().
  // Order strictly follows ADR-054: Leveling+Headroom -> PEQ -> Convolution -> Loudness -> Software Volume -> Meter.
  void processInPlace(double* left, double* right, size_t frames);

  // Lock-free-safe quantizers (read atomic dither/pureDirect state).
  void quantizeToS24Packed(const double* left, const double* right, size_t frames, uint8_t* outBytes);
  // validBits == 32 for true 32-bit DACs (32-bit dither); validBits == 24 for 24-in-32 DACs (exact 24-bit dither << 8).
  void quantizeToS32(const double* left, const double* right, size_t frames, int32_t* outSamples, uint32_t validBits = 32);
  void quantizeToS16(const double* left, const double* right, size_t frames, int16_t* outSamples);
  void quantizeToF32(const double* left, const double* right, size_t frames, float* outSamples);

  DspTelemetry getTelemetry() const;
  static double computeAutoHeadroomDb(const DspConfig& config, uint32_t sampleRateHz, double irPeakGainDb = 0.0);

 private:
  struct ActiveParams {
    bool pureDirect = false;
    bool pureDirectBypass = false; // true ONLY when pureDirect && softwareVolumeDb == 0 dB
    bool peqActive = false;
    bool loudnessActive = false;
    bool convolutionActive = false;
    bool studioToneMode = false;   // true when ProToneDsp64 owns the active tone chain
    bool studioToneActive = false; // true when ProToneDsp64 has any active processing
    bool roomCorrectionActive = false;
    std::string roomCorrectionDesignDigest;
    std::string roomCorrectionExecutionDigest;
    double preGainDb = 0.0;        // Leveling + Headroom + Convolution PreGain
    double postVolumeDb = 0.0;     // Software volume (applied post-convolution!)
    double appliedHeadroomDb = 0.0;
    double appliedLevelingDb = 0.0;
    DitherMode ditherMode = DitherMode::Tpdf;
    std::vector<BiquadCoeffs> peqFiltersL;
    std::vector<BiquadCoeffs> peqFiltersR;
    std::vector<BiquadCoeffs> loudnessFilters;
  };

  struct PreparedIr {
    std::string path;
    uint32_t sampleRateHz = 0;
    double maxFreqGainDb = 0.0;
    std::unique_ptr<PartitionedConvolver64> convolver;
  };

  PreparedIr buildIrOffLock(const std::string& irPath, uint32_t sampleRateHz);
  ActiveParams buildParams(const DspConfig& cfg, uint32_t sr, bool hasConvolver, double irPeakGainDb) const;
  void applyFilterBankMono(const std::vector<BiquadCoeffs>& coeffs, std::vector<BiquadState>& states,
                           double* samples, size_t frames);
  void applyFilterBankStereoSplit(const std::vector<BiquadCoeffs>& coeffsL, const std::vector<BiquadCoeffs>& coeffsR,
                                  std::vector<BiquadState>& statesL, std::vector<BiquadState>& statesR,
                                  double* left, double* right, size_t frames);
  void applyFilterBank(const std::vector<BiquadCoeffs>& coeffs, std::vector<BiquadState>& statesL,
                       std::vector<BiquadState>& statesR, double* left, double* right, size_t frames);
  void runGainRampDb(double& curDb, double targetDb, bool hardMute, double* left, double* right, size_t frames) const noexcept;

  mutable std::mutex mutex_;
  uint32_t sampleRateHz_ = 44100;
  bool prepared_ = false;
  DspConfig config_;
  ActiveParams current_;
  ActiveParams previous_;

  std::vector<BiquadState> peqStatesL_, peqStatesR_;
  std::vector<BiquadState> prevPeqStatesL_, prevPeqStatesR_;
  std::vector<BiquadState> loudStatesL_, loudStatesR_;
  std::vector<BiquadState> prevLoudStatesL_, prevLoudStatesR_;

  std::vector<double> crossfadeL_, crossfadeR_;
  size_t peqXfadeRem_ = 0, peqXfadeTot_ = 0;
  size_t loudXfadeRem_ = 0, loudXfadeTot_ = 0;
  size_t pathXfadeRem_ = 0, pathXfadeTot_ = 0; // whole-path crossfade for Pure Direct / Convolution toggle

  double currentPreGainDb_ = 0.0;
  double currentPostVolDb_ = 0.0;

  std::string loadedIrPath_;
  uint32_t loadedIrSampleRate_ = 0;
  double loadedIrMaxGainDb_ = 0.0;
  std::unique_ptr<PartitionedConvolver64> convolver_;
  std::unique_ptr<PartitionedConvolver64> prevConvolver_;

  DitherRng rngL_{0x243f6a8885a308d3ULL};
  DitherRng rngR_{0x13198a2e03707344ULL};

  ProToneDsp64 proTone_;

  std::atomic<uint8_t> atomicEffectiveDither_{static_cast<uint8_t>(DitherMode::Tpdf)};
  std::atomic<double> peakDbLeft_{-120.0};
  std::atomic<double> peakDbRight_{-120.0};
  std::atomic<uint64_t> clippedSamples_{0};
};

// 判断当前 DSD 播放配置是否允许走 DoP 直通（任何启用 DSP/音量平衡/房间校正/软件音量衰减的场景必须回退 PCM）
inline bool shouldUseDopForDsp(const DspConfig& dspConfig,
                               bool isCoreAudioOutput,
                               bool isDsd,
                               bool dopEnabled,
                               uint32_t dopSampleRateHz,
                               uint32_t maxSampleRateHz) noexcept {
  if (!isCoreAudioOutput || !isDsd || !dopEnabled || dopSampleRateHz == 0) return false;
  if (maxSampleRateHz != 0 && dopSampleRateHz > maxSampleRateHz) return false;
  if (dspConfig.softwareVolumeDb < -0.05) return false;
  if (dspConfig.roomCorrection.enabled) return false;
  if (dspConfig.studioTone.enabled) return false;
  if (!dspConfig.studioTone.present && !dspConfig.pureDirect) return false;
  // Direct Source 下的独立音量平衡同样需要 64-bit DSP，不能被 DoP 静默吞掉
  if (dspConfig.volumeLevelingEnabled && std::abs(dspConfig.volumeLevelingGainDb) >= 0.05) {
    return false;
  }
  return true;
}

// Stateful DoP negotiation guard: remembers when a DAC declines DoP so playback
// streams monotonically in 64-bit FIR PCM instead of looping re-opens every chunk.
struct DopNegotiationState {
  bool lastWantDop = false;
  bool fallbackToPcm = false;
};

inline bool shouldAttemptDop(DopNegotiationState& state, bool rawWantDop) noexcept {
  if (rawWantDop != state.lastWantDop) {
    state.lastWantDop = rawWantDop;
    state.fallbackToPcm = false;
  }
  return rawWantDop && !state.fallbackToPcm;
}

inline void recordDopNegotiationOutcome(DopNegotiationState& state, bool attemptedDop, bool actualDopActive) noexcept {
  if (attemptedDop && !actualDopActive) {
    state.fallbackToPcm = true;
  } else if (actualDopActive) {
    state.fallbackToPcm = false;
  }
}

} // namespace mousa::audio
