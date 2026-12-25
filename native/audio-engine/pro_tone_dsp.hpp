#pragma once

#include <array>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <mutex>

namespace mousa::audio {

constexpr size_t kProToneMaxBands = 10;

struct ProToneBandSpec {
  bool enabled = true;
  int32_t type = 0; // 0=peaking, 1=lowShelf, 2=highShelf, 3=lowPass, 4=highPass
  double frequencyHz = 1000.0;
  double gainDb = 0.0;
  double q = 1.414;
};

struct ProToneParams {
  bool present = false;          // true when Studio Tone layer owns the tone chain
  bool enabled = false;          // !directSource (false = Direct Source Bit-Perfect bypass for tone)
  bool comparingOriginal = false; // temporary A/B original comparison (keeps preamp & volume leveling)
  uint32_t levelMode = 0;        // 0 = split-band <140Hz guard + 1.5ms lookahead limiter, 1 = manual linear
  double preampDb = 0.0;         // -12.0 ... +6.0

  bool eqEnabled = true;
  bool eqProportionalQ = true;
  std::array<ProToneBandSpec, kProToneMaxBands> bands{};

  // Quick Mastering Console (MSEB x Sony Clear Bass)
  double clearBass = 0.0;      // 0.0 ... 10.0
  double tiltDb = 0.0;         // -6.0 ... +6.0
  double vocalFocus = 0.0;     // -6.0 ... +6.0
  double spatialStage = 0.0;   // -1.0 ... +1.0
  double transientPunch = 0.0; // -1.0 ... +1.0

  // Level-Adaptive Analog Character & Golden Air Exciter
  uint32_t analogMode = 0; // 0=off, 1=tube, 2=tape, 3=vinyl
  double analogDepth = 0.5; // 0.0 ... 1.0
  double airAmount = 0.0;   // 0.0 ... 1.0

  bool hasToneEffects() const noexcept;
};

struct ProToneTelemetry {
  bool active = false;
  bool eqActive = false;
  double peakDbLeft = -120.0;
  double peakDbRight = -120.0;
  double limiterReductionDb = 0.0;
  uint64_t clippedSamples = 0;
};

// 64-bit IEEE double-precision Studio Tone DSP engine — 100% algorithmic parity with iOS MBPhoneAudio.c.
class ProToneDsp64 {
 public:
  ProToneDsp64();

  void prepare(uint32_t sampleRateHz);
  void updateParams(const ProToneParams& params, double volumeLevelingDb);
  void resetState();
  void resetClipCounter();

  bool isActive() const noexcept;
  bool isBitPerfectBypass() const noexcept;
  void processInPlace(double* left, double* right, size_t frames);
  ProToneTelemetry getTelemetry() const noexcept;

 private:
  static constexpr size_t kCrossfeedDelayMax = 512; // covers up to 768 kHz (~666 us)
  static constexpr size_t kVinylDelayMax = 8192;    // covers up to 768 kHz (~10.6 ms)
  static constexpr size_t kLookaheadMax = 2048;     // covers up to 768 kHz (~2.6 ms)

  struct BiquadCoeff {
    double b0 = 1.0, b1 = 0.0, b2 = 0.0, a1 = 0.0, a2 = 0.0;
  };
  struct BiquadState {
    double z1 = 0.0, z2 = 0.0;
  };
  struct SecondOrderFilter {
    double b0 = 1.0, b1 = 0.0, b2 = 0.0, a1 = 0.0, a2 = 0.0;
    double z1 = 0.0, z2 = 0.0;
  };

  struct Chain {
    BiquadCoeff eqCoeffs[kProToneMaxBands]{};
    BiquadState eqState[2][kProToneMaxBands]{};
    uint32_t eqCount = 0;

    // 2a. Clear Bass
    double clearBass = 0.0;
    SecondOrderFilter cbShelf[2]{};
    SecondOrderFilter cbMudDip[2]{};
    SecondOrderFilter cbSubLp[2]{};
    SecondOrderFilter cbHarmHp[2]{};
    SecondOrderFilter cbHarmLp[2]{};
    double cbEnv = 0.0;
    double cbEnvCoeff = 0.0;

    // 2b. Tilt EQ
    bool hasTilt = false;
    SecondOrderFilter tiltLow[2]{};
    SecondOrderFilter tiltHigh[2]{};

    // 2c. Vocal Focus
    double vocalFocus = 0.0;
    SecondOrderFilter vfPresenceM{};
    SecondOrderFilter vfBodyM{};
    SecondOrderFilter vfDeEssM{};
    double vfMidBoost = 1.0;

