#include "../audio_decoder.hpp"
#include "../dsp_pipeline.hpp"
#include "../json_util.hpp"
#include "../loudness_analyzer.hpp"
#include "../lpcm_stream_output.hpp"

#include <atomic>
#include <cassert>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <fcntl.h>
#include <fstream>
#include <iostream>
#include <sys/stat.h>
#include <thread>
#include <unistd.h>
#include <vector>

using namespace mousa::audio;

namespace {

constexpr double kPi = 3.14159265358979323846264338327950288;

double measureRmsDb(const std::vector<double>& buf, size_t skip = 0, size_t end = 0) {
  const size_t lim = (end > skip && end <= buf.size()) ? end : buf.size();
  double sum = 0.0;
  size_t count = 0;
  for (size_t i = skip; i < lim; ++i) {
    sum += buf[i] * buf[i];
    ++count;
  }
  const double rms = std::sqrt(sum / std::max<size_t>(1, count));
  return 20.0 * std::log10(std::max(1e-15, rms));
}

void writeU16LE(std::vector<uint8_t>& out, uint16_t v) {
  out.push_back(static_cast<uint8_t>(v & 0xFF));
  out.push_back(static_cast<uint8_t>((v >> 8) & 0xFF));
}
void writeU32LE(std::vector<uint8_t>& out, uint32_t v) {
  out.push_back(static_cast<uint8_t>(v & 0xFF));
  out.push_back(static_cast<uint8_t>((v >> 8) & 0xFF));
  out.push_back(static_cast<uint8_t>((v >> 16) & 0xFF));
  out.push_back(static_cast<uint8_t>((v >> 24) & 0xFF));
}
void writeU64LE(std::vector<uint8_t>& out, uint64_t v) {
  writeU32LE(out, static_cast<uint32_t>(v & 0xFFFFFFFFULL));
  writeU32LE(out, static_cast<uint32_t>((v >> 32) & 0xFFFFFFFFULL));
}
void writeU16BE(std::vector<uint8_t>& out, uint16_t v) {
  out.push_back(static_cast<uint8_t>((v >> 8) & 0xFF));
  out.push_back(static_cast<uint8_t>(v & 0xFF));
}
void writeU32BE(std::vector<uint8_t>& out, uint32_t v) {
  out.push_back(static_cast<uint8_t>((v >> 24) & 0xFF));
  out.push_back(static_cast<uint8_t>((v >> 16) & 0xFF));
  out.push_back(static_cast<uint8_t>((v >> 8) & 0xFF));
  out.push_back(static_cast<uint8_t>(v & 0xFF));
}
void writeU64BE(std::vector<uint8_t>& out, uint64_t v) {
  writeU32BE(out, static_cast<uint32_t>((v >> 32) & 0xFFFFFFFFULL));
  writeU32BE(out, static_cast<uint32_t>(v & 0xFFFFFFFFULL));
}

void testPeqFrequencyResponse() {
  constexpr uint32_t kSr = 96000;
  constexpr size_t kN = 48000;
  DspPipeline64 dsp;
  DspConfig cfg;
  cfg.peqEnabled = true;
  cfg.headroomMode = HeadroomMode::Manual;
  cfg.manualHeadroomDb = 0.0;
  cfg.peqBands.push_back({true, PeqFilterType::Peaking, 80.0, 6.0, 1.4});
  dsp.prepare(kSr);
  dsp.updateConfig(cfg);
  dsp.resetState();

  std::vector<double> l(kN), r(kN);
  for (size_t i = 0; i < kN; ++i) {
    const double s = 0.1 * std::sin(2.0 * kPi * 80.0 * static_cast<double>(i) / kSr);
    l[i] = s;
    r[i] = s;
  }
  const double inDb = measureRmsDb(l, kN / 2);
  dsp.processInPlace(l.data(), r.data(), kN);
  const double gain80 = measureRmsDb(l, kN / 2) - inDb;
  if (std::abs(gain80 - 6.0) > 0.1) {
    std::cerr << "FAIL PEQ 80Hz gain expected +6.0 dB got " << gain80 << "\n";
    std::exit(1);
  }

  // Also test extreme LowShelf Q=12, +12 dB -> must produce finite coefficients (no NaN!)
  const auto shelf = computeBiquadCoeffs(PeqFilterType::LowShelf, 48000.0, 60.0, 12.0, 12.0);
  if (!std::isfinite(shelf.b0) || !std::isfinite(shelf.a1)) {
    std::cerr << "FAIL LowShelf extreme Q produced non-finite coeffs\n";
    std::exit(1);
  }
  std::cout << "[PASS] 64-bit TDF-II PEQ exact response (+6.0 dB @ 80Hz: " << gain80 << " dB) & Shelf Q=12 finite\n";
}

void testLoudnessAndAutoHeadroom() {
  constexpr uint32_t kSr = 48000;
  constexpr size_t kN = 48000;
  DspPipeline64 dsp;
  DspConfig cfg;
  cfg.loudnessEnabled = true;
  cfg.loudnessMode = LoudnessMode::SceneTier;
  cfg.loudnessTier = LoudnessTier::Night;
  cfg.nightCurve = {90.0, 6.0, 9000.0, 3.0};
  cfg.headroomMode = HeadroomMode::Auto;
  dsp.prepare(kSr);
  dsp.updateConfig(cfg);
  dsp.resetState();

  std::vector<double> l(kN), r(kN);
  for (size_t i = 0; i < kN; ++i) {
    const double s = 0.999 * std::sin(2.0 * kPi * 50.0 * static_cast<double>(i) / kSr);
    l[i] = s;
    r[i] = s;
  }
  dsp.processInPlace(l.data(), r.data(), kN);
  const auto tel = dsp.getTelemetry();
  if (tel.clippedSamples != 0 || tel.appliedHeadroomDb > -5.5) {
    std::cerr << "FAIL Auto Headroom clips=" << tel.clippedSamples << " headroom=" << tel.appliedHeadroomDb << "\n";
    std::exit(1);
  }

  // Verify Q=20 sharp peak + IR peak gain + VolumeDynamic no-double-attenuation
  DspConfig q20;
  q20.peqEnabled = true;
  q20.peqBands.push_back({true, PeqFilterType::Peaking, 73.3, 9.0, 20.0});
  const double hrQ20 = DspPipeline64::computeAutoHeadroomDb(q20, 48000, 0.0);
  if (hrQ20 > -9.2) {
    std::cerr << "FAIL Auto Headroom missed Q=20 peak: " << hrQ20 << "\n";
    std::exit(1);
  }
  DspConfig convCfg;
  convCfg.convolutionEnabled = true;
  const double hrConv = DspPipeline64::computeAutoHeadroomDb(convCfg, 48000, 6.0);
  if (hrConv > -6.2) {
    std::cerr << "FAIL Auto Headroom ignored IR peak gain: " << hrConv << "\n";
    std::exit(1);
  }
  DspConfig dynVol;
  dynVol.loudnessEnabled = true;
  dynVol.loudnessMode = LoudnessMode::VolumeDynamic;
  dynVol.softwareVolumeDb = -20.0;
  const double hrDyn = DspPipeline64::computeAutoHeadroomDb(dynVol, 48000, 0.0);
  if (std::abs(hrDyn) > 0.01) {
    std::cerr << "FAIL VolumeDynamic double-attenuated at -20 dB: " << hrDyn << "\n";
    std::exit(1);
  }
  std::cout << "[PASS] Auto Headroom (Night Loudness, Q=20 peak=" << hrQ20 << " dB, IR peak=" << hrConv
            << " dB, VolumeDynamic no-double-atten=" << hrDyn << " dB)\n";
}

void testPartitionedConvolution64AndTrueStereo() {
  PartitionedConvolver64 conv;
  std::vector<double> irLL(6000, 0.0), irRR(6000, 0.0), irLR(6000, 0.0), irRL(6000, 0.0);
  irLL[100] = 0.5;
  irLL[4500] = 0.25;
  irRR[100] = 0.6;
  irLR[200] = 0.125; // L -> R crossfeed
  irRL[300] = 0.0625; // R -> L crossfeed
  if (!conv.load(irLL, irRR, irLR, irRL)) {
    std::cerr << "FAIL PartitionedConvolver64::load True-Stereo\n";
    std::exit(1);
  }

  constexpr size_t kTotal = 16384;
  std::vector<double> l(kTotal, 0.0), r(kTotal, 0.0);
  l[0] = 1.0;
  r[0] = 0.5;
  size_t pos = 0;
  while (pos < kTotal) {
    const size_t chunk = std::min<size_t>(777, kTotal - pos);
    conv.processBlock(l.data() + pos, r.data() + pos, chunk);
    pos += chunk;
  }

  constexpr size_t kLat = PartitionedConvolver64::kBlockSize;
  if (std::abs(l[kLat + 100] - 0.5) > 1e-9 ||
      std::abs(l[kLat + 4500] - 0.25) > 1e-9 ||
      std::abs(l[kLat + 300] - 0.03125) > 1e-9 ||
      std::abs(r[kLat + 100] - 0.3) > 1e-9 ||
      std::abs(r[kLat + 200] - 0.125) > 1e-9) {
    std::cerr << "FAIL True-Stereo Convolution mismatch\n";
    std::exit(1);
  }
  std::cout << "[PASS] 64-bit Accelerate vDSP Multi-Partition & 4ch True-Stereo Convolution exact to <1e-9\n";
}

void testResampleIrMinimumPhase() {
  // Minimum-phase REW IR with unit impulse right at index 0 -> upsample 48k -> 192k must preserve 0.00 dB DC & 15 kHz!
  std::vector<double> ir(1024, 0.0);
  ir[0] = 1.0;
  const auto up = resampleIrSinc(ir, 48000, 192000);
  double dcSum = 0.0;
  double re15k = 0.0, im15k = 0.0;
  for (size_t n = 0; n < up.size(); ++n) {
    dcSum += up[n];
    const double ph = 2.0 * kPi * 15000.0 * static_cast<double>(n) / 192000.0;
    re15k += up[n] * std::cos(ph);
    im15k -= up[n] * std::sin(ph);
  }
  const double dcDb = 20.0 * std::log10(std::max(1e-12, std::abs(dcSum)));
  const double f15Db = 20.0 * std::log10(std::max(1e-12, std::hypot(re15k, im15k)));
  if (std::abs(dcDb) > 0.05 || std::abs(f15Db) > 0.05) {
    std::cerr << "FAIL Minimum-Phase IR resample 48k->192k DC=" << dcDb << " dB, 15kHz=" << f15Db << " dB\n";
    std::exit(1);
  }
  std::cout << "[PASS] Minimum-Phase REW IR Resample 48k->192k zero truncation (DC=" << dcDb << " dB, 15kHz=" << f15Db << " dB)\n";
}

void testMasteringResamplerSnr() {
  // Measure 44.1 kHz -> 48 kHz SNR at 10 kHz & 19 kHz using exact least-squares sine fit (must be >130 dB!)
  auto measureToneSnr = [](uint32_t srcRate, uint32_t dstRate, double freqHz) -> double {
    MasteringResampler64 res;
    if (!res.configure(srcRate, dstRate)) {
      std::cerr << "FAIL MasteringResampler64 configure\n";
      std::exit(1);
    }
    const size_t inN = srcRate; // 1 second
    std::vector<double> inL(inN), inR(inN);
    for (size_t i = 0; i < inN; ++i) {
      const double s = 0.5 * std::sin(2.0 * kPi * freqHz * static_cast<double>(i) / static_cast<double>(srcRate));
      inL[i] = s;
      inR[i] = s;
    }
    std::vector<double> allL, allR, chunkL, chunkR;
    for (size_t pos = 0; pos < inN; pos += 1024) {
      const size_t take = std::min<size_t>(1024, inN - pos);
      res.process(inL.data() + pos, inR.data() + pos, take, chunkL, chunkR);
      allL.insert(allL.end(), chunkL.begin(), chunkL.end());
    }
    res.flush(chunkL, chunkR);
    allL.insert(allL.end(), chunkL.begin(), chunkL.end());

    // Analyze steady-state center window via least-squares projection onto cos(w*n), sin(w*n)
    const size_t start = allL.size() / 4;
    const size_t end = (allL.size() * 3) / 4;
    double cSum = 0.0, sSum = 0.0, cc = 0.0, ss = 0.0, cs = 0.0;
    for (size_t n = start; n < end; ++n) {
      const double ph = 2.0 * kPi * freqHz * static_cast<double>(n) / static_cast<double>(dstRate);
      const double c = std::cos(ph);
      const double s = std::sin(ph);
      cSum += allL[n] * c;
      sSum += allL[n] * s;
      cc += c * c;
      ss += s * s;
      cs += c * s;
    }
    const double det = cc * ss - cs * cs;
    const double a = (cSum * ss - sSum * cs) / det;
    const double b = (cc * sSum - cs * cSum) / det;
    double sigPow = 0.0, errPow = 0.0;
    for (size_t n = start; n < end; ++n) {
      const double ph = 2.0 * kPi * freqHz * static_cast<double>(n) / static_cast<double>(dstRate);
      const double fit = a * std::cos(ph) + b * std::sin(ph);
      const double err = allL[n] - fit;
      sigPow += fit * fit;
      errPow += err * err;
    }
    return 10.0 * std::log10(sigPow / std::max(1e-30, errPow));
  };

  const double snr10k = measureToneSnr(44100, 48000, 10000.0);
  const double snr19k = measureToneSnr(44100, 48000, 19000.0);
  const double snrDown = measureToneSnr(96000, 44100, 15000.0);
  if (snr10k < 130.0 || snr19k < 125.0 || snrDown < 130.0) {
    std::cerr << "FAIL MasteringResampler64 SNR too low: 10k=" << snr10k << " 19k=" << snr19k << " 96->44.1=" << snrDown << "\n";
    std::exit(1);
  }
  std::cout << "[PASS] Apple AudioConverter Mastering Resampler SNR: 44.1->48 @10k=" << snr10k
            << " dB, @19k=" << snr19k << " dB, 96->44.1=" << snrDown << " dB\n";
}

void testQuantizers24And32Bit() {
  constexpr size_t kN = 16384;
  DspPipeline64 dsp;
  dsp.prepare(48000);
  std::vector<double> l(kN), r(kN);
  for (size_t i = 0; i < kN; ++i) {
    const double s = 0.5 * std::sin(2.0 * kPi * 1000.0 * static_cast<double>(i) / 48000.0);
    l[i] = s;
    r[i] = s;
  }
  std::vector<uint8_t> packed(kN * 6);
  dsp.quantizeToS24Packed(l.data(), r.data(), kN, packed.data());
  double errSum = 0.0, sigSum = 0.0;
  for (size_t i = 0; i < kN; ++i) {
    int32_t qL = static_cast<int32_t>(packed[i * 6 + 0]) | (static_cast<int32_t>(packed[i * 6 + 1]) << 8) |
                 (static_cast<int32_t>(packed[i * 6 + 2]) << 16);
    if (qL & 0x800000) qL |= ~0xFFFFFF;
    const double err = static_cast<double>(qL) / 8388608.0 - l[i];
    errSum += err * err;
    sigSum += l[i] * l[i];
  }
  const double snr24 = 10.0 * std::log10(sigSum / std::max(1e-30, errSum));

  // Verify true 32-bit DAC dither (>175 dB SNR, zero +48 dB 24-bit noise penalty!)
  std::vector<int32_t> s32(kN * 2);
  dsp.quantizeToS32(l.data(), r.data(), kN, s32.data(), 32);
  double err32 = 0.0;
  for (size_t i = 0; i < kN; ++i) {
    const double err = static_cast<double>(s32[i * 2]) / 2147483648.0 - l[i];
    err32 += err * err;
  }
  const double snr32 = 10.0 * std::log10(sigSum / std::max(1e-30, err32));

  // Verify 24-in-32 leaves bottom 8 bits strictly zero!
  dsp.quantizeToS32(l.data(), r.data(), kN, s32.data(), 24);
  for (size_t i = 0; i < kN * 2; ++i) {
    if ((static_cast<uint32_t>(s32[i]) & 0xFFU) != 0) {
      std::cerr << "FAIL 24-in-32 low 8 bits non-zero\n";
      std::exit(1);
    }
  }
  if (snr24 < 132.0 || snr32 < 175.0) {
    std::cerr << "FAIL Quantizer SNR 24=" << snr24 << " 32=" << snr32 << "\n";
    std::exit(1);
  }
  std::cout << "[PASS] Quantizer TPDF SNR: 24-bit=" << snr24 << " dB, true 32-bit=" << snr32 << " dB, 24-in-32 low8=0\n";
}

void testEbuR128AndFs4TruePeak() {
  for (uint32_t sr : {44100U, 48000U, 96000U}) {
    EbuR128Analyzer analyzer(sr, false);
    const size_t n = sr * 2;
    std::vector<double> l(n), r(n);
    for (size_t i = 0; i < n; ++i) {
      const double s = 0.1 * std::sin(2.0 * kPi * 997.0 * static_cast<double>(i) / static_cast<double>(sr));
      l[i] = s;
      r[i] = s;
    }
    analyzer.process(l.data(), r.data(), n);
    const auto res = analyzer.finalize();
    if (std::abs(res.integratedLufs - (-20.0)) > 0.08 || std::abs(res.truePeakDbtp - (-20.0)) > 0.10) {
      std::cerr << "FAIL EBU R128 stereo @ " << sr << "Hz: LUFS=" << res.integratedLufs << " TP=" << res.truePeakDbtp << "\n";
      std::exit(1);
    }
  }

  // Mono source must measure -23.01 LUFS (NOT -20.00 LUFS!)
  {
    EbuR128Analyzer mono(48000, true);
    const size_t n = 48000 * 2;
    std::vector<double> l(n);
    for (size_t i = 0; i < n; ++i) l[i] = 0.1 * std::sin(2.0 * kPi * 997.0 * static_cast<double>(i) / 48000.0);
    mono.process(l.data(), l.data(), n);
    const auto res = mono.finalize();
    if (std::abs(res.integratedLufs - (-23.01)) > 0.08) {
      std::cerr << "FAIL EBU R128 mono LUFS=" << res.integratedLufs << " expected -23.01\n";
      std::exit(1);
    }
  }

  // Fs/4 shifted 0 dBTP sine wave with smooth Hann fade-in/out (samples = +/- 0.70710678, true peak = 0.000 dBTP!)
  {
    EbuR128Analyzer tp(48000, false);
    const size_t n = 4096;
    std::vector<double> l(n), r(n);
    for (size_t i = 0; i < n; ++i) {
      double env = 1.0;
      if (i < 128) env = 0.5 - 0.5 * std::cos(kPi * static_cast<double>(i) / 128.0);
      else if (i > n - 128) env = 0.5 - 0.5 * std::cos(kPi * static_cast<double>(n - i) / 128.0);
      const double s = env * std::sin(kPi * 0.5 * static_cast<double>(i) + kPi * 0.25);
      l[i] = s;
      r[i] = s;
    }
    tp.process(l.data(), r.data(), n);
    const auto res = tp.finalize();
    if (std::abs(res.truePeakDbtp - 0.0) > 0.01) {
      std::cerr << "FAIL Fs/4 True Peak expected 0.00 dBTP got " << res.truePeakDbtp << "\n";
      std::exit(1);
    }
    std::cout << "[PASS] EBU R128 (44.1/48/96k stereo, mono -23.01 LUFS) & Fs/4 True Peak=" << res.truePeakDbtp << " dBTP\n";
  }

  // Audit #15: Verify pooled blockHistogram matches continuous 2-track album EBU R128 within 0.08 LU
  // (loud track -6 dBFS followed by quiet track -22 dBFS -> naive ungated average errs by ~2.85 LU)
  {
    const uint32_t sr = 48000;
    const size_t n = sr * 10;
    std::vector<double> loudL(n), loudR(n), quietL(n), quietR(n);
    for (size_t i = 0; i < n; ++i) {
      const double phase = 2.0 * kPi * 997.0 * static_cast<double>(i) / static_cast<double>(sr);
      loudL[i] = loudR[i] = 0.5 * std::sin(phase);
      quietL[i] = quietR[i] = 0.07943 * std::sin(phase); // -16 dB relative to loud track
    }
    EbuR128Analyzer cont(sr, false);
    cont.process(loudL.data(), loudR.data(), n);
    cont.process(quietL.data(), quietR.data(), n);
    const auto contRes = cont.finalize();

    EbuR128Analyzer a1(sr, false), a2(sr, false);
    a1.process(loudL.data(), loudR.data(), n);
    a2.process(quietL.data(), quietR.data(), n);
    const auto r1 = a1.finalize();
    const auto r2 = a2.finalize();
    if (r1.blockHistogram.empty() || r2.blockHistogram.empty()) {
      std::cerr << "FAIL #15 blockHistogram was empty\n";
      std::exit(1);
    }
    double sum1 = 0.0, cnt1 = 0.0;
    for (const auto& h : {r1.blockHistogram, r2.blockHistogram}) {
      for (const auto& [tenths, c] : h) {
        const double p = std::pow(10.0, (static_cast<double>(tenths) / 10.0 + 0.691) / 10.0);
        sum1 += p * static_cast<double>(c);
        cnt1 += static_cast<double>(c);
      }
    }
    const double relThresh = (sum1 / cnt1) * 0.1;
    double sum2 = 0.0, cnt2 = 0.0;
    for (const auto& h : {r1.blockHistogram, r2.blockHistogram}) {
      for (const auto& [tenths, c] : h) {
        const double p = std::pow(10.0, (static_cast<double>(tenths) / 10.0 + 0.691) / 10.0);
        if (p > relThresh) {
          sum2 += p * static_cast<double>(c);
          cnt2 += static_cast<double>(c);
        }
      }
    }
    const double pooledLufs = -0.691 + 10.0 * std::log10(sum2 / cnt2);
    const double naiveUngated = 10.0 * std::log10(0.5 * (std::pow(10.0, r1.integratedLufs / 10.0) + std::pow(10.0, r2.integratedLufs / 10.0)));
    if (std::abs(pooledLufs - contRes.integratedLufs) > 0.08) {
      std::cerr << "FAIL #15 pooled blockHistogram album LUFS=" << pooledLufs
                << " vs continuous=" << contRes.integratedLufs << "\n";
      std::exit(1);
    }
    std::cout << "[PASS] #15 Pooled EBU R128 blockHistogram album LUFS=" << pooledLufs
              << " vs continuous=" << contRes.integratedLufs << " (delta="
              << std::abs(pooledLufs - contRes.integratedLufs) << " LU; old naive ungated=" << naiveUngated << " LUFS)\n";
  }
}

void testDsd2StageFirFrequencyResponse() {
  // Verify 2-stage DSD64 -> 88.2k FIR composite frequency response:
  // Stage 1: 65 taps @ 2.8224 MHz (cutoff 0.45/8), Stage 2: 129 taps @ 352.8 kHz (cutoff 0.435/4)
  const auto h1 = AudioDecoder::buildKaiserLowpass(65, 0.45 / 8.0, 9.5);
  const auto h2 = AudioDecoder::buildKaiserLowpass(129, 0.435 / 4.0, 10.5);

  auto evalFirDb = [](const std::vector<double>& h, double fs, double f) {
    double re = 0.0, im = 0.0;
    for (size_t n = 0; n < h.size(); ++n) {
      const double ph = 2.0 * kPi * f * static_cast<double>(n) / fs;
      re += h[n] * std::cos(ph);
      im -= h[n] * std::sin(ph);
    }
    return 20.0 * std::log10(std::max(1e-12, std::hypot(re, im)));
  };

  auto totalDb = [&](double f) { return evalFirDb(h1, 2822400.0, f) + evalFirDb(h2, 352800.0, f); };
  const double db20k = totalDb(20000.0);
  const double db50k = totalDb(50000.0);
  const double db70k = totalDb(70000.0);
  if (std::abs(db20k) > 0.05 || db50k > -90.0 || db70k > -100.0) {
    std::cerr << "FAIL DSD64 2-stage FIR: 20k=" << db20k << " dB, 50k=" << db50k << " dB, 70k=" << db70k << " dB\n";
    std::exit(1);
  }
  std::cout << "[PASS] DSD64 2-stage FIR decimation response: 20kHz=" << db20k
            << " dB, 50kHz=" << db50k << " dB, 70kHz=" << db70k << " dB\n";
}

void testDsfDffAndCueSegment(const std::string& tmpDir) {
  // 1. DSF test
  const std::string dsfPath = tmpDir + "/synthetic-test-dsd64.dsf";
  constexpr uint32_t kBlockBytes = 4096;
  constexpr uint64_t kSamplesPerCh = kBlockBytes * 8ULL;
  std::vector<uint8_t> dsf;
  dsf.insert(dsf.end(), {'D', 'S', 'D', ' '});
  writeU64LE(dsf, 28);
  writeU64LE(dsf, 28 + 52 + 12 + kBlockBytes * 2);
  writeU64LE(dsf, 0);
  dsf.insert(dsf.end(), {'f', 'm', 't', ' '});
  writeU64LE(dsf, 52);
  writeU32LE(dsf, 1);
  writeU32LE(dsf, 0);
  writeU32LE(dsf, 2);
  writeU32LE(dsf, 2);
  writeU32LE(dsf, 2822400);
  writeU32LE(dsf, 1);
  writeU64LE(dsf, kSamplesPerCh);
  writeU32LE(dsf, kBlockBytes);
  writeU32LE(dsf, 0);
  dsf.insert(dsf.end(), {'d', 'a', 't', 'a'});
  writeU64LE(dsf, 12 + kBlockBytes * 2);
  for (uint32_t i = 0; i < kBlockBytes * 2; ++i) dsf.push_back(0x69);
  { std::ofstream f(dsfPath, std::ios::binary); f.write(reinterpret_cast<const char*>(dsf.data()), static_cast<std::streamsize>(dsf.size())); }

  AudioDecoder dec;
  std::string err;
  if (!dec.openLocalFile(dsfPath, err)) { std::cerr << "FAIL DSF: " << err << "\n"; std::exit(1); }
  std::vector<int32_t> dop(64 * 2);
  if (dec.readDopS32Frames(dop.data(), 64) != 64) { std::cerr << "FAIL DoP read\n"; std::exit(1); }
  for (size_t i = 0; i < 64; ++i) {
    const uint8_t expected = (i & 1U) ? 0xFA : 0x05;
    if (((static_cast<uint32_t>(dop[i * 2]) >> 24) & 0xFF) != expected) { std::cerr << "FAIL DoP marker\n"; std::exit(1); }
  }
  dec.seekMs(0);
  std::vector<double> l(256), r(256);
  if (dec.readDoubleFrames(l.data(), r.data(), 256) != 256) { std::cerr << "FAIL DSF FIR read\n"; std::exit(1); }
  std::remove(dsfPath.c_str());

  // 2. DFF with DSD chunk BEFORE PROP chunk!
  const std::string dffPath = tmpDir + "/synthetic-order-test.dff";
  std::vector<uint8_t> propBody;
  propBody.insert(propBody.end(), {'S', 'N', 'D', ' '});
  propBody.insert(propBody.end(), {'F', 'S', ' ', ' '}); writeU64BE(propBody, 4); writeU32BE(propBody, 2822400);
  propBody.insert(propBody.end(), {'C', 'H', 'N', 'L'}); writeU64BE(propBody, 2); writeU16BE(propBody, 2);
  propBody.insert(propBody.end(), {'C', 'M', 'P', 'R'}); writeU64BE(propBody, 4); propBody.insert(propBody.end(), {'D', 'S', 'D', ' '});

  std::vector<uint8_t> dff;
  const uint64_t dsdBytes = 1024;
  const uint64_t frm8Size = 4 + (12 + dsdBytes) + (12 + propBody.size());
  dff.insert(dff.end(), {'F', 'R', 'M', '8'}); writeU64BE(dff, frm8Size);
  dff.insert(dff.end(), {'D', 'S', 'D', ' '});
  // Place DSD chunk BEFORE PROP!
  dff.insert(dff.end(), {'D', 'S', 'D', ' '}); writeU64BE(dff, dsdBytes);
  for (uint64_t i = 0; i < dsdBytes; ++i) dff.push_back(0x69);
  dff.insert(dff.end(), {'P', 'R', 'O', 'P'}); writeU64BE(dff, propBody.size());
  dff.insert(dff.end(), propBody.begin(), propBody.end());
  { std::ofstream f(dffPath, std::ios::binary); f.write(reinterpret_cast<const char*>(dff.data()), static_cast<std::streamsize>(dff.size())); }

  if (!dec.openLocalFile(dffPath, err)) { std::cerr << "FAIL DFF (DSD before PROP): " << err << "\n"; std::exit(1); }
  std::remove(dffPath.c_str());

  // 3. CUE segment bounds test on a synthetic 2-second 48 kHz WAV file (segment 500ms..1250ms = exact 36000 frames!)
  const std::string wavPath = tmpDir + "/synthetic-cue-test.wav";
  constexpr uint32_t kWavFrames = 96000;
  std::vector<uint8_t> wav;
  wav.insert(wav.end(), {'R', 'I', 'F', 'F'}); writeU32LE(wav, 36 + kWavFrames * 4);
  wav.insert(wav.end(), {'W', 'A', 'V', 'E', 'f', 'm', 't', ' '}); writeU32LE(wav, 16);
  writeU16LE(wav, 1); writeU16LE(wav, 2); writeU32LE(wav, 48000); writeU32LE(wav, 48000 * 4); writeU16LE(wav, 4); writeU16LE(wav, 16);
  wav.insert(wav.end(), {'d', 'a', 't', 'a'}); writeU32LE(wav, kWavFrames * 4);
  wav.resize(wav.size() + kWavFrames * 4, 0);
  { std::ofstream f(wavPath, std::ios::binary); f.write(reinterpret_cast<const char*>(wav.data()), static_cast<std::streamsize>(wav.size())); }

  if (!dec.openLocalFile(wavPath, err)) { std::cerr << "FAIL WAV cue test: " << err << "\n"; std::exit(1); }
  dec.setSegmentBounds(500, 1250);
  size_t totalRead = 0;
  while (true) {
    const size_t n = dec.readDoubleFrames(l.data(), r.data(), 256);
    if (n == 0) break;
    totalRead += n;
  }
  std::remove(wavPath.c_str());
  if (totalRead != 36000) {
    std::cerr << "FAIL CUE segment cropping expected 36000 frames got " << totalRead << "\n";
    std::exit(1);
  }
  std::cout << "[PASS] DSF DoP/FIR + DFF (DSD-before-PROP) + CUE segment exact cropping (36000 frames)\n";
}

void testJsonSurrogatesAndStrictGrammar() {
  using namespace mousa::json;
  Value v;
  // UTF-16 surrogate pair for musical note emoji U+1F3B5 (\uD83C\uDFB5) -> UTF-8 F0 9F 8E B5
  Parser p1("{\"t\":\"\\uD83C\\uDFB5\"}");
  if (!p1.parse(v) || !v.get("t") || v.get("t")->asString() != "\xF0\x9F\x8E\xB5") {
    std::cerr << "FAIL JSON UTF-16 surrogate pair decoding\n";
    std::exit(1);
  }
  for (const char* bad : {"\"\\u0000\"", "\"\\uD83C\"", "1.", "1e", "01"}) {
    Value bv;
    Parser bp(bad);
    if (bp.parse(bv)) {
      std::cerr << "FAIL JSON accepted invalid input: " << bad << "\n";
      std::exit(1);
    }
  }
  std::cout << "[PASS] JSON UTF-16 surrogate pairs & strict RFC8259 grammar\n";
}

void testPureDirectPreservesSoftwareAttenuation() {
  // Audit #01: 48 kHz 1 kHz sine, peak 0.5, softwareVolumeDb = -40 dB -> toggling pureDirect=true
  // MUST keep steady-state peak at 0.005 (0 dB jump, NOT +40 dB!) and report bitPerfect=false.
  constexpr uint32_t kSr = 48000;
  constexpr size_t kChunk = 1024;
  DspPipeline64 dsp;
  DspConfig cfg;
  cfg.pureDirect = false;
  cfg.softwareVolumeDb = -40.0;
  dsp.prepare(kSr);
  dsp.updateConfig(cfg);
  dsp.resetState();

  std::vector<double> l(kChunk), r(kChunk);
  auto fillSine = [&](size_t offset) {
    for (size_t i = 0; i < kChunk; ++i) {
      const double s = 0.5 * std::sin(2.0 * kPi * 1000.0 * static_cast<double>(offset + i) / kSr);
      l[i] = s;
      r[i] = s;
    }
  };
  fillSine(0);
  dsp.processInPlace(l.data(), r.data(), kChunk);
  double peakBefore = 0.0;
  for (size_t i = kChunk / 2; i < kChunk; ++i) peakBefore = std::max(peakBefore, std::abs(l[i]));

  // Toggle Pure Direct while -40 dB software attenuation is active!
  cfg.pureDirect = true;
  dsp.updateConfig(cfg);
  double peakMaxAfter = 0.0;
  for (size_t b = 1; b <= 8; ++b) {
    fillSine(b * kChunk);
    dsp.processInPlace(l.data(), r.data(), kChunk);
    for (size_t i = 0; i < kChunk; ++i) peakMaxAfter = std::max(peakMaxAfter, std::abs(l[i]));
  }
  if (peakMaxAfter > 0.0055 || peakBefore < 0.0045 || dsp.isBitPerfectOutput(false, 24, 24, true)) {
    std::cerr << "FAIL #01 Pure Direct jumped level: before=" << peakBefore << " after=" << peakMaxAfter
              << " bitPerfect=" << dsp.isBitPerfectOutput(false, 24, 24, true) << "\n";
    std::exit(1);
  }

  // Only once softwareVolumeDb returns to 0 dB (hardware preamp control) does Pure Direct become bit-perfect 0.500!
  cfg.softwareVolumeDb = 0.0;
  dsp.updateConfig(cfg);
  for (size_t b = 9; b <= 16; ++b) {
    fillSine(b * kChunk);
    dsp.processInPlace(l.data(), r.data(), kChunk);
  }
  double peakAt0 = 0.0;
  for (size_t i = 0; i < kChunk; ++i) peakAt0 = std::max(peakAt0, std::abs(l[i]));
  if (std::abs(peakAt0 - 0.5) > 0.01 || !dsp.isBitPerfectOutput(false, 24, 24, true)) {
    std::cerr << "FAIL #01 Pure Direct at 0 dB expected 0.500 & bitPerfect=true, got peak=" << peakAt0 << "\n";
    std::exit(1);
  }
  std::cout << "[PASS] #01 Pure Direct safety attenuation preserved (-40 dB peak=" << peakMaxAfter
            << ", 0 dB bitPerfect peak=" << peakAt0 << ")\n";
}

void testQuietTrackLevelingAnd3x12DbPeqHeadroom() {
  // Audit #02: Quiet track requesting +8 dB leveling with auto headroom, no PEQ/conv -> net +8.0 dB!
  constexpr uint32_t kSr = 48000;
  constexpr size_t kN = 24000;
  {
    DspPipeline64 dsp;
    DspConfig cfg;
    cfg.headroomMode = HeadroomMode::Auto;
    cfg.volumeLevelingGainDb = 8.0;
    dsp.prepare(kSr);
    dsp.updateConfig(cfg);
    dsp.resetState();

    std::vector<double> l(kN), r(kN);
    for (size_t i = 0; i < kN; ++i) {
      const double s = 0.1 * std::sin(2.0 * kPi * 1000.0 * static_cast<double>(i) / kSr);
      l[i] = s;
      r[i] = s;
    }
    const double inDb = measureRmsDb(l, kN / 2);
    dsp.processInPlace(l.data(), r.data(), kN);
    const double netGainDb = measureRmsDb(l, kN / 2) - inDb;
    if (std::abs(netGainDb - 8.0) > 0.1) {
      std::cerr << "FAIL #02 quiet track +8 dB leveling net gain got " << netGainDb << " dB\n";
      std::exit(1);
    }

    // Joint sourceTruePeakDb budget: -10 dBTP track + 8 dB leveling + 6 dB PEQ -> projected +4 dB -> headroom -5.0 dB
    DspConfig joint;
    joint.headroomMode = HeadroomMode::Auto;
    joint.hasSourceTruePeak = true;
    joint.sourceTruePeakDb = -10.0;
    joint.volumeLevelingGainDb = 8.0;
    joint.peqEnabled = true;
    joint.peqBands.push_back({true, PeqFilterType::Peaking, 1000.0, 6.0, 1.4});
    const double hrJoint = DspPipeline64::computeAutoHeadroomDb(joint, kSr, 0.0);
    if (std::abs(hrJoint - (-5.0)) > 0.15) {
      std::cerr << "FAIL #02 joint True Peak headroom expected -5.0 dB got " << hrJoint << "\n";
      std::exit(1);
    }
  }

  // Audit #03: Three 1 kHz +12 dB PEQ bands on 0.5 peak input -> auto headroom MUST NOT clip (0 clipped samples)!
  {
    DspPipeline64 dsp;
    DspConfig cfg;
    cfg.peqEnabled = true;
    cfg.headroomMode = HeadroomMode::Auto;
    cfg.peqBands.push_back({true, PeqFilterType::Peaking, 1000.0, 12.0, 1.0});
    cfg.peqBands.push_back({true, PeqFilterType::Peaking, 1000.0, 12.0, 1.0});
    cfg.peqBands.push_back({true, PeqFilterType::Peaking, 1000.0, 12.0, 1.0});
    dsp.prepare(kSr);
    dsp.updateConfig(cfg);
    dsp.resetState();

    constexpr size_t kChunk = 1024;
    std::vector<double> l(kChunk), r(kChunk);
    double maxPeak = 0.0;
    for (size_t b = 0; b < 24; ++b) {
      for (size_t i = 0; i < kChunk; ++i) {
        const double s = 0.5 * std::sin(2.0 * kPi * 1000.0 * static_cast<double>(b * kChunk + i) / kSr);
        l[i] = s;
        r[i] = s;
      }
      dsp.processInPlace(l.data(), r.data(), kChunk);
      for (size_t i = 0; i < kChunk; ++i) {
        maxPeak = std::max(maxPeak, std::max(std::abs(l[i]), std::abs(r[i])));
      }
    }
    const auto tel = dsp.getTelemetry();
    if (tel.clippedSamples != 0 || maxPeak > 0.90) {
      std::cerr << "FAIL #03 3x+12dB PEQ clipped! clips=" << tel.clippedSamples << " maxPeak=" << maxPeak
                << " headroom=" << tel.appliedHeadroomDb << "\n";
      std::exit(1);
    }
    std::cout << "[PASS] #02/#03 Quiet-track +8.0 dB leveling & 3x+12dB PEQ zero-clip (headroom="
              << tel.appliedHeadroomDb << " dB, maxPeak=" << maxPeak << ", clips=0)\n";
  }
}

void testDopFallbackAndBitPerfectChecks() {
  // Audit #05: DAC declines DoP -> attempts once, remembers PCM fallback across 100 chunks, retries only on toggle!
  DopNegotiationState st;
  int reopenCount = 0;
  bool activeDop = false;
  for (int i = 0; i < 100; ++i) {
    const bool want = shouldAttemptDop(st, true);
    if (want != activeDop) {
      ++reopenCount;
      // Simulate DAC refusing DoP -> actualDopActive = false
      activeDop = false;
      recordDopNegotiationOutcome(st, want, activeDop);
    }
  }
  if (reopenCount != 1) {
    std::cerr << "FAIL #05 DoP fallback reopened " << reopenCount << " times (expected 1)\n";
    std::exit(1);
  }
  // User toggles off then back on -> allowed 1 fresh attempt
  (void)shouldAttemptDop(st, false);
  if (!shouldAttemptDop(st, true)) {
    std::cerr << "FAIL #05 DoP did not retry after explicit user toggle\n";
    std::exit(1);
  }

  // Audit #12: bitPerfect MUST reject 32->24, 24->16, and lossy sources!
  DspPipeline64 dsp;
  DspConfig pd;
  pd.pureDirect = true;
  pd.softwareVolumeDb = 0.0;
  dsp.prepare(48000);
  dsp.updateConfig(pd);
  if (dsp.isBitPerfectOutput(false, 32, 24, true) ||
      dsp.isBitPerfectOutput(false, 24, 16, true) ||
      dsp.isBitPerfectOutput(false, 16, 24, false) ||
      !dsp.isBitPerfectOutput(false, 24, 24, true) ||
      !dsp.isBitPerfectOutput(false, 16, 24, true)) {
    std::cerr << "FAIL #12 bitPerfect bit-depth / lossless verification failed\n";
    std::exit(1);
  }
  std::cout << "[PASS] #05/#12 DoP single-attempt PCM fallback & strict bit-depth/lossless bitPerfect check\n";
}

void testExtremeMultiBandPeqZeroClip() {
  // Audit D04: Extreme legal PEQ stacks (8, 9, 10 bands x +12 dB AND 16 bands x +18 dB)
  // MUST compute uncapped auto headroom and yield 0 clips with peak <= 0.99!
  const std::vector<std::pair<int, double>> stacks = {
      {8, 12.0},
      {9, 12.0},
      {10, 12.0},
      {16, 18.0},
  };
  for (const auto& [bandCount, gainDb] : stacks) {
    DspPipeline64 dsp;
    dsp.prepare(48000);
    DspConfig cfg;
    cfg.pureDirect = false;
    cfg.peqEnabled = true;
    cfg.headroomMode = HeadroomMode::Auto;
    cfg.hasSourceTruePeak = true;
    cfg.sourceTruePeakDb = -6.0206;
    for (int i = 0; i < bandCount; ++i) {
      cfg.peqBands.push_back(PeqBandSpec{true, PeqFilterType::Peaking, 1000.0, gainDb, 1.0});
    }
    dsp.updateConfig(cfg);
    dsp.resetState();
    dsp.resetClipCounter();

    constexpr size_t kBlock = 1024;
    std::vector<double> l(kBlock), r(kBlock);
    double maxPeak = 0.0;
    size_t sampleIdx = 0;
    for (int blk = 0; blk < 24; ++blk) {
      for (size_t i = 0; i < kBlock; ++i, ++sampleIdx) {
        const double v = 0.5 * std::sin(2.0 * M_PI * 1000.0 * static_cast<double>(sampleIdx) / 48000.0);
        l[i] = v;
        r[i] = v;
      }
      dsp.processInPlace(l.data(), r.data(), kBlock);
      for (size_t i = 0; i < kBlock; ++i) {
        maxPeak = std::max({maxPeak, std::abs(l[i]), std::abs(r[i])});
      }
    }
    const auto tel = dsp.getTelemetry();
    if (tel.clippedSamples != 0 || maxPeak > 0.99) {
      std::cerr << "FAIL D04 " << bandCount << "x+" << gainDb << "dB PEQ clipped! clips=" << tel.clippedSamples
                << " maxPeak=" << maxPeak << " headroom=" << tel.appliedHeadroomDb << "\n";
      std::exit(1);
    }
  }
  std::cout << "[PASS] D04 Extreme 8/9/10x+12dB & 16x+18dB PEQ zero-clip (uncapped auto headroom)\n";
}

void testRoomCorrectionIndependentLRPeqAndT01T02T04T06() {
  // T06: 64-bit precision, 0-frame fixed latency, zero crosstalk, independent L/R state
  {
    DspPipeline64 dsp;
    dsp.prepare(48000);
    DspConfig cfg;
    cfg.pureDirect = false;
    cfg.ditherMode = DitherMode::None;
    // Set legacy tone PEQ + loudness to verify strict mutual exclusion when roomCorrection is active!
    cfg.peqEnabled = true;
    cfg.peqBands.push_back(PeqBandSpec{true, PeqFilterType::Peaking, 1000.0, 9.0, 1.0});
    cfg.loudnessEnabled = true;
    cfg.loudnessTier = LoudnessTier::Night;
    cfg.roomCorrection.enabled = true;
    cfg.roomCorrection.bypassed = false;
    cfg.roomCorrection.designDigest = "design-t06-test";
    cfg.roomCorrection.fixedHeadroomDb = -1.5;
    cfg.roomCorrection.leftBands.push_back(PeqBandSpec{true, PeqFilterType::Peaking, 52.0, -4.5, 4.0, PeqChannel::Left});
    cfg.roomCorrection.leftBands.push_back(PeqBandSpec{true, PeqFilterType::Peaking, 118.0, -3.0, 3.2, PeqChannel::Left});
    cfg.roomCorrection.rightBands.push_back(PeqBandSpec{true, PeqFilterType::Peaking, 68.0, -5.0, 4.5, PeqChannel::Right});
    dsp.updateConfig(cfg);
    dsp.resetState();

    // Fixed latency MUST be strictly 0 frames
    if (dsp.latencyFrames() != 0) {
      std::cerr << "FAIL T06 room PEQ fixed latency must be 0, got " << dsp.latencyFrames() << "\n";
      std::exit(1);
    }
    const auto tel = dsp.getTelemetry();
    if (!tel.roomCorrectionActive || tel.convolutionActive || tel.loudnessActive ||
        tel.roomCorrectionFixedLatencyFrames != 0 || tel.roomCorrectionExecutionDigest.empty()) {
      std::cerr << "FAIL T06 mutual exclusion / telemetry mismatch\n";
      std::exit(1);
    }

    // Unit impulse on Left ONLY (Right = 0): verify peak at sample 0 (0-frame latency) AND exact 0.0 on Right (0 crosstalk)
    constexpr size_t kN = 4096;
    std::vector<double> l(kN, 0.0), r(kN, 0.0);
    l[0] = 1.0;
    dsp.processInPlace(l.data(), r.data(), kN);
    if (std::abs(l[0]) < 0.5) {
      std::cerr << "FAIL T06 unit impulse delayed away from sample 0: l[0]=" << l[0] << "\n";
      std::exit(1);
    }
    double maxCrosstalk = 0.0;
    for (double v : r) maxCrosstalk = std::max(maxCrosstalk, std::abs(v));
    if (maxCrosstalk > 0.0) {
      std::cerr << "FAIL T06 crosstalk leaked from L into R: " << maxCrosstalk << "\n";
      std::exit(1);
    }

    // Independent double-precision reference comparison: residual peak <= -120 dBFS
    dsp.resetState();
    std::vector<double> sigL(kN), sigR(kN), refL(kN), refR(kN);
    for (size_t i = 0; i < kN; ++i) {
      sigL[i] = 0.4 * std::sin(2.0 * M_PI * 52.0 * i / 48000.0) + 0.3 * std::sin(2.0 * M_PI * 1000.0 * i / 48000.0);
      sigR[i] = 0.4 * std::sin(2.0 * M_PI * 68.0 * i / 48000.0) + 0.3 * std::sin(2.0 * M_PI * 1000.0 * i / 48000.0);
    }
    refL = sigL;
    refR = sigR;
    dsp.processInPlace(sigL.data(), sigR.data(), kN);

    const double gPre = std::pow(10.0, -1.5 / 20.0);
    for (size_t i = 0; i < kN; ++i) { refL[i] *= gPre; refR[i] *= gPre; }
    auto runRef = [&](const std::vector<PeqBandSpec>& bands, std::vector<double>& buf) {
      for (const auto& b : bands) {
        const auto c = computeBiquadCoeffs(b.type, 48000.0, b.frequencyHz, b.gainDb, b.q);
        double z1 = 0.0, z2 = 0.0;
        for (size_t i = 0; i < buf.size(); ++i) {
          const double x = buf[i];
          const double y = c.b0 * x + z1;
          z1 = c.b1 * x - c.a1 * y + z2;
          z2 = c.b2 * x - c.a2 * y;
          buf[i] = y;
        }
      }
    };
    runRef(cfg.roomCorrection.leftBands, refL);
    runRef(cfg.roomCorrection.rightBands, refR);

    double maxErr = 0.0;
    for (size_t i = 0; i < kN; ++i) {
      maxErr = std::max({maxErr, std::abs(sigL[i] - refL[i]), std::abs(sigR[i] - refR[i])});
    }
    const double errDbfs = maxErr > 1e-18 ? 20.0 * std::log10(maxErr) : -360.0;
    if (errDbfs > -120.0) {
      std::cerr << "FAIL T06 64-bit precision residual too high: " << errDbfs << " dBFS\n";
      std::exit(1);
    }
  }

  // T01 & T02: Multi-sample-rate 44.1 / 48 / 96 / 192 kHz response consistency & unique execution digests
  {
    const std::array<uint32_t, 4> rates = {44100, 48000, 96000, 192000};
    std::string prevDigest;
    for (uint32_t sr : rates) {
      DspPipeline64 dsp;
      dsp.prepare(sr);
      DspConfig cfg;
      cfg.ditherMode = DitherMode::None;
      cfg.roomCorrection.enabled = true;
      cfg.roomCorrection.designDigest = "design-t02";
      cfg.roomCorrection.fixedHeadroomDb = 0.0;
      cfg.roomCorrection.leftBands.push_back(PeqBandSpec{true, PeqFilterType::Peaking, 60.0, -5.0, 3.5, PeqChannel::Left});
      cfg.roomCorrection.rightBands.push_back(PeqBandSpec{true, PeqFilterType::Peaking, 85.0, -4.0, 3.0, PeqChannel::Right});
      dsp.updateConfig(cfg);
      dsp.resetState();

      const auto tel = dsp.getTelemetry();
      if (tel.roomCorrectionExecutionDigest.empty() || tel.roomCorrectionExecutionDigest == prevDigest) {
        std::cerr << "FAIL T02 missing or colliding per-rate execution digest at sr=" << sr << "\n";
        std::exit(1);
      }
      prevDigest = tel.roomCorrectionExecutionDigest;

      // Measure steady-state gain at 60 Hz (L) and 85 Hz (R)
      const size_t total = sr * 2;
      std::vector<double> l(total), r(total);
      for (size_t i = 0; i < total; ++i) {
        l[i] = 0.5 * std::sin(2.0 * M_PI * 60.0 * i / sr);
        r[i] = 0.5 * std::sin(2.0 * M_PI * 85.0 * i / sr);
      }
      dsp.processInPlace(l.data(), r.data(), total);
      double rmsL = 0.0, rmsR = 0.0;
      const size_t start = total / 2;
      for (size_t i = start; i < total; ++i) {
        rmsL += l[i] * l[i];
        rmsR += r[i] * r[i];
      }
      rmsL = std::sqrt(rmsL / (total - start));
      rmsR = std::sqrt(rmsR / (total - start));
      const double refRms = 0.5 / std::sqrt(2.0);
      const double gainLDb = 20.0 * std::log10(rmsL / refRms);
      const double gainRDb = 20.0 * std::log10(rmsR / refRms);
      if (std::abs(gainLDb - (-5.0)) > 0.05 || std::abs(gainRDb - (-4.0)) > 0.05) {
        std::cerr << "FAIL T01/T02 sr=" << sr << " gainL=" << gainLDb << " gainR=" << gainRDb << "\n";
        std::exit(1);
      }
    }
  }

  // T04: Continuous seamless two-segment playback residual <= -100 dBFS + safe bypass preserves headroom
  {
    DspPipeline64 wholeDsp, splitDsp;
    wholeDsp.prepare(48000);
    splitDsp.prepare(48000);
    DspConfig cfg;
    cfg.ditherMode = DitherMode::None;
    cfg.roomCorrection.enabled = true;
    cfg.roomCorrection.fixedHeadroomDb = -2.0;
    cfg.roomCorrection.leftBands.push_back(PeqBandSpec{true, PeqFilterType::Peaking, 52.0, -4.5, 4.0, PeqChannel::Left});
    cfg.roomCorrection.rightBands.push_back(PeqBandSpec{true, PeqFilterType::Peaking, 52.0, -4.5, 4.0, PeqChannel::Right});
    wholeDsp.updateConfig(cfg);
    splitDsp.updateConfig(cfg);
    wholeDsp.resetState();
    splitDsp.resetState();

    constexpr size_t kTotal = 8192;
    constexpr size_t kSplit = 3333;
    std::vector<double> wL(kTotal), wR(kTotal), sL(kTotal), sR(kTotal);
    for (size_t i = 0; i < kTotal; ++i) {
      wL[i] = sL[i] = 0.35 * std::sin(2.0 * M_PI * 52.0 * i / 48000.0) + 0.25 * std::cos(2.0 * M_PI * 190.0 * i / 48000.0);
      wR[i] = sR[i] = 0.35 * std::sin(2.0 * M_PI * 74.0 * i / 48000.0) + 0.25 * std::cos(2.0 * M_PI * 310.0 * i / 48000.0);
    }
    wholeDsp.processInPlace(wL.data(), wR.data(), kTotal);
    splitDsp.processInPlace(sL.data(), sR.data(), kSplit);
    splitDsp.processInPlace(sL.data() + kSplit, sR.data() + kSplit, kTotal - kSplit);

    double maxDiff = 0.0;
    for (size_t i = 0; i < kTotal; ++i) {
      maxDiff = std::max({maxDiff, std::abs(wL[i] - sL[i]), std::abs(wR[i] - sR[i])});
    }
    const double diffDbfs = maxDiff > 1e-18 ? 20.0 * std::log10(maxDiff) : -360.0;
    if (diffDbfs > -100.0) {
      std::cerr << "FAIL T04 seamless split residual too high: " << diffDbfs << " dBFS\n";
      std::exit(1);
    }

    // Safe bypass preserves fixedHeadroomDb (-2 dB) so volume never jumps upward!
    cfg.roomCorrection.bypassed = true;
    wholeDsp.updateConfig(cfg);
    const auto bypassTel = wholeDsp.getTelemetry();
    if (bypassTel.roomCorrectionActive || std::abs(bypassTel.appliedHeadroomDb - (-2.0)) > 1e-6) {
      std::cerr << "FAIL §6.5 safe bypass did not preserve common headroom: active="
                << bypassTel.roomCorrectionActive << " headroom=" << bypassTel.appliedHeadroomDb << "\n";
      std::exit(1);
    }
  }

  std::cout << "[PASS] v7.0 Room Correction L/R PEQ (T01/T02/T04/T06: 0-frame latency, 0 crosstalk, <=-120 dBFS precision, 44.1-192kHz, safe bypass)\n";
}

void testFlacStreamEncoderBitExactRoundTrip(const std::string& tmpDir) {
  const std::vector<uint32_t> rates = {44100, 48000, 88200, 96000, 176400, 192000};
  constexpr size_t kFrames = 3109; // 3 * 1024 + 37 partial tail!

  for (uint32_t sr : rates) {
    std::vector<uint8_t> s24(kFrames * 6);
    std::vector<double> refL(kFrames), refR(kFrames);
    for (size_t i = 0; i < kFrames; ++i) {
      const double fL = 0.65 * std::sin(2.0 * kPi * 440.0 * static_cast<double>(i) / sr);
      const double fR = 0.55 * std::cos(2.0 * kPi * 997.0 * static_cast<double>(i) / sr);
      const int32_t qL = static_cast<int32_t>(std::llround(fL * 8388607.0));
      const int32_t qR = static_cast<int32_t>(std::llround(fR * 8388607.0));
      refL[i] = static_cast<double>(qL) / 8388608.0;
      refR[i] = static_cast<double>(qR) / 8388608.0;
      uint8_t* p = s24.data() + i * 6;
      p[0] = static_cast<uint8_t>(qL & 0xFF);
      p[1] = static_cast<uint8_t>((qL >> 8) & 0xFF);
      p[2] = static_cast<uint8_t>((qL >> 16) & 0xFF);
      p[3] = static_cast<uint8_t>(qR & 0xFF);
      p[4] = static_cast<uint8_t>((qR >> 8) & 0xFF);
      p[5] = static_cast<uint8_t>((qR >> 16) & 0xFF);
    }

    FlacStreamEncoder enc;
    enc.reset(sr, kFrames);
    std::vector<uint8_t> flacBytes;
    enc.writeStreamHeader(flacBytes);
    // Feed in uneven chunks (e.g. 500, 1200, remaining) to test internal ring buffering!
    enc.encodeS24LE(s24.data(), 500, flacBytes);
    enc.encodeS24LE(s24.data() + 500 * 6, 1200, flacBytes);
    enc.encodeS24LE(s24.data() + 1700 * 6, kFrames - 1700, flacBytes);
    enc.finish(flacBytes);

    const std::string outPath = tmpDir + "/test_enc_" + std::to_string(sr) + ".flac";
    {
      std::ofstream f(outPath, std::ios::binary);
      f.write(reinterpret_cast<const char*>(flacBytes.data()), static_cast<std::streamsize>(flacBytes.size()));
    }

    // Decode back via Apple AudioToolbox FLAC decoder and assert 0-LSB bit-exactness!
    AudioDecoder dec;
    std::string err;
    if (!dec.openLocalFile(outPath, err)) {
      std::cerr << "FAIL FLAC decode open @ " << sr << " Hz: " << err << "\n";
      std::exit(1);
    }
    const auto info = dec.info();
    if (info.sourceSampleRateHz != sr || info.channels != 2 || info.formatLabel != "FLAC") {
      std::cerr << "FAIL FLAC info mismatch @ " << sr << " Hz: sr=" << info.sourceSampleRateHz
                << " ch=" << info.channels << " fmt=" << info.formatLabel << "\n";
      std::exit(1);
    }
    std::vector<double> gotL(kFrames + 256), gotR(kFrames + 256);
    size_t totalGot = 0;
    while (totalGot < gotL.size()) {
      const size_t n = dec.readDoubleFrames(gotL.data() + totalGot, gotR.data() + totalGot, 512);
      if (n == 0) break;
      totalGot += n;
    }
    if (totalGot != kFrames) {
      std::cerr << "FAIL FLAC decoded frame count @ " << sr << " Hz: got " << totalGot << " expected " << kFrames << "\n";
      std::exit(1);
    }
    double maxErr = 0.0;
    for (size_t i = 0; i < kFrames; ++i) {
      maxErr = std::max({maxErr, std::abs(gotL[i] - refL[i]), std::abs(gotR[i] - refR[i])});
    }
    if (maxErr > 1e-6) {
      std::cerr << "FAIL FLAC bit-exactness @ " << sr << " Hz: maxErr=" << maxErr << "\n";
      std::exit(1);
    }
  }
  std::cout << "[PASS] RFC 9639 24-bit Lossless FLAC Stream Encoder bit-exact round-trip (44.1-192kHz + partial tail)\n";
}

void testProStudioToneParityAndSafety() {
  constexpr uint32_t kSr = 88200;
  constexpr size_t kN = 16384;
  DspPipeline64 dsp;
  dsp.prepare(kSr);

  // 1. Direct Source + 0 leveling = exact 0.0 bit bypass
  {
    DspConfig cfg;
    cfg.ditherMode = DitherMode::None;
    cfg.studioTone.present = true;
    cfg.studioTone.enabled = false;
    cfg.studioTone.clearBass = 8.0;
    cfg.volumeLevelingEnabled = false;
    dsp.updateConfig(cfg);
    dsp.resetState();

    std::vector<double> l(kN), r(kN), origL(kN), origR(kN);
    for (size_t i = 0; i < kN; ++i) {
      l[i] = origL[i] = 0.3 * std::sin(2.0 * kPi * 100.0 * static_cast<double>(i) / kSr);
      r[i] = origR[i] = 0.3 * std::cos(2.0 * kPi * 1000.0 * static_cast<double>(i) / kSr);
    }
    dsp.processInPlace(l.data(), r.data(), kN);
    for (size_t i = 0; i < kN; ++i) {
      if (l[i] != origL[i] || r[i] != origR[i]) {
        std::cerr << "FAIL ProTone Direct Source modified sample!\n";
        std::exit(1);
      }
    }
  }

  // 2. Direct Source + Volume Leveling (+6 dB) applies clean boost with true-peak ceiling
  {
    DspConfig cfg;
    cfg.studioTone.present = true;
    cfg.studioTone.enabled = false;
    cfg.volumeLevelingEnabled = true;
    cfg.volumeLevelingGainDb = 6.0;
    dsp.updateConfig(cfg);
    dsp.resetState();

    std::vector<double> l(kN), r(kN);
    for (size_t i = 0; i < kN; ++i) {
      l[i] = r[i] = 0.1 * std::sin(2.0 * kPi * 1000.0 * static_cast<double>(i) / kSr);
    }
    const double inDb = measureRmsDb(l, kN / 2);
    dsp.processInPlace(l.data(), r.data(), kN);
    const double gain = measureRmsDb(l, kN / 2) - inDb;
    if (std::abs(gain - 6.0) > 0.2) {
      std::cerr << "FAIL ProTone Direct Source + Leveling expected +6 dB got " << gain << "\n";
      std::exit(1);
    }
  }

  // 3. Full Pro Studio Tone stack (Clear Bass +10, Tilt +3, Vocal +4, Wide Stage +0.7, Tube 70%, Air 60%, EQ +6dB @ 62Hz)
  // with Smart Limiter must stay strictly finite, zero clipping, and audible bass boost!
  {
    DspConfig cfg;
    cfg.studioTone.present = true;
    cfg.studioTone.enabled = true;
    cfg.studioTone.levelMode = 0; // smartLimiter
    cfg.studioTone.clearBass = 10.0;
    cfg.studioTone.tiltDb = 3.0;
    cfg.studioTone.vocalFocus = 4.0;
    cfg.studioTone.spatialStage = 0.7;
    cfg.studioTone.transientPunch = 0.5;
    cfg.studioTone.analogMode = 1; // tube
    cfg.studioTone.analogDepth = 0.7;
    cfg.studioTone.airAmount = 0.6;
    cfg.studioTone.eqEnabled = true;
    cfg.studioTone.eqProportionalQ = true;
    cfg.studioTone.bands[1] = {true, 0, 62.0, 6.0, 1.414};
    cfg.volumeLevelingEnabled = true;
    cfg.volumeLevelingGainDb = 6.0;
    dsp.updateConfig(cfg);
    dsp.resetState();

    std::vector<double> l(kN), r(kN);
    for (size_t i = 0; i < kN; ++i) {
      const double t = static_cast<double>(i) / kSr;
      l[i] = 0.45 * std::sin(2.0 * kPi * 62.0 * t) + 0.25 * std::sin(2.0 * kPi * 2500.0 * t);
      r[i] = 0.45 * std::sin(2.0 * kPi * 62.0 * t) + 0.25 * std::cos(2.0 * kPi * 2500.0 * t);
    }
    dsp.processInPlace(l.data(), r.data(), kN);
    double maxAbs = 0.0;
    for (size_t i = 0; i < kN; ++i) {
      if (!std::isfinite(l[i]) || !std::isfinite(r[i])) {
        std::cerr << "FAIL ProTone full stack produced NaN/Inf!\n";
        std::exit(1);
      }
      maxAbs = std::max({maxAbs, std::abs(l[i]), std::abs(r[i])});
    }
    const auto tel = dsp.getTelemetry();
    if (maxAbs > 1.0 || tel.clippedSamples != 0 || !tel.studioToneActive) {
      std::cerr << "FAIL ProTone smartLimiter ceiling breached: maxAbs=" << maxAbs
                << " clips=" << tel.clippedSamples << " active=" << tel.studioToneActive << "\n";
      std::exit(1);
    }
  }
  std::cout << "[PASS] 64-bit Pro Studio Tone (Direct Source bit-exact bypass, independent R128 leveling, full MSEB/Analog/SmartLimiter stack)\n";
}

void testFfmpegPipeConcurrentCancelNoDoubleClose(const std::string& tmpDir) {
  const std::string spawnLog = tmpDir + "/mock_ffmpeg_spawns.log";
  const std::string mockFfmpeg = tmpDir + "/mock_ffmpeg.sh";
  const std::string oggPath = tmpDir + "/dummy_track.ogg";
  const std::string apePath = tmpDir + "/dummy_24bit.ape";

  // 创建最小测试源文件：有损 .ogg 与含真实 24-bit MAC 头部的 .ape
  {
    std::ofstream f(oggPath, std::ios::binary);
    f << "OggS-dummy-content";
  }
  {
    std::vector<uint8_t> ape(80, 0);
    std::memcpy(ape.data(), "MAC ", 4);
    ape[4] = 0x8C; ape[5] = 0x0F; // version 3980 (0x0F8C)
    ape[8] = 52;                  // descriptorBytes = 52
    ape[52 + 18] = 24;            // APE_HEADER bitsPerSample = 24
    std::ofstream f(apePath, std::ios::binary);
    f.write(reinterpret_cast<const char*>(ape.data()), static_cast<std::streamsize>(ape.size()));
  }

  // 构造模拟 FFmpeg 脚本：记录拉起次数，向 stdout 写入合法 44 字节 WAV 头与 64 帧静音后阻塞等待取消
  {
    std::ofstream f(mockFfmpeg);
    f << "#!/bin/sh\n"
      << "echo spawn >> '" << spawnLog << "'\n"
      << "printf 'RIFF\\377\\377\\377\\177WAVEfmt \\020\\000\\000\\000\\001\\000\\002\\000\\200\\273\\000\\000\\000\\334\\005\\000\\010\\000\\040\\000data\\377\\377\\377\\177'\n"
      << "dd if=/dev/zero bs=512 count=1 2>/dev/null\n"
      << "sleep 30\n";
  }
  ::chmod(mockFfmpeg.c_str(), 0755);

  // 1. 验证有损 .ogg 不会误报 lossless=true / 24-bit
  {
    AudioDecoder dec;
    std::string err;
    if (!dec.openLocalFile(oggPath, err, mockFfmpeg)) {
      std::cerr << "FAIL FFmpeg pipe open ogg: " << err << "\n";
      std::exit(1);
    }
    const auto info = dec.info();
    if (info.isLossless || info.sourceBitsPerSample != 0) {
      std::cerr << "FAIL FFmpeg pipe misreported lossy ogg: lossless=" << info.isLossless
                << " bits=" << info.sourceBitsPerSample << "\n";
      std::exit(1);
    }
    dec.close();
  }

  // 2. 验证 CUE 起点 initialStartMs + setSegmentBounds 仅拉起 FFmpeg 一次，且 .ape 准确解析 24-bit lossless
  std::remove(spawnLog.c_str());
  {
    AudioDecoder dec;
    std::string err;
    if (!dec.openLocalFile(apePath, err, mockFfmpeg, 5000)) {
      std::cerr << "FAIL FFmpeg pipe open ape: " << err << "\n";
      std::exit(1);
    }
    dec.setSegmentBounds(5000, 15000);
    const auto info = dec.info();
    if (!info.isLossless || info.sourceBitsPerSample != 24) {
      std::cerr << "FAIL FFmpeg pipe ape metadata: lossless=" << info.isLossless
                << " bits=" << info.sourceBitsPerSample << "\n";
      std::exit(1);
    }
    dec.close();
    std::ifstream lf(spawnLog);
    int spawns = 0;
    std::string ln;
    while (std::getline(lf, ln)) {
      if (!ln.empty()) ++spawns;
    }
    if (spawns != 1) {
      std::cerr << "FAIL CUE FFmpeg spawned " << spawns << " times (expected 1)\n";
      std::exit(1);
    }
  }

  // 3. 多线程并发 cancel() + close()/析构压测：验证快速唤醒、零 double-close、不误关其他线程新开 FD
  for (int iter = 0; iter < 8; ++iter) {
    AudioDecoder dec;
    std::string err;
    if (!dec.openLocalFile(apePath, err, mockFfmpeg)) {
      std::cerr << "FAIL FFmpeg pipe stress open iter=" << iter << ": " << err << "\n";
      std::exit(1);
    }
    // 消费掉初始 64 帧，使下一次 readDoubleFrames 真正阻塞在 poll()
    std::vector<double> l(64), r(64);
    (void)dec.readDoubleFrames(l.data(), r.data(), 64);

    std::atomic<bool> readerEntered{false};
    std::atomic<bool> readerExited{false};
    const int canaryFd = ::open("/dev/null", O_RDONLY);
    assert(canaryFd >= 0);

    std::thread reader([&]() {
      std::vector<double> rl(512), rr(512);
      readerEntered.store(true, std::memory_order_release);
      (void)dec.readDoubleFrames(rl.data(), rr.data(), 512);
      readerExited.store(true, std::memory_order_release);
    });

    while (!readerEntered.load(std::memory_order_acquire)) {
      std::this_thread::yield();
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(10));

    const auto t0 = std::chrono::steady_clock::now();
    std::thread c1([&]() { dec.cancel(); });
    std::thread c2([&]() { dec.cancel(); });
    c1.join();
    c2.join();
    reader.join();
    const auto elapsedMs =
        std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - t0).count();

    if (!readerExited.load(std::memory_order_acquire) || elapsedMs > 1000) {
      std::cerr << "FAIL FFmpeg pipe cancel did not unblock promptly: elapsedMs=" << elapsedMs << "\n";
      std::exit(1);
    }
    if (::fcntl(canaryFd, F_GETFD) == -1) {
      std::cerr << "FAIL canaryFd was corrupted/closed during concurrent cancel()\n";
      std::exit(1);
    }
    dec.close();
    if (::fcntl(canaryFd, F_GETFD) == -1) {
      std::cerr << "FAIL canaryFd was corrupted/closed during close()\n";
      std::exit(1);
    }
    ::close(canaryFd);
  }

