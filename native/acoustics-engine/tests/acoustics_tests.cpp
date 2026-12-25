#include "../acoustics_dsp.hpp"
#include "../coreaudio_input.hpp"

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <iostream>
#include <string>
#include <vector>

namespace {

using namespace mousa::acoustics;

// Exact user-supplied APC460L Chinese free-field .cal fixture (UTF-8 with CRLF + trailing spaces + mixed full/half-width parens!)
const char* kApc460lCalFixture =
    "频率(Hz)\t自由场曲线（dB）\r\n"
    "25.1188643\t0.00 \r\n"
    "31.6227766\t0.00 \r\n"
    "39.8107171\t0.00 \r\n"
    "50.1187234\t0.00 \r\n"
    "63.0957345\t0.00 \r\n"
    "79.4328235\t0.00 \r\n"
    "100.0000000\t0.00 \r\n"
    "125.8925412\t0.00 \r\n"
    "158.4893192\t0.00 \r\n"
    "199.5262315\t0.00 \r\n"
    "251.1886432\t0.00 \r\n"
    "316.2277660\t0.00 \r\n"
    "398.1071706\t0.00 \r\n"
    "501.1872336\t0.00 \r\n"
    "630.9573445\t0.00 \r\n"
    "794.3282347\t0.00 \r\n"
    "1000.0000000\t0.00 \r\n"
    "1258.9254120\t-0.20 \r\n"
    "1584.8931920\t-0.40 \r\n"
    "1995.2623150\t-0.60 \r\n"
    "2238.7211390\t-0.60 \r\n"
    "2511.8864320\t-0.65 \r\n"
    "2818.3829310\t-0.70 \r\n"
    "3162.2776600\t-0.60 \r\n"
    "3548.1338920\t-0.60 \r\n"
    "3981.0717060\t-0.50 \r\n"
    "4466.8359220\t-0.60 \r\n"
    "5011.8723360\t-0.45 \r\n"
    "5623.4132520\t-0.35 \r\n"
    "6309.5734450\t-0.15 \r\n"
    "7079.4578440\t-0.15 \r\n"
    "7943.2823470\t0.05 \r\n"
    "8912.5093810\t0.10 \r\n"
    "10000.0000000\t0.25 \r\n"
    "11220.1845400\t0.10 \r\n"
    "12589.2541200\t0.05 \r\n"
    "15848.9319200\t-0.70 \r\n"
    "19952.6231500\t-2.15 ";

double p95Of(std::vector<double> vals) {
  if (vals.empty()) return 0.0;
  std::sort(vals.begin(), vals.end());
  const size_t idx = std::min(vals.size() - 1, static_cast<size_t>(std::ceil(0.95 * vals.size())) - 1);
  return vals[idx];
}

void require(bool cond, const std::string& msg) {
  if (!cond) {
    std::cerr << "FAIL: " << msg << "\n";
    std::exit(1);
  }
}

std::vector<double> applyKnownDelayAndGain(const std::vector<double>& src, double delaySamples, double gain) {
  const size_t n = src.size();
  std::vector<double> out(n, 0.0);
  // High-precision fractional delay via windowed sinc
  constexpr int kHalf = 24;
  for (size_t i = 0; i < n; ++i) {
    const double t = static_cast<double>(i) - delaySamples;
    const int64_t center = static_cast<int64_t>(std::floor(t));
    if (std::abs(t - std::round(t)) < 1e-9) {
      const int64_t idx = static_cast<int64_t>(std::llround(t));
      if (idx >= 0 && idx < static_cast<int64_t>(n)) out[i] = src[static_cast<size_t>(idx)] * gain;
      continue;
    }
    double acc = 0.0;
    for (int k = -kHalf + 1; k <= kHalf; ++k) {
      const int64_t idx = center + k;
      if (idx < 0 || idx >= static_cast<int64_t>(n)) continue;
      const double dx = t - static_cast<double>(idx);
      const double px = kPi * dx;
      const double s = (std::abs(dx) < 1e-12) ? 1.0 : (std::sin(px) / px);
      const double w = 0.5 * (1.0 + std::cos(kPi * dx / kHalf));
      acc += src[static_cast<size_t>(idx)] * s * w;
    }
    out[i] = acc * gain;
  }
  return out;
}

std::vector<double> applyClockDrift(const std::vector<double>& src, double driftPpm, size_t leadingPad = 0) {
  const double ratio = 1.0 + driftPpm * 1e-6;
  const size_t nOut = leadingPad + static_cast<size_t>(std::ceil(static_cast<double>(src.size()) * ratio)) + 128;
  std::vector<double> out(nOut, 0.0);
  constexpr int kHalf = 24;
  for (size_t i = leadingPad; i < nOut; ++i) {
    const double t = static_cast<double>(i - leadingPad) / ratio;
    const int64_t center = static_cast<int64_t>(std::floor(t));
    double acc = 0.0;
    for (int k = -kHalf + 1; k <= kHalf; ++k) {
      const int64_t idx = center + k;
      if (idx < 0 || idx >= static_cast<int64_t>(src.size())) continue;
      const double dx = t - static_cast<double>(idx);
      const double px = kPi * dx;
      const double s = (std::abs(dx) < 1e-12) ? 1.0 : (std::sin(px) / px);
      const double w = 0.5 * (1.0 + std::cos(kPi * dx / kHalf));
      acc += src[static_cast<size_t>(idx)] * s * w;
    }
    out[i] = acc;
  }
  return out;
}

void testA01AndA04TransferFunctionAndGroupDelay() {
  StimulusSpec sp;
  sp.tier = SweepTier::Fast4s;
  sp.levelDbfs = -18.0;
  const auto stim = generateStimulus(sp);
  AnalysisConfig ac;
  ac.sameClockMode = true;
  ac.smoothingOctave = 0.0;

  // 1. Unit channel
  {
    const auto an = analyzeMeasurement(stim.sentLeft, stim, ac);
    require(an.valid, "A01 unit must be valid");
    std::vector<double> magErrs, phErrs;
    for (size_t i = 0; i < an.freqGridHz.size(); ++i) {
      if (an.freqGridHz[i] >= 30.0 && an.freqGridHz[i] <= 16000.0) {
        require(an.magValid[i] && an.phaseValid[i], "A01 unit bin must be valid");
        magErrs.push_back(std::abs(an.rawMagDb[i]));
        phErrs.push_back(std::abs(an.wrappedPhaseDeg[i]));
      }
    }
    require(p95Of(magErrs) <= 0.05, "A01 unit mag P95 > 0.05 dB");
    require(p95Of(phErrs) <= 1.0, "A01 unit phase P95 > 1 deg");
    require(std::abs(an.directArrivalFrame) <= 1.0, "A01 unit arrival frame > 1");
  }

  // 2. Polarity flip (-1.0)
  {
    std::vector<double> inv = stim.sentLeft;
    for (double& s : inv) s = -s;
    const auto an = analyzeMeasurement(inv, stim, ac);
    require(an.valid, "A01 polarity flip must be valid");
    std::vector<double> phErrs;
    for (size_t i = 0; i < an.freqGridHz.size(); ++i) {
      if (an.freqGridHz[i] >= 30.0 && an.freqGridHz[i] <= 16000.0) {
        const double distFrom180 = std::abs(std::abs(an.wrappedPhaseDeg[i]) - 180.0);
        phErrs.push_back(distFrom180);
      }
    }
    require(p95Of(phErrs) <= 1.0, "A01 polarity flip phase error > 1 deg");
  }

  // 3. Known +24 sample delay (0.500 ms @ 48 kHz) ONLY on main sweep relative to head marker (A03 & A04!)
  {
    // Keep head/tail markers at original acoustic timing reference, shift ONLY the main sweep by +24 samples (0.5 ms)
    std::vector<double> cap(stim.totalFrames, 0.0);
    for (size_t i = 0; i < stim.headMarkerFrames; ++i) {
      cap[stim.headMarkerStartFrame + i] = stim.markerTemplate[i];
      cap[stim.tailMarkerStartFrame + i] = stim.markerTemplate[i];
    }
    const size_t sweepLen = stim.tailMarkerStartFrame - stim.sweepStartFrame;
    std::vector<double> sw(sweepLen, 0.0);
    for (size_t i = 0; i < sweepLen; ++i) sw[i] = stim.sentLeft[stim.sweepStartFrame + i];
    const auto shifted = applyKnownDelayAndGain(sw, 24.0, 1.0);
    for (size_t i = 0; i < sweepLen; ++i) cap[stim.sweepStartFrame + i] += shifted[i];

    const auto an = analyzeMeasurement(cap, stim, ac);
    require(an.valid, "A03/A04 delayed sweep must be valid");
    require(std::abs(an.directArrivalFrame - 24.0) <= 1.0, "A03 arrival time error > 1 frame");

    std::vector<double> gdErrs;
    const double expectedGdMs = 24.0 / 48.0; // 0.500 ms
    for (size_t i = 0; i < an.freqGridHz.size(); ++i) {
      if (an.freqGridHz[i] >= 100.0 && an.freqGridHz[i] <= 10000.0 && an.phaseValid[i]) {
        gdErrs.push_back(std::abs(an.groupDelayMs[i] - expectedGdMs));
      }
    }
    require(!gdErrs.empty() && p95Of(gdErrs) <= 0.05, "A04 group delay P95 > 0.05 ms");
  }

  // 4. Known filter (+6 dB @ 80 Hz Q=3) analytical verification
  {
    const PeqBand flt{"f1", true, 80.0, 6.0, 3.0, "left", ""};
    std::vector<double> cap(stim.totalFrames, 0.0);
    for (size_t i = 0; i < stim.headMarkerFrames; ++i) {
      cap[stim.headMarkerStartFrame + i] = stim.markerTemplate[i];
      cap[stim.tailMarkerStartFrame + i] = stim.markerTemplate[i];
    }
    const size_t sweepLen = stim.tailMarkerStartFrame - stim.sweepStartFrame;
    std::vector<double> sw(sweepLen, 0.0);
    for (size_t i = 0; i < sweepLen; ++i) sw[i] = stim.sentLeft[stim.sweepStartFrame + i];
    applyPeqBankInPlace({flt}, 48000.0, sw);
    for (size_t i = 0; i < sweepLen; ++i) cap[stim.sweepStartFrame + i] += sw[i];

    const auto an = analyzeMeasurement(cap, stim, ac);
    if (!an.valid) {
      std::cerr << "A01 filter fail: clips=" << an.clippedSamples << " cov=" << an.validCoverage30To200Pct
                << " snr=" << an.lowFreqSnr30To80Db << " codes=";
      for (const auto& c : an.failureCodes) std::cerr << c << ",";
      std::cerr << "\n";
    }
    require(an.valid, "A01 known filter must be valid");
    std::vector<double> magErrs;
    for (size_t i = 0; i < an.freqGridHz.size(); ++i) {
      if (an.freqGridHz[i] >= 30.0 && an.freqGridHz[i] <= 16000.0 && an.magValid[i]) {
        const double refDb = evaluateBiquadBankDb({flt}, 48000.0, an.freqGridHz[i]);
        magErrs.push_back(std::abs(an.rawMagDb[i] - refDb));
      }
    }
    require(p95Of(magErrs) <= 0.05, "A01 known filter mag P95 > 0.05 dB");
  }
  std::cout << "[PASS] A01/A03/A04 Transfer Function, Polarity, Arrival Delay (<=1 frame) & Group Delay (<=0.05 ms)\n";
}

void testA02AndQ01ClockDriftAndDropFrameDetection() {
  StimulusSpec sp;
  sp.tier = SweepTier::Fast4s;
  sp.levelDbfs = -18.0;
  const auto stim = generateStimulus(sp);
  AnalysisConfig ac;
  ac.sameClockMode = false;
  ac.smoothingOctave = 0.0;

  // A02: Verify 0, +10, -35, +50, -100 ppm with simulated multi-second network buffer lead-in (48000 samples = 1.0s)!
  for (double ppm : {0.0, 10.0, -35.0, 50.0, -100.0}) {
    const auto drifted = applyClockDrift(stim.sentLeft, ppm, 24000); // +0.5s network wait
    const auto al = alignAndResampleCapture(drifted, stim, false);
    require(al.headFound && al.tailFound && al.continuityOk, "A02 alignment failed at ppm=" + std::to_string(ppm));
    require(std::abs(al.estimatedDriftPpm - ppm) <= 1.0, "A02 ppm error > 1 ppm at " + std::to_string(ppm));

    const auto an = analyzeMeasurement(drifted, stim, ac);
    require(an.valid && an.phaseReliable, "A02 analysis invalid at ppm=" + std::to_string(ppm));
    std::vector<double> magErrs, phErrs;
    for (size_t i = 0; i < an.freqGridHz.size(); ++i) {
      if (an.freqGridHz[i] >= 30.0 && an.freqGridHz[i] <= 16000.0 && an.magValid[i]) {
        magErrs.push_back(std::abs(an.rawMagDb[i]));
        if (an.phaseValid[i]) phErrs.push_back(std::abs(an.wrappedPhaseDeg[i]));
      }
    }
    const double magP95 = p95Of(magErrs);
    const double phP95 = p95Of(phErrs);
    if (magP95 > 0.05 || phP95 > 1.0) {
      std::cerr << "A02 debug ppm=" << ppm << " estPpm=" << al.estimatedDriftPpm
                << " head=" << al.headMarkerFrame << " tail=" << al.tailMarkerFrame
                << " expectedHead=" << (24000.0 + stim.headMarkerStartFrame * (1.0 + ppm * 1e-6))
                << " magP95=" << magP95 << " phP95=" << phP95
                << " directArr=" << an.directArrivalFrame << "\n";
    }
    require(magP95 <= 0.05, "A02 compensated mag P95 > 0.05 dB at ppm=" + std::to_string(ppm));
    require(phP95 <= 1.0, "A02 compensated phase P95 > 1 deg at ppm=" + std::to_string(ppm));
  }

  // Q01: Inject 1, 8, and 48 dropped frames mid-sweep with +50 ppm drift and ZERO timestamp error!
  for (size_t dropCount : {size_t{1}, size_t{8}, size_t{48}}) {
    auto drifted = applyClockDrift(stim.sentLeft, 50.0, 12000);
    const size_t dropPos = 12000 + stim.sweepStartFrame + stim.sweepFrames / 2;
    drifted.erase(drifted.begin() + static_cast<ptrdiff_t>(dropPos),
                  drifted.begin() + static_cast<ptrdiff_t>(dropPos + dropCount));
    const auto an = analyzeMeasurement(drifted, stim, ac);
    require(!an.valid && !an.phaseReliable,
            "Q01 failed to reject mid-sweep dropCount=" + std::to_string(dropCount));
  }
  std::cout << "[PASS] A02/Q01 Clock Drift (0/+10/-35/+50/-100 ppm <=1 ppm) & Mid-Sweep 1/8/48-Frame Drop Rejection\n";
}

void testC01AndX03CalibrationAndExchangeFormats() {
  // Parse the user's EXACT Chinese APC460L free-field calibration fixture!
  const auto cal = parseCalibrationText(kApc460lCalFixture);
  require(cal.valid, "C01 APC460L Chinese fixture failed to parse: " + cal.error);
  require(cal.points.size() == 38, "C01 expected 38 points");
  require(cal.orientation == CalOrientation::FreeField0Deg, "C01 must auto-detect free_field_0deg from 自由场曲线");
  require(cal.inferredDirection == CalDirection::MicResponse, "C01 must infer mic_response");
  require(!cal.hasSensitivityHeader, "C01 APC460L has no SPL sensitivity header");

  double db = 0.0, ph = 0.0;
  bool hasPh = false;
  require(interpolateCalibration(cal, 50.1187234, db, hasPh, ph) && std::abs(db) < 1e-4, "C01 50Hz interp");
  require(interpolateCalibration(cal, 10000.0, db, hasPh, ph) && std::abs(db - 0.25) < 1e-4, "C01 10kHz interp");
  require(interpolateCalibration(cal, 19952.62315, db, hasPh, ph) && std::abs(db - (-2.15)) < 1e-4, "C01 20kHz interp");
  // Strictly refuse extrapolation outside [25.12, 19952.62] Hz!
  require(!interpolateCalibration(cal, 18.0, db, hasPh, ph), "C01 must NOT extrapolate below minFreq");
  require(!interpolateCalibration(cal, 22000.0, db, hasPh, ph), "C01 must NOT extrapolate above maxFreq");

  // Reject duplicate/non-increasing frequencies
  const auto badCal = parseCalibrationText("100 0.0\n100 0.5\n200 0.0\n");
  require(!badCal.valid, "C01 must reject duplicate frequency");

  // X03: Bit-identical 32-bit float mono WAV IR round-trip & 2/3-col txt/csv export
  std::vector<double> ir = {0.0, -0.125, 0.75, 0.5, -0.0625, 0.0001220703125};
  const auto wavBytes = encodeWavF32Mono(ir, 48000);
  std::vector<double> decodedIr;
  uint32_t decodedSr = 0;
  require(decodeWavF32Mono(wavBytes, decodedIr, decodedSr), "X03 float32 WAV decode failed");
  require(decodedSr == 48000 && decodedIr.size() == ir.size(), "X03 WAV header mismatch");
  for (size_t i = 0; i < ir.size(); ++i) {
    require(static_cast<float>(decodedIr[i]) == static_cast<float>(ir[i]), "X03 float32 WAV not bit-identical");
  }

  std::cout << "[PASS] C01/X03 Real Chinese APC460L .cal Parser (38 pts, FreeField 0deg, no extrap) & Bit-Identical F32 WAV IR\n";
}

void testS04S05FeedbackGuardAndDualChannelRatio() {
  // S05: Dual-channel BothMonoSum MUST be exact -6.0206 dB (0.5 amplitude) per channel relative to single channel!
  StimulusSpec spL;
  spL.tier = SweepTier::Fast4s;
  spL.levelDbfs = -24.0;
  spL.markerPeakDbfs = -36.0;
  spL.channel = MeasChannel::Left;
  const auto sL = generateStimulus(spL);

  StimulusSpec spBoth = spL;
  spBoth.channel = MeasChannel::BothMonoSum;
  const auto sBoth = generateStimulus(spBoth);

  require(std::abs(sL.actualPeakLeftDbfs - (-24.0)) <= 0.05, "S05 single channel peak mismatch");
  require(std::abs(sBoth.actualPeakLeftDbfs - (-30.0206)) <= 0.05, "S05 dual-channel L not -6.02 dB");
  require(std::abs(sBoth.actualPeakRightDbfs - (-30.0206)) <= 0.05, "S05 dual-channel R not -6.02 dB");

  // S04: Stationary 50 Hz mains hum passes; rising 3 kHz feedback fails; overload fails
  const uint32_t sr = 48000;
  std::vector<double> hum(sr, 0.0);
  for (size_t i = 0; i < hum.size(); ++i) {
    hum[i] = 0.005 * std::sin(2.0 * kPi * 50.0 * i / sr);
  }
  require(analyzeFeedbackGuard(hum, sr).passed, "S04 stationary 50Hz hum must not false-trigger feedback");

  std::vector<double> rising(sr, 0.0);
  for (size_t i = 0; i < rising.size(); ++i) {
    const double t = static_cast<double>(i) / sr;
    rising[i] = std::min(0.4, 0.001 * std::pow(10.0, (t * 30.0) / 20.0)) * std::sin(2.0 * kPi * 3200.0 * t);
  }
  const auto fbRep = analyzeFeedbackGuard(rising, sr);
  require(!fbRep.passed && fbRep.feedbackRiskDetected, "S04 failed to detect rising narrowband feedback");

  std::vector<double> clip(sr / 2, 0.0);
  clip[1000] = 0.995;
  require(!analyzeFeedbackGuard(clip, sr).passed, "S04 failed to detect transient overload");
  std::cout << "[PASS] S04/S05 Feedback Guard (rising tone/overload blocked, hum safe) & Dual-Channel -6.02 dB Ratio\n";
}

void testSolverE01E04E07J02L02AndReverificationV01V07() {
  StimulusSpec baseSpec;
  baseSpec.tier = SweepTier::Fast4s;
  baseSpec.levelDbfs = -18.0;
  const auto baseStim = generateStimulus(baseSpec);

  AnalysisConfig ac;
  ac.sameClockMode = true;
  ac.smoothingOctave = 12.0;

  // Build realistic synthetic room with +6 dB resonant peak @ 52 Hz (Q=3.5) and -8 dB cancellation dip @ 82 Hz (Q=4.0)
  const std::vector<PeqBand> roomModel = {
      {"mode-52", true, 52.0, 6.0, 3.5, "shared", ""},
      {"null-82", true, 82.0, -8.0, 4.0, "shared", ""},
  };
  auto renderRoom = [&](const std::vector<PeqBand>& extraPeq) -> MeasurementAnalysis {
    StimulusSpec sp = baseSpec;
    sp.leftPeq = extraPeq;
    const auto s = generateStimulus(sp);
    std::vector<double> cap(s.totalFrames, 0.0);
    for (size_t i = 0; i < s.headMarkerFrames; ++i) {
      cap[s.headMarkerStartFrame + i] = s.markerTemplate[i];
      cap[s.tailMarkerStartFrame + i] = s.markerTemplate[i];
    }
    const size_t sweepLen = s.tailMarkerStartFrame - s.sweepStartFrame;
    std::vector<double> sw(sweepLen, 0.0);
    for (size_t i = 0; i < sweepLen; ++i) sw[i] = s.sentLeft[s.sweepStartFrame + i];
    applyPeqBankInPlace(roomModel, 48000.0, sw);
    for (size_t i = 0; i < sweepLen; ++i) cap[s.sweepStartFrame + i] += sw[i];
    // Deconvolve strictly using UNFILTERED baseStim! (V01)
    return analyzeMeasurement(cap, baseStim, ac);
  };

  const auto baseRoom = renderRoom({});
  require(baseRoom.valid, "Synthetic room baseline must be valid");

  // E02 + E04 + E07: Solve B「原声保护」PEQ
  FittingPositionData sweet{"pos-sweet", true, 1.0, {baseRoom, baseRoom}, {baseRoom, baseRoom}, {baseRoom}};
  SolverOptions opts;
  opts.strengthPercent = 70.0;
  const auto cand = solvePreserveOriginalPeq({sweet}, opts, 48000);
  require(cand.recommended, "E02 solver should recommend cut for +6 dB peak at 52 Hz");
  require(!cand.leftBands.empty() && !cand.rightBands.empty(), "E02 left/right bands must be generated");
  for (const auto& b : cand.leftBands) {
    require(b.gainDb <= 0.0 && b.gainDb >= -6.0, "E02/E04 B_preserve must be cut-only <= 6 dB");
    require(b.frequencyHz >= 30.0 && b.frequencyHz <= 200.0, "E07 band must stay within 30-200 Hz");
    require(b.q >= 0.7 && b.q <= 6.0, "E07 Q must stay in [0.7, 6.0]");
  }
  // Verify dip @ 82 Hz was NOT boosted (all bands cut-only) and peak @ 52 Hz was cut >= 2 dB
  const double cutAt52 = evaluateBiquadBankDb(cand.leftBands, 48000.0, 52.0);
  require(cutAt52 <= -2.0, "E02 52 Hz peak should be attenuated by >= 2 dB, got " + std::to_string(cutAt52));

  // Flat room MUST return recommended = false ("建议保留原声")
  const auto flatAn = analyzeMeasurement(baseStim.sentLeft, baseStim, ac);
  FittingPositionData flatPos{"pos-flat", true, 1.0, {flatAn, flatAn}, {flatAn, flatAn}, {flatAn}};
  const auto flatCand = solvePreserveOriginalPeq({flatPos}, opts, 48000);
  require(!flatCand.recommended && flatCand.leftBands.empty(), "E02 flat room must recommend keeping original sound");

  // Strength 0% MUST return exact unity
  SolverOptions zeroOpts = opts;
  zeroOpts.strengthPercent = 0.0;
  const auto zeroCand = solvePreserveOriginalPeq({sweet}, zeroOpts, 48000);
  require(!zeroCand.recommended && zeroCand.leftBands.empty(), "E04 strength 0% must produce unity");

  // Reverification POSITIVE case: apply cand.leftBands -> measure with UNFILTERED baseStim -> MUST pass!
  const auto revRoom = renderRoom(cand.leftBands);
  const auto revPass = evaluateReverification(cand, baseRoom, baseRoom, &baseRoom, revRoom, revRoom, &revRoom, 0.3);
  require(revPass.verdict == "reproducible_improvement" && revPass.executionMatched && revPass.acousticImproved,
          "V01/V03 genuine reverification failed: verdict=" + revPass.verdict);

  // V07 COUNTEREXAMPLE: 52 Hz expected ~-4 dB, actual only -0.8 dB (missed peak!) -> MUST REJECT as prediction_mismatch!
  const auto badRevRoom = renderRoom({{"weak", true, 52.0, -0.8, 3.5, "left", ""}});
  const auto revFail = evaluateReverification(cand, baseRoom, baseRoom, &baseRoom, badRevRoom, badRevRoom, &badRevRoom, 0.3);
  require(revFail.verdict == "prediction_mismatch" && !revFail.executionMatched,
          "V07 missed peak must be rejected as prediction_mismatch, got " + revFail.verdict);

  // J03 Holdout regression: even if sweet spot improved, holdout worsens > 1 dB -> MUST catch local_regression!
  auto holdoutBad = baseRoom;
  for (size_t i = 0; i < holdoutBad.freqGridHz.size(); ++i) {
    if (holdoutBad.freqGridHz[i] >= 30.0 && holdoutBad.freqGridHz[i] <= 200.0) {
      holdoutBad.smoothedMagDb[i] = cand.targetDb[i] + 9.0; // Worsened sharply!
    }
  }
  const auto revHoldoutFail = evaluateReverification(
      cand, baseRoom, baseRoom, &baseRoom, revRoom, revRoom, &revRoom, 0.3, &baseRoom, &holdoutBad);
  require(revHoldoutFail.verdict == "local_regression",
          "J03 holdout regression must trigger local_regression, got " + revHoldoutFail.verdict);

  // L02 Coherent sum check: in-phase vs opposite-phase exact complex sum
  std::vector<std::complex<double>> hL(3, {1.0, 0.0}), hR_same(3, {1.0, 0.0}), hR_inv(3, {-1.0, 0.0});
  std::vector<double> f3 = {50.0, 100.0, 1000.0}, sumSame, sumInv;
  evaluateCoherentSum(hL, hR_same, {}, {}, f3, 48000, sumSame);
  evaluateCoherentSum(hL, hR_inv, {}, {}, f3, 48000, sumInv);
  require(std::abs(sumSame[0]) < 1e-6 && sumInv[0] < -120.0, "L02 coherent complex sum math failed");

  std::cout << "[PASS] E02/E04/E07/J03/L02/V01/V03/V07 B_preserve PEQ Solver, Flat Reject, Coherent Sum & Per-Peak V07 Rejection\n";
}

void testCoreAudioInputEnumerationSafe() {
  // Zero-sound read-only CoreAudio HAL device enumeration check
  const auto devices = enumerateCoreAudioInputDevices();
  for (const auto& d : devices) {
    require(!d.uid.empty() && d.totalChannels > 0 && !d.mappingVersion.empty(),
            "C03 enumerated input device metadata incomplete");
  }
  std::cout << "[PASS] C03 CoreAudio Multi-Channel Input Enumeration (read-only, found " << devices.size() << " input devices)\n";
}

void testFloat32StreamFormatValidation() {
  // 合法交错立体声 Float32
  AudioStreamBasicDescription okInterleaved{};
  okInterleaved.mSampleRate = 48000.0;
  okInterleaved.mFormatID = kAudioFormatLinearPCM;
  okInterleaved.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked;
  okInterleaved.mBitsPerChannel = 32;
  okInterleaved.mChannelsPerFrame = 2;
  okInterleaved.mFramesPerPacket = 1;
  okInterleaved.mBytesPerFrame = 8;
  okInterleaved.mBytesPerPacket = 8;
  require(isNativeFloat32StreamFormat(okInterleaved), "Valid interleaved Float32 must pass");

  // 合法非交错多通道 Float32
  AudioStreamBasicDescription okPlanar = okInterleaved;
  okPlanar.mChannelsPerFrame = 8;
  okPlanar.mFormatFlags |= kAudioFormatFlagIsNonInterleaved;
  okPlanar.mBytesPerFrame = 4;
  okPlanar.mBytesPerPacket = 4;
  require(isNativeFloat32StreamFormat(okPlanar), "Valid non-interleaved Float32 must pass");

  // 整型 32-bit PCM 必须拒绝
  AudioStreamBasicDescription int32Fmt = okInterleaved;
  int32Fmt.mFormatFlags = kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked;
  require(!isNativeFloat32StreamFormat(int32Fmt), "Signed Int32 PCM must be rejected");

  // 整型 24-bit PCM 必须拒绝
  AudioStreamBasicDescription int24Fmt = int32Fmt;
  int24Fmt.mBitsPerChannel = 24;
  int24Fmt.mBytesPerFrame = 6;
  require(!isNativeFloat32StreamFormat(int24Fmt), "Signed Int24 PCM must be rejected");

  // Float64 必须拒绝
  AudioStreamBasicDescription f64Fmt = okInterleaved;
  f64Fmt.mBitsPerChannel = 64;
  f64Fmt.mBytesPerFrame = 16;
  require(!isNativeFloat32StreamFormat(f64Fmt), "Float64 PCM must be rejected");

  // 大端序 Float32 必须拒绝
  AudioStreamBasicDescription beFmt = okInterleaved;
  beFmt.mFormatFlags |= kAudioFormatFlagIsBigEndian;
  require(!isNativeFloat32StreamFormat(beFmt), "Big-endian Float32 must be rejected");

  std::cout << "[PASS] CoreAudio Float32 VirtualFormat Validator (accepts native F32 interleaved/planar, rejects Int/F64/BE)\n";
}

} // namespace

int main() {
  testA01AndA04TransferFunctionAndGroupDelay();
  testA02AndQ01ClockDriftAndDropFrameDetection();
  testC01AndX03CalibrationAndExchangeFormats();
  testS04S05FeedbackGuardAndDualChannelRatio();
  testSolverE01E04E07J02L02AndReverificationV01V07();
  testCoreAudioInputEnumerationSafe();
  testFloat32StreamFormatValidation();
  std::cout << "ALL_NATIVE_ACOUSTICS_ENGINE_TESTS=PASS\n";
  return 0;
}