    // 2d. Spatial Stage / BS2B Crossfeed
    double spatialStage = 0.0;
    SecondOrderFilter stLowLp1[2]{};
    SecondOrderFilter stLowLp2[2]{};
    SecondOrderFilter stHighHp1[2]{};
    SecondOrderFilter stHighHp2[2]{};
    double stSideGain = 1.0;
    double stMidComp = 1.0;
    double stLowSideScale = 1.0;
    SecondOrderFilter cfDirectShelf[2]{};
    double cfFeedScale = 0.0;
    double cfLpAlpha = 0.0;
    double cfLpState[2]{};
    double cfDelay[2][kCrossfeedDelayMax]{};
    uint32_t cfDelaySamples = 1;
    uint32_t cfWriteIdx = 0;

    // 2e. Transient Punch
    double transientPunch = 0.0;
    double trFastEnv = 0.0;
    double trSlowEnv = 0.0;
    double trFastCoeff = 0.0;
    double trSlowCoeff = 0.0;

    // 3a. Analog Character
    uint32_t analogMode = 0;
    double analogDepth = 0.0;
    double analogRmsSq = 0.025;
    double analogRmsCoeff = 0.0;
    // 2x 半带抗混叠非线性增量滤波历史（3 样本输入 + 3 样本中点增量，与干声严格同相零偏斜）
    double analogX[2][3]{};
    double analogDm[2][3]{};
    double analogDcX1[2]{};
    double analogDcY1[2]{};
    double analogDcR = 0.0;
    SecondOrderFilter analogBody[2]{};
    SecondOrderFilter analogShelf[2]{};
    SecondOrderFilter vinylArmLift[2]{};
    SecondOrderFilter vinylRefHp[2]{};
    SecondOrderFilter vinylRefLp[2]{};
    double vinylDelay[2][kVinylDelayMax]{};
    uint32_t vinylDelaySamples = 0;
    uint32_t vinylWriteIdx = 0;

    // 3b. Golden Air Exciter
    double airAmount = 0.0;
    SecondOrderFilter airPreHp[2]{};
    SecondOrderFilter airPreLp[2]{};
    SecondOrderFilter airPostHp[2]{};
    SecondOrderFilter airShelf[2]{};
    double airEnv = 0.0;
    double airEnvCoeff = 0.0;
    double airN[2][3]{};
    double airDm[2][3]{};

    double preampLin = 1.0;
    double levelingLin = 1.0;
    bool levelingBoosts = false;
    uint32_t levelMode = 0;
    bool active = false;
    bool bypassEffects = false;
  };

  struct PeakDequeEntry {
    uint64_t sampleIndex = 0;
    double desiredGain = 1.0;
  };

  struct MasteringProtector {
    SecondOrderFilter bassLp1[2]{};
    SecondOrderFilter bassLp2[2]{};
    SecondOrderFilter bassHp1[2]{};
    SecondOrderFilter bassHp2[2]{};
    double lookBuf[2][kLookaheadMax]{};
    uint32_t lookLen = 64;
    uint32_t lookIdx = 0;
    double hist[2][4]{};
    // 单调递增双端队列：O(1) 滑动窗口最小值，绝不遗漏 1.5 ms 预读窗内的次级峰值
    PeakDequeEntry minDeque[kLookaheadMax]{};
    uint32_t dqHead = 0;
    uint32_t dqTail = 0;
    uint64_t sampleCounter = 0;
    double smoothGain = 1.0;
    double atkCoeff = 0.0;
    double relCoeff = 0.0;
    bool initialized = false;
    bool hasState = false;
  };

  static BiquadCoeff makeBiquad(int32_t type, double rate, double freqHz, double gainDb, double q) noexcept;
  static SecondOrderFilter makeSecondOrder(BiquadCoeff c) noexcept;
  static double runSecondOrder(SecondOrderFilter& f, double x) noexcept;
  static void buildChain(Chain& chain, const ProToneParams& p, double volumeLevelingDb, double rate) noexcept;
  static void processStereoFrame(Chain& c, double inL, double inR, double& outL, double& outR) noexcept;
  static void initProtector(MasteringProtector& p, double rate) noexcept;
  static void resetProtector(MasteringProtector& p) noexcept;
  static void applyMasteringProtector(MasteringProtector& p, double& yL, double& yR,
                                      double& minGainOut, bool bypassBassGuard) noexcept;

  mutable std::mutex mutex_;
  double sampleRate_ = 44100.0;
  ProToneParams latestParams_{};
  double latestLevelingDb_ = 0.0;
  bool dirty_ = false;

  Chain chains_[2]{};
  uint32_t activeChainIdx_ = 0;
  uint32_t oldChainIdx_ = 1;
  uint32_t fadeRemaining_ = 0;
  uint32_t fadeLength_ = 1323; // 30 ms @ 44.1 kHz
  MasteringProtector protector_{};

  std::atomic<bool> atomicActive_{false};
  std::atomic<bool> atomicEqActive_{false};
  std::atomic<double> peakDbLeft_{-120.0};
  std::atomic<double> peakDbRight_{-120.0};
  std::atomic<double> limiterReductionDb_{0.0};
  std::atomic<uint64_t> clippedSamples_{0};
};

} // namespace mousa::audio