  std::remove(spawnLog.c_str());
  std::remove(mockFfmpeg.c_str());
  std::remove(oggPath.c_str());
  std::remove(apePath.c_str());
  std::cout << "[PASS] FFmpeg Pipe Concurrent Cancel/Close (zero double-close, prompt poll unblock, accurate lossy/APE metadata, single CUE spawn)\n";
}

void testFlac24BitAndAlacBitDepthDetection(const std::string& tmpDir) {
  // 1. 生成真实 24-bit 96 kHz FLAC 并通过 AudioDecoder 解码校验 sourceBitsPerSample == 24
  constexpr uint32_t kSr = 96000;
  constexpr size_t kFrames = 1024;
  std::vector<uint8_t> s24(kFrames * 6, 0);
  FlacStreamEncoder enc;
  enc.reset(kSr, kFrames);
  std::vector<uint8_t> flacBytes;
  enc.writeStreamHeader(flacBytes);
  enc.encodeS24LE(s24.data(), kFrames, flacBytes);
  enc.finish(flacBytes);

  const std::string flacPath = tmpDir + "/test_24bit_detect.flac";
  {
    std::ofstream f(flacPath, std::ios::binary);
    f.write(reinterpret_cast<const char*>(flacBytes.data()), static_cast<std::streamsize>(flacBytes.size()));
  }

  AudioDecoder dec;
  std::string err;
  if (!dec.openLocalFile(flacPath, err)) {
    std::cerr << "FAIL 24-bit FLAC open: " << err << "\n";
    std::exit(1);
  }
  const auto info = dec.info();
  dec.close();
  std::remove(flacPath.c_str());

  if (info.sourceBitsPerSample != 24 || !info.isLossless) {
    std::cerr << "FAIL 24-bit FLAC expected sourceBitsPerSample=24 lossless=true, got bits="
              << info.sourceBitsPerSample << " lossless=" << info.isLossless << "\n";
    std::exit(1);
  }

  // 24-bit FLAC 输出到 16-bit DAC 时 Bit-Perfect 必须为 false，输出到 24-bit DAC 为 true
  DspPipeline64 dsp;
  DspConfig pd;
  pd.pureDirect = true;
  pd.softwareVolumeDb = 0.0;
  dsp.prepare(kSr);
  dsp.updateConfig(pd);
  if (dsp.isBitPerfectOutput(false, info.sourceBitsPerSample, 16, info.isLossless) ||
      !dsp.isBitPerfectOutput(false, info.sourceBitsPerSample, 24, info.isLossless)) {
    std::cerr << "FAIL 24-bit FLAC bitPerfect check failed for 16-bit vs 24-bit output\n";
    std::exit(1);
  }

  // 2. 验证带前置 ID3v2 标签的 24-bit FLAC 同样能准确解析 STREAMINFO 位深
  std::vector<uint8_t> id3Flac;
  id3Flac.insert(id3Flac.end(), {'I', 'D', '3', 3, 0, 0, 0, 0, 0, 32}); // 32-byte ID3v2 body
  id3Flac.resize(10 + 32, 0);
  id3Flac.insert(id3Flac.end(), flacBytes.begin(), flacBytes.end());
  const std::string id3FlacPath = tmpDir + "/test_id3_24bit.flac";
  {
    std::ofstream f(id3FlacPath, std::ios::binary);
    f.write(reinterpret_cast<const char*>(id3Flac.data()), static_cast<std::streamsize>(id3Flac.size()));
  }
  LocalFileReader lr;
  assert(lr.open(id3FlacPath, err));
  const uint32_t id3Bits = AudioDecoder::parseFlacStreamInfoBitsPerSample(lr);
  std::remove(id3FlacPath.c_str());
  if (id3Bits != 24) {
    std::cerr << "FAIL ID3v2-prefixed FLAC expected 24-bit got " << id3Bits << "\n";
    std::exit(1);
  }

  // 3. 验证 ALAC mFormatFlags 位深映射（16 / 20 / 24 / 32）
  if (AudioDecoder::bitsPerSampleFromAlacFlags(kAppleLosslessFormatFlag_16BitSourceData) != 16 ||
      AudioDecoder::bitsPerSampleFromAlacFlags(kAppleLosslessFormatFlag_20BitSourceData) != 20 ||
      AudioDecoder::bitsPerSampleFromAlacFlags(kAppleLosslessFormatFlag_24BitSourceData) != 24 ||
      AudioDecoder::bitsPerSampleFromAlacFlags(kAppleLosslessFormatFlag_32BitSourceData) != 32 ||
      AudioDecoder::bitsPerSampleFromAlacFlags(0) != 0) {
    std::cerr << "FAIL ALAC mFormatFlags bit-depth mapping mismatch\n";
    std::exit(1);
  }
  std::cout << "[PASS] 24-bit FLAC (raw + ID3v2) & ALAC 16/20/24/32-bit Detection + Bit-Perfect Guard\n";
}

