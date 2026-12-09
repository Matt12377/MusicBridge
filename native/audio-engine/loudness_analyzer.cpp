#include "loudness_analyzer.hpp"

#include <algorithm>
#include <cmath>
#include <map>

namespace mousa::audio {
namespace {

constexpr double kPi = 3.14159265358979323846264338327950288;

// Exact sample-rate-invariant K-weighting Stage 1 (pre-filter high shelf) per ITU-R BS.1770-4
BiquadCoeffs computeKWeightingPreFilter(double fs) noexcept {
  const double db = 3.999843853973347;
  const double f0 = 1681.974450955533;
  const double Q = 0.7071752369554196;
  const double K = std::tan(kPi * f0 / fs);
  const double Vh = std::pow(10.0, db / 20.0);
  const double Vb = std::pow(Vh, 0.4996667741545416);
  const double a0 = 1.0 + K / Q + K * K;
  const double b0 = (Vh + Vb * K / Q + K * K) / a0;
  const double b1 = 2.0 * (K * K - Vh) / a0;
  const double b2 = (Vh - Vb * K / Q + K * K) / a0;
  const double a1 = 2.0 * (K * K - 1.0) / a0;
  const double a2 = (1.0 - K / Q + K * K) / a0;
  return {b0, b1, b2, a1, a2};
}

// Exact sample-rate-invariant K-weighting Stage 2 (RLB high-pass) per ITU-R BS.1770-4
BiquadCoeffs computeKWeightingRlbFilter(double fs) noexcept {
  const double f0 = 38.13547087602444;
  const double Q = 0.5003270373238773;
  const double K = std::tan(kPi * f0 / fs);
  const double a0 = 1.0 + K / Q + K * K;
  const double b0 = 1.0 / a0;
  const double b1 = -2.0 / a0;
  const double b2 = 1.0 / a0;
  const double a1 = 2.0 * (K * K - 1.0) / a0;
  const double a2 = (1.0 - K / Q + K * K) / a0;
  return {b0, b1, b2, a1, a2};
}

double applyTdf2(const BiquadCoeffs& c, BiquadState& s, double x) noexcept {
  const double y = c.b0 * x + s.z1;
  s.z1 = c.b1 * x - c.a1 * y + s.z2;
  s.z2 = c.b2 * x - c.a2 * y;
  return y;
}

} // namespace

EbuR128Analyzer::EbuR128Analyzer(uint32_t sampleRateHz, bool monoSource)
    : sampleRateHz_(std::clamp(sampleRateHz, 8000U, 768000U)),
      monoSource_(monoSource),
      preFilter_(computeKWeightingPreFilter(sampleRateHz_)),
      rlbFilter_(computeKWeightingRlbFilter(sampleRateHz_)),
      hopFrames_(std::max<size_t>(1, static_cast<size_t>(sampleRateHz_) / 10)) {
  // Build 4-phase 16-tap symmetrically centered Blackman-windowed sinc bank for ITU-R BS.1770-4 4x True Peak
  constexpr int kTaps = 16;
  constexpr double kHalf = 8.0;
  for (int phase = 0; phase < 4; ++phase) {
    const double frac = static_cast<double>(phase) * 0.25;
    double sum = 0.0;
    for (int k = 0; k < kTaps; ++k) {
      const double x = static_cast<double>(k) - (7.5 - frac);
      const double u = std::clamp(x / kHalf, -1.0, 1.0);
      const double win = 0.42 + 0.50 * std::cos(kPi * u) + 0.08 * std::cos(2.0 * kPi * u);
      const double sinc = (std::abs(x) < 1e-12) ? 1.0 : (std::sin(kPi * x) / (kPi * x));
      tpCoeffs_[phase][k] = sinc * win;
      sum += tpCoeffs_[phase][k];
    }
    if (std::abs(sum) > 1e-12) {
      for (int k = 0; k < kTaps; ++k) tpCoeffs_[phase][k] /= sum;
    }
  }
}

void EbuR128Analyzer::updateTruePeak(double sample, std::array<double, 16>& hist, double& maxPeak) const {
  const double rawAbs = std::abs(sample);
  if (rawAbs > maxPeak) maxPeak = rawAbs;

  for (int k = 15; k > 0; --k) hist[k] = hist[k - 1];
  hist[0] = sample;

  for (int phase = 0; phase < 4; ++phase) {
    double acc = 0.0;
    const auto& c = tpCoeffs_[phase];
    for (int k = 0; k < 16; ++k) {
      acc += hist[k] * c[k];
    }
    const double a = std::abs(acc);
    if (a > maxPeak) maxPeak = a;
  }
}

void EbuR128Analyzer::process(const double* left, const double* right, size_t frames) {
  for (size_t i = 0; i < frames; ++i) {
    const double sL = left[i];
    const double sR = monoSource_ ? sL : right[i];

    updateTruePeak(sL, tpHistL_, maxTruePeak_);
    if (!monoSource_) {
      updateTruePeak(sR, tpHistR_, maxTruePeak_);
    }

    const double kL = applyTdf2(rlbFilter_, rlbL_, applyTdf2(preFilter_, preL_, sL));
    if (monoSource_) {
      // Mono source per BS.1770-4: single channel power only (prevents +3.01 LUFS double-counting)
      hopEnergyAccum_ += kL * kL;
    } else {
      const double kR = applyTdf2(rlbFilter_, rlbR_, applyTdf2(preFilter_, preR_, sR));
      hopEnergyAccum_ += kL * kL + kR * kR;
    }
    ++hopCount_;
    ++totalFrames_;

    if (hopCount_ >= hopFrames_) {
      const double meanHop = hopEnergyAccum_ / static_cast<double>(hopCount_);
      hopEnergyAccum_ = 0.0;
      hopCount_ = 0;

      if (subBlocksFilled_ < 4) {
        subBlockEnergies_[subBlocksFilled_++] = meanHop;
      } else {
        subBlockEnergies_[0] = subBlockEnergies_[1];
        subBlockEnergies_[1] = subBlockEnergies_[2];
        subBlockEnergies_[2] = subBlockEnergies_[3];
        subBlockEnergies_[3] = meanHop;
      }

      if (subBlocksFilled_ == 4) {
        const double blockPower = 0.25 * (subBlockEnergies_[0] + subBlockEnergies_[1] +
                                          subBlockEnergies_[2] + subBlockEnergies_[3]);
        blockMeanSquares_.push_back(blockPower);
      }
    }
  }
}

LoudnessResult EbuR128Analyzer::finalize() const {
  LoudnessResult result;
  result.sampleRateHz = sampleRateHz_;
  result.totalFrames = totalFrames_;

  // Flush final 6 samples of zero tail on a local copy so peaks near EOF are never missed
  double finalMaxPeak = maxTruePeak_;
  auto histL = tpHistL_;
  auto histR = tpHistR_;
  for (int i = 0; i < 8; ++i) {
    updateTruePeak(0.0, histL, finalMaxPeak);
    if (!monoSource_) updateTruePeak(0.0, histR, finalMaxPeak);
  }
  result.truePeakDbtp = (finalMaxPeak <= 1e-6) ? -120.0 : (20.0 * std::log10(finalMaxPeak));

  if (blockMeanSquares_.empty()) {
    // Handle very short clips (< 400 ms) with exact frame-weighted power average
    if (totalFrames_ > 0) {
      double weightedEnergy = hopEnergyAccum_;
      for (size_t i = 0; i < subBlocksFilled_; ++i) {
        weightedEnergy += subBlockEnergies_[i] * static_cast<double>(hopFrames_);
      }
      const double power = weightedEnergy / static_cast<double>(totalFrames_);
      result.integratedLufs = (power <= 1e-12) ? -70.0 : (-0.691 + 10.0 * std::log10(power));
    }
    return result;
  }

  // Step 1: Absolute threshold gate at -70.0 LUFS + compact 0.1 LU block histogram (Audit #15)
  const double absThresholdPower = std::pow(10.0, (-70.0 + 0.691) / 10.0);
  double sumAbs = 0.0;
  size_t countAbs = 0;
  std::map<int32_t, uint32_t> histBins;
  for (double p : blockMeanSquares_) {
    if (p > absThresholdPower) {
      sumAbs += p;
      ++countAbs;
      const double blockLufs = -0.691 + 10.0 * std::log10(p);
      const int32_t bin = static_cast<int32_t>(std::llround(std::clamp(blockLufs, -70.0, 20.0) * 10.0));
      histBins[bin] += 1U;
    }
  }
  result.blockHistogram.reserve(histBins.size());
  for (const auto& [bin, cnt] : histBins) {
    result.blockHistogram.emplace_back(bin, cnt);
  }
  if (countAbs == 0) {
    result.integratedLufs = -70.0;
    return result;
  }

  // Step 2: Relative threshold gate at Gamma_r = ungated_LUFS - 10.0 LU
  const double ungatedPower = sumAbs / static_cast<double>(countAbs);
  const double relThresholdPower = ungatedPower * 0.1; // -10 dB = 0.1x power
  double sumRel = 0.0;
  size_t countRel = 0;
  for (double p : blockMeanSquares_) {
    if (p > absThresholdPower && p > relThresholdPower) {
      sumRel += p;
      ++countRel;
    }
  }
  if (countRel == 0) {
    result.integratedLufs = -70.0;
    return result;
  }
  const double gatedPower = sumRel / static_cast<double>(countRel);
  result.integratedLufs = -0.691 + 10.0 * std::log10(gatedPower);
  return result;
}

} // namespace mousa::audio
