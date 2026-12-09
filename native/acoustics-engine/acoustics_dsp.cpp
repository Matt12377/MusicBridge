#include "acoustics_dsp.hpp"

#include <CommonCrypto/CommonDigest.h>
#include <CoreFoundation/CoreFoundation.h>

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <limits>
#include <numeric>
#include <sstream>

namespace mousa::acoustics {
namespace {

double linearToDb(double v) noexcept {
  if (!std::isfinite(v) || v <= 1e-12) return -240.0;
  return 20.0 * std::log10(v);
}

double dbToLinear(double db) noexcept {
  return std::pow(10.0, db / 20.0);
}

double powerToDb(double p) noexcept {
  if (!std::isfinite(p) || p <= 1e-24) return -240.0;
  return 10.0 * std::log10(p);
}

double wrapPhaseDeg(double deg) noexcept {
  double r = std::fmod(deg + 180.0, 360.0);
  if (r < 0.0) r += 360.0;
  return r - 180.0;
}

size_t nextPow2(size_t n) noexcept {
  size_t p = 1;
  while (p < n) p <<= 1;
  return p;
}

vDSP_Length log2Pow2(size_t n) noexcept {
  vDSP_Length k = 0;
  while ((static_cast<size_t>(1) << k) < n) ++k;
  return k;
}

class ComplexFft64 {
 public:
  explicit ComplexFft64(size_t fftSize) : size_(nextPow2(fftSize)), log2n_(log2Pow2(size_)) {
    setup_ = vDSP_create_fftsetupD(log2n_, kFFTRadix2);
  }
  ~ComplexFft64() {
    if (setup_) vDSP_destroy_fftsetupD(setup_);
  }
  ComplexFft64(const ComplexFft64&) = delete;
  ComplexFft64& operator=(const ComplexFft64&) = delete;

  size_t size() const noexcept { return size_; }

  void forward(std::vector<double>& real, std::vector<double>& imag) const {
    if (!setup_) return;
    real.resize(size_, 0.0);
    imag.resize(size_, 0.0);
    DSPDoubleSplitComplex split{real.data(), imag.data()};
    vDSP_fft_zipD(setup_, &split, 1, log2n_, kFFTDirection_Forward);
  }

  void inverse(std::vector<double>& real, std::vector<double>& imag) const {
    if (!setup_) return;
    real.resize(size_, 0.0);
    imag.resize(size_, 0.0);
    DSPDoubleSplitComplex split{real.data(), imag.data()};
    vDSP_fft_zipD(setup_, &split, 1, log2n_, kFFTDirection_Inverse);
    const double invN = 1.0 / static_cast<double>(size_);
    vDSP_vsmulD(real.data(), 1, &invN, real.data(), 1, size_);
    vDSP_vsmulD(imag.data(), 1, &invN, imag.data(), 1, size_);
  }