void testProToneHfFlatnessProtectorAndGapless() {
  // (a) 44.1 kHz 下 20 kHz 相对 1 kHz 线性/小信号高频频响验证（修复伪 2x 导致的 -5.7 dB 滚降 -> <= 0.2 dB 损耗）
  constexpr uint32_t kSr44 = 44100;
  constexpr size_t kN = 16384;
  auto measureToneGainDb = [&](const ProToneParams& p, double freqHz, double amp) -> double {
    ProToneDsp64 pt;
    pt.prepare(kSr44);
    pt.updateParams(p, 0.0);
    pt.resetState();
    std::vector<double> l(kN), r(kN);
    for (size_t i = 0; i < kN; ++i) {
      l[i] = r[i] = amp * std::sin(2.0 * kPi * freqHz * static_cast<double>(i) / kSr44);
    }
    const double inDb = measureRmsDb(l, kN / 2);
    pt.processInPlace(l.data(), r.data(), kN);
    return measureRmsDb(l, kN / 2) - inDb;
  };

  for (uint32_t mode : {1U, 2U, 3U}) {
    // drive = 0 -> 精确 0.00 dB 损耗
    ProToneParams pZero;
    pZero.present = true;
    pZero.enabled = true;
    pZero.levelMode = 1;
    pZero.eqEnabled = false;
    pZero.analogMode = mode;
    pZero.analogDepth = 0.0;
    const double g20Zero = measureToneGainDb(pZero, 20000.0, 0.03);
    if (std::abs(g20Zero) > 0.05) {
      std::cerr << "FAIL Analog mode=" << mode << " drive=0 20kHz gain=" << g20Zero << " dB\n";
      std::exit(1);
    }

    // 极小驱动（0.04）+ 小信号（0.03）：对比 20 kHz 相对 1 kHz 滚降（Tape 自带固定宽带 makeup，故按 20k-1k 评估高频滚降）
    ProToneParams pSmall = pZero;
    pSmall.analogDepth = 0.04;
    const double g1k = measureToneGainDb(pSmall, 1000.0, 0.03);
    const double g20k = measureToneGainDb(pSmall, 20000.0, 0.03);
    const double hfLossDb = g1k - g20k;
    if (std::abs(hfLossDb) > 0.20) {
      std::cerr << "FAIL Analog mode=" << mode << " 20kHz@44.1kHz relative HF loss=" << hfLossDb << " dB (> 0.2 dB)\n";
      std::exit(1);
    }
  }
  // 常规 Tube 50% 深度下，20 kHz 相对 1 kHz 仅存在设计的 -0.35 dB 柔和棚架，不再叠加 -5.7 dB 滚降
  {
    ProToneParams p;
    p.present = true;
    p.enabled = true;
    p.levelMode = 1;
    p.eqEnabled = false;
    p.analogMode = 1;
    p.analogDepth = 0.5;
    const double g1k = measureToneGainDb(p, 1000.0, 0.02);
    const double g20k = measureToneGainDb(p, 20000.0, 0.02);
    if ((g20k - g1k) < -0.8) {
      std::cerr << "FAIL Tube 50% 20kHz@44.1kHz dropped too far: " << (g20k - g1k) << " dB\n";
      std::exit(1);
    }
  }
  // Air Exciter 在 44.1 kHz 下通过 2x 半带抽取干净产生高频泛音且无 NaN/衰减异常
  {
    ProToneParams p;
    p.present = true;
    p.enabled = true;
    p.levelMode = 1;
    p.eqEnabled = false;
    p.airAmount = 0.6;
    const double g20k = measureToneGainDb(p, 20000.0, 0.05);
    if (!std::isfinite(g20k) || g20k < 0.0) {
      std::cerr << "FAIL Air Exciter 20kHz@44.1kHz unexpected loss: " << g20k << " dB\n";
      std::exit(1);
    }
  }

  // (b1) 1.5 ms 保护器 ON <-> OFF 平滑无爆音切换 + OFF 归零清空 lookBuf 防旧音频泄漏
  {
    ProToneDsp64 pt;
    pt.prepare(kSr44);
    ProToneParams onP;
    onP.present = true;
    onP.enabled = true;
    onP.levelMode = 0;
    onP.eqEnabled = true;
    onP.bands[0] = {true, 0, 100.0, 2.0, 1.414};
    pt.updateParams(onP, 0.0);
    pt.resetState();

    // 预热保护器并检测 ON -> OFF 跨块边界（每块 256 帧）最大相邻样点跳变
    constexpr size_t kBlk = 256;
    std::vector<double> l(kBlk), r(kBlk);
    size_t sampleIdx = 0;
    auto fill440 = [&](double amp) {
      for (size_t i = 0; i < kBlk; ++i, ++sampleIdx) {
        l[i] = r[i] = amp * std::sin(2.0 * kPi * 440.0 * static_cast<double>(sampleIdx) / kSr44);
      }
    };
    for (int b = 0; b < 8; ++b) {
      fill440(0.4);
      pt.processInPlace(l.data(), r.data(), kBlk);
    }

    // 切换至 Direct Source OFF（触发 30 ms = 1323 帧交叉淡变，将在第 6 块中段结束）
    ProToneParams offP = onP;
    offP.enabled = false;
    pt.updateParams(offP, 0.0);

    double prevSample = l.back();
    double maxStep = 0.0;
    for (int b = 0; b < 12; ++b) {
      fill440(0.4);
      pt.processInPlace(l.data(), r.data(), kBlk);
      for (size_t i = 0; i < kBlk; ++i) {
        maxStep = std::max(maxStep, std::abs(l[i] - prevSample));
        prevSample = l[i];
      }
    }
    // 440 Hz @ 44.1 kHz、0.4 幅度正弦正常单步最大差约为 0.4 * 2*pi*440/44100 ≈ 0.025；若存在 1.5 ms 跳变将飙升至 > 0.35！
    if (maxStep > 0.08) {
      std::cerr << "FAIL Protector ON->OFF click detected: maxStep=" << maxStep << "\n";
      std::exit(1);
    }

    // 残留音频泄漏检测：先在保护器 ON 下灌满强信号，再切 OFF 静音至淡变结束（触发 resetProtector），
    // 最后在纯静音下重新切回 ON -> 输出必须严格全 0.0（零旧音频泄漏）！
    pt.updateParams(onP, 0.0);
    for (int b = 0; b < 10; ++b) {
      fill440(0.9);
      pt.processInPlace(l.data(), r.data(), kBlk);
    }
    pt.updateParams(offP, 0.0);
    for (int b = 0; b < 10; ++b) {
      std::fill(l.begin(), l.end(), 0.0);
      std::fill(r.begin(), r.end(), 0.0);
      pt.processInPlace(l.data(), r.data(), kBlk);
    }
    pt.updateParams(onP, 0.0);
    double leakedMax = 0.0;
    for (int b = 0; b < 10; ++b) {
      std::fill(l.begin(), l.end(), 0.0);
      std::fill(r.begin(), r.end(), 0.0);
      pt.processInPlace(l.data(), r.data(), kBlk);
      for (size_t i = 0; i < kBlk; ++i) {
        leakedMax = std::max({leakedMax, std::abs(l[i]), std::abs(r[i])});
      }
    }
    if (leakedMax > 1e-12) {
      std::cerr << "FAIL Protector leaked stale audio after OFF->reset->ON: max=" << leakedMax << "\n";
      std::exit(1);
    }
  }

  // (b2) 单调队列次级峰值拦截测试（1.5 ms 窗内第 1 峰 2.0 + 45 样本后第 2 峰 1.6 均不得削波）
  {
    constexpr uint32_t kSr48 = 48000;
    ProToneDsp64 pt;
    pt.prepare(kSr48);
    ProToneParams p;
    p.present = true;
    p.enabled = true;
    p.levelMode = 0;
    p.eqEnabled = false;
    p.preampDb = 6.0; // ~2x 增益激活保护器
    pt.updateParams(p, 0.0);
    pt.resetState();

    constexpr size_t kLen = 1024;
    std::vector<double> l(kLen, 0.0), r(kLen, 0.0);
    // 1.5 ms @ 48 kHz = 72 样本；在 100 放主峰、在 145（窗内）放次级峰
    l[100] = r[100] = 1.0;
    l[145] = r[145] = 0.8;
    pt.processInPlace(l.data(), r.data(), kLen);
    double peakOut = 0.0;
    for (size_t i = 0; i < kLen; ++i) {
      peakOut = std::max({peakOut, std::abs(l[i]), std::abs(r[i])});
    }
    if (peakOut > 0.996 || pt.getTelemetry().clippedSamples != 0) {
      std::cerr << "FAIL Protector secondary peak breached ceiling: peakOut=" << peakOut << "\n";
      std::exit(1);
    }
  }

  // (c) Gapless 同采样率状态连续性验证：不调用 prepare/resetState 时两段拼接与整段处理逐样点一致
  {
    constexpr uint32_t kSr = 48000;
    constexpr size_t kTotal = 8192;
    constexpr size_t kSplit = 4096;
    DspConfig cfg;
    cfg.ditherMode = DitherMode::None;
    cfg.peqEnabled = true;
    cfg.headroomMode = HeadroomMode::Manual;
    cfg.manualHeadroomDb = -2.0;
    cfg.peqBands.push_back({true, PeqFilterType::Peaking, 120.0, 4.0, 1.5});

    DspPipeline64 whole, gapless;
    whole.prepare(kSr);
    whole.updateConfig(cfg);
    whole.resetState();

    gapless.prepare(kSr);
    gapless.updateConfig(cfg);
    gapless.resetState();

    std::vector<double> wL(kTotal), wR(kTotal), gL(kTotal), gR(kTotal);
    for (size_t i = 0; i < kTotal; ++i) {
      const double s = 0.35 * std::sin(2.0 * kPi * 120.0 * static_cast<double>(i) / kSr) +
                       0.20 * std::cos(2.0 * kPi * 1500.0 * static_cast<double>(i) / kSr);
      wL[i] = wR[i] = gL[i] = gR[i] = s;
    }
    whole.processInPlace(wL.data(), wR.data(), kTotal);

    gapless.processInPlace(gL.data(), gR.data(), kSplit);
    // 模拟同采样率无缝切换：isPreparedForSampleRate(48000) 为 true -> 跳过 prepare/resetState；换 96000 为 false
    if (!gapless.isPreparedForSampleRate(kSr) || gapless.isPreparedForSampleRate(96000)) {
      std::cerr << "FAIL isPreparedForSampleRate check\n";
      std::exit(1);
    }
    gapless.processInPlace(gL.data() + kSplit, gR.data() + kSplit, kTotal - kSplit);

    double maxDiff = 0.0;
    for (size_t i = 0; i < kTotal; ++i) {
      maxDiff = std::max({maxDiff, std::abs(wL[i] - gL[i]), std::abs(wR[i] - gR[i])});
    }
    if (maxDiff > 1e-12) {
      std::cerr << "FAIL Gapless same-SR continuity residual=" << maxDiff << "\n";
      std::exit(1);
    }
  }
  std::cout << "[PASS] ProToneDsp64 (20kHz@44.1kHz <=0.2dB flat HF, click-free protector toggle, zero stale leak, monotonic deque, Gapless continuity)\n";
}

