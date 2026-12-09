#pragma once

#include "dsp_pipeline.hpp"
#include <array>
#include <cstddef>
#include <cstdint>
#include <utility>
#include <vector>

namespace mousa::audio {

struct LoudnessResult {
  double integratedLufs = -70.0;
  double truePeakDbtp = -120.0;
  uint64_t totalFrames = 0;
  uint32_t sampleRateHz = 0;
  // Compact 0.1 LU sparse histogram of all 400 ms gating blocks above -70 LUFS:
  // each entry is {lufsTenths, blockCount}, enabling exact BS.1770-4 / EBU R128
  // multi-track album relative gating without storing raw PCM or per-block arrays.
  std::vector<std::pair<int32_t, uint32_t>> blockHistogram;
};

// Exact ITU-R BS.1770-4 / EBU R128 loudness & 4x oversampled True Peak analyzer in 64-bit double precision.
// Sample-rate invariant K-weighting filter design accurate from 32 kHz through 768 kHz.
class EbuR128Analyzer {
 public:
  explicit EbuR128Analyzer(uint32_t sampleRateHz, bool monoSource = false);

  void process(const double* left, const double* right, size_t frames);
  LoudnessResult finalize() const;

 private:
  void updateTruePeak(double sample, std::array<double, 16>& hist, size_t& pos, int& hot, double& maxPeak) const noexcept;

  uint32_t sampleRateHz_ = 48000;
  bool monoSource_ = false;
  BiquadCoeffs preFilter_; // Stage 1: +4 dB high-shelf (~1681.97 Hz)
  BiquadCoeffs rlbFilter_; // Stage 2: 2nd-order high-pass (~38.14 Hz)
  BiquadState preL_, preR_, rlbL_, rlbR_;

  // 400 ms block divided into four 100 ms sub-blocks (75% overlap per BS.1770-4)
  size_t hopFrames_ = 4800;
  size_t hopCount_ = 0;
  double hopEnergyAccum_ = 0.0;
  std::array<double, 4> subBlockEnergies_{};
  size_t subBlocksFilled_ = 0;
  std::vector<double> blockMeanSquares_;

  // 4x oversampling 16-tap polyphase FIR for True Peak detection (exact symmetric Blackman window)
  std::array<std::array<double, 16>, 4> tpCoeffs_{};
  double tpMaxL1_ = 1.0;
  std::array<double, 16> tpHistL_{};
  std::array<double, 16> tpHistR_{};
  size_t tpPosL_ = 0;
  size_t tpPosR_ = 0;
  int tpHotL_ = 0;
  int tpHotR_ = 0;
  double maxTruePeak_ = 0.0;
  uint64_t totalFrames_ = 0;
};

} // namespace mousa::audio