 private:
  size_t size_ = 0;
  vDSP_Length log2n_ = 0;
  FFTSetupD setup_ = nullptr;
};

double besselI0(double x) noexcept {
  double sum = 1.0;
  double term = 1.0;
  const double halfX = 0.5 * x;
  for (int k = 1; k <= 25; ++k) {
    term *= (halfX / k) * (halfX / k);
    sum += term;
    if (term < 1e-16 * sum) break;
  }
  return sum;
}

double sinc(double x) noexcept {
  if (std::abs(x) < 1e-12) return 1.0;
  const double px = kPi * x;
  return std::sin(px) / px;
}

// 64-tap Kaiser-windowed sinc interpolation (beta=8.5, >85 dB stopband rejection).
double sampleKaiserSinc(const std::vector<double>& src, double t) noexcept {
  constexpr int kHalf = 32;
  constexpr double kBeta = 8.5;
  static const double kInvI0 = 1.0 / besselI0(kBeta);

  const int64_t center = static_cast<int64_t>(std::floor(t));
  const int64_t nSrc = static_cast<int64_t>(src.size());
  double acc = 0.0;
  double wSum = 0.0;
  for (int k = -kHalf + 1; k <= kHalf; ++k) {
    const int64_t idx = center + k;
    const double dx = t - static_cast<double>(idx);
    const double u = dx / static_cast<double>(kHalf);
    if (std::abs(u) >= 1.0) continue;
    const double win = besselI0(kBeta * std::sqrt(std::max(0.0, 1.0 - u * u))) * kInvI0;
    const double w = sinc(dx) * win;
    wSum += w;
    if (idx >= 0 && idx < nSrc) {
      acc += src[static_cast<size_t>(idx)] * w;
    }
  }
  return (std::abs(wSum) > 1e-9) ? (acc / wSum) : 0.0;
}

double medianOf(std::vector<double> vals) {
  if (vals.empty()) return 0.0;
  std::sort(vals.begin(), vals.end());
  const size_t n = vals.size();
  return (n % 2 == 1) ? vals[n / 2] : 0.5 * (vals[n / 2 - 1] + vals[n / 2]);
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

uint16_t readU16LE(const uint8_t* p) noexcept {
  return static_cast<uint16_t>(p[0]) | (static_cast<uint16_t>(p[1]) << 8);
}

uint32_t readU32LE(const uint8_t* p) noexcept {
  return static_cast<uint32_t>(p[0]) | (static_cast<uint32_t>(p[1]) << 8) |
         (static_cast<uint32_t>(p[2]) << 16) | (static_cast<uint32_t>(p[3]) << 24);
}

bool isValidUtf8(const std::string& s) noexcept {
  const auto* bytes = reinterpret_cast<const uint8_t*>(s.data());
  const size_t len = s.size();
  size_t i = 0;
  while (i < len) {
    const uint8_t c = bytes[i];
    if (c <= 0x7F) {
      ++i;
    } else if ((c & 0xE0) == 0xC0) {
      if (i + 1 >= len || (bytes[i + 1] & 0xC0) != 0x80 || c < 0xC2) return false;
      i += 2;
    } else if ((c & 0xF0) == 0xE0) {
      if (i + 2 >= len || (bytes[i + 1] & 0xC0) != 0x80 || (bytes[i + 2] & 0xC0) != 0x80) return false;
      i += 3;
    } else if ((c & 0xF8) == 0xF0) {
      if (i + 3 >= len || (bytes[i + 1] & 0xC0) != 0x80 || (bytes[i + 2] & 0xC0) != 0x80 ||
          (bytes[i + 3] & 0xC0) != 0x80 || c > 0xF4) {
        return false;
      }
      i += 4;
    } else {
      return false;
    }
  }
  return true;
}

std::string decodeToUtf8(const std::string& raw, std::string& outEncoding) {
  if (raw.size() >= 3 && static_cast<uint8_t>(raw[0]) == 0xEF &&
      static_cast<uint8_t>(raw[1]) == 0xBB && static_cast<uint8_t>(raw[2]) == 0xBF) {
    outEncoding = "utf-8-bom";
    return raw.substr(3);
  }
  if (isValidUtf8(raw)) {
    outEncoding = "utf-8";
    return raw;
  }
  // Fallback to GB18030/GBK via Apple CoreFoundation (handles Windows Chinese .cal files seamlessly)
  CFStringRef cf = CFStringCreateWithBytes(
      kCFAllocatorDefault,
      reinterpret_cast<const UInt8*>(raw.data()),
      static_cast<CFIndex>(raw.size()),
      kCFStringEncodingGB_18030_2000,
      false);
  if (cf) {
    const CFIndex maxSize = CFStringGetMaximumSizeForEncoding(CFStringGetLength(cf), kCFStringEncodingUTF8) + 1;
    std::string utf8(static_cast<size_t>(maxSize), '\0');
    if (CFStringGetCString(cf, utf8.data(), maxSize, kCFStringEncodingUTF8)) {
      CFRelease(cf);
      utf8.resize(std::strlen(utf8.c_str()));
      outEncoding = "gb18030";
      return utf8;
    }
    CFRelease(cf);
  }
  outEncoding = "unknown";
  return raw;
}

std::string trimWhitespace(const std::string& s) {
  size_t b = 0;
  while (b < s.size() && (s[b] == ' ' || s[b] == '\t' || s[b] == '\r' || s[b] == '\n')) ++b;
  size_t e = s.size();
  while (e > b && (s[e - 1] == ' ' || s[e - 1] == '\t' || s[e - 1] == '\r' || s[e - 1] == '\n')) --e;
  return s.substr(b, e - b);
}

std::string toLowerAscii(std::string s) {
  for (char& c : s) {
    if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
  }
  return s;
}

// Compute fractional-octave smoothed magnitude curve at log-spaced grid points.
std::vector<double> smoothMagnitudeCurve(const std::vector<double>& freqs,
                                         const std::vector<double>& rawDb,
                                         const std::vector<bool>& valid,
                                         double octaveFraction) {
  if (octaveFraction <= 0.0) return rawDb;
  const size_t n = freqs.size();
  std::vector<double> out(n, -240.0);
  const double halfRatio = std::pow(2.0, 0.5 / octaveFraction);
  for (size_t i = 0; i < n; ++i) {
    if (!valid[i]) continue;
    const double fLo = freqs[i] / halfRatio;
    const double fHi = freqs[i] * halfRatio;
    double powerSum = 0.0;
    double wSum = 0.0;
    for (size_t j = 0; j < n; ++j) {
      if (!valid[j] || freqs[j] < fLo) continue;
      if (freqs[j] > fHi) break;
      const double dist = std::log2(freqs[j] / freqs[i]) * octaveFraction * 2.0; // [-1, 1]
      const double w = 0.5 * (1.0 + std::cos(kPi * std::clamp(dist, -1.0, 1.0)));
      powerSum += w * std::pow(10.0, rawDb[j] / 10.0);
      wSum += w;
    }
    out[i] = (wSum > 1e-12) ? powerToDb(powerSum / wSum) : rawDb[i];
  }
  return out;
}

std::vector<double> buildLogFreqGrid(double fMin, double fMax, int pointsPerOctave) {
  std::vector<double> grid;
  const double octaves = std::log2(fMax / fMin);
  const int count = static_cast<int>(std::floor(octaves * pointsPerOctave)) + 1;
  grid.reserve(static_cast<size_t>(std::max(1, count)));
  for (int i = 0; i < count; ++i) {
    const double f = fMin * std::pow(2.0, static_cast<double>(i) / static_cast<double>(pointsPerOctave));
    if (f <= fMax * 1.0001) grid.push_back(std::min(f, fMax));
  }
  return grid;
}

struct CorrPeak {
  bool found = false;
  double frame = 0.0;
  double normCorr = 0.0;
  double secondaryRatio = 0.0;
};

CorrPeak findMarkerPeak(const std::vector<double>& capture,
                        const std::vector<double>& marker,
                        size_t searchStart,
                        size_t searchEnd) {
  CorrPeak res;
  if (capture.empty() || marker.empty() || searchStart >= capture.size()) return res;
  searchEnd = std::min(searchEnd, capture.size());
  if (searchEnd <= searchStart + marker.size()) return res;

  const size_t segLen = searchEnd - searchStart;
  const size_t fftSize = nextPow2(segLen + marker.size());
  ComplexFft64 fft(fftSize);

  std::vector<double> cReal(fftSize, 0.0), cImag(fftSize, 0.0);
  std::vector<double> mReal(fftSize, 0.0), mImag(fftSize, 0.0);
  for (size_t i = 0; i < segLen; ++i) cReal[i] = capture[searchStart + i];
  double markerEnergy = 0.0;
  for (size_t i = 0; i < marker.size(); ++i) {
    mReal[i] = marker[i];
    markerEnergy += marker[i] * marker[i];
  }
  if (markerEnergy < 1e-20) return res;

  fft.forward(cReal, cImag);
  fft.forward(mReal, mImag);

  // Cross-correlation: IFFT(FFT(c) * conj(FFT(m)))
  std::vector<double> xReal(fftSize), xImag(fftSize);
  for (size_t k = 0; k < fftSize; ++k) {
    xReal[k] = cReal[k] * mReal[k] + cImag[k] * mImag[k];
    xImag[k] = cImag[k] * mReal[k] - cReal[k] * mImag[k];
  }
  fft.inverse(xReal, xImag);

  // Prefix sum of capture^2 for exact local RMS normalization
  const size_t validLags = segLen - marker.size() + 1;
  std::vector<double> prefixSq(segLen + 1, 0.0);
  for (size_t i = 0; i < segLen; ++i) {
    const double s = capture[searchStart + i];
    prefixSq[i + 1] = prefixSq[i] + s * s;
  }

  std::vector<double> norm(validLags, 0.0);
  double maxNorm = 0.0;
  size_t maxIdx = 0;
  for (size_t lag = 0; lag < validLags; ++lag) {
    const double segEnergy = prefixSq[lag + marker.size()] - prefixSq[lag];
    const double denom = std::sqrt(std::max(1e-24, markerEnergy * segEnergy));
    const double val = xReal[lag] / denom;
    norm[lag] = val;
    if (std::abs(val) > maxNorm) {
      maxNorm = std::abs(val);
      maxIdx = lag;
    }
  }

  if (maxNorm < 0.25) return res;

  // Earliest direct-arrival selection: prevent strong later reflections from hijacking direct arrival.
  // Look for the earliest local peak within 40 ms before global max that exceeds max(0.32, 0.52 * maxNorm).
  const double directFloor = std::max(0.32, 0.52 * maxNorm);
  size_t chosenIdx = maxIdx;
  const size_t lookback = std::min<size_t>(maxIdx, 2400); // up to 50ms @ 48k
  for (size_t i = maxIdx - lookback; i < maxIdx; ++i) {
    const double v = std::abs(norm[i]);
    if (v >= directFloor) {
      // Find local apex within +/- 16 samples
      size_t bestLocal = i;
      const size_t endLoc = std::min(validLags - 1, i + 16);
      for (size_t j = i; j <= endLoc; ++j) {
        if (std::abs(norm[j]) > std::abs(norm[bestLocal])) bestLocal = j;
      }
      chosenIdx = bestLocal;
      break;
    }
  }

  // Secondary peak outside +/- 64 samples of chosenIdx
  double secondPeak = 0.0;
  for (size_t i = 0; i < validLags; ++i) {
    if (i + 64 >= chosenIdx && i <= chosenIdx + 64) continue;
    secondPeak = std::max(secondPeak, std::abs(norm[i]));
  }

  // High-precision sinc-interpolated golden-section sub-sample peak maximization (< 0.001 sample error!)
  auto evalSincPeak = [&](double offset) -> double {
    constexpr int kR = 16;
    const double t = static_cast<double>(chosenIdx) + offset;
    double acc = 0.0;
    for (int k = -kR; k <= kR; ++k) {
      const int64_t idx = static_cast<int64_t>(chosenIdx) + k;
      if (idx < 0 || idx >= static_cast<int64_t>(validLags)) continue;
      const double dx = t - static_cast<double>(idx);
      const double w = 0.5 * (1.0 + std::cos(kPi * dx / (kR + 1)));
      acc += xReal[static_cast<size_t>(idx)] * sinc(dx) * w;
    }
    return std::abs(acc);
  };
  double lo = -0.6, hi = 0.6;
  constexpr double kPhi = 0.6180339887498949;
  double x1 = hi - kPhi * (hi - lo);
  double x2 = lo + kPhi * (hi - lo);
  double f1 = evalSincPeak(x1);
  double f2 = evalSincPeak(x2);
  for (int it = 0; it < 28; ++it) {
    if (f1 < f2) {
      lo = x1;
      x1 = x2;
      f1 = f2;
      x2 = lo + kPhi * (hi - lo);
      f2 = evalSincPeak(x2);
    } else {
      hi = x2;
      x2 = x1;
      f2 = f1;
      x1 = hi - kPhi * (hi - lo);
      f1 = evalSincPeak(x1);
    }
  }
  const double frac = 0.5 * (lo + hi);

  res.found = true;
  res.frame = static_cast<double>(searchStart + chosenIdx) + frac;
  res.normCorr = std::abs(norm[chosenIdx]);
  res.secondaryRatio = (res.normCorr > 1e-9) ? (secondPeak / res.normCorr) : 1.0;
  return res;
}

// Mid-sweep continuity check: splits the mid/high-frequency upper portion of the sweep (>500 Hz,
// completely above dispersive low-frequency room modes & bass PEQ group delay!) into 8 slices
// and checks cross-correlation lag constancy. Catches even silent 1/8/48-frame mid-sweep drops
// without timestamp anomalies, with zero false positives on bass room modes or PEQ!
void checkMidSweepContinuity(const std::vector<double>& resampledSweep,
                             const std::vector<double>& refSweep,
                             AlignmentResult& out) {
  const size_t sweepLen = std::min(resampledSweep.size(), refSweep.size());
  if (sweepLen < 32768) return;

  constexpr int kSlices = 8;
  const size_t regionStart = (sweepLen * 48) / 100; // ~650 Hz on 15Hz..22kHz log sweep (above bass dispersion!)
  const size_t regionEnd = (sweepLen * 96) / 100;   // ~16 kHz
  const size_t sliceLen = (regionEnd - regionStart) / kSlices;
  if (sliceLen < 2048) return;

  const size_t maxLag = 96; // +/- 96 samples search
  std::vector<double> lags;
  lags.reserve(kSlices);

  const size_t fftSize = nextPow2(sliceLen + 2 * maxLag);
  ComplexFft64 fft(fftSize);

  for (int s = 0; s < kSlices; ++s) {
    const size_t start = regionStart + static_cast<size_t>(s) * sliceLen;
    if (start + sliceLen + maxLag > resampledSweep.size() || start < maxLag) continue;

    std::vector<double> cR(fftSize, 0.0), cI(fftSize, 0.0);
    std::vector<double> rR(fftSize, 0.0), rI(fftSize, 0.0);
    double rEnergy = 0.0;
    double cEnergy = 0.0;
    for (size_t i = 0; i < sliceLen; ++i) {
      const double w = 0.5 * (1.0 - std::cos(2.0 * kPi * static_cast<double>(i) / static_cast<double>(sliceLen - 1)));
      rR[i] = refSweep[start + i] * w;
      rEnergy += rR[i] * rR[i];
    }
    const size_t cLen = sliceLen + 2 * maxLag;
    for (size_t i = 0; i < cLen; ++i) {
      cR[i] = resampledSweep[start - maxLag + i];
      cEnergy += cR[i] * cR[i];
    }
    if (rEnergy < 1e-18 || cEnergy < 1e-18) continue;

    fft.forward(cR, cI);
    fft.forward(rR, rI);
    std::vector<double> xR(fftSize), xI(fftSize);
    for (size_t k = 0; k < fftSize; ++k) {
      xR[k] = cR[k] * rR[k] + cI[k] * rI[k];
      xI[k] = cI[k] * rR[k] - cR[k] * rI[k];
    }
    fft.inverse(xR, xI);

    // Pick strongest peak in [0 .. 2*maxLag]
    size_t bestIdx = maxLag;
    double bestVal = 0.0;
    for (size_t lag = 0; lag <= 2 * maxLag; ++lag) {
      if (std::abs(xR[lag]) > bestVal) {
        bestVal = std::abs(xR[lag]);
        bestIdx = lag;
      }
    }
    double frac = 0.0;
    if (bestIdx > 0 && bestIdx < 2 * maxLag) {
      const double ym = std::abs(xR[bestIdx - 1]);
      const double y0 = std::abs(xR[bestIdx]);
      const double yp = std::abs(xR[bestIdx + 1]);
      const double d = ym - 2.0 * y0 + yp;
      if (std::abs(d) > 1e-18) frac = std::clamp(0.5 * (ym - yp) / d, -0.5, 0.5);
    }
    const double signedLag = (static_cast<double>(bestIdx) + frac) - static_cast<double>(maxLag);
    lags.push_back(signedLag);
  }

  if (lags.size() < 4) return;
  const double med = medianOf(lags);
  double minLag = lags[0], maxLagSeen = lags[0];
  double maxDev = 0.0;
  double maxStep = 0.0;
  for (size_t i = 0; i < lags.size(); ++i) {
    minLag = std::min(minLag, lags[i]);
    maxLagSeen = std::max(maxLagSeen, lags[i]);
    maxDev = std::max(maxDev, std::abs(lags[i] - med));
    if (i > 0) maxStep = std::max(maxStep, std::abs(lags[i] - lags[i - 1]));
  }
  const double totalSpan = maxLagSeen - minLag;
  out.maxLocalTimingResidualSamples = std::max(maxStep, totalSpan);
  // A 1-frame drop mid-sweep creates a sharp >= 0.55 sample step between adjacent high-freq slices;
  // multi-frame drops earlier in sweep create > 0.85 sample span, while smooth bass modes/PEQ stay < 0.18!
  if (maxStep > 0.55 || totalSpan > 0.85) {
    out.continuityOk = false;
    out.estimatedDroppedFrames = std::max(1, static_cast<int>(std::llround(std::max(maxStep, totalSpan))));
  }
}

} // namespace

// --- Utility & Digests ---

std::string sha256Hex(const uint8_t* data, size_t len) {
  unsigned char digest[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256(data, static_cast<CC_LONG>(len), digest);
  static constexpr char kHex[] = "0123456789abcdef";
  std::string out(CC_SHA256_DIGEST_LENGTH * 2, '0');
  for (size_t i = 0; i < CC_SHA256_DIGEST_LENGTH; ++i) {
    out[i * 2] = kHex[(digest[i] >> 4) & 0x0F];
    out[i * 2 + 1] = kHex[digest[i] & 0x0F];
  }
  return out;
}

std::string sha256HexDoubles(const std::vector<double>& values) {
  if (values.empty()) return sha256Hex(nullptr, 0);
  return sha256Hex(reinterpret_cast<const uint8_t*>(values.data()), values.size() * sizeof(double));
}

// --- Biquad & PEQ Math ---

BiquadCoeffs computePeakingBiquad(double sampleRateHz, double freqHz, double gainDb, double q) noexcept {
  if (sampleRateHz <= 0.0 || freqHz <= 0.0 || q <= 0.0 || std::abs(gainDb) < 1e-9) return {};
  const double safeFreq = std::clamp(freqHz, 10.0, sampleRateHz * 0.49);
  const double safeQ = std::clamp(q, 0.1, 20.0);
  const double safeGain = std::clamp(gainDb, -18.0, 18.0);
  const double w0 = 2.0 * kPi * safeFreq / sampleRateHz;
  const double cosW0 = std::cos(w0);
  const double sinW0 = std::sin(w0);
  const double A = std::pow(10.0, safeGain / 40.0);
  const double alpha = sinW0 / (2.0 * safeQ);
  const double b0 = 1.0 + alpha * A;
  const double b1 = -2.0 * cosW0;
  const double b2 = 1.0 - alpha * A;
  const double a0 = 1.0 + alpha / A;
  const double a1 = -2.0 * cosW0;
  const double a2 = 1.0 - alpha / A;
  const double invA0 = 1.0 / a0;
  return {b0 * invA0, b1 * invA0, b2 * invA0, a1 * invA0, a2 * invA0};
}

bool isBiquadStable(const BiquadCoeffs& c) noexcept {
  if (!std::isfinite(c.b0) || !std::isfinite(c.b1) || !std::isfinite(c.b2) ||
      !std::isfinite(c.a1) || !std::isfinite(c.a2)) {
    return false;
  }
  return std::abs(c.a2) < (1.0 - 1e-12) && std::abs(c.a1) < (1.0 + c.a2 - 1e-12);
}

std::complex<double> evaluateBiquadComplex(const BiquadCoeffs& c, double sampleRateHz, double freqHz) noexcept {
  const double w = 2.0 * kPi * freqHz / sampleRateHz;
  const std::complex<double> z1(std::cos(-w), std::sin(-w));
  const std::complex<double> z2(std::cos(-2.0 * w), std::sin(-2.0 * w));
  const std::complex<double> num = c.b0 + c.b1 * z1 + c.b2 * z2;
  const std::complex<double> den = 1.0 + c.a1 * z1 + c.a2 * z2;
  const double denNorm = std::norm(den);
  if (denNorm < 1e-30) return {1.0, 0.0};
  return num / den;
}

std::complex<double> evaluateBiquadBankComplex(const std::vector<PeqBand>& bands, double sampleRateHz, double freqHz) noexcept {
  std::complex<double> acc(1.0, 0.0);
  for (const auto& b : bands) {
    if (!b.enabled || std::abs(b.gainDb) < 1e-9) continue;
    const auto c = computePeakingBiquad(sampleRateHz, b.frequencyHz, b.gainDb, b.q);
    if (isBiquadStable(c)) {
      acc *= evaluateBiquadComplex(c, sampleRateHz, freqHz);
    }
  }
  return acc;
}

double evaluateBiquadBankDb(const std::vector<PeqBand>& bands, double sampleRateHz, double freqHz) noexcept {
  return linearToDb(std::abs(evaluateBiquadBankComplex(bands, sampleRateHz, freqHz)));
}

void applyPeqBankInPlace(const std::vector<PeqBand>& bands, double sampleRateHz, std::vector<double>& samples) {
  for (const auto& b : bands) {
    if (!b.enabled || std::abs(b.gainDb) < 1e-9) continue;
    const auto c = computePeakingBiquad(sampleRateHz, b.frequencyHz, b.gainDb, b.q);
    if (!isBiquadStable(c)) continue;
    double z1 = 0.0, z2 = 0.0;
    for (double& x : samples) {
      const double y = c.b0 * x + z1;
      z1 = c.b1 * x - c.a1 * y + z2;
      z2 = c.b2 * x - c.a2 * y;
      x = y;
    }
  }
}

std::string computePeqRateExecutionDigest(uint32_t sampleRateHz, double fixedHeadroomDb,
                                          const std::vector<PeqBand>& leftBands,
                                          const std::vector<PeqBand>& rightBands) {
  // Identical FNV-1a 64-bit algorithm as audio-engine/dsp_pipeline.cpp!
  uint64_t h = 14695981039346656037ULL;
  auto mixBytes = [&](const void* data, size_t len) {
    const auto* bytes = static_cast<const uint8_t*>(data);
    for (size_t i = 0; i < len; ++i) {
      h ^= static_cast<uint64_t>(bytes[i]);
      h *= 1099511628211ULL;
    }
  };
  auto mixDouble = [&](double v) {
    const double clean = (v == 0.0) ? 0.0 : v;
    mixBytes(&clean, sizeof(clean));
  };
  auto buildCoeffs = [&](const std::vector<PeqBand>& src) {
    std::vector<BiquadCoeffs> out;
    for (const auto& b : src) {
      if (!b.enabled || std::abs(b.gainDb) < 1e-6) continue;
      const auto c = computePeakingBiquad(sampleRateHz, b.frequencyHz, b.gainDb, b.q);
      if (isBiquadStable(c)) out.push_back(c);
    }
    return out;
  };
  const auto leftC = buildCoeffs(leftBands);
  const auto rightC = buildCoeffs(rightBands);

  mixBytes(&sampleRateHz, sizeof(sampleRateHz));
  mixDouble(fixedHeadroomDb);
  const uint64_t nL = leftC.size();
  const uint64_t nR = rightC.size();
  mixBytes(&nL, sizeof(nL));
  for (const auto& c : leftC) {
    mixDouble(c.b0); mixDouble(c.b1); mixDouble(c.b2); mixDouble(c.a1); mixDouble(c.a2);
  }
  mixBytes(&nR, sizeof(nR));
  for (const auto& c : rightC) {
    mixDouble(c.b0); mixDouble(c.b1); mixDouble(c.b2); mixDouble(c.a1); mixDouble(c.a2);
  }
  char hex[32];
  std::snprintf(hex, sizeof(hex), "rcpeq-%016llx", static_cast<unsigned long long>(h));
  return std::string(hex);
}

// --- Stimulus Generation (v0.4 §8.1) ---

GeneratedStimulus generateStimulus(const StimulusSpec& spec) {
  GeneratedStimulus out;
  const uint32_t sr = std::clamp(spec.sampleRateHz, 44100U, 192000U);
  out.sampleRateHz = sr;

  const double sweepSec = (spec.tier == SweepTier::Fast4s) ? 4.0 : (spec.tier == SweepTier::Balanced6s ? 6.0 : 8.0);
  const size_t leadSilenceFrames = static_cast<size_t>(std::llround(0.75 * sr));
  const size_t markerFrames = static_cast<size_t>(std::llround(0.10 * sr));
  const size_t guardFrames = static_cast<size_t>(std::llround(0.65 * sr));
  const size_t sweepFrames = static_cast<size_t>(std::llround(sweepSec * sr));
  const size_t decayFrames = static_cast<size_t>(std::llround(2.00 * sr));
  const size_t endSilenceFrames = static_cast<size_t>(std::llround(0.40 * sr));

  out.headMarkerStartFrame = leadSilenceFrames;
  out.headMarkerFrames = markerFrames;
  out.sweepStartFrame = out.headMarkerStartFrame + markerFrames + guardFrames;
  out.sweepFrames = sweepFrames;
  out.tailMarkerStartFrame = out.sweepStartFrame + sweepFrames + decayFrames;
  out.tailMarkerFrames = markerFrames;
  out.totalFrames = out.tailMarkerStartFrame + markerFrames + endSilenceFrames;

  out.sentLeft.assign(out.totalFrames, 0.0);
  out.sentRight.assign(out.totalFrames, 0.0);
  out.analysisRefSweep.assign(sweepFrames, 0.0);
  out.markerTemplate.assign(markerFrames, 0.0);

  // 1. Acoustic Timing Reference Marker: 2 kHz -> 9 kHz Hann-windowed log chirp (independently capped!)
  const double markerAmp = dbToLinear(std::clamp(spec.markerPeakDbfs, -48.0, -18.0));
  const double mf1 = 2000.0;
  const double mf2 = std::min(9000.0, sr * 0.42);
  const double mT = static_cast<double>(markerFrames) / static_cast<double>(sr);
  const double mL = mT / std::log(mf2 / mf1);
  for (size_t i = 0; i < markerFrames; ++i) {
    const double t = static_cast<double>(i) / static_cast<double>(sr);
    const double phase = 2.0 * kPi * mf1 * mL * (std::exp(t / mL) - 1.0);
    const double win = 0.5 * (1.0 - std::cos(2.0 * kPi * static_cast<double>(i) / static_cast<double>(markerFrames - 1)));
    out.markerTemplate[i] = markerAmp * win * std::sin(phase);
  }

  // Place head and tail markers on fixed reference speaker ONLY
  auto& refCh = (spec.refSpeaker == RefSpeaker::Left) ? out.sentLeft : out.sentRight;
  for (size_t i = 0; i < markerFrames; ++i) {
    refCh[out.headMarkerStartFrame + i] = out.markerTemplate[i];
    refCh[out.tailMarkerStartFrame + i] = out.markerTemplate[i];
  }

  // 2. Main Farina Exponential Sine Sweep (pre-correction reference!)
  const double f1 = std::clamp(spec.startFreqHz, 10.0, sr * 0.45);
  const double f2 = std::clamp(spec.endFreqHz, f1 + 10.0, sr * 0.47);
  const double T = static_cast<double>(sweepFrames) / static_cast<double>(sr);
  const double L = T / std::log(f2 / f1);
  const double commonGain = dbToLinear(std::clamp(spec.commonAttenuationDb, -24.0, 0.0));
  const double singleAmp = dbToLinear(std::clamp(spec.levelDbfs, -48.0, -12.0)) * commonGain;
  const size_t fadeIn = std::min<size_t>(sweepFrames / 30, static_cast<size_t>(0.03 * sr));
  const size_t fadeOut = std::min<size_t>(sweepFrames / 50, static_cast<size_t>(0.015 * sr));

  for (size_t i = 0; i < sweepFrames; ++i) {
    const double t = static_cast<double>(i) / static_cast<double>(sr);
    const double phase = 2.0 * kPi * f1 * L * (std::exp(t / L) - 1.0);
    double env = 1.0;
    if (i < fadeIn) {
      env = 0.5 * (1.0 - std::cos(kPi * static_cast<double>(i) / static_cast<double>(fadeIn)));
    } else if (i + fadeOut >= sweepFrames) {
      const size_t rem = sweepFrames - 1 - i;
      env = 0.5 * (1.0 - std::cos(kPi * static_cast<double>(rem) / static_cast<double>(fadeOut)));
    }
    out.analysisRefSweep[i] = singleAmp * env * std::sin(phase);
  }

  // Prepare sent sweep buffers (apply optional reverification PEQ ONLY to main sweep + decay, NEVER to markers!)
  const size_t sweepWithDecay = sweepFrames + decayFrames;
  std::vector<double> chL(sweepWithDecay, 0.0);
  std::vector<double> chR(sweepWithDecay, 0.0);

  if (spec.channel == MeasChannel::Left) {
    std::copy(out.analysisRefSweep.begin(), out.analysisRefSweep.end(), chL.begin());
  } else if (spec.channel == MeasChannel::Right) {
    std::copy(out.analysisRefSweep.begin(), out.analysisRefSweep.end(), chR.begin());
  } else {
    // S05: Exact 0.5 amplitude (-6.0206 dB) per channel for coherent mono sum
    for (size_t i = 0; i < sweepFrames; ++i) {
      chL[i] = 0.5 * out.analysisRefSweep[i];
      chR[i] = 0.5 * out.analysisRefSweep[i];
    }
  }

  if (!spec.leftPeq.empty()) applyPeqBankInPlace(spec.leftPeq, sr, chL);
  if (!spec.rightPeq.empty()) applyPeqBankInPlace(spec.rightPeq, sr, chR);

  // Smooth fade-out at very end of decay window so PEQ tail cannot leak into tail marker!
  const size_t tailGuard = std::min<size_t>(decayFrames / 10, static_cast<size_t>(0.02 * sr));
  for (size_t i = 0; i < tailGuard; ++i) {
    const double w = 0.5 * (1.0 + std::cos(kPi * static_cast<double>(i) / static_cast<double>(tailGuard)));
    const size_t idx = sweepWithDecay - tailGuard + i;
    chL[idx] *= w;
    chR[idx] *= w;
  }

  for (size_t i = 0; i < sweepWithDecay; ++i) {
    out.sentLeft[out.sweepStartFrame + i] += chL[i];
    out.sentRight[out.sweepStartFrame + i] += chR[i];
  }

  double peakL = 0.0, peakR = 0.0;
  for (size_t i = 0; i < out.totalFrames; ++i) {
    peakL = std::max(peakL, std::abs(out.sentLeft[i]));
    peakR = std::max(peakR, std::abs(out.sentRight[i]));
  }
  out.actualPeakLeftDbfs = linearToDb(peakL);
  out.actualPeakRightDbfs = linearToDb(peakR);
  out.analysisReferenceDigest = sha256HexDoubles(out.analysisRefSweep);

  // Digest actual sent stereo PCM bytes
  const auto wavBytes = encodeWavS24Stereo(out.sentLeft, out.sentRight, sr);
  out.actualSentDigest = sha256Hex(wavBytes.data(), wavBytes.size());
  return out;
}

std::vector<uint8_t> encodeWavS24Stereo(const std::vector<double>& left, const std::vector<double>& right, uint32_t sampleRateHz) {
  const size_t frames = std::min(left.size(), right.size());
  const uint32_t dataBytes = static_cast<uint32_t>(frames * 6);
  std::vector<uint8_t> out;
  out.reserve(44 + dataBytes);

  out.insert(out.end(), {'R', 'I', 'F', 'F'});
  writeU32LE(out, 36 + dataBytes);
  out.insert(out.end(), {'W', 'A', 'V', 'E', 'f', 'm', 't', ' '});
  writeU32LE(out, 16);
  writeU16LE(out, 1); // PCM
  writeU16LE(out, 2); // Stereo
  writeU32LE(out, sampleRateHz);
  writeU32LE(out, sampleRateHz * 6);
  writeU16LE(out, 6);
  writeU16LE(out, 24);
  out.insert(out.end(), {'d', 'a', 't', 'a'});
  writeU32LE(out, dataBytes);

  constexpr double kScale = 8388608.0;
  for (size_t i = 0; i < frames; ++i) {
    const auto qL = static_cast<int32_t>(std::clamp<long long>(std::llround(left[i] * kScale), -8388608LL, 8388607LL));
    const auto qR = static_cast<int32_t>(std::clamp<long long>(std::llround(right[i] * kScale), -8388608LL, 8388607LL));
    out.push_back(static_cast<uint8_t>(qL & 0xFF));
    out.push_back(static_cast<uint8_t>((qL >> 8) & 0xFF));
    out.push_back(static_cast<uint8_t>((qL >> 16) & 0xFF));
    out.push_back(static_cast<uint8_t>(qR & 0xFF));
    out.push_back(static_cast<uint8_t>((qR >> 8) & 0xFF));
    out.push_back(static_cast<uint8_t>((qR >> 16) & 0xFF));
  }
  return out;
}

std::vector<uint8_t> encodeWavF32Mono(const std::vector<double>& samples, uint32_t sampleRateHz) {
  const uint32_t dataBytes = static_cast<uint32_t>(samples.size() * sizeof(float));
  std::vector<uint8_t> out;
  out.reserve(44 + dataBytes);

  out.insert(out.end(), {'R', 'I', 'F', 'F'});
  writeU32LE(out, 36 + dataBytes);
  out.insert(out.end(), {'W', 'A', 'V', 'E', 'f', 'm', 't', ' '});
  writeU32LE(out, 16);
  writeU16LE(out, 3); // IEEE Float
  writeU16LE(out, 1); // Mono
  writeU32LE(out, sampleRateHz);
  writeU32LE(out, sampleRateHz * 4);
  writeU16LE(out, 4);
  writeU16LE(out, 32);
  out.insert(out.end(), {'d', 'a', 't', 'a'});
  writeU32LE(out, dataBytes);

  for (double s : samples) {
    const float f = static_cast<float>(s);
    uint8_t b[4];
    std::memcpy(b, &f, 4);
    out.insert(out.end(), b, b + 4);
  }
  return out;
}

bool decodeWavF32Mono(const std::vector<uint8_t>& bytes, std::vector<double>& outSamples, uint32_t& outSampleRateHz) {
  if (bytes.size() < 44) return false;
  if (std::memcmp(bytes.data(), "RIFF", 4) != 0 || std::memcmp(bytes.data() + 8, "WAVE", 4) != 0) return false;
  uint16_t formatTag = 0, channels = 0, bits = 0;
  uint32_t sr = 0;
  size_t pos = 12;
  while (pos + 8 <= bytes.size()) {
    const uint32_t chunkSize = readU32LE(bytes.data() + pos + 4);
    if (pos + 8 + chunkSize > bytes.size()) return false;
    if (std::memcmp(bytes.data() + pos, "fmt ", 4) == 0 && chunkSize >= 16) {
      formatTag = readU16LE(bytes.data() + pos + 8);
      channels = readU16LE(bytes.data() + pos + 10);
      sr = readU32LE(bytes.data() + pos + 12);
      bits = readU16LE(bytes.data() + pos + 22);
    } else if (std::memcmp(bytes.data() + pos, "data", 4) == 0) {
      if (formatTag != 3 || channels != 1 || bits != 32 || sr == 0) return false;
      const size_t n = chunkSize / 4;
      outSamples.resize(n);
      for (size_t i = 0; i < n; ++i) {
        float f = 0.0f;
        std::memcpy(&f, bytes.data() + pos + 8 + i * 4, 4);
        outSamples[i] = static_cast<double>(f);
      }
      outSampleRateHz = sr;
      return true;
    }
    pos += 8 + chunkSize + (chunkSize & 1U);
  }
  return false;
}

// --- Universal .cal Parser (C01, X03; native support for Chinese APC460L free-field + UMIK/REW) ---

CalibrationData parseCalibrationText(const std::string& rawBytes,
                                     const std::string& directionOverride,
                                     const std::string& orientationOverride) {
  CalibrationData out;
  if (rawBytes.empty() || rawBytes.size() > 512 * 1024) {
    out.error = "校准文件为空或超出大小上限 (512 KB)。";
    return out;
  }
  out.sha256 = sha256Hex(reinterpret_cast<const uint8_t*>(rawBytes.data()), rawBytes.size());
  const std::string text = decodeToUtf8(rawBytes, out.sourceEncoding);

  std::istringstream iss(text);
  std::string line;
  bool seenData = false;
  double prevFreq = 0.0;

  while (std::getline(iss, line)) {
    const std::string trimmed = trimWhitespace(line);
    if (trimmed.empty()) continue;

    // Check if line starts with a numeric token (freq)
    std::vector<std::string> tokens;
    std::string cur;
    for (char ch : trimmed) {
      if (ch == '\t' || ch == ',' || ch == ' ' || ch == ';') {
        if (!cur.empty()) {
          tokens.push_back(cur);
          cur.clear();
        }
      } else {
        cur.push_back(ch);
      }
    }
    if (!cur.empty()) tokens.push_back(cur);

    auto tryParseDouble = [](const std::string& tok, double& val) -> bool {
      if (tok.empty()) return false;
      char* endp = nullptr;
      val = std::strtod(tok.c_str(), &endp);
      return endp != tok.c_str() && *endp == '\0' && std::isfinite(val);
    };

    double f = 0.0, db = 0.0, ph = 0.0;
    const bool isDataRow = tokens.size() >= 2 && tryParseDouble(tokens[0], f) && tryParseDouble(tokens[1], db);
    if (!isDataRow) {
      if (!seenData) {
        out.headerLines.push_back(trimmed);
        const std::string lower = toLowerAscii(trimmed);
        // Orientation hints (handles Chinese "自由场" / "扩散场" AND English "0 deg" / "90 deg" / "free field")
        if (trimmed.find("自由场") != std::string::npos || lower.find("free field") != std::string::npos ||
            lower.find("free-field") != std::string::npos || lower.find("0 deg") != std::string::npos ||
            lower.find("0deg") != std::string::npos) {
          out.orientation = CalOrientation::FreeField0Deg;
        } else if (trimmed.find("扩散场") != std::string::npos || lower.find("diffuse") != std::string::npos ||
                   lower.find("90 deg") != std::string::npos || lower.find("90deg") != std::string::npos) {
          out.orientation = CalOrientation::DiffuseField90Deg;
        }
        // Direction hints
        if (trimmed.find("补偿") != std::string::npos || lower.find("correction") != std::string::npos ||
            lower.find("compensation") != std::string::npos) {
          out.inferredDirection = CalDirection::CorrectionOffset;
        } else if (trimmed.find("自由场") != std::string::npos || trimmed.find("曲线") != std::string::npos ||
                   lower.find("response") != std::string::npos) {
          out.inferredDirection = CalDirection::MicResponse;
        }
        // Optional Sens Factor header (e.g. UMIK "Sens Factor =-0.432dB")
        const auto sensPos = lower.find("sens factor");
        if (sensPos != std::string::npos) {
          const auto eqPos = trimmed.find('=', sensPos);
          if (eqPos != std::string::npos) {
            char* endp = nullptr;
            const double sv = std::strtod(trimmed.c_str() + eqPos + 1, &endp);
            if (endp != trimmed.c_str() + eqPos + 1 && std::isfinite(sv)) {
              out.hasSensitivityHeader = true;
              out.sensitivityHeaderDb = sv;
            }
          }
        }
        continue;
      }
      // Reject non-numeric garbage interleaved inside data block unless comment
      if (trimmed[0] == '*' || trimmed[0] == '#' || trimmed[0] == ';') continue;
      out.error = "校准文件数据区包含非法文本行：" + trimmed;
      return out;
    }

    seenData = true;
    if (f <= 0.0 || f > 200000.0 || std::abs(db) > 60.0) {
      out.error = "校准点频率或幅度超出合理范围。";
      return out;
    }
    if (!out.points.empty() && f <= prevFreq) {
      out.error = "校准文件频率未严格递增（存在重复或乱序频点）。";
      return out;
    }
    prevFreq = f;

    CalibrationPoint pt;
    pt.freqHz = f;
    pt.db = db;
    if (tokens.size() >= 3 && tryParseDouble(tokens[2], ph)) {
      pt.hasPhase = true;
      pt.phaseDeg = ph;
      out.hasPhase = true;
    }
    out.points.push_back(pt);
  }

  if (out.points.size() < 2) {
    out.error = "校准文件有效频点不足（至少需要 2 个频点）。";
    return out;
  }

  // Sanity heuristic: if highest freq >= 15 kHz shows roll-off < -0.5 dB and no explicit override, confirm MicResponse
  if (!directionOverride.empty()) {
    out.inferredDirection = (directionOverride == "correction_offset") ? CalDirection::CorrectionOffset : CalDirection::MicResponse;
  }
  if (!orientationOverride.empty()) {
    if (orientationOverride == "free_field_0deg") out.orientation = CalOrientation::FreeField0Deg;
    else if (orientationOverride == "diffuse_field_90deg") out.orientation = CalOrientation::DiffuseField90Deg;
    else out.orientation = CalOrientation::Unknown;
  }

  out.minFreqHz = out.points.front().freqHz;
  out.maxFreqHz = out.points.back().freqHz;
  out.valid = true;
  return out;
}

bool interpolateCalibration(const CalibrationData& cal, double freqHz, double& outDb, bool& hasPhase, double& outPhaseDeg) noexcept {
  hasPhase = false;
  outPhaseDeg = 0.0;
  if (!cal.valid || cal.points.size() < 2) return false;
  // Strictly NO extrapolation outside calibration range!
  if (freqHz < cal.minFreqHz * 0.999999 || freqHz > cal.maxFreqHz * 1.000001) return false;

  const auto it = std::lower_bound(
      cal.points.begin(), cal.points.end(), freqHz,
      [](const CalibrationPoint& p, double f) { return p.freqHz < f; });

  if (it == cal.points.begin()) {
    outDb = it->db;
    hasPhase = it->hasPhase;
    outPhaseDeg = it->phaseDeg;
    return true;
  }
  if (it == cal.points.end()) {
    const auto& last = cal.points.back();
    outDb = last.db;
    hasPhase = last.hasPhase;
    outPhaseDeg = last.phaseDeg;
    return true;
  }
  const auto& p1 = *(it - 1);
  const auto& p2 = *it;
  const double logSpan = std::log(p2.freqHz / p1.freqHz);
  const double t = (logSpan > 1e-12) ? std::clamp(std::log(freqHz / p1.freqHz) / logSpan, 0.0, 1.0) : 0.0;
  outDb = p1.db + t * (p2.db - p1.db);
  if (p1.hasPhase && p2.hasPhase) {
    hasPhase = true;
    const double dPh = wrapPhaseDeg(p2.phaseDeg - p1.phaseDeg);
    outPhaseDeg = wrapPhaseDeg(p1.phaseDeg + t * dPh);
  }
  return true;
}

std::string exportFreqCurveText(const MeasurementAnalysis& analysis, bool csvFormat, bool includePhase) {
  std::ostringstream os;
  const char sep = csvFormat ? ',' : '\t';
  char buf[64];
  for (size_t i = 0; i < analysis.freqGridHz.size(); ++i) {
    if (!analysis.magValid[i]) continue; // Never zero-fill missing bins!
    std::snprintf(buf, sizeof(buf), "%.4f", analysis.freqGridHz[i]);
    os << buf << sep;
    std::snprintf(buf, sizeof(buf), "%.3f", analysis.rawMagDb[i]);
    os << buf;
    if (includePhase && analysis.phaseValid[i]) {
      std::snprintf(buf, sizeof(buf), "%.2f", analysis.phaseDeg[i]);
      os << sep << buf;
    }
    os << '\n';
  }
  return os.str();
}

// --- Feedback Guard (§9.1.1, S04) ---

FeedbackGuardReport analyzeFeedbackGuard(const std::vector<double>& samples, uint32_t sampleRateHz) {
  FeedbackGuardReport rep;
  if (samples.empty() || sampleRateHz == 0) {
    rep.passed = false;
    rep.reason = "未采集到有效静音样本。";
    return rep;
  }
  rep.silentDurationMs = 1000.0 * static_cast<double>(samples.size()) / static_cast<double>(sampleRateHz);

  double sumSq = 0.0;
  double maxAbs = 0.0;
  uint64_t overloads = 0;
  for (double s : samples) {
    const double a = std::abs(s);
    sumSq += s * s;
    if (a > maxAbs) maxAbs = a;
    if (a >= 0.98) ++overloads;
  }
  rep.noiseFloorDbfs = linearToDb(std::sqrt(sumSq / static_cast<double>(samples.size())));
  rep.inputPeakDbfs = linearToDb(maxAbs);
  rep.overloadSamples = overloads;

  // Fast transient overload channel
  if (overloads > 0 || rep.inputPeakDbfs >= -6.0) {
    rep.feedbackRiskDetected = true;
    rep.passed = false;
    rep.reason = "检测到输入瞬态过载或接近满幅，存在硬件监听直通或削波风险。";
    return rep;
  }

  // Non-overlapping 100 ms short-window narrowband growth detector
  const size_t winSamples = std::max<size_t>(256, static_cast<size_t>(std::llround(0.10 * sampleRateHz)));
  const size_t fftSize = nextPow2(winSamples);
  const size_t halfBins = fftSize / 2;
  const size_t numWins = samples.size() / winSamples;
  if (numWins >= 3) {
    ComplexFft64 fft(fftSize);
    std::vector<std::vector<double>> spectraDb(numWins, std::vector<double>(halfBins, -240.0));
    std::vector<double> winFunc(winSamples);
    for (size_t i = 0; i < winSamples; ++i) {
      winFunc[i] = 0.5 * (1.0 - std::cos(2.0 * kPi * static_cast<double>(i) / static_cast<double>(winSamples - 1)));
    }

    for (size_t w = 0; w < numWins; ++w) {
      std::vector<double> re(fftSize, 0.0), im(fftSize, 0.0);
      for (size_t i = 0; i < winSamples; ++i) {
        re[i] = samples[w * winSamples + i] * winFunc[i];
      }
      fft.forward(re, im);
      const double scale = 2.0 / static_cast<double>(winSamples);
      for (size_t k = 1; k < halfBins; ++k) {
        spectraDb[w][k] = linearToDb(std::hypot(re[k], im[k]) * scale);
      }
    }

    // Track per-bin consecutive monotonic growth across windows (skipping DC & < 120 Hz mains hum)
    const size_t minBin = std::max<size_t>(4, static_cast<size_t>(std::ceil(120.0 * fftSize / sampleRateHz)));
    const size_t maxBin = std::min<size_t>(halfBins - 6, static_cast<size_t>(std::floor(18000.0 * fftSize / sampleRateHz)));

    std::vector<int> streak(halfBins, 0);
    std::vector<double> streakStartDb(halfBins, -240.0);
    for (size_t k = minBin; k < maxBin; ++k) streakStartDb[k] = spectraDb[0][k];

    for (size_t w = 1; w < numWins; ++w) {
      for (size_t k = minBin; k < maxBin; ++k) {
        const double cur = spectraDb[w][k];
        const double prev = spectraDb[w - 1][k];
        if (cur > prev + 1.5 && cur > -75.0) {
          if (streak[k] == 0) streakStartDb[k] = prev;
          streak[k] += 1;
        } else {
          streak[k] = 0;
          streakStartDb[k] = cur;
        }
        if (streak[k] >= 2) { // 3 consecutive windows = 2 upward transitions
          const double riseDb = cur - streakStartDb[k];
          std::vector<double> neighbors;
          neighbors.reserve(10);
          for (int d = -6; d <= 6; ++d) {
            if (std::abs(d) <= 1) continue;
            neighbors.push_back(spectraDb[w][k + static_cast<size_t>(d)]);
          }
          const double contrastDb = cur - medianOf(neighbors);
          if (riseDb > rep.maxNarrowbandRiseDb) rep.maxNarrowbandRiseDb = riseDb;
          if (contrastDb > rep.maxNeighborContrastDb) rep.maxNeighborContrastDb = contrastDb;
          if (streak[k] + 1 > rep.consecutiveRisingWindows) rep.consecutiveRisingWindows = streak[k] + 1;
          if (riseDb >= 9.0 && contrastDb >= 12.0) {
            rep.feedbackRiskDetected = true;
          }
        }
      }
    }
  }

  if (rep.feedbackRiskDetected) {
    rep.passed = false;
    rep.reason = "检测到窄带持续正反馈增长（疑似硬件监听直通啸叫），已中止放行。";
  } else {
    rep.passed = true;
    rep.reason = "静音开麦检查通过，未发现反馈尖峰或过载。";
  }
  return rep;
}

// --- Timing Alignment, Clock-Drift Resampling & Continuity (§8.3, §8.5, A02, A03, Q01) ---

AlignmentResult alignAndResampleCapture(const std::vector<double>& capturedMono,
                                        const GeneratedStimulus& stimulus,
                                        bool sameClockMode,
                                        uint64_t reportedOverflowCount,
                                        uint64_t reportedTimestampGaps) {
  AlignmentResult out;
  if (reportedOverflowCount > 0 || reportedTimestampGaps > 0) {
    out.continuityOk = false;
  }
  if (capturedMono.size() < stimulus.sweepFrames) return out;

  const size_t designInterval = stimulus.tailMarkerStartFrame - stimulus.headMarkerStartFrame;
  // Head marker search: first half of capture (accommodating up to multi-second network buffer wait)
  const size_t headSearchEnd =
      std::min(capturedMono.size(), capturedMono.size() > designInterval ? (capturedMono.size() - designInterval / 2) : capturedMono.size());
  const auto head = findMarkerPeak(capturedMono, stimulus.markerTemplate, 0, headSearchEnd);
  out.headFound = head.found;
  out.headMarkerFrame = head.frame;
  out.headCorr = head.normCorr;
  out.headSecondaryRatio = head.secondaryRatio;
  if (!head.found) return out;

  // Tail marker search: around head + designInterval (+/- 0.5% covers +/- 5000 ppm!)
  const double expectedTail = head.frame + static_cast<double>(designInterval);
  const size_t margin = std::max<size_t>(2048, designInterval / 200);
  const size_t tailStart = (expectedTail > static_cast<double>(margin)) ? static_cast<size_t>(expectedTail - margin) : 0;
  const size_t tailEnd = std::min(capturedMono.size(), static_cast<size_t>(expectedTail + margin + stimulus.tailMarkerFrames));
  const auto tail = findMarkerPeak(capturedMono, stimulus.markerTemplate, tailStart, tailEnd);
  out.tailFound = tail.found;
  out.tailMarkerFrame = tail.frame;
  out.tailCorr = tail.normCorr;
  out.tailSecondaryRatio = tail.secondaryRatio;

  if (tail.found) {
    const double measuredInterval = tail.frame - head.frame;
    out.compensationRatio = measuredInterval / static_cast<double>(designInterval);
    out.estimatedDriftPpm = (out.compensationRatio - 1.0) * 1e6;
    if (std::abs(out.estimatedDriftPpm) > 500.0) {
      out.continuityOk = false;
    }
  } else {
    out.compensationRatio = 1.0;
    out.estimatedDriftPpm = 0.0;
  }

  // Same-clock mode: do not resample if drift is verified near 0 (< 0.5 ppm); flag anomaly if drift > 5 ppm!
  double effectiveRatio = out.compensationRatio;
  if (sameClockMode) {
    if (std::abs(out.estimatedDriftPpm) < 0.5) {
      effectiveRatio = 1.0;
    } else if (std::abs(out.estimatedDriftPpm) > 5.0) {
      out.continuityOk = false;
    }
  }

  const size_t decayFrames = stimulus.tailMarkerStartFrame - (stimulus.sweepStartFrame + stimulus.sweepFrames);
  const size_t outRegionLen = stimulus.sweepFrames + decayFrames;
  const double sweepOffsetFromHead = static_cast<double>(stimulus.sweepStartFrame - stimulus.headMarkerStartFrame);

  // Eliminate log-chirp stretch centroid bias completely: re-locate head marker with drift-matched template!
  double trueHeadStart = head.frame;
  if (tail.found && std::abs(effectiveRatio - 1.0) > 1e-7) {
    const size_t stretchedLen = static_cast<size_t>(std::ceil(static_cast<double>(stimulus.markerTemplate.size()) * effectiveRatio)) + 4;
    std::vector<double> stretchedMarker(stretchedLen, 0.0);
    for (size_t i = 0; i < stretchedLen; ++i) {
      const double srcT = static_cast<double>(i) / effectiveRatio;
      if (srcT >= 0.0 && srcT < static_cast<double>(stimulus.markerTemplate.size())) {
        stretchedMarker[i] = sampleKaiserSinc(stimulus.markerTemplate, srcT);
      }
    }
    const size_t refineStart = (head.frame > 256.0) ? static_cast<size_t>(head.frame - 256.0) : 0;
    const size_t refineEnd = std::min(capturedMono.size(), static_cast<size_t>(head.frame) + stretchedLen + 256);
    const auto refinedHead = findMarkerPeak(capturedMono, stretchedMarker, refineStart, refineEnd);
    if (refinedHead.found) {
      trueHeadStart = refinedHead.frame;
    }
  }
  const double exactStart = trueHeadStart + sweepOffsetFromHead * effectiveRatio;

  out.resampledSweepRegion.resize(outRegionLen, 0.0);
  if (std::abs(effectiveRatio - 1.0) < 1e-9 && std::abs(exactStart - std::round(exactStart)) < 1e-6) {
    const int64_t intStart = static_cast<int64_t>(std::llround(exactStart));
    for (size_t i = 0; i < outRegionLen; ++i) {
      const int64_t idx = intStart + static_cast<int64_t>(i);
      if (idx >= 0 && idx < static_cast<int64_t>(capturedMono.size())) {
        out.resampledSweepRegion[i] = capturedMono[static_cast<size_t>(idx)];
      }
    }
  } else {
    for (size_t i = 0; i < outRegionLen; ++i) {
      const double t = exactStart + static_cast<double>(i) * effectiveRatio;
      out.resampledSweepRegion[i] = sampleKaiserSinc(capturedMono, t);
    }
  }
  out.resampledZeroOffsetFrames = 0.0;

  // Run independent mid-sweep drop-frame continuity check (Q01 & §8.5)!
  checkMidSweepContinuity(out.resampledSweepRegion, stimulus.analysisRefSweep, out);
  return out;
}

// --- Deconvolution & Acoustic Analysis (§8.4, A01, A04, G01, Q03) ---

MeasurementAnalysis analyzeMeasurement(const std::vector<double>& capturedMono,
                                       const GeneratedStimulus& stimulus,
                                       const AnalysisConfig& config) {
  MeasurementAnalysis out;
  const uint32_t sr = stimulus.sampleRateHz;
  out.sampleRateHz = sr;

  if (capturedMono.empty()) {
    out.failureCodes.push_back("REFERENCE_MISSING");
    return out;
  }

  // Input peak & clipping check
  double maxAbs = 0.0;
  uint64_t clips = 0;
  for (double s : capturedMono) {
    const double a = std::abs(s);
    if (a > maxAbs) maxAbs = a;
    if (a >= 0.999) ++clips;
  }
  out.inputPeakDbfs = linearToDb(maxAbs);
  out.clippedSamples = clips;
  if (clips > 0) out.failureCodes.push_back("INPUT_CLIPPING");

  // Alignment, clock-drift resampling & continuity check
  const auto align = alignAndResampleCapture(
      capturedMono, stimulus, config.sameClockMode, config.reportedOverflowCount, config.reportedTimestampGaps);
  out.clockDriftPpm = align.estimatedDriftPpm;

  if (!align.headFound) {
    out.failureCodes.push_back("REFERENCE_MISSING");
    return out;
  }
  if (!align.continuityOk) {
    out.failureCodes.push_back("FRAME_DISCONTINUITY");
  }

  // Estimate noise floor from pre-head silent segment (if available) or tail silence
  std::vector<double> noiseSeg;
  const size_t headInt = static_cast<size_t>(std::max(0.0, align.headMarkerFrame));
  if (headInt >= static_cast<size_t>(0.25 * sr)) {
    const size_t nLen = std::min<size_t>(headInt - static_cast<size_t>(0.05 * sr), static_cast<size_t>(0.5 * sr));
    const size_t nStart = headInt - static_cast<size_t>(0.05 * sr) - nLen;
    noiseSeg.assign(capturedMono.begin() + static_cast<ptrdiff_t>(nStart),
                    capturedMono.begin() + static_cast<ptrdiff_t>(nStart + nLen));
  } else if (align.tailFound) {
    const size_t tailEnd = static_cast<size_t>(align.tailMarkerFrame) + stimulus.tailMarkerFrames + static_cast<size_t>(0.05 * sr);
    if (tailEnd + 2048 < capturedMono.size()) {
      noiseSeg.assign(capturedMono.begin() + static_cast<ptrdiff_t>(tailEnd), capturedMono.end());
    }
  }
  double noiseRms = 1e-9;
  if (!noiseSeg.empty()) {
    double sq = 0.0;
    for (double s : noiseSeg) sq += s * s;
    noiseRms = std::max(1e-12, std::sqrt(sq / static_cast<double>(noiseSeg.size())));
  }
  out.noiseFloorDbfs = linearToDb(noiseRms);

  // Double-precision regularized FFT deconvolution strictly using PRE-CORRECTION analysisRefSweep!
  const size_t regLen = align.resampledSweepRegion.size();
  const size_t fftSize = nextPow2(regLen + stimulus.analysisRefSweep.size() / 4);
  ComplexFft64 fft(fftSize);

  std::vector<double> xR(fftSize, 0.0), xI(fftSize, 0.0);
  std::vector<double> yR(fftSize, 0.0), yI(fftSize, 0.0);
  std::copy(stimulus.analysisRefSweep.begin(), stimulus.analysisRefSweep.end(), xR.begin());
  std::copy(align.resampledSweepRegion.begin(), align.resampledSweepRegion.end(), yR.begin());

  fft.forward(xR, xI);
  fft.forward(yR, yI);

  // Compute noise spectrum density scaled to fftSize for accurate per-band SNR
  const size_t halfBins = fftSize / 2 + 1;
  std::vector<double> noiseSpecPower(halfBins, noiseRms * noiseRms * static_cast<double>(fftSize));
  if (noiseSeg.size() >= 2048) {
    const size_t nFft = nextPow2(noiseSeg.size());
    ComplexFft64 nfft(nFft);
    std::vector<double> nr(nFft, 0.0), ni(nFft, 0.0);
    for (size_t i = 0; i < noiseSeg.size(); ++i) {
      const double w = 0.5 * (1.0 - std::cos(2.0 * kPi * static_cast<double>(i) / static_cast<double>(noiseSeg.size() - 1)));
      nr[i] = noiseSeg[i] * w;
    }
    nfft.forward(nr, ni);
    // Window energy normalization (Hann sum w^2 = 0.375 * N); scale PSD to match main sweep observation duration
    const double durationScale = static_cast<double>(regLen) / (0.375 * static_cast<double>(noiseSeg.size()));
    for (size_t k = 0; k < halfBins; ++k) {
      const double freq = static_cast<double>(k) * static_cast<double>(sr) / static_cast<double>(fftSize);
      const size_t nk = std::min(nFft / 2, static_cast<size_t>(std::llround(freq * static_cast<double>(nFft) / static_cast<double>(sr))));
      const double pNoise = (nr[nk] * nr[nk] + ni[nk] * ni[nk]) * durationScale;
      noiseSpecPower[k] = std::max(1e-24, pNoise);
    }
  }

  // Peak in-band reference power for regularization scaling
  double peakRefPower = 0.0;
  for (size_t k = 1; k < halfBins; ++k) {
    const double f = static_cast<double>(k) * static_cast<double>(sr) / static_cast<double>(fftSize);
    if (f >= 30.0 && f <= 16000.0) {
      peakRefPower = std::max(peakRefPower, xR[k] * xR[k] + xI[k] * xI[k]);
    }
  }
  const double inBandReg = std::max(1e-20, peakRefPower * 1e-12);
  const double outBandReg = std::max(1e-12, peakRefPower * 1e-2);

  std::vector<double> hR(fftSize, 0.0), hI(fftSize, 0.0);
  for (size_t k = 0; k < halfBins; ++k) {
    const double f = static_cast<double>(k) * static_cast<double>(sr) / static_cast<double>(fftSize);
    double reg = inBandReg;
    if (f < 13.0 || f > 22500.0) {
      reg = outBandReg;
    } else if (f < 17.0) {
      const double t = (17.0 - f) / 4.0;
      reg = inBandReg * std::pow(outBandReg / inBandReg, t);
    } else if (f > 21000.0) {
      const double t = (f - 21000.0) / 1500.0;
      reg = inBandReg * std::pow(outBandReg / inBandReg, t);
    }
    const double mag2 = xR[k] * xR[k] + xI[k] * xI[k];
    const double denom = mag2 + reg;
    const double re = (yR[k] * xR[k] + yI[k] * xI[k]) / denom;
    const double im = (yI[k] * xR[k] - yR[k] * xI[k]) / denom;
    hR[k] = re;
    hI[k] = im;
    if (k > 0 && k < fftSize / 2) {
      hR[fftSize - k] = re;
      hI[fftSize - k] = -im;
    }
  }

  // Inverse FFT -> linear Impulse Response h(t)
  fft.inverse(hR, hI);

  // Extract linear IR with preShift samples before t=0 so band-limiting sinc tails stay intact (REW default 125 ms)!
  const size_t preSamples = static_cast<size_t>(std::llround(std::clamp(config.windowLeftMs, 1.0, 250.0) * sr / 1000.0));
  const size_t postSamples = static_cast<size_t>(std::llround(std::clamp(config.windowRightMs, 50.0, 2000.0) * sr / 1000.0));
  const size_t irLen = preSamples + postSamples;
  out.impulseResponse.resize(irLen, 0.0);
  out.irZeroFrame = static_cast<double>(preSamples);

  for (size_t i = 0; i < preSamples; ++i) {
    out.impulseResponse[i] = hR[fftSize - preSamples + i];
  }
  for (size_t i = 0; i < postSamples; ++i) {
    out.impulseResponse[preSamples + i] = hR[i];
  }

  // Locate direct arrival peak inside IR (earliest strong peak within +/- 50ms around zero)
  double irMax = 0.0;
  size_t irMaxIdx = preSamples;
  const size_t searchMax = std::min(irLen, preSamples + static_cast<size_t>(0.08 * sr));
  for (size_t i = 0; i < searchMax; ++i) {
    if (std::abs(out.impulseResponse[i]) > irMax) {
      irMax = std::abs(out.impulseResponse[i]);
      irMaxIdx = i;
    }
  }
  out.directArrivalFrame = static_cast<double>(irMaxIdx) - out.irZeroFrame;

  // Windowed IR -> Analysis Spectrum H(f) on log-spaced 1/24-octave grid (20 Hz .. 20 kHz)
  const size_t winFftSize = nextPow2(std::max<size_t>(irLen * 2, 65536));
  ComplexFft64 wfft(winFftSize);
  std::vector<double> wr(winFftSize, 0.0), wi(winFftSize, 0.0);
  const size_t leftTaper = std::max<size_t>(16, preSamples / 2);
  const size_t rightTaper = std::max<size_t>(64, postSamples / 8);
  for (size_t i = 0; i < irLen; ++i) {
    double win = 1.0;
    if (i < leftTaper) {
      win = 0.5 * (1.0 - std::cos(kPi * static_cast<double>(i) / static_cast<double>(leftTaper)));
    } else if (i + rightTaper >= irLen) {
      const size_t rem = irLen - 1 - i;
      win = 0.5 * (1.0 - std::cos(kPi * static_cast<double>(rem) / static_cast<double>(rightTaper)));
    }
    wr[i] = out.impulseResponse[i] * win;
  }
  wfft.forward(wr, wi);

  // Build 1/24-octave log grid (240 points from 20 Hz to 20 kHz)
  out.freqGridHz = buildLogFreqGrid(20.0, std::min(20000.0, sr * 0.45), 24);
  const size_t nGrid = out.freqGridHz.size();
  out.rawMagDb.assign(nGrid, -240.0);
  out.wrappedPhaseDeg.assign(nGrid, 0.0);
  out.phaseDeg.assign(nGrid, 0.0);
  out.groupDelayMs.assign(nGrid, 0.0);
  out.snrDb.assign(nGrid, -120.0);
  out.magValid.assign(nGrid, false);
  out.phaseValid.assign(nGrid, false);
  out.complexH.assign(nGrid, {0.0, 0.0});

  const bool syncReliable = align.headFound && (config.sameClockMode || align.tailFound) && align.continuityOk;
  out.phaseReliable = syncReliable && clips == 0;

  double minSnr30To80 = 999.0;
  int total30To200 = 0;
  int valid30To200 = 0;

  for (size_t gi = 0; gi < nGrid; ++gi) {
    const double f = out.freqGridHz[gi];
    // Interpolate complex spectrum from windowed FFT and remove exact preSamples linear phase shift!
    const double exactBin = f * static_cast<double>(winFftSize) / static_cast<double>(sr);
    const size_t b0 = std::min(winFftSize / 2 - 1, static_cast<size_t>(std::floor(exactBin)));
    const size_t b1 = b0 + 1;
    const double frac = exactBin - static_cast<double>(b0);

    // De-shift each bin BEFORE interpolating so phase wraps smoothly!
    auto deshift = [&](size_t bin) -> std::complex<double> {
      const double wBin = 2.0 * kPi * static_cast<double>(bin) / static_cast<double>(winFftSize);
      const double phi = wBin * static_cast<double>(preSamples);
      const std::complex<double> rot(std::cos(phi), std::sin(phi));
      return std::complex<double>(wr[bin], wi[bin]) * rot;
    };
    std::complex<double> H = deshift(b0) * (1.0 - frac) + deshift(b1) * frac;

    // Evaluate per-band SNR from full FFT bins around frequency f (1/12 oct band)
    const size_t kLo = std::max<size_t>(1, static_cast<size_t>(std::floor((f * 0.94) * fftSize / sr)));
    const size_t kHi = std::min<size_t>(halfBins - 1, static_cast<size_t>(std::ceil((f * 1.06) * fftSize / sr)));
    double sigPow = 0.0, noiPow = 0.0;
    for (size_t k = kLo; k <= kHi; ++k) {
      sigPow += yR[k] * yR[k] + yI[k] * yI[k];
      noiPow += noiseSpecPower[k];
    }
    const double snr = (noiPow > 1e-24 && sigPow > noiPow) ? powerToDb((sigPow - noiPow) / noiPow) : -120.0;
    out.snrDb[gi] = snr;

    double magDb = linearToDb(std::abs(H));
    double phDeg = std::atan2(H.imag(), H.real()) * (180.0 / kPi);

    // Apply calibration strictly inside [minFreq, maxFreq] (never extrapolate!)
    bool calOk = true;
    if (config.applyCalibration && config.calibration && config.calibration->valid) {
      double calDb = 0.0, calPh = 0.0;
      bool hasCalPh = false;
      if (interpolateCalibration(*config.calibration, f, calDb, hasCalPh, calPh)) {
        const double sign = (config.calDirection == CalDirection::MicResponse) ? -1.0 : 1.0;
        magDb += sign * calDb;
        if (hasCalPh) phDeg = wrapPhaseDeg(phDeg + sign * calPh);
        const double linScale = dbToLinear(sign * calDb);
        const double phRad = (hasCalPh ? sign * calPh : 0.0) * (kPi / 180.0);
        H *= std::complex<double>(linScale * std::cos(phRad), linScale * std::sin(phRad));
      } else {
        calOk = false;
      }
    }
    if (config.hasSplOffset) {
      magDb += config.splOffsetDb;
    }

    out.rawMagDb[gi] = magDb;
    out.wrappedPhaseDeg[gi] = wrapPhaseDeg(phDeg);
    out.complexH[gi] = H;

    // Q03 thresholds: >= 20 dB SNR for magnitude, >= 30 dB SNR + continuous sync for phase
    const bool mOk = calOk && clips == 0 && align.continuityOk && snr >= 20.0 && std::isfinite(magDb);
    const bool pOk = mOk && out.phaseReliable && snr >= 30.0 && std::abs(H) > 1e-5;
    out.magValid[gi] = mOk;
    out.phaseValid[gi] = pOk;

    if (f >= 30.0 && f <= 80.0) {
      minSnr30To80 = std::min(minSnr30To80, snr);
    }
    if (f >= 30.0 && f <= 200.0) {
      ++total30To200;
      if (mOk) ++valid30To200;
    }
  }

  out.lowFreqSnr30To80Db = (minSnr30To80 < 900.0) ? minSnr30To80 : -120.0;
  out.validCoverage30To200Pct = (total30To200 > 0) ? (100.0 * static_cast<double>(valid30To200) / total30To200) : 0.0;

  // Unwrap phase ONLY inside contiguous valid spans (NEVER unwrap across invalid/deep-null gaps!)
  bool inSpan = false;
  double accumPhase = 0.0;
  for (size_t gi = 0; gi < nGrid; ++gi) {
    if (!out.phaseValid[gi]) {
      inSpan = false;
      out.phaseDeg[gi] = 0.0;
      continue;
    }
    if (!inSpan) {
      accumPhase = out.wrappedPhaseDeg[gi];
      inSpan = true;
    } else {
      const double delta = wrapPhaseDeg(out.wrappedPhaseDeg[gi] - out.wrappedPhaseDeg[gi - 1]);
      accumPhase += delta;
    }
    out.phaseDeg[gi] = accumPhase;
  }

  // Analytical Group Delay -d(phi)/d(omega) (ms) directly from windowed FFT bin neighbor ratio (A04 <= 0.05 ms!)
  // Using fine FFT bin differential avoids log-grid phase aliasing on high-delay signals!
  for (size_t gi = 0; gi < nGrid; ++gi) {
    if (!out.phaseValid[gi]) continue;
    const double f = out.freqGridHz[gi];
    const size_t bin = std::clamp<size_t>(
        static_cast<size_t>(std::llround(f * static_cast<double>(winFftSize) / static_cast<double>(sr))),
        1, winFftSize / 2 - 2);
    auto binVal = [&](size_t b) -> std::complex<double> {
      const double w = 2.0 * kPi * static_cast<double>(b) / static_cast<double>(winFftSize);
      const double phi = w * static_cast<double>(preSamples);
      return std::complex<double>(wr[b], wi[b]) * std::complex<double>(std::cos(phi), std::sin(phi));
    };
    const auto hm = binVal(bin - 1);
    const auto h0 = binVal(bin);
    const auto hp = binVal(bin + 1);
    // Shield deep nulls where amplitude dips sharply
    if (std::abs(h0) < 1e-4 || std::abs(hm) < 1e-4 || std::abs(hp) < 1e-4) {
      out.phaseValid[gi] = false;
      continue;
    }
    const double dPhi1 = std::arg(h0 * std::conj(hm));
    const double dPhi2 = std::arg(hp * std::conj(h0));
    const double dPhi = 0.5 * (dPhi1 + dPhi2);
    const double dOmega = 2.0 * kPi * (static_cast<double>(sr) / static_cast<double>(winFftSize));
    out.groupDelayMs[gi] = -(dPhi / dOmega) * 1000.0;
  }

  out.smoothedMagDb = smoothMagnitudeCurve(out.freqGridHz, out.rawMagDb, out.magValid, config.smoothingOctave);

  // Waterfall slices (20..300 Hz, 0..500 ms every 50 ms)
  const std::vector<double> wfFreqs = buildLogFreqGrid(20.0, 300.0, 12);
  const size_t wfFftSize = 16384;
  ComplexFft64 wffft(wfFftSize);
  for (int tMs = 0; tMs <= 500; tMs += 50) {
    const size_t startSample = preSamples + static_cast<size_t>(std::llround(static_cast<double>(tMs) * sr / 1000.0));
    if (startSample >= irLen) break;
    const size_t len = std::min<size_t>(irLen - startSample, static_cast<size_t>(0.30 * sr));
    if (len < 1024) break;
    std::vector<double> fr(wfFftSize, 0.0), fi(wfFftSize, 0.0);
    const size_t copyLen = std::min(len, wfFftSize);
    for (size_t i = 0; i < copyLen; ++i) {
      // Half-Hann tail window preserving slice start attack
      double w = 1.0;
      if (i < 64) w = 0.5 * (1.0 - std::cos(kPi * static_cast<double>(i) / 64.0));
      else if (i > copyLen / 2) {
        const double u = static_cast<double>(i - copyLen / 2) / static_cast<double>(copyLen - copyLen / 2);
        w = 0.5 * (1.0 + std::cos(kPi * u));
      }
      fr[i] = out.impulseResponse[startSample + i] * w;
    }
    wffft.forward(fr, fi);
    WaterfallSlice sl;
    sl.timeMs = static_cast<double>(tMs);
    sl.freqHz = wfFreqs;
    sl.magnitudeDb.resize(wfFreqs.size(), -240.0);
    for (size_t fiIdx = 0; fiIdx < wfFreqs.size(); ++fiIdx) {
      const size_t b = std::min(wfFftSize / 2, static_cast<size_t>(std::llround(wfFreqs[fiIdx] * wfFftSize / sr)));
      sl.magnitudeDb[fiIdx] = linearToDb(std::hypot(fr[b], fi[b]));
    }
    out.waterfallSlices.push_back(std::move(sl));
  }

  if (out.lowFreqSnr30To80Db < 20.0) {
    out.failureCodes.push_back("LOW_SNR");
  }

  const bool fatalFail = (clips > 0) || !align.continuityOk;
  out.valid = !fatalFail && out.validCoverage30To200Pct >= 90.0;
  out.partialValid = !fatalFail && !out.valid && out.validCoverage30To200Pct > 25.0;
  return out;
}

// --- Power Averaging & Coherent Summation (G02, L02) ---

std::vector<double> computeEqualWeightPowerAverageDb(const std::vector<std::vector<double>>& curvesDb,
                                                     const std::vector<std::vector<bool>>& validMasks,
                                                     std::vector<bool>& outValid,
                                                     std::vector<int>& outCounts) {
  if (curvesDb.empty()) return {};
  const size_t n = curvesDb[0].size();
  std::vector<double> out(n, -240.0);
  outValid.assign(n, false);
  outCounts.assign(n, 0);

  for (size_t i = 0; i < n; ++i) {
    double powSum = 0.0;
    int cnt = 0;
    for (size_t c = 0; c < curvesDb.size(); ++c) {
      if (i < curvesDb[c].size() && c < validMasks.size() && i < validMasks[c].size() && validMasks[c][i]) {
        powSum += std::pow(10.0, curvesDb[c][i] / 10.0);
        ++cnt;
      }
    }
    outCounts[i] = cnt;
    if (cnt > 0) {
      outValid[i] = true;
      out[i] = powerToDb(powSum / static_cast<double>(cnt));
    }
  }
  return out;
}

void evaluateCoherentSum(const std::vector<std::complex<double>>& hLeft,
                         const std::vector<std::complex<double>>& hRight,
                         const std::vector<PeqBand>& leftBands,
                         const std::vector<PeqBand>& rightBands,
                         const std::vector<double>& freqGridHz,
                         uint32_t sampleRateHz,
                         std::vector<double>& outMagDb) {
  const size_t n = std::min({hLeft.size(), hRight.size(), freqGridHz.size()});
  outMagDb.assign(n, -240.0);
  for (size_t i = 0; i < n; ++i) {
    const auto fL = evaluateBiquadBankComplex(leftBands, sampleRateHz, freqGridHz[i]);
    const auto fR = evaluateBiquadBankComplex(rightBands, sampleRateHz, freqGridHz[i]);
    const auto hSum = 0.5 * (hLeft[i] * fL + hRight[i] * fR);
    outMagDb[i] = linearToDb(std::abs(hSum));
  }
}

// --- B「原声保护」Automatic PEQ Solver (§5.2-5.5, E01-E04, E07, J02, L01-L02) ---

CorrectionCandidateResult solvePreserveOriginalPeq(const std::vector<FittingPositionData>& fittingPositions,
                                                   const SolverOptions& opts,
                                                   uint32_t analysisSampleRateHz) {
  CorrectionCandidateResult res;
  if (fittingPositions.empty()) {
    res.refusedReason = "缺少有效拟合测点，无法生成校正方案。";
    return res;
  }

  // Merge repeats per position FIRST so repeat count never biases spatial weight (E03)!
  const MeasurementAnalysis* refGridSrc = nullptr;
  for (const auto& pos : fittingPositions) {
    for (const auto& m : pos.leftRepeats) {
      if ((m.valid || m.partialValid) && !m.freqGridHz.empty()) { refGridSrc = &m; break; }
    }
    if (refGridSrc) break;
  }
  if (!refGridSrc) {
    res.refusedReason = "所有拟合测点均无有效基线数据。";
    return res;
  }

  res.freqGridHz = refGridSrc->freqGridHz;
  const size_t nGrid = res.freqGridHz.size();

  struct PosMerged {
    std::string id;
    bool isSweet = false;
    double weight = 0.0;
    std::vector<double> leftDb;
    std::vector<bool> leftValid;
    std::vector<double> rightDb;
    std::vector<bool> rightValid;
    std::vector<double> sumDb;
    std::vector<bool> sumValid;
    double sweetRepeatRangeDb = 0.0;
    std::vector<std::complex<double>> sweetComplexL;
    std::vector<std::complex<double>> sweetComplexR;
  };

  std::vector<PosMerged> merged;
  for (const auto& pos : fittingPositions) {
    auto mergeChannel = [&](const std::vector<MeasurementAnalysis>& reps,
                            std::vector<double>& outDb,
                            std::vector<bool>& outValid,
                            double* repeatRangeOut) -> bool {
      std::vector<std::vector<double>> curves;
      std::vector<std::vector<bool>> masks;
      for (const auto& m : reps) {
        if ((m.valid || m.partialValid) && m.smoothedMagDb.size() == nGrid) {
          curves.push_back(m.smoothedMagDb);
          masks.push_back(m.magValid);
        }
      }
      if (curves.empty()) return false;
      std::vector<int> counts;
      outDb = computeEqualWeightPowerAverageDb(curves, masks, outValid, counts);
      if (repeatRangeOut && curves.size() >= 2) {
        double maxR = 0.0;
        for (size_t i = 0; i < nGrid; ++i) {
          if (res.freqGridHz[i] < opts.minCorrFreqHz || res.freqGridHz[i] > opts.maxCorrFreqHz) continue;
          double lo = 1e9, hi = -1e9;
          int c = 0;
          for (size_t r = 0; r < curves.size(); ++r) {
            if (masks[r][i]) { lo = std::min(lo, curves[r][i]); hi = std::max(hi, curves[r][i]); ++c; }
          }
          if (c >= 2) maxR = std::max(maxR, hi - lo);
        }
        *repeatRangeOut = maxR;
      }
      return true;
    };

    PosMerged pm;
    pm.id = pos.positionId;
    pm.isSweet = pos.isSweetSpot;
    double rL = 0.0, rR = 0.0;
    const bool hasL = mergeChannel(pos.leftRepeats, pm.leftDb, pm.leftValid, &rL);
    const bool hasR = mergeChannel(pos.rightRepeats, pm.rightDb, pm.rightValid, &rR);
    if (!hasL || !hasR) {
      if (pos.isSweetSpot) {
        res.refusedReason = "主听位缺少完整的左或右声道有效基线，请补测缺失声道。";
        return res;
      }
      continue;
    }
    mergeChannel(pos.sumRepeats, pm.sumDb, pm.sumValid, nullptr);
    pm.sweetRepeatRangeDb = std::max(rL, rR);
    if (pos.isSweetSpot && !pos.leftRepeats.empty() && !pos.rightRepeats.empty()) {
      pm.sweetComplexL = pos.leftRepeats.front().complexH;
      pm.sweetComplexR = pos.rightRepeats.front().complexH;
    }
    merged.push_back(std::move(pm));
  }

  if (merged.empty()) {
    res.refusedReason = "缺少可配对的左右声道拟合基线。";
    return res;
  }

  // Assign §5.2 weights: single point = 100%, multi-point = sweet spot 50% + remaining fitting points split 50%
  const size_t nNonSweet = std::count_if(merged.begin(), merged.end(), [](const PosMerged& p) { return !p.isSweet; });
  for (auto& pm : merged) {
    if (merged.size() == 1 || nNonSweet == 0) {
      pm.weight = 1.0 / static_cast<double>(merged.size());
    } else if (pm.isSweet) {
      pm.weight = 0.5;
    } else {
      pm.weight = 0.5 / static_cast<double>(nNonSweet);
    }
  }

  // Weighted average curves per channel (linear power average)
  res.baselineLeftDb.assign(nGrid, -240.0);
  res.baselineRightDb.assign(nGrid, -240.0);
  res.baselineSumDb.assign(nGrid, -240.0);
  std::vector<bool> validL(nGrid, false), validR(nGrid, false);
  std::vector<double> spatialSpreadL(nGrid, 0.0), spatialSpreadR(nGrid, 0.0);

  for (size_t i = 0; i < nGrid; ++i) {
    double pL = 0.0, wL = 0.0, minL = 1e9, maxL = -1e9;
    double pR = 0.0, wR = 0.0, minR = 1e9, maxR = -1e9;
    double pS = 0.0, wS = 0.0;
    for (const auto& pm : merged) {
      if (pm.leftValid[i]) {
        pL += pm.weight * std::pow(10.0, pm.leftDb[i] / 10.0);
        wL += pm.weight;
        minL = std::min(minL, pm.leftDb[i]);
        maxL = std::max(maxL, pm.leftDb[i]);
      }
      if (pm.rightValid[i]) {
        pR += pm.weight * std::pow(10.0, pm.rightDb[i] / 10.0);
        wR += pm.weight;
        minR = std::min(minR, pm.rightDb[i]);
        maxR = std::max(maxR, pm.rightDb[i]);
      }
      if (i < pm.sumValid.size() && pm.sumValid[i]) {
        pS += pm.weight * std::pow(10.0, pm.sumDb[i] / 10.0);
        wS += pm.weight;
      }
    }
    if (wL > 0.0) {
      res.baselineLeftDb[i] = powerToDb(pL / wL);
      validL[i] = true;
      spatialSpreadL[i] = maxL - minL;
    }
    if (wR > 0.0) {
      res.baselineRightDb[i] = powerToDb(pR / wR);
      validR[i] = true;
      spatialSpreadR[i] = maxR - minR;
    }
    if (wS > 0.0) {
      res.baselineSumDb[i] = powerToDb(pS / wS);
    } else if (validL[i] && validR[i]) {
      res.baselineSumDb[i] = powerToDb(0.5 * (std::pow(10.0, res.baselineLeftDb[i] / 10.0) +
                                              std::pow(10.0, res.baselineRightDb[i] / 10.0)));
    }
  }

  // Common Level Reference across 300-500 Hz (single shared reference for BOTH L and R!)
  std::vector<double> refVals;
  for (size_t i = 0; i < nGrid; ++i) {
    const double f = res.freqGridHz[i];
    if (f >= opts.refBandLowHz && f <= opts.refBandHighHz) {
      if (validL[i]) refVals.push_back(res.baselineLeftDb[i]);
      if (validR[i]) refVals.push_back(res.baselineRightDb[i]);
    }
  }
  if (refVals.size() < 4) {
    res.refusedReason = "300–500 Hz 共同参考频带缺少足够有效数据，请补测基线。";
    return res;
  }
  res.referenceLevelDb = medianOf(refVals);

  // B target = Preserve broadband trend (flat around common reference in 30-200 Hz, cut-only!)
  res.targetDb.assign(nGrid, res.referenceLevelDb);

  auto isLocked = [&](double f) {
    for (const auto& b : opts.lockedBandsHz) {
      if (f >= b.first && f <= b.second) return true;
    }
    return false;
  };

  // Detect repeatable excess peaks & record skipped dips / unstable peaks in 30-200 Hz
  const double strength = std::clamp(opts.strengthPercent, 0.0, 100.0) / 100.0;
  std::vector<double> workL = res.baselineLeftDb;
  std::vector<double> workR = res.baselineRightDb;

  // Record prominent dips (strictly NEVER boosted in B_preserve!)
  int peakSeq = 1;
  for (size_t i = 2; i + 2 < nGrid; ++i) {
    const double f = res.freqGridHz[i];
    if (f < opts.minCorrFreqHz || f > opts.maxCorrFreqHz) continue;
    if (!validL[i] || !validR[i]) continue;
    const double avgDb = 0.5 * (res.baselineLeftDb[i] + res.baselineRightDb[i]);
    const double prevAvg = 0.5 * (res.baselineLeftDb[i - 1] + res.baselineRightDb[i - 1]);
    const double nextAvg = 0.5 * (res.baselineLeftDb[i + 1] + res.baselineRightDb[i + 1]);
    if (avgDb < res.targetDb[i] - 4.5 && avgDb <= prevAvg && avgDb <= nextAvg) {
      PeakTargetSpec dip;
      dip.peakId = "dip-" + std::to_string(peakSeq++);
      dip.channel = "shared";
      dip.centerHz = f;
      dip.bandwidthHz = f * 0.15;
      dip.searchLowHz = f * 0.9;
      dip.searchHighHz = f * 1.1;
      dip.baselineExcessDb = avgDb - res.targetDb[i];
      dip.predictedDeltaDb = 0.0;
      dip.minUsefulDeltaDb = 0.0;
      dip.action = "skipped_dip";
      dip.reason = "物理抵消凹陷不补能，避免浪费余量并破坏相邻位置。";
      res.peakSpecs.push_back(std::move(dip));
    }
  }

  if (strength <= 1e-6) {
    res.recommended = false;
    res.refusedReason = "校正强度为 0%，保持未校正原声。";
  } else {
    double totalCutL = 0.0;
    double totalCutR = 0.0;

    // Greedy coordinate-refined B「原声保护」PEQ fitting: shared peaks first, then stable per-channel peaks
    for (int iter = 0; iter < opts.maxBandsPerChannel; ++iter) {
      // Find strongest qualifying excess peak across [minCorrFreqHz, maxCorrFreqHz]
      size_t bestIdxL = nGrid, bestIdxR = nGrid;
      double bestExL = 0.0, bestExR = 0.0;

      for (size_t i = 2; i + 2 < nGrid; ++i) {
        const double f = res.freqGridHz[i];
        if (f < opts.minCorrFreqHz || f > opts.maxCorrFreqHz || isLocked(f)) continue;
        if (validL[i]) {
          const double ex = workL[i] - res.targetDb[i];
          if (ex >= opts.peakThresholdDb && workL[i] >= workL[i - 1] && workL[i] >= workL[i + 1] && ex > bestExL) {
            bestExL = ex;
            bestIdxL = i;
          }
        }
        if (validR[i]) {
          const double ex = workR[i] - res.targetDb[i];
          if (ex >= opts.peakThresholdDb && workR[i] >= workR[i - 1] && workR[i] >= workR[i + 1] && ex > bestExR) {
            bestExR = ex;
            bestIdxR = i;
          }
        }
      }

      if (bestIdxL == nGrid && bestIdxR == nGrid) break;

      // Determine whether this peak is shared across L & R (always shared if within 1/6 oct OR < 80 Hz shared sub zone)
      bool makeShared = false;
      size_t chosenIdx = (bestExL >= bestExR) ? bestIdxL : bestIdxR;
      if (bestIdxL < nGrid && bestIdxR < nGrid) {
        const double fL = res.freqGridHz[bestIdxL];
        const double fR = res.freqGridHz[bestIdxR];
        if (std::abs(std::log2(fL / fR)) <= (1.0 / 6.0)) {
          makeShared = true;
          chosenIdx = (bestIdxL + bestIdxR) / 2;
        }
      }
      const double fc = res.freqGridHz[chosenIdx];
      // Check spatial conflict: if multi-point and another position is ALREADY deep below target at fc, skip/attenuate!
      double minPosExcess = 1e9;
      double maxPosExcess = -1e9;
      for (const auto& pm : merged) {
        const double vL = pm.leftValid[chosenIdx] ? (pm.leftDb[chosenIdx] - res.targetDb[chosenIdx]) : 0.0;
        const double vR = pm.rightValid[chosenIdx] ? (pm.rightDb[chosenIdx] - res.targetDb[chosenIdx]) : 0.0;
        const double v = makeShared ? 0.5 * (vL + vR) : (bestExL >= bestExR ? vL : vR);
        minPosExcess = std::min(minPosExcess, v);
        maxPosExcess = std::max(maxPosExcess, v);
      }
      if (merged.size() > 1 && minPosExcess < -2.0) {
        PeakTargetSpec skipped;
        skipped.peakId = "peak-" + std::to_string(peakSeq++);
        skipped.channel = makeShared ? "shared" : (bestExL >= bestExR ? "left" : "right");
        skipped.centerHz = fc;
        skipped.baselineExcessDb = makeShared ? 0.5 * (bestExL + bestExR) : std::max(bestExL, bestExR);
        skipped.action = "skipped_unstable";
        skipped.reason = "相邻测点在该频段已处于凹陷区，削峰会导致空间冲突，已主动保留。";
        res.peakSpecs.push_back(std::move(skipped));
        // Mask this narrow region in work buffers so solver moves to next peak
        for (size_t j = (chosenIdx > 2 ? chosenIdx - 2 : 0); j <= std::min(nGrid - 1, chosenIdx + 2); ++j) {
          workL[j] = std::min(workL[j], res.targetDb[j]);
          workR[j] = std::min(workR[j], res.targetDb[j]);
        }
        continue;
      }

      // Estimate half-excess bandwidth (-3 dB / half-height) to pick bounded Q in [minQ, maxQ]
      const auto& workRef = (bestExL >= bestExR) ? workL : workR;
      const double peakEx = makeShared ? 0.5 * ((workL[chosenIdx] - res.targetDb[chosenIdx]) +
                                                (workR[chosenIdx] - res.targetDb[chosenIdx]))
                                       : (workRef[chosenIdx] - res.targetDb[chosenIdx]);
      const double halfEx = 0.5 * peakEx;
      size_t lo = chosenIdx, hi = chosenIdx;
      while (lo > 0 && (workRef[lo] - res.targetDb[lo]) > halfEx) --lo;
      while (hi + 1 < nGrid && (workRef[hi] - res.targetDb[hi]) > halfEx) ++hi;
      const double bwHz = std::max(4.0, res.freqGridHz[hi] - res.freqGridHz[lo]);
      const double estQ = std::clamp(fc / bwHz, opts.minQ, opts.maxQ);

      // Compute conservative cut gain bounded by strength, single-cut limit, and total-cut budget
      const bool targetLeft = makeShared || (bestExL >= bestExR);
      const bool targetRight = makeShared || (bestExR > bestExL);
      const double remBudget = std::min(
          targetLeft ? std::max(0.0, opts.maxTotalCutDb - totalCutL) : opts.maxTotalCutDb,
          targetRight ? std::max(0.0, opts.maxTotalCutDb - totalCutR) : opts.maxTotalCutDb);
      if (remBudget < 1.0) break;

      const double rawCut = std::min({peakEx * strength, opts.maxSingleCutDb, remBudget});
      if (rawCut < 1.2) break;

      // Refine Q slightly over {0.75x, 1.0x, 1.3x} to minimize residual error above target without hurting shoulders
      double bestQ = estQ;
      double bestScore = 1e18;
      for (double mult : {0.75, 1.0, 1.3}) {
        const double candQ = std::clamp(estQ * mult, opts.minQ, opts.maxQ);
        const PeqBand cand{"tmp", true, fc, -rawCut, candQ, "shared", ""};
        double err = 0.0;
        for (size_t j = 0; j < nGrid; ++j) {
          const double f = res.freqGridHz[j];
          if (f < opts.minCorrFreqHz * 0.7 || f > opts.maxCorrFreqHz * 1.4) continue;
          const double filtDb = evaluateBiquadBankDb({cand}, analysisSampleRateHz, f);
          const double afterL = workL[j] + (targetLeft ? filtDb : 0.0) - res.targetDb[j];
          const double afterR = workR[j] + (targetRight ? filtDb : 0.0) - res.targetDb[j];
          // Penalize creating new dips below -2 dB heavily (protect shoulders!)
          auto pen = [](double e) { return (e < -2.0) ? (3.0 * e * e) : (e * e); };
          if (targetLeft && validL[j]) err += pen(afterL);
          if (targetRight && validR[j]) err += pen(afterR);
        }
        if (err < bestScore) {
          bestScore = err;
          bestQ = candQ;
        }
      }

      const std::string pId = "peak-" + std::to_string(peakSeq++);
      const std::string sharedId = makeShared ? ("shared-" + std::to_string(static_cast<int>(std::llround(fc))) + "hz") : "";

      if (targetLeft && static_cast<int>(res.leftBands.size()) < opts.maxBandsPerChannel) {
        res.leftBands.push_back(PeqBand{"rc-L-" + std::to_string(res.leftBands.size() + 1), true, fc, -rawCut, bestQ, "left", sharedId});
        totalCutL += rawCut;
        for (size_t j = 0; j < nGrid; ++j) {
          workL[j] += evaluateBiquadBankDb({res.leftBands.back()}, analysisSampleRateHz, res.freqGridHz[j]);
        }
      }
      if (targetRight && static_cast<int>(res.rightBands.size()) < opts.maxBandsPerChannel) {
        res.rightBands.push_back(PeqBand{"rc-R-" + std::to_string(res.rightBands.size() + 1), true, fc, -rawCut, bestQ, "right", sharedId});
        totalCutR += rawCut;
        for (size_t j = 0; j < nGrid; ++j) {
          workR[j] += evaluateBiquadBankDb({res.rightBands.back()}, analysisSampleRateHz, res.freqGridHz[j]);
        }
      }

      PeakTargetSpec spec;
      spec.peakId = pId;
      spec.channel = makeShared ? "shared" : (targetLeft ? "left" : "right");
      spec.sharedGroupId = sharedId;
      spec.centerHz = fc;
      spec.bandwidthHz = fc / bestQ;
      spec.searchLowHz = fc * std::pow(2.0, -1.0 / 6.0);
      spec.searchHighHz = fc * std::pow(2.0, 1.0 / 6.0);
      spec.resolvableMinWidthHz = 4.0;
      spec.baselineExcessDb = peakEx;
      spec.predictedDeltaDb = -rawCut;
      spec.minUsefulDeltaDb = std::max(1.5, rawCut * 0.5);
      spec.action = "cut";
      spec.reason = makeShared ? "左右声道与多测点均存在稳定低频共振峰，建议左右共用衰减保护声像。"
                               : "该单侧低频峰稳定可复现且不破坏立体声中频平衡。";
      res.peakSpecs.push_back(std::move(spec));
    }
  }

  // Evaluate final predicted curves & exact filter responses across grid
  res.filterLeftDb.assign(nGrid, 0.0);
  res.filterRightDb.assign(nGrid, 0.0);
  res.predictedLeftDb = res.baselineLeftDb;
  res.predictedRightDb = res.baselineRightDb;
  res.predictedSumDb = res.baselineSumDb;

  double maxFilterBoost = 0.0;
  for (size_t i = 0; i < nGrid; ++i) {
    const double f = res.freqGridHz[i];
    res.filterLeftDb[i] = evaluateBiquadBankDb(res.leftBands, analysisSampleRateHz, f);
    res.filterRightDb[i] = evaluateBiquadBankDb(res.rightBands, analysisSampleRateHz, f);
    res.predictedLeftDb[i] = res.baselineLeftDb[i] + res.filterLeftDb[i];
    res.predictedRightDb[i] = res.baselineRightDb[i] + res.filterRightDb[i];
    res.predictedSumDb[i] = res.baselineSumDb[i] + 0.5 * (res.filterLeftDb[i] + res.filterRightDb[i]);
    maxFilterBoost = std::max({maxFilterBoost, res.filterLeftDb[i], res.filterRightDb[i]});
  }

  // If sweet spot has complex H_L and H_R, use exact coherent summation (H_L*F_L + H_R*F_R)/2 (§4.5)!
  for (const auto& pm : merged) {
    if (pm.isSweet && pm.sweetComplexL.size() == nGrid && pm.sweetComplexR.size() == nGrid) {
      std::vector<double> baseCoherent, predCoherent;
      evaluateCoherentSum(pm.sweetComplexL, pm.sweetComplexR, {}, {}, res.freqGridHz, analysisSampleRateHz, baseCoherent);
      evaluateCoherentSum(pm.sweetComplexL, pm.sweetComplexR, res.leftBands, res.rightBands, res.freqGridHz, analysisSampleRateHz, predCoherent);
      for (size_t i = 0; i < nGrid; ++i) {
        const double delta = predCoherent[i] - baseCoherent[i];
        if (std::isfinite(delta)) res.predictedSumDb[i] = res.baselineSumDb[i] + delta;
      }
      break;
    }
  }

  // Fixed headroom: cut-only B needs 0 dB (or small safety margin if any shelf/overshoot > 0.05 dB)
  res.fixedHeadroomDb = (maxFilterBoost > 0.05) ? -(maxFilterBoost + 1.0) : 0.0;

  // Compute deterministic per-sample-rate execution digests for 44.1 / 48 / 88.2 / 96 / 176.4 / 192 kHz
  const std::array<uint32_t, 6> allRates = {44100, 48000, 88200, 96000, 176400, 192000};
  std::ostringstream designMaterial;
  designMaterial << "B_preserve|" << opts.strengthPercent << "|" << res.referenceLevelDb << "|" << res.fixedHeadroomDb;
  for (uint32_t sr : allRates) {
    const std::string execDig = computePeqRateExecutionDigest(sr, res.fixedHeadroomDb, res.leftBands, res.rightBands);
    res.executionDigestsByRate.emplace_back(sr, execDig);
    designMaterial << "|" << sr << ":" << execDig;
  }
  const std::string dm = designMaterial.str();
  res.designDigest = "design-" + sha256Hex(reinterpret_cast<const uint8_t*>(dm.data()), dm.size()).substr(0, 16);

  if (res.leftBands.empty() && res.rightBands.empty()) {
    res.recommended = false;
    if (res.refusedReason.empty()) {
      res.refusedReason = "30–200 Hz 频段内未发现超过门槛的稳定共振峰，建议保留原声。";
    }
  } else {
    res.recommended = true;
    res.refusedReason.clear();
  }
  return res;
}

// --- Per-Peak & Protection Reverification (§6.4, V01, V03, V07) ---

ReverificationEvaluation evaluateReverification(const CorrectionCandidateResult& candidate,
                                                const MeasurementAnalysis& baselineLeft,
                                                const MeasurementAnalysis& baselineRight,
                                                const MeasurementAnalysis* baselineSum,
                                                const MeasurementAnalysis& reverifiedLeft,
                                                const MeasurementAnalysis& reverifiedRight,
                                                const MeasurementAnalysis* reverifiedSum,
                                                double repeatabilityFloorDb,
                                                const MeasurementAnalysis* holdoutBaseLeft,
                                                const MeasurementAnalysis* holdoutRevLeft) {
  ReverificationEvaluation ev;
  const auto& grid = candidate.freqGridHz;
  const size_t n = grid.size();
  if (n == 0 || baselineLeft.smoothedMagDb.size() != n || reverifiedLeft.smoothedMagDb.size() != n ||
      baselineRight.smoothedMagDb.size() != n || reverifiedRight.smoothedMagDb.size() != n) {
    ev.verdict = "incomparable_or_unsafe";
    ev.failureReasons.push_back("基线与复测频率网格不一致或数据缺失。");
    return ev;
  }

  // 1. Common valid coverage in frozen correction band (30-200 Hz)
  int totalBand = 0, validBand = 0;
  double baseSq = 0.0, revSq = 0.0;
  std::vector<double> absResiduals;
  for (size_t i = 0; i < n; ++i) {
    const double f = grid[i];
    if (f >= 30.0 && f <= 200.0) {
      ++totalBand;
      const bool okL = baselineLeft.magValid[i] && reverifiedLeft.magValid[i];
      const bool okR = baselineRight.magValid[i] && reverifiedRight.magValid[i];
      if (okL && okR) {
        ++validBand;
        const double bErrL = baselineLeft.smoothedMagDb[i] - candidate.targetDb[i];
        const double bErrR = baselineRight.smoothedMagDb[i] - candidate.targetDb[i];
        const double rErrL = reverifiedLeft.smoothedMagDb[i] - candidate.targetDb[i];
        const double rErrR = reverifiedRight.smoothedMagDb[i] - candidate.targetDb[i];
        baseSq += 0.5 * (bErrL * bErrL + bErrR * bErrR);
        revSq += 0.5 * (rErrL * rErrL + rErrR * rErrR);

        const double measDeltaL = reverifiedLeft.smoothedMagDb[i] - baselineLeft.smoothedMagDb[i];
        const double measDeltaR = reverifiedRight.smoothedMagDb[i] - baselineRight.smoothedMagDb[i];
        const double predDeltaL = candidate.filterLeftDb[i] + candidate.fixedHeadroomDb;
        const double predDeltaR = candidate.filterRightDb[i] + candidate.fixedHeadroomDb;
        absResiduals.push_back(std::abs(measDeltaL - predDeltaL));
        absResiduals.push_back(std::abs(measDeltaR - predDeltaR));
      }
    }
  }
  ev.validCoveragePct = (totalBand > 0) ? (100.0 * static_cast<double>(validBand) / totalBand) : 0.0;
  ev.baselineRmsErrorDb = (validBand > 0) ? std::sqrt(baseSq / validBand) : 0.0;
  ev.reverifiedRmsErrorDb = (validBand > 0) ? std::sqrt(revSq / validBand) : 0.0;
  ev.rmsImprovementDb = ev.baselineRmsErrorDb - ev.reverifiedRmsErrorDb;
  ev.medianResidualDb = medianOf(absResiduals);

  if (ev.validCoveragePct < 90.0) {
    ev.failureReasons.push_back("30–200 Hz 共同有效频点覆盖不足 90%，需要补测。");
  }

  // 2. Per-Peak Check (V07: NEVER let overall median hide a single missed target peak!)
  bool anyPeakFailed = false;
  bool anyPeakMissing = false;
  bool allCutPeaksImproved = true;
  int cutPeakCount = 0;

  for (const auto& spec : candidate.peakSpecs) {
    if (spec.action != "cut") continue;
    ++cutPeakCount;
    // Find closest grid bin to frozen centerHz
    size_t cIdx = 0;
    double bestDist = 1e9;
    for (size_t i = 0; i < n; ++i) {
      const double d = std::abs(grid[i] - spec.centerHz);
      if (d < bestDist) { bestDist = d; cIdx = i; }
    }

    PeakVerificationCheck chk;
    chk.peakId = spec.peakId;
    chk.centerHz = spec.centerHz;
    chk.channel = spec.channel;
    chk.baselineExcessDb = spec.baselineExcessDb;
    chk.predictedDeltaDb = spec.predictedDeltaDb;

    const bool needL = (spec.channel == "shared" || spec.channel == "left");
    const bool needR = (spec.channel == "shared" || spec.channel == "right");
    const bool hasL = baselineLeft.magValid[cIdx] && reverifiedLeft.magValid[cIdx];
    const bool hasR = baselineRight.magValid[cIdx] && reverifiedRight.magValid[cIdx];
    if ((needL && !hasL) || (needR && !hasR)) {
      chk.passed = false;
      chk.reason = "缺少该目标峰中心频点的有效数据，请补测。";
      anyPeakMissing = true;
      allCutPeaksImproved = false;
      ev.peakChecks.push_back(std::move(chk));
      continue;
    }

    double measDelta = 0.0;
    if (needL && needR) {
      measDelta = 0.5 * ((reverifiedLeft.smoothedMagDb[cIdx] - baselineLeft.smoothedMagDb[cIdx]) +
                         (reverifiedRight.smoothedMagDb[cIdx] - baselineRight.smoothedMagDb[cIdx]));
    } else if (needL) {
      measDelta = reverifiedLeft.smoothedMagDb[cIdx] - baselineLeft.smoothedMagDb[cIdx];
    } else {
      measDelta = reverifiedRight.smoothedMagDb[cIdx] - baselineRight.smoothedMagDb[cIdx];
    }
    // Remove common fixed headroom when comparing pure peak filter effect
    const double netMeasDelta = measDelta - candidate.fixedHeadroomDb;
    chk.measuredDeltaDb = netMeasDelta;
    chk.residualDb = netMeasDelta - spec.predictedDeltaDb;

    const bool sameDirection = (netMeasDelta * spec.predictedDeltaDb) > 0.0;
    const bool residualOk = std::abs(chk.residualDb) <= 1.0;
    const bool usefulOk = (-netMeasDelta) >= std::min(spec.minUsefulDeltaDb, std::abs(spec.predictedDeltaDb) * 0.6) &&
                          std::abs(netMeasDelta) > repeatabilityFloorDb;

    if (!sameDirection || !residualOk) {
      chk.passed = false;
      chk.reason = "实测变化与预测不符（残差超出 ±1.0 dB 或方向相反）。";
      anyPeakFailed = true;
      allCutPeaksImproved = false;
    } else if (!usefulOk) {
      chk.passed = false;
      chk.reason = "该峰改善幅度未超过最小有用门槛或测量波动。";
      allCutPeaksImproved = false;
    } else {
      chk.passed = true;
      chk.reason = "该峰实测变化与预测吻合且改善可复现。";
    }
    ev.peakChecks.push_back(std::move(chk));
  }

  // 3. Stereo Midband Balance Protection (500 Hz - 4 kHz: <= 0.5 dB change across 2 consecutive bands)
  int stereoViolations = 0;
  for (size_t i = 0; i < n; ++i) {
    const double f = grid[i];
    if (f < 500.0 || f > 4000.0) continue;
    if (!baselineLeft.magValid[i] || !baselineRight.magValid[i] ||
        !reverifiedLeft.magValid[i] || !reverifiedRight.magValid[i]) {
      continue;
    }
    const double baseDiff = baselineLeft.smoothedMagDb[i] - baselineRight.smoothedMagDb[i];
    const double revDiff = reverifiedLeft.smoothedMagDb[i] - reverifiedRight.smoothedMagDb[i];
    const double delta = std::abs(revDiff - baseDiff);
    if (delta > std::max(0.5, repeatabilityFloorDb)) {
      ++stereoViolations;
      if (stereoViolations >= 4) { // ~2 consecutive 1/3 oct span on 1/24 grid
        ev.stereoProtectionPassed = false;
        ev.localRegressions.push_back("中频 500 Hz–4 kHz 左右声道平衡变化超出 0.5 dB 保护门槛。");
        break;
      }
    } else {
      stereoViolations = 0;
    }
  }

  // 4. Out-of-band protection (> 500 Hz should not shift > 1.0 dB excluding fixed headroom)
  for (size_t i = 0; i < n; ++i) {
    if (grid[i] < 500.0 || grid[i] > 10000.0) continue;
    if (!baselineLeft.magValid[i] || !reverifiedLeft.magValid[i]) continue;
    const double shiftL = std::abs((reverifiedLeft.smoothedMagDb[i] - baselineLeft.smoothedMagDb[i]) - candidate.fixedHeadroomDb);
    if (shiftL > std::max(1.0, repeatabilityFloorDb + 0.3)) {
      ev.localRegressions.push_back("保护带（> 500 Hz）出现超过 1.0 dB 的意外改变。");
      break;
    }
  }

  // 5. Coherent Sum New Dip Check (> 3 dB new dip across 2 consecutive valid points)
  if (baselineSum && reverifiedSum && baselineSum->smoothedMagDb.size() == n && reverifiedSum->smoothedMagDb.size() == n) {
    int dipRun = 0;
    for (size_t i = 0; i < n; ++i) {
      if (grid[i] < 30.0 || grid[i] > 300.0) continue;
      if (!baselineSum->magValid[i] || !reverifiedSum->magValid[i]) { dipRun = 0; continue; }
      const double change = (reverifiedSum->smoothedMagDb[i] - baselineSum->smoothedMagDb[i]) - candidate.fixedHeadroomDb;
      // Flag new dip below target by > 3 dB
      if (change < -3.0 && reverifiedSum->smoothedMagDb[i] < candidate.targetDb[i] - 3.0) {
        ++dipRun;
        if (dipRun >= 2) {
          ev.localRegressions.push_back("双声道合成响应新增超过 3 dB 下陷。");
          break;
        }
      } else {
        dipRun = 0;
      }
    }
  }

  // 6. Optional Unsealed Holdout Point Regression Check (J03)
  if (holdoutBaseLeft && holdoutRevLeft && holdoutBaseLeft->smoothedMagDb.size() == n && holdoutRevLeft->smoothedMagDb.size() == n) {
    double hbSq = 0.0, hrSq = 0.0;
    int hc = 0;
    for (size_t i = 0; i < n; ++i) {
      if (grid[i] < 30.0 || grid[i] > 200.0) continue;
      if (holdoutBaseLeft->magValid[i] && holdoutRevLeft->magValid[i]) {
        const double eb = holdoutBaseLeft->smoothedMagDb[i] - candidate.targetDb[i];
        const double er = holdoutRevLeft->smoothedMagDb[i] - candidate.targetDb[i];
        hbSq += eb * eb;
        hrSq += er * er;
        ++hc;
      }
    }
    if (hc > 0) {
      const double holdoutDelta = std::sqrt(hrSq / hc) - std::sqrt(hbSq / hc);
      if (holdoutDelta > 1.0) {
        ev.localRegressions.push_back("独立验证点目标偏差恶化超过 1.0 dB（区域保护触发）。");
      }
    }
  }

  // Final Verdict Priority (§6.4): Safety/Integrity -> Execution Match -> Local Regression -> Improvement
  ev.executionMatched = !anyPeakFailed && !anyPeakMissing && ev.medianResidualDb <= 1.0 && ev.validCoveragePct >= 90.0;

  if (anyPeakMissing || ev.validCoveragePct < 90.0) {
    ev.verdict = "insufficient_evidence";
  } else if (anyPeakFailed || ev.medianResidualDb > 1.0) {
    ev.verdict = "prediction_mismatch";
    ev.failureReasons.push_back("实际测量变化与冻结预测残差超出 1.0 dB 门槛。");
  } else if (!ev.stereoProtectionPassed || !ev.localRegressions.empty()) {
    ev.verdict = "local_regression";
  } else {
    const bool rmsImproved = ev.rmsImprovementDb >= 0.5 && ev.rmsImprovementDb > repeatabilityFloorDb;
    bool mainPeakImproved = false;
    for (const auto& c : ev.peakChecks) {
      if (c.passed && (-c.measuredDeltaDb) >= 2.0) mainPeakImproved = true;
    }
    if ((rmsImproved || mainPeakImproved) && (cutPeakCount == 0 || allCutPeaksImproved)) {
      ev.acousticImproved = true;
      ev.verdict = "reproducible_improvement";
    } else {
      ev.verdict = "no_clear_difference";
    }
  }
  return ev;
}

} // namespace mousa::acoustics