void testRoomCorrectionAutoHeadroomAndDopExclusions() {
  // 1. 房间校正开启时 appliedLevelingDb 强制为 0，负值 volumeLevelingGainDb 不得抵扣 autoHeadroom
  {
    DspConfig rc;
    rc.roomCorrection.enabled = true;
    rc.roomCorrection.bypassed = false;
    rc.roomCorrection.fixedHeadroomDb = 0.0;
    rc.roomCorrection.leftBands.push_back({true, PeqFilterType::Peaking, 100.0, 4.0, 2.0, PeqChannel::Left});
    rc.volumeLevelingEnabled = true;
    rc.volumeLevelingGainDb = -8.0;

    const double hrNoTp = DspPipeline64::computeAutoHeadroomDb(rc, 48000, 0.0);
    if (hrNoTp > -4.8) {
      std::cerr << "FAIL RoomCorrection autoHeadroom wrongly subtracted negative leveling: " << hrNoTp << " dB\n";
      std::exit(1);
    }

    rc.hasSourceTruePeak = true;
    rc.sourceTruePeakDb = -0.5;
    const double hrWithTp = DspPipeline64::computeAutoHeadroomDb(rc, 48000, 0.0);
    if (hrWithTp > -4.3) {
      std::cerr << "FAIL RoomCorrection joint-TP autoHeadroom wrongly subtracted negative leveling: " << hrWithTp << " dB\n";
      std::exit(1);
    }
  }

  // 2. DoP 路由策略：Direct Source 独立音量平衡与 Pro Studio Tone 均不得被 DoP 静默吞掉
  {
    DspConfig base;
    base.pureDirect = true;
    base.softwareVolumeDb = 0.0;
    base.studioTone.present = true;
    base.studioTone.enabled = false;
    base.volumeLevelingEnabled = false;
    base.volumeLevelingGainDb = 0.0;

    if (!shouldUseDopForDsp(base, true, true, true, 176400, 0)) {
      std::cerr << "FAIL Pure Direct DSD with 0 leveling should allow DoP\n";
      std::exit(1);
    }

    DspConfig withLeveling = base;
    withLeveling.volumeLevelingEnabled = true;
    withLeveling.volumeLevelingGainDb = -5.5;
    if (shouldUseDopForDsp(withLeveling, true, true, true, 176400, 0)) {
      std::cerr << "FAIL Direct Source volume leveling was swallowed by DoP!\n";
      std::exit(1);
    }

    DspConfig withStudioTone = base;
    withStudioTone.studioTone.enabled = true;
    if (shouldUseDopForDsp(withStudioTone, true, true, true, 176400, 0)) {
      std::cerr << "FAIL Studio Tone enabled was swallowed by DoP!\n";
      std::exit(1);
    }

    DspConfig withRoomCorr = base;
    withRoomCorr.roomCorrection.enabled = true;
    if (shouldUseDopForDsp(withRoomCorr, true, true, true, 176400, 0)) {
      std::cerr << "FAIL Room Correction was swallowed by DoP!\n";
      std::exit(1);
    }
  }
  std::cout << "[PASS] RoomCorrection Auto-Headroom (ignores bypassed leveling) & DoP Exclusions (leveling / studioTone / roomCorrection)\n";
}

void testLoudnessShortSilenceClampAndLongIrPeak() {
  // 1. 短于 400 ms 的全静音、极低底噪及含 NaN 样本统一钳位至 -70.0 LUFS
  for (int kind = 0; kind < 3; ++kind) {
    EbuR128Analyzer an(48000, false);
    std::vector<double> l(4800, 0.0), r(4800, 0.0); // 100 ms < 400 ms
    if (kind == 1) {
      for (size_t i = 0; i < l.size(); ++i) l[i] = r[i] = 1e-5 * std::sin(2.0 * kPi * 1000.0 * static_cast<double>(i) / 48000.0);
    } else if (kind == 2) {
      l[10] = std::numeric_limits<double>::quiet_NaN();
    }
    an.process(l.data(), r.data(), l.size());
    const auto res = an.finalize();
    if (!std::isfinite(res.integratedLufs) || res.integratedLufs != -70.0 || !std::isfinite(res.truePeakDbtp)) {
      std::cerr << "FAIL short silence kind=" << kind << " LUFS=" << res.integratedLufs << " TP=" << res.truePeakDbtp << "\n";
      std::exit(1);
    }
  }

  // 2. 长 IR（131072 样本，峰值位于 90000 处 > 旧上限 65536）频域峰值估计准确返回 ~+6 dB
  WavIrData longIr;
  longIr.sampleRateHz = 192000;
  longIr.channels = 2;
  longIr.ll.assign(131072, 0.0);
  longIr.rr.assign(131072, 0.0);
  longIr.ll[90000] = 2.0; // +6.02 dB 冲激位于 65536 之后
  longIr.rr[90000] = 2.0;
  const double peakDb = estimateIrMaxGainDb(longIr);
  if (std::abs(peakDb - 6.0206) > 0.1) {
    std::cerr << "FAIL Long IR (>65536) peak gain expected ~6.02 dB got " << peakDb << " dB\n";
    std::exit(1);
  }
  std::cout << "[PASS] Short Silence (<400ms) -70.0 LUFS Clamp & Long IR (131072) Peak Gain (" << peakDb << " dB)\n";
}

} // namespace

int main(int argc, char** argv) {
  const std::string tmpDir = (argc >= 2) ? argv[1] : "/Volumes/LifeWeave/Developer/CommandLine/tmp";
  testPeqFrequencyResponse();
  testLoudnessAndAutoHeadroom();
  testPartitionedConvolution64AndTrueStereo();
  testResampleIrMinimumPhase();
  testMasteringResamplerSnr();
  testQuantizers24And32Bit();
  testEbuR128AndFs4TruePeak();
  testDsd2StageFirFrequencyResponse();
  testDsfDffAndCueSegment(tmpDir);
  testJsonSurrogatesAndStrictGrammar();
  testPureDirectPreservesSoftwareAttenuation();
  testQuietTrackLevelingAnd3x12DbPeqHeadroom();
  testDopFallbackAndBitPerfectChecks();
  testExtremeMultiBandPeqZeroClip();
  testRoomCorrectionIndependentLRPeqAndT01T02T04T06();
  testFlacStreamEncoderBitExactRoundTrip(tmpDir);
  testProStudioToneParityAndSafety();
  testFfmpegPipeConcurrentCancelNoDoubleClose(tmpDir);
  testFlac24BitAndAlacBitDepthDetection(tmpDir);
  testProToneHfFlatnessProtectorAndGapless();
  testRoomCorrectionAutoHeadroomAndDopExclusions();
  testLoudnessShortSilenceClampAndLongIrPeak();
  std::cout << "ALL_NATIVE_AUDIO_ENGINE_TESTS=PASS\n";
  return 0;
}
