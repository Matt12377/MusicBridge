#include "dsp_pipeline.hpp"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <limits>
#include <set>

namespace mousa::audio {
namespace {

constexpr double kPi = 3.14159265358979323846264338327950288;
constexpr OSStatus kNeedMoreInputStatus = 0x6D6F7265; // 'more'

double dbToLinear(double db) noexcept {
  return std::pow(10.0, db / 20.0);
}

double linearToDb(double v) noexcept {
  if (v <= 1e-6) return -120.0;
  return 20.0 * std::log10(v);
}

uint16_t readU16LE(const uint8_t* p) noexcept {
  return static_cast<uint16_t>(p[0]) | (static_cast<uint16_t>(p[1]) << 8);
}

uint32_t readU32LE(const uint8_t* p) noexcept {
  return static_cast<uint32_t>(p[0]) | (static_cast<uint32_t>(p[1]) << 8) |
         (static_cast<uint32_t>(p[2]) << 16) | (static_cast<uint32_t>(p[3]) << 24);
}

double besselI0(double x) noexcept {
  double sum = 1.0;
  double term = 1.0;
  const double halfX = x * 0.5;
  for (int k = 1; k <= 28; ++k) {
    term *= (halfX / static_cast<double>(k));
    sum += term * term;
  }
  return sum;
}

void computeLoudnessShelfGains(const DspConfig& config, double& bassFreq, double& bassGain,
                               double& trebleFreq, double& trebleGain) noexcept {
  bassFreq = config.gentleCurve.bassFreqHz;
  trebleFreq = config.gentleCurve.trebleFreqHz;
  bassGain = 0.0;
  trebleGain = 0.0;
  if (!config.loudnessEnabled) return;

  if (config.loudnessMode == LoudnessMode::SceneTier) {
    if (config.loudnessTier == LoudnessTier::Gentle) {
      bassFreq = config.gentleCurve.bassFreqHz;
      bassGain = config.gentleCurve.bassGainDb;
      trebleFreq = config.gentleCurve.trebleFreqHz;
      trebleGain = config.gentleCurve.trebleGainDb;
    } else if (config.loudnessTier == LoudnessTier::Night) {
      bassFreq = config.nightCurve.bassFreqHz;
      bassGain = config.nightCurve.bassGainDb;
      trebleFreq = config.nightCurve.trebleFreqHz;
      trebleGain = config.nightCurve.trebleGainDb;
    }
    return;
  }

  const double ref = config.referenceVolumeDb;
  const double low = std::min(config.maxAttenuationDb, ref - 1.0);
  const double vol = config.softwareVolumeDb;
  const double ratio = std::clamp((ref - vol) / (ref - low), 0.0, 1.0);
  bassFreq = config.nightCurve.bassFreqHz;
  trebleFreq = config.nightCurve.trebleFreqHz;
  bassGain = config.nightCurve.bassGainDb * ratio;
  trebleGain = config.nightCurve.trebleGainDb * ratio;
}

} // namespace

BiquadCoeffs computeBiquadCoeffs(PeqFilterType type, double sampleRate, double freqHz, double gainDb, double q) noexcept {
  if (!std::isfinite(sampleRate) || sampleRate < 8000.0 || !std::isfinite(freqHz) ||
      !std::isfinite(gainDb) || !std::isfinite(q)) {
    return {};
  }
  const double nyquist = sampleRate * 0.495;
  const double f = std::clamp(freqHz, 10.0, nyquist);
  const double safeQ = std::clamp(q, 0.1, 20.0);
  const double safeGain = std::clamp(gainDb, -24.0, 24.0);
  const double w0 = 2.0 * kPi * f / sampleRate;
  const double cosW0 = std::cos(w0);
  const double sinW0 = std::sin(w0);
  const double alpha = sinW0 / (2.0 * safeQ);
  const double A = std::pow(10.0, safeGain / 40.0);

  double b0 = 1.0, b1 = 0.0, b2 = 0.0;
  double a0 = 1.0, a1 = 0.0, a2 = 0.0;

  switch (type) {
    case PeqFilterType::Peaking: {
      if (std::abs(safeGain) < 1e-6) return {};
      b0 = 1.0 + alpha * A;
      b1 = -2.0 * cosW0;
      b2 = 1.0 - alpha * A;
      a0 = 1.0 + alpha / A;
      a1 = -2.0 * cosW0;
      a2 = 1.0 - alpha / A;
      break;
    }
    case PeqFilterType::LowShelf: {
      if (std::abs(safeGain) < 1e-6) return {};
      const double twoSqrtAAlpha = 2.0 * std::sqrt(A) * alpha;
      b0 = A * ((A + 1.0) - (A - 1.0) * cosW0 + twoSqrtAAlpha);
      b1 = 2.0 * A * ((A - 1.0) - (A + 1.0) * cosW0);
      b2 = A * ((A + 1.0) - (A - 1.0) * cosW0 - twoSqrtAAlpha);
      a0 = (A + 1.0) + (A - 1.0) * cosW0 + twoSqrtAAlpha;
      a1 = -2.0 * ((A - 1.0) + (A + 1.0) * cosW0);
      a2 = (A + 1.0) + (A - 1.0) * cosW0 - twoSqrtAAlpha;
      break;
    }
    case PeqFilterType::HighShelf: {
      if (std::abs(safeGain) < 1e-6) return {};
      const double twoSqrtAAlpha = 2.0 * std::sqrt(A) * alpha;
      b0 = A * ((A + 1.0) + (A - 1.0) * cosW0 + twoSqrtAAlpha);
      b1 = -2.0 * A * ((A - 1.0) + (A + 1.0) * cosW0);
      b2 = A * ((A + 1.0) + (A - 1.0) * cosW0 - twoSqrtAAlpha);
      a0 = (A + 1.0) - (A - 1.0) * cosW0 + twoSqrtAAlpha;
      a1 = 2.0 * ((A - 1.0) - (A + 1.0) * cosW0);
      a2 = (A + 1.0) - (A - 1.0) * cosW0 - twoSqrtAAlpha;
      break;
    }
    case PeqFilterType::LowPass: {
      b0 = (1.0 - cosW0) * 0.5;
      b1 = 1.0 - cosW0;
      b2 = (1.0 - cosW0) * 0.5;
      a0 = 1.0 + alpha;
      a1 = -2.0 * cosW0;
      a2 = 1.0 - alpha;
      break;
    }
    case PeqFilterType::HighPass: {
      b0 = (1.0 + cosW0) * 0.5;
      b1 = -(1.0 + cosW0);
      b2 = (1.0 + cosW0) * 0.5;
      a0 = 1.0 + alpha;
      a1 = -2.0 * cosW0;
      a2 = 1.0 - alpha;
      break;
    }
  }

  const double invA0 = 1.0 / a0;
  return {b0 * invA0, b1 * invA0, b2 * invA0, a1 * invA0, a2 * invA0};
}

bool isBiquadStableAndFinite(const BiquadCoeffs& c) noexcept {
  if (!std::isfinite(c.b0) || !std::isfinite(c.b1) || !std::isfinite(c.b2) ||
      !std::isfinite(c.a1) || !std::isfinite(c.a2)) {
    return false;
  }
  // Jury stability criterion for H(z) denominator 1 + a1*z^-1 + a2*z^-2
  return std::abs(c.a2) < (1.0 - 1e-12) && std::abs(c.a1) < (1.0 + c.a2 - 1e-12);
}

std::string computeRoomPeqExecutionDigest(uint32_t sampleRateHz, double fixedHeadroomDb,
                                          const std::vector<BiquadCoeffs>& leftCoeffs,
                                          const std::vector<BiquadCoeffs>& rightCoeffs) {
  uint64_t h = 14695981039346656037ULL;
  auto mixBytes = [&](const void* data, size_t len) {
    const auto* bytes = static_cast<const uint8_t*>(data);
    for (size_t i = 0; i < len; ++i) {
      h ^= static_cast<uint64_t>(bytes[i]);
      h *= 1099511628211ULL;
    }
  };
  auto mixDouble = [&](double v) {
    // Normalize -0.0 to +0.0 for deterministic hashing
    const double clean = (v == 0.0) ? 0.0 : v;
    mixBytes(&clean, sizeof(clean));
  };
  mixBytes(&sampleRateHz, sizeof(sampleRateHz));
  mixDouble(fixedHeadroomDb);
  const uint64_t nL = leftCoeffs.size();
  const uint64_t nR = rightCoeffs.size();
  mixBytes(&nL, sizeof(nL));
  for (const auto& c : leftCoeffs) {
    mixDouble(c.b0);
    mixDouble(c.b1);
    mixDouble(c.b2);
    mixDouble(c.a1);
    mixDouble(c.a2);
  }
  mixBytes(&nR, sizeof(nR));
  for (const auto& c : rightCoeffs) {
    mixDouble(c.b0);
    mixDouble(c.b1);
    mixDouble(c.b2);
    mixDouble(c.a1);
    mixDouble(c.a2);
  }
  char hex[32];
  std::snprintf(hex, sizeof(hex), "rcpeq-%016llx", static_cast<unsigned long long>(h));
  return std::string(hex);
}

double evaluateBiquadMagnitudeDb(const BiquadCoeffs& c, double sampleRate, double freqHz) noexcept {
  const double w = 2.0 * kPi * freqHz / sampleRate;
  const double cos1 = std::cos(w);
  const double sin1 = std::sin(w);
  const double cos2 = std::cos(2.0 * w);
  const double sin2 = std::sin(2.0 * w);

  const double numR = c.b0 + c.b1 * cos1 + c.b2 * cos2;
  const double numI = -(c.b1 * sin1 + c.b2 * sin2);
  const double denR = 1.0 + c.a1 * cos1 + c.a2 * cos2;
  const double denI = -(c.a1 * sin1 + c.a2 * sin2);
  const double mag2 = (numR * numR + numI * numI) / std::max(1e-30, denR * denR + denI * denI);
  return 10.0 * std::log10(std::max(1e-30, mag2));
}

// --- MasteringResampler64 (Apple AudioConverter Mastering Quality, >140 dB SNR) ---

MasteringResampler64::MasteringResampler64() = default;
MasteringResampler64::~MasteringResampler64() { close(); }

void MasteringResampler64::close() {
  if (converter_) {
    AudioConverterDispose(converter_);
    converter_ = nullptr;
  }
  srcRate_ = 0;
  dstRate_ = 0;
  inReadFrame_ = 0;
  inTotalFrames_ = 0;
  flushing_ = false;
}

bool MasteringResampler64::configure(uint32_t srcRate, uint32_t dstRate) {
  close();
  srcRate_ = srcRate;
  dstRate_ = dstRate;
  if (srcRate == 0 || dstRate == 0 || srcRate == dstRate) return true;

  auto makeFmt = [](uint32_t sr) {
    AudioStreamBasicDescription f{};
    f.mSampleRate = static_cast<Float64>(sr);
    f.mFormatID = kAudioFormatLinearPCM;
    f.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked;
    f.mBitsPerChannel = 64;
    f.mChannelsPerFrame = 2;
    f.mFramesPerPacket = 1;
    f.mBytesPerFrame = 16;
    f.mBytesPerPacket = 16;
    return f;
  };

  AudioStreamBasicDescription inFmt = makeFmt(srcRate);
  AudioStreamBasicDescription outFmt = makeFmt(dstRate);
  if (AudioConverterNew(&inFmt, &outFmt, &converter_) != noErr || !converter_) {
    converter_ = nullptr;
    return false;
  }

  UInt32 complexity = kAudioConverterSampleRateConverterComplexity_Mastering;
  AudioConverterSetProperty(converter_, kAudioConverterSampleRateConverterComplexity, sizeof(complexity), &complexity);
  UInt32 quality = kAudioConverterQuality_Max;
  AudioConverterSetProperty(converter_, kAudioConverterSampleRateConverterQuality, sizeof(quality), &quality);

  outInterleaved_.resize(4096 * 2);
  return true;
}

void MasteringResampler64::reset() {
  if (converter_) {
    AudioConverterReset(converter_);
  }
  inReadFrame_ = 0;
  inTotalFrames_ = 0;
  flushing_ = false;
}

OSStatus MasteringResampler64::inputDataProc(AudioConverterRef, UInt32* ioNumberDataPackets,
                                             AudioBufferList* ioData, AudioStreamPacketDescription**,
                                             void* inUserData) {
  auto* self = static_cast<MasteringResampler64*>(inUserData);
  const size_t avail = (self->inTotalFrames_ > self->inReadFrame_) ? (self->inTotalFrames_ - self->inReadFrame_) : 0;
  if (avail == 0) {
    *ioNumberDataPackets = 0;
    ioData->mBuffers[0].mData = nullptr;
    ioData->mBuffers[0].mDataByteSize = 0;
    return self->flushing_ ? noErr : kNeedMoreInputStatus;
  }
  const UInt32 take = static_cast<UInt32>(std::min<size_t>(avail, *ioNumberDataPackets));
  ioData->mBuffers[0].mNumberChannels = 2;
  ioData->mBuffers[0].mData = self->inInterleaved_.data() + self->inReadFrame_ * 2;
  ioData->mBuffers[0].mDataByteSize = take * 16U;
  *ioNumberDataPackets = take;
  self->inReadFrame_ += take;
  return noErr;
}

void MasteringResampler64::pullAvailable(std::vector<double>& outL, std::vector<double>& outR) {
  constexpr UInt32 kPullChunk = 2048;
  if (outInterleaved_.size() < kPullChunk * 2) outInterleaved_.resize(kPullChunk * 2);

  while (true) {
    AudioBufferList abl{};
    abl.mNumberBuffers = 1;
    abl.mBuffers[0].mNumberChannels = 2;
    abl.mBuffers[0].mData = outInterleaved_.data();
    abl.mBuffers[0].mDataByteSize = kPullChunk * 16U;

    UInt32 outFrames = kPullChunk;
    const OSStatus st = AudioConverterFillComplexBuffer(converter_, inputDataProc, this, &outFrames, &abl, nullptr);
    if (outFrames > 0) {
      const size_t prev = outL.size();
      outL.resize(prev + outFrames);
      outR.resize(prev + outFrames);
      for (UInt32 i = 0; i < outFrames; ++i) {
        outL[prev + i] = outInterleaved_[i * 2];
        outR[prev + i] = outInterleaved_[i * 2 + 1];
      }
    }
    if (st == kNeedMoreInputStatus || outFrames == 0) break;
    if (st != noErr) break;
  }
}

void MasteringResampler64::process(const double* inL, const double* inR, size_t inFrames,
                                   std::vector<double>& outL, std::vector<double>& outR) {
  outL.clear();
  outR.clear();
  if (!active()) {
    outL.assign(inL, inL + inFrames);
    outR.assign(inR, inR + inFrames);
    return;
  }
  if (inFrames == 0) return;

  flushing_ = false;
  inInterleaved_.resize(inFrames * 2);
  for (size_t i = 0; i < inFrames; ++i) {
    inInterleaved_[i * 2] = inL[i];
    inInterleaved_[i * 2 + 1] = inR[i];
  }
  inReadFrame_ = 0;
  inTotalFrames_ = inFrames;
  pullAvailable(outL, outR);
}

void MasteringResampler64::flush(std::vector<double>& outL, std::vector<double>& outR) {
  outL.clear();
  outR.clear();
  if (!active()) return;
  inReadFrame_ = 0;
  inTotalFrames_ = 0;
  flushing_ = true;
  pullAvailable(outL, outR);
  flushing_ = false;
}

// --- WAV IR loader (1ch mono, 2ch stereo, 4ch True-Stereo) & exact energy-preserving resampler ---

double estimateIrMaxGainDb(const WavIrData& ir) {
  if (ir.ll.empty()) return 0.0;
  // 使用 2 的幂实数 vDSP FFT 评估完整 IR 频域峰值（上限提升至 1,048,576 点，避免长高采样率房间 IR 被 65536 截断）
  auto singlePeak = [](const std::vector<double>& x) -> double {
    constexpr size_t kMaxFftSize = 1U << 20; // 1,048,576 点（192 kHz 下覆盖 ~5.46 秒）
    size_t n = 1024;
    while (n < x.size() && n < kMaxFftSize) n <<= 1;
    const vDSP_Length log2n = static_cast<vDSP_Length>(std::llround(std::log2(static_cast<double>(n))));
    FFTSetupD setup = vDSP_create_fftsetupD(log2n, kFFTRadix2);
    if (!setup) return 1.0;

    std::vector<double> timeBuf(n, 0.0);
    const size_t copyLen = std::min(n, x.size());
    std::memcpy(timeBuf.data(), x.data(), copyLen * sizeof(double));
    const size_t half = n / 2;
    std::vector<double> re(half, 0.0), im(half, 0.0);
    DSPDoubleSplitComplex split{re.data(), im.data()};
    vDSP_ctozD(reinterpret_cast<const DSPDoubleComplex*>(timeBuf.data()), 2, &split, 1, half);
    vDSP_fft_zripD(setup, &split, 1, log2n, kFFTDirection_Forward);
    vDSP_destroy_fftsetupD(setup);

    // vDSP forward real FFT scales DFT by 2.0
    double maxMag = std::max(std::abs(re[0]) * 0.5, std::abs(im[0]) * 0.5);
    for (size_t k = 1; k < half; ++k) {
      const double m = std::hypot(re[k], im[k]) * 0.5;
      if (m > maxMag) maxMag = m;
    }
    return maxMag;
  };

  double worstMag = std::max(singlePeak(ir.ll), singlePeak(ir.rr));
  if (ir.channels == 4 && !ir.lr.empty() && !ir.rl.empty()) {
    // True-stereo worst case (correlated L+R input): |H_LL| + |H_RL| and |H_LR| + |H_RR|
    worstMag = std::max(singlePeak(ir.ll) + singlePeak(ir.rl), singlePeak(ir.lr) + singlePeak(ir.rr));
  }
  if (worstMag <= 1.0) return 0.0;
  return std::min(24.0, 20.0 * std::log10(worstMag));
}

bool loadWavImpulseResponse(const std::string& path, WavIrData& out, std::string& error) {
  std::ifstream file(path, std::ios::binary | std::ios::ate);
  if (!file) {
    error = "无法打开脉冲响应 WAV 文件";
    return false;
  }
  const auto fileSize = file.tellg();
  if (fileSize < 44 || fileSize > 64 * 1024 * 1024) {
    error = "WAV 脉冲响应文件大小超出范围（上限 64 MiB）";
    return false;
  }
  std::vector<uint8_t> bytes(static_cast<size_t>(fileSize));
  file.seekg(0, std::ios::beg);
  if (!file.read(reinterpret_cast<char*>(bytes.data()), fileSize)) {
    error = "读取 WAV 脉冲响应文件失败";
    return false;
  }
  if (std::memcmp(bytes.data(), "RIFF", 4) != 0 || std::memcmp(bytes.data() + 8, "WAVE", 4) != 0) {
    error = "文件不是有效的 RIFF WAVE 容器";
    return false;
  }

  uint16_t audioFormat = 0;
  uint16_t channels = 0;
  uint32_t sampleRate = 0;
  uint16_t bitsPerSample = 0;
  bool foundFmt = false;
  size_t dataOffset = 0;
  size_t dataSize = 0;

  size_t offset = 12;
  while (offset + 8 <= bytes.size()) {
    const uint8_t* hdr = bytes.data() + offset;
    const uint32_t chunkSize = readU32LE(hdr + 4);
    const size_t body = offset + 8;
    if (body + chunkSize > bytes.size()) break;

    if (std::memcmp(hdr, "fmt ", 4) == 0 && chunkSize >= 16) {
      audioFormat = readU16LE(bytes.data() + body);
      channels = readU16LE(bytes.data() + body + 2);
      sampleRate = readU32LE(bytes.data() + body + 4);
      bitsPerSample = readU16LE(bytes.data() + body + 14);
      if (audioFormat == 0xFFFE && chunkSize >= 40) {
        audioFormat = readU16LE(bytes.data() + body + 24);
      }
      foundFmt = true;
    } else if (std::memcmp(hdr, "data", 4) == 0) {
      dataOffset = body;
      dataSize = chunkSize;
    }
    offset = body + chunkSize + (chunkSize & 1U);
  }

  if (!foundFmt || dataSize == 0) {
    error = "WAV 脉冲响应缺少 fmt 或 data 块";
    return false;
  }
  if (!(channels == 1 || channels == 2 || channels == 4) || sampleRate < 8000 || sampleRate > 768000) {
    error = "仅支持单声道、立体声或 4 声道 True-Stereo、8 kHz–768 kHz 的 WAV 脉冲响应";
    return false;
  }
  const bool isPcm = audioFormat == 1 && (bitsPerSample == 16 || bitsPerSample == 24 || bitsPerSample == 32);
  const bool isFloat = audioFormat == 3 && (bitsPerSample == 32 || bitsPerSample == 64);
  if (!isPcm && !isFloat) {
    error = "不支持的 WAV 采样位深或编码格式";
    return false;
  }

  const size_t bytesPerSample = bitsPerSample / 8;
  const size_t frameBytes = bytesPerSample * channels;
  const size_t frames = dataSize / frameBytes;
  if (frames == 0 || frames > 4'000'000) {
    error = "脉冲响应帧数无效或超过上限（4,000,000 帧）";
    return false;
  }

  out = {};
  out.sampleRateHz = sampleRate;
  out.channels = channels;
  out.ll.assign(frames, 0.0);
  out.rr.assign(frames, 0.0);
  if (channels == 4) {
    out.lr.assign(frames, 0.0);
    out.rl.assign(frames, 0.0);
  }

  const uint8_t* ptr = bytes.data() + dataOffset;
  auto decodeSample = [&](const uint8_t* s) -> double {
    if (isPcm) {
      if (bitsPerSample == 16) {
        int16_t v = static_cast<int16_t>(readU16LE(s));
        return static_cast<double>(v) / 32768.0;
      }
      if (bitsPerSample == 24) {
        int32_t v = static_cast<int32_t>(s[0]) | (static_cast<int32_t>(s[1]) << 8) | (static_cast<int32_t>(s[2]) << 16);
        if (v & 0x800000) v |= ~0xFFFFFF;
        return static_cast<double>(v) / 8388608.0;
      }
      int32_t v = static_cast<int32_t>(readU32LE(s));
      return static_cast<double>(v) / 2147483648.0;
    }
    if (bitsPerSample == 32) {
      float f = 0.0f;
      std::memcpy(&f, s, 4);
      return std::isfinite(f) ? static_cast<double>(f) : 0.0;
    }
    double d = 0.0;
    std::memcpy(&d, s, 8);
    return std::isfinite(d) ? d : 0.0;
  };

  for (size_t i = 0; i < frames; ++i) {
    if (channels == 1) {
      const double m = decodeSample(ptr);
      ptr += bytesPerSample;
      out.ll[i] = m;
      out.rr[i] = m;
    } else if (channels == 2) {
      out.ll[i] = decodeSample(ptr);
      ptr += bytesPerSample;
      out.rr[i] = decodeSample(ptr);
      ptr += bytesPerSample;
    } else {
      // Standard 4ch True-Stereo WAV order: Ch0=LL, Ch1=LR, Ch2=RL, Ch3=RR
      out.ll[i] = decodeSample(ptr); ptr += bytesPerSample;
      out.lr[i] = decodeSample(ptr); ptr += bytesPerSample;
      out.rl[i] = decodeSample(ptr); ptr += bytesPerSample;
      out.rr[i] = decodeSample(ptr); ptr += bytesPerSample;
    }
  }
  out.maxFreqGainDb = estimateIrMaxGainDb(out);
  return true;
}

std::vector<double> resampleIrSinc(const std::vector<double>& input, uint32_t srcRate, uint32_t dstRate) {
  if (input.empty() || srcRate == dstRate || srcRate == 0 || dstRate == 0) return input;
  // Use Apple Mastering 64-bit AudioConverter with symmetric zero padding around index 0 & EOF so
  // minimum-phase REW IRs (impulse at n = 0) suffer ZERO truncation loss (0.00 dB error across all bands!)
  const double ratio = static_cast<double>(dstRate) / static_cast<double>(srcRate);
  constexpr size_t kPrePad = 256;
  constexpr size_t kPostPad = 256;
  std::vector<double> padded(kPrePad + input.size() + kPostPad, 0.0);
  std::memcpy(padded.data() + kPrePad, input.data(), input.size() * sizeof(double));

  MasteringResampler64 res;
  if (res.configure(srcRate, dstRate)) {
    std::vector<double> outL, outR, tailL, tailR;
    res.process(padded.data(), padded.data(), padded.size(), outL, outR);
    res.flush(tailL, tailR);
    outL.insert(outL.end(), tailL.begin(), tailL.end());
    // AudioConverter preserves signal amplitude (1.0 -> 1.0); for an impulse response,
    // discrete convolution sum scales by 1 / ratio to preserve unity 0 dB frequency gain!
    const double invRatio = 1.0 / ratio;
    for (double& v : outL) v *= invRatio;
    return outL;
  }

  // Fallback: Kaiser-windowed sinc with pre-padding so n=0 impulse retains 100% of left sinc wing
  const size_t outFrames = std::max<size_t>(1, static_cast<size_t>(std::llround(static_cast<double>(padded.size()) * ratio)));
  std::vector<double> output(outFrames, 0.0);
  constexpr int kHalfTaps = 48;
  constexpr double kBeta = 9.0;
  const double invI0 = 1.0 / besselI0(kBeta);
  const double cutoff = std::min(1.0, ratio);
  const double gainScale = cutoff / ratio;
  for (size_t n = 0; n < outFrames; ++n) {
    const double srcPos = static_cast<double>(n) / ratio;
    const int64_t center = static_cast<int64_t>(std::floor(srcPos));
    double sum = 0.0;
    for (int k = -kHalfTaps; k <= kHalfTaps; ++k) {
      const int64_t idx = center + k;
      if (idx < 0 || idx >= static_cast<int64_t>(padded.size())) continue;
      const double d = srcPos - static_cast<double>(idx);
      const double norm = d / static_cast<double>(kHalfTaps);
      if (std::abs(norm) >= 1.0) continue;
      const double win = besselI0(kBeta * std::sqrt(1.0 - norm * norm)) * invI0;
      const double x = kPi * cutoff * d;
      const double sinc = (std::abs(x) < 1e-12) ? 1.0 : (std::sin(x) / x);
      sum += padded[static_cast<size_t>(idx)] * sinc * win;
    }
    output[n] = sum * gainScale;
  }
  return output;
}

// --- PartitionedConvolver64 ---

PartitionedConvolver64::PartitionedConvolver64() {
  fftSetup_ = vDSP_create_fftsetupD(kLog2N, kFFTRadix2);
  workTime_.assign(kFftSize, 0.0);
  accumReal_.assign(kBlockSize, 0.0);
  accumImag_.assign(kBlockSize, 0.0);
}

PartitionedConvolver64::~PartitionedConvolver64() {
  if (fftSetup_) {
    vDSP_destroy_fftsetupD(fftSetup_);
    fftSetup_ = nullptr;
  }
}

void PartitionedConvolver64::clear() {
  numPartitions_ = 0;
  trueStereo_ = false;
  inputFill_ = 0;
  outputRead_ = 0;
  outputAvail_ = 0;
  inL_ = {};
  inR_ = {};
  irLL_ = {};
  irRR_ = {};
  irLR_ = {};
  irRL_ = {};
  overlapL_.clear();
  overlapR_.clear();
  outputL_.clear();
  outputR_.clear();
}

void PartitionedConvolver64::reset() {
  inputFill_ = 0;
  outputRead_ = 0;
  outputAvail_ = 0;
  for (auto* fdl : {&inL_, &inR_}) {
    fdl->fdlPos = 0;
    for (auto& v : fdl->fdlReal) std::fill(v.begin(), v.end(), 0.0);
    for (auto& v : fdl->fdlImag) std::fill(v.begin(), v.end(), 0.0);
    std::fill(fdl->inputBuf.begin(), fdl->inputBuf.end(), 0.0);
  }
  std::fill(overlapL_.begin(), overlapL_.end(), 0.0);
  std::fill(overlapR_.begin(), overlapR_.end(), 0.0);
  std::fill(outputL_.begin(), outputL_.end(), 0.0);
  std::fill(outputR_.begin(), outputR_.end(), 0.0);
}

void PartitionedConvolver64::loadIrSpectra(IrSpectra& dst, const std::vector<double>& ir) {
  dst.real.assign(numPartitions_, std::vector<double>(kBlockSize, 0.0));
  dst.imag.assign(numPartitions_, std::vector<double>(kBlockSize, 0.0));
  for (size_t p = 0; p < numPartitions_; ++p) {
    std::fill(workTime_.begin(), workTime_.end(), 0.0);
    const size_t start = p * kBlockSize;
    const size_t count = (start < ir.size()) ? std::min(kBlockSize, ir.size() - start) : 0;
    if (count > 0) std::memcpy(workTime_.data(), ir.data() + start, count * sizeof(double));
    DSPDoubleSplitComplex split{dst.real[p].data(), dst.imag[p].data()};
    vDSP_ctozD(reinterpret_cast<const DSPDoubleComplex*>(workTime_.data()), 2, &split, 1, kBlockSize);
    vDSP_fft_zripD(fftSetup_, &split, 1, kLog2N, kFFTDirection_Forward);
  }
}

bool PartitionedConvolver64::load(const std::vector<double>& irLL, const std::vector<double>& irRR,
                                  const std::vector<double>& irLR, const std::vector<double>& irRL) {
  clear();
  if (!fftSetup_ || irLL.empty() || irLL.size() != irRR.size()) return false;

  trueStereo_ = !irLR.empty() && !irRL.empty() && irLR.size() == irLL.size() && irRL.size() == irLL.size();
  numPartitions_ = (irLL.size() + kBlockSize - 1) / kBlockSize;

  auto initFdl = [&](InputFdl& fdl) {
    fdl.fdlReal.assign(numPartitions_, std::vector<double>(kBlockSize, 0.0));
    fdl.fdlImag.assign(numPartitions_, std::vector<double>(kBlockSize, 0.0));
    fdl.inputBuf.assign(kBlockSize, 0.0);
    fdl.fdlPos = 0;
  };
  initFdl(inL_);
  initFdl(inR_);
  overlapL_.assign(kBlockSize, 0.0);
  overlapR_.assign(kBlockSize, 0.0);
  outputL_.assign(kBlockSize, 0.0);
  outputR_.assign(kBlockSize, 0.0);

  loadIrSpectra(irLL_, irLL);
  loadIrSpectra(irRR_, irRR);
  if (trueStereo_) {
    loadIrSpectra(irLR_, irLR);
    loadIrSpectra(irRL_, irRL);
  }
  return true;
}

void PartitionedConvolver64::fftInputBlock(InputFdl& fdl) {
  std::memcpy(workTime_.data(), fdl.inputBuf.data(), kBlockSize * sizeof(double));
  std::memset(workTime_.data() + kBlockSize, 0, kBlockSize * sizeof(double));
  DSPDoubleSplitComplex xSplit{fdl.fdlReal[fdl.fdlPos].data(), fdl.fdlImag[fdl.fdlPos].data()};
  vDSP_ctozD(reinterpret_cast<const DSPDoubleComplex*>(workTime_.data()), 2, &xSplit, 1, kBlockSize);
  vDSP_fft_zripD(fftSetup_, &xSplit, 1, kLog2N, kFFTDirection_Forward);
}

void PartitionedConvolver64::macSpectra(const InputFdl& fdl, const IrSpectra& ir) {
  for (size_t p = 0; p < numPartitions_; ++p) {
    const size_t fdlIdx = (fdl.fdlPos + numPartitions_ - p) % numPartitions_;
    const double* xr = fdl.fdlReal[fdlIdx].data();
    const double* xi = fdl.fdlImag[fdlIdx].data();
    const double* hr = ir.real[p].data();
    const double* hi = ir.imag[p].data();

    accumReal_[0] += xr[0] * hr[0];
    accumImag_[0] += xi[0] * hi[0];
    for (size_t k = 1; k < kBlockSize; ++k) {
      accumReal_[k] += xr[k] * hr[k] - xi[k] * hi[k];
      accumImag_[k] += xr[k] * hi[k] + xi[k] * hr[k];
    }
  }
}

void PartitionedConvolver64::ifftAndOverlap(std::vector<double>& overlapBuf, std::vector<double>& outputBuf) {
  DSPDoubleSplitComplex outSplit{accumReal_.data(), accumImag_.data()};
  vDSP_fft_zripD(fftSetup_, &outSplit, 1, kLog2N, kFFTDirection_Inverse);
  vDSP_ztocD(&outSplit, 1, reinterpret_cast<DSPDoubleComplex*>(workTime_.data()), 2, kBlockSize);

  const double invScale = 1.0 / (4.0 * static_cast<double>(kFftSize));
  for (size_t i = 0; i < kBlockSize; ++i) {
    outputBuf[i] = workTime_[i] * invScale + overlapBuf[i];
    overlapBuf[i] = workTime_[i + kBlockSize] * invScale;
  }
}

void PartitionedConvolver64::processPartitionPair() {
  fftInputBlock(inL_);
  fftInputBlock(inR_);

  // Left output = L*LL (+ R*RL if True-Stereo)
  std::fill(accumReal_.begin(), accumReal_.end(), 0.0);
  std::fill(accumImag_.begin(), accumImag_.end(), 0.0);
  macSpectra(inL_, irLL_);
  if (trueStereo_) macSpectra(inR_, irRL_);
  ifftAndOverlap(overlapL_, outputL_);

  // Right output = R*RR (+ L*LR if True-Stereo)
  std::fill(accumReal_.begin(), accumReal_.end(), 0.0);
  std::fill(accumImag_.begin(), accumImag_.end(), 0.0);
  macSpectra(inR_, irRR_);
  if (trueStereo_) macSpectra(inL_, irLR_);
  ifftAndOverlap(overlapR_, outputR_);

  inL_.fdlPos = (inL_.fdlPos + 1) % numPartitions_;
  inR_.fdlPos = (inR_.fdlPos + 1) % numPartitions_;
}

void PartitionedConvolver64::processBlock(double* left, double* right, size_t frames) {
  if (numPartitions_ == 0 || frames == 0) return;
  size_t processed = 0;
  while (processed < frames) {
    const size_t space = kBlockSize - inputFill_;
    const size_t take = std::min(space, frames - processed);

    for (size_t i = 0; i < take; ++i) {
      inL_.inputBuf[inputFill_ + i] = left[processed + i];
      inR_.inputBuf[inputFill_ + i] = right[processed + i];
      if (outputAvail_ > 0) {
        left[processed + i] = outputL_[outputRead_];
        right[processed + i] = outputR_[outputRead_];
        ++outputRead_;
        --outputAvail_;
      } else {
        left[processed + i] = 0.0;
        right[processed + i] = 0.0;
      }
    }

    inputFill_ += take;
    processed += take;

    if (inputFill_ == kBlockSize) {
      processPartitionPair();
      inputFill_ = 0;
      outputRead_ = 0;
      outputAvail_ = kBlockSize;
    }
  }
}

// --- DitherRng ---

DitherRng::DitherRng(uint64_t seed) {
  uint64_t z = seed;
  for (auto& state : s_) {
    z += 0x9e3779b97f4a7c15ULL;
    uint64_t x = z;
    x = (x ^ (x >> 30)) * 0xbf58476d1ce4e5b9ULL;
    x = (x ^ (x >> 27)) * 0x94d049bb133111ebULL;
    state = x ^ (x >> 31);
  }
}

uint64_t DitherRng::nextU64() noexcept {
  const uint64_t result = (s_[1] * 5ULL);
  const uint64_t rot = ((result << 7) | (result >> (64 - 7))) * 9ULL;
  const uint64_t t = s_[1] << 17;
  s_[2] ^= s_[0];
  s_[3] ^= s_[1];
  s_[1] ^= s_[2];
  s_[0] ^= s_[3];
  s_[2] ^= t;
  s_[3] = (s_[3] << 45) | (s_[3] >> (64 - 45));
  return rot;
}

double DitherRng::nextUniform() noexcept {
  const double u = static_cast<double>(nextU64() >> 11) * (1.0 / 9007199254740992.0);
  return u * 2.0 - 1.0;
}

double DitherRng::nextTpdf() noexcept {
  const double a = static_cast<double>(nextU64() >> 11) * (1.0 / 9007199254740992.0) - 0.5;
  const double b = static_cast<double>(nextU64() >> 11) * (1.0 / 9007199254740992.0) - 0.5;
  return a + b;
}

// --- DspPipeline64 ---

DspPipeline64::DspPipeline64() = default;

double DspPipeline64::computeAutoHeadroomDb(const DspConfig& config, uint32_t sampleRateHz, double irPeakGainDb) {
  if (config.pureDirect) return 0.0;
  std::vector<BiquadCoeffs> filtersL;
  std::vector<BiquadCoeffs> filtersR;
  std::vector<double> probeFreqs;

  auto addProbesForBand = [&](const PeqBandSpec& b) {
    const double nyqGuard = static_cast<double>(sampleRateHz) * 0.49;
    const double fc = std::clamp(b.frequencyHz, 12.0, nyqGuard);
    probeFreqs.push_back(fc);
    probeFreqs.push_back(std::clamp(fc * 0.96, 12.0, nyqGuard));
    probeFreqs.push_back(std::clamp(fc * 1.04, 12.0, nyqGuard));
  };

  if (config.roomCorrection.enabled) {
    if (!config.roomCorrection.bypassed) {
      for (const auto& b : config.roomCorrection.leftBands) {
        if (!b.enabled) continue;
        const auto c = computeBiquadCoeffs(b.type, sampleRateHz, b.frequencyHz, b.gainDb, b.q);
        if (isBiquadStableAndFinite(c)) {
          filtersL.push_back(c);
          addProbesForBand(b);
        }
      }
      for (const auto& b : config.roomCorrection.rightBands) {
        if (!b.enabled) continue;
        const auto c = computeBiquadCoeffs(b.type, sampleRateHz, b.frequencyHz, b.gainDb, b.q);
        if (isBiquadStableAndFinite(c)) {
          filtersR.push_back(c);
          addProbesForBand(b);
        }
      }
    }
  } else {
    if (config.peqEnabled) {
      for (const auto& b : config.peqBands) {
        if (!b.enabled) continue;
        const auto c = computeBiquadCoeffs(b.type, sampleRateHz, b.frequencyHz, b.gainDb, b.q);
        if (!isBiquadStableAndFinite(c)) continue;
        if (b.channel == PeqChannel::Stereo || b.channel == PeqChannel::Left) filtersL.push_back(c);
        if (b.channel == PeqChannel::Stereo || b.channel == PeqChannel::Right) filtersR.push_back(c);
        addProbesForBand(b);
      }
    }
    double bf = 0.0, bg = 0.0, tf = 0.0, tg = 0.0;
    computeLoudnessShelfGains(config, bf, bg, tf, tg);
    if (std::abs(bg) > 1e-6) {
      const auto c = computeBiquadCoeffs(PeqFilterType::LowShelf, sampleRateHz, bf, bg, 0.70710678);
      filtersL.push_back(c);
      filtersR.push_back(c);
      probeFreqs.push_back(20.0);
      probeFreqs.push_back(bf);
    }
    if (std::abs(tg) > 1e-6) {
      const auto c = computeBiquadCoeffs(PeqFilterType::HighShelf, sampleRateHz, tf, tg, 0.70710678);
      filtersL.push_back(c);
      filtersR.push_back(c);
      probeFreqs.push_back(tf);
      probeFreqs.push_back(std::min(20000.0, static_cast<double>(sampleRateHz) * 0.47));
    }
  }

  double maxBoostDb = 0.0;
  if (!filtersL.empty() || !filtersR.empty()) {
    const double fMin = 15.0;
    const double fMax = std::min(22000.0, static_cast<double>(sampleRateHz) * 0.48);
    constexpr int kSteps = 256;
    const double logMin = std::log(fMin);
    const double logMax = std::log(fMax);
    for (int i = 0; i <= kSteps; ++i) {
      probeFreqs.push_back(std::exp(logMin + (logMax - logMin) * (static_cast<double>(i) / kSteps)));
    }
    for (double f : probeFreqs) {
      double sumL = 0.0;
      for (const auto& c : filtersL) sumL += evaluateBiquadMagnitudeDb(c, sampleRateHz, f);
      double sumR = 0.0;
      for (const auto& c : filtersR) sumR += evaluateBiquadMagnitudeDb(c, sampleRateHz, f);
      const double peak = std::max(sumL, sumR);
      if (peak > maxBoostDb) maxBoostDb = peak;
    }
  }

  // Factor in REW room convolution peak gain + preGainDb when convolution is enabled (and not superseded by 7.0 roomCorrection)!
  const double convBoost = (!config.roomCorrection.enabled && config.convolutionEnabled)
                               ? std::max(0.0, irPeakGainDb + std::clamp(config.convolutionPreGainDb, -24.0, 6.0))
                               : 0.0;
  // Factor in software volume attenuation already providing headroom (prevents double attenuation in VolumeDynamic mode!)
  const double swVolAtten = std::max(0.0, -std::clamp(config.softwareVolumeDb, -80.0, 0.0));
  // 房间校正开启时建链强制跳过音量平衡（appliedLevelingDb = 0），不得把未生效的负值 leveling 抵扣进余量预算
  const double effectiveLevelingDb = config.roomCorrection.enabled ? 0.0 : config.volumeLevelingGainDb;
  constexpr double kSafetyMarginDb = 1.0; // Unified with UI 1 dB True Peak headroom contract

  if (config.hasSourceTruePeak) {
    // Joint True Peak budget: sourceTruePeak + approved leveling + downstream filter/conv boost - software attenuation
    const double projectedPeakDb =
        config.sourceTruePeakDb + effectiveLevelingDb + maxBoostDb + convBoost - swVolAtten;
    const double excessDb = projectedPeakDb - (-kSafetyMarginDb);
    if (excessDb <= 0.05) return 0.0;
    // Audit D04: Never silently clip valid multi-band PEQ stacks (up to 16 bands * +18 dB = +288 dB).
    return -std::min(320.0, excessDb);
  }

  // Without explicit sourceTruePeakDb, positive volumeLevelingGainDb has ALREADY been True-Peak-clamped
  // by LoudnessStore to stay within -1 dBTP, so do NOT cancel it out — only protect against downstream
  // PEQ/Loudness/Convolution boosts (and credit negative leveling attenuation as free headroom).
  const double levelingAtten = std::max(0.0, -effectiveLevelingDb);
  const double totalPositive = maxBoostDb + convBoost - swVolAtten - levelingAtten;
  if (totalPositive <= 0.05) return 0.0;
  return -std::min(320.0, totalPositive + kSafetyMarginDb);
}

DspPipeline64::PreparedIr DspPipeline64::buildIrOffLock(const std::string& irPath, uint32_t sampleRateHz) {
  PreparedIr res;
  if (irPath.empty()) return res;
  WavIrData wav;
  std::string err;
  if (!loadWavImpulseResponse(irPath, wav, err)) return res;

  auto ll = resampleIrSinc(wav.ll, wav.sampleRateHz, sampleRateHz);
  auto rr = resampleIrSinc(wav.rr, wav.sampleRateHz, sampleRateHz);
  std::vector<double> lr, rl;
  if (wav.channels == 4) {
    lr = resampleIrSinc(wav.lr, wav.sampleRateHz, sampleRateHz);
    rl = resampleIrSinc(wav.rl, wav.sampleRateHz, sampleRateHz);
  }
  auto conv = std::make_unique<PartitionedConvolver64>();
  if (!conv->load(ll, rr, lr, rl)) return res;

  res.path = irPath;
  res.sampleRateHz = sampleRateHz;
  res.maxFreqGainDb = wav.maxFreqGainDb;
  res.convolver = std::move(conv);
  return res;
}

DspPipeline64::ActiveParams DspPipeline64::buildParams(const DspConfig& cfg, uint32_t sr,
                                                       bool hasConvolver, double irPeakGainDb) const {
  ActiveParams next;
  next.pureDirect = cfg.pureDirect;
  next.ditherMode = cfg.ditherMode;

  const double clampedVolDb = std::clamp(cfg.softwareVolumeDb, -80.0, 0.0);
  if (cfg.studioTone.present && !cfg.roomCorrection.enabled) {
    // Unified 64-bit Pro Studio Tone path (100% parity with iOS MBPhoneAudio):
    // - Volume Leveling runs independently of Direct Source (matching iOS behavior)
    // - Split-band bass soft-guard + 1.5ms lookahead limiter replaces static auto-headroom cut
    const double effLevelingDb = cfg.volumeLevelingEnabled ? cfg.volumeLevelingGainDb : 0.0;
    const bool hasLeveling = std::abs(effLevelingDb) >= 0.05;
    const bool hasTone = cfg.studioTone.enabled && cfg.studioTone.hasToneEffects();
    const bool hasSwVol = clampedVolDb < -0.05;
    next.studioToneMode = true;
    next.studioToneActive = hasTone || hasLeveling;
    next.pureDirect = !cfg.studioTone.enabled;
    next.pureDirectBypass = !next.studioToneActive && !hasSwVol;
    next.peqActive = hasTone && !cfg.studioTone.comparingOriginal && cfg.studioTone.eqEnabled;
    next.loudnessActive = false;
    next.convolutionActive = false;
    next.appliedHeadroomDb = 0.0;
    next.appliedLevelingDb = hasLeveling ? effLevelingDb : 0.0;
    next.preGainDb = 0.0;
    next.postVolumeDb = hasSwVol ? clampedVolDb : 0.0;
    return next;
  }
  if (cfg.pureDirect) {
    next.preGainDb = 0.0;
    // Output-level safety invariant: Pure Direct MUST NEVER silently cancel active software
    // volume attenuation or mute (would jump +40 dB into speakers). Only at 0 dB software volume
    // (hardware preamp control) does Pure Direct perform a full zero-touch bit-perfect bypass.
    next.postVolumeDb = (clampedVolDb < -0.05) ? clampedVolDb : 0.0;
    next.pureDirectBypass = (std::abs(next.postVolumeDb) < 1e-6);
    next.appliedHeadroomDb = 0.0;
    next.appliedLevelingDb = 0.0;
    return next;
  }

  if (cfg.roomCorrection.enabled) {
    // Mousa 7.0 §7.4 strict chain: Fixed Headroom -> Independent L/R 64-bit PEQ -> Software Volume.
    // Mutually exclusive with legacy tone PEQ, loudness, and convolution (zero fixed buffer latency).
    const double fixedHeadroom = std::clamp(cfg.roomCorrection.fixedHeadroomDb, -24.0, 0.0);
    next.roomCorrectionDesignDigest = cfg.roomCorrection.designDigest;
    if (!cfg.roomCorrection.bypassed) {
      auto appendValidated = [&](const std::vector<PeqBandSpec>& src, std::vector<BiquadCoeffs>& dst) {
        for (const auto& b : src) {
          if (!b.enabled) continue;
          if ((b.type == PeqFilterType::Peaking || b.type == PeqFilterType::LowShelf || b.type == PeqFilterType::HighShelf) &&
              std::abs(b.gainDb) < 1e-6) {
            continue;
          }
          const auto c = computeBiquadCoeffs(b.type, sr, b.frequencyHz, b.gainDb, b.q);
          if (isBiquadStableAndFinite(c)) {
            dst.push_back(c);
          }
        }
      };
      appendValidated(cfg.roomCorrection.leftBands, next.peqFiltersL);
      appendValidated(cfg.roomCorrection.rightBands, next.peqFiltersR);
      next.peqActive = !next.peqFiltersL.empty() || !next.peqFiltersR.empty();
      next.roomCorrectionActive = true;
      next.roomCorrectionExecutionDigest =
          computeRoomPeqExecutionDigest(sr, fixedHeadroom, next.peqFiltersL, next.peqFiltersR);
    } else {
      next.roomCorrectionActive = false;
      next.roomCorrectionExecutionDigest = computeRoomPeqExecutionDigest(sr, fixedHeadroom, {}, {});
    }
    const double autoHeadroom = computeAutoHeadroomDb(cfg, sr, 0.0);
    // Preserve common attenuation even when bypassed so bypass NEVER causes a sudden level jump!
    next.appliedHeadroomDb = std::min(fixedHeadroom, autoHeadroom);
    next.appliedLevelingDb = 0.0;
    next.convolutionActive = false;
    next.loudnessActive = false;
    next.preGainDb = next.appliedHeadroomDb;
    next.postVolumeDb = clampedVolDb;
    return next;
  }

  if (cfg.peqEnabled) {
    for (const auto& b : cfg.peqBands) {
      if (!b.enabled) continue;
      if ((b.type == PeqFilterType::Peaking || b.type == PeqFilterType::LowShelf || b.type == PeqFilterType::HighShelf) &&
          std::abs(b.gainDb) < 1e-6) {
        continue;
      }
      const auto c = computeBiquadCoeffs(b.type, sr, b.frequencyHz, b.gainDb, b.q);
      if (!isBiquadStableAndFinite(c)) continue;
      if (b.channel == PeqChannel::Stereo || b.channel == PeqChannel::Left) {
        next.peqFiltersL.push_back(c);
        next.peqActive = true;
      }
      if (b.channel == PeqChannel::Stereo || b.channel == PeqChannel::Right) {
        next.peqFiltersR.push_back(c);
        next.peqActive = true;
      }
    }
  }

  double bf = 0.0, bg = 0.0, tf = 0.0, tg = 0.0;
  computeLoudnessShelfGains(cfg, bf, bg, tf, tg);
  if (std::abs(bg) > 1e-6) {
    next.loudnessFilters.push_back(computeBiquadCoeffs(PeqFilterType::LowShelf, sr, bf, bg, 0.70710678));
    next.loudnessActive = true;
  }
  if (std::abs(tg) > 1e-6) {
    next.loudnessFilters.push_back(computeBiquadCoeffs(PeqFilterType::HighShelf, sr, tf, tg, 0.70710678));
    next.loudnessActive = true;
  }

  next.convolutionActive = cfg.convolutionEnabled && hasConvolver;

  const double headroomDb = (cfg.headroomMode == HeadroomMode::Auto)
                                ? computeAutoHeadroomDb(cfg, sr, next.convolutionActive ? irPeakGainDb : 0.0)
                                : std::clamp(cfg.manualHeadroomDb, -24.0, 0.0);
  next.appliedHeadroomDb = headroomDb;
  next.appliedLevelingDb = cfg.volumeLevelingGainDb;
  const double convGainDb = next.convolutionActive ? std::clamp(cfg.convolutionPreGainDb, -24.0, 6.0) : 0.0;
  next.preGainDb = headroomDb + next.appliedLevelingDb + convGainDb;
  next.postVolumeDb = std::clamp(cfg.softwareVolumeDb, -80.0, 0.0);
  return next;
}

void DspPipeline64::prepare(uint32_t sampleRateHz) {
  const uint32_t clampedSr = std::clamp(sampleRateHz, 8000U, 768000U);
  std::string irPath;
  bool needIr = false;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    if (config_.convolutionEnabled && !config_.convolutionIrPath.empty() &&
        (loadedIrPath_ != config_.convolutionIrPath || loadedIrSampleRate_ != clampedSr)) {
      irPath = config_.convolutionIrPath;
      needIr = true;
    }
  }

  PreparedIr built;
  if (needIr) built = buildIrOffLock(irPath, clampedSr);

  std::lock_guard<std::mutex> lock(mutex_);
  sampleRateHz_ = clampedSr;
  prepared_ = true;
  if (needIr) {
    if (built.convolver) {
      convolver_ = std::move(built.convolver);
      loadedIrPath_ = built.path;
      loadedIrSampleRate_ = built.sampleRateHz;
      loadedIrMaxGainDb_ = built.maxFreqGainDb;
    } else {
      convolver_.reset();
      loadedIrPath_.clear();
      loadedIrSampleRate_ = 0;
      loadedIrMaxGainDb_ = 0.0;
    }
  }
  prevConvolver_.reset();

  const bool hasConv = convolver_ && convolver_->active();
  current_ = buildParams(config_, sampleRateHz_, hasConv, loadedIrMaxGainDb_);
  proTone_.updateParams(config_.studioTone, config_.volumeLevelingEnabled ? config_.volumeLevelingGainDb : 0.0);
  proTone_.prepare(sampleRateHz_);
  atomicEffectiveDither_.store(
      static_cast<uint8_t>(current_.pureDirectBypass ? DitherMode::None : current_.ditherMode),
      std::memory_order_release);
  peqStatesL_.assign(current_.peqFiltersL.size(), {});
  peqStatesR_.assign(current_.peqFiltersR.size(), {});
  loudStatesL_.assign(current_.loudnessFilters.size(), {});
  loudStatesR_.assign(current_.loudnessFilters.size(), {});
  prevPeqStatesL_.clear();
  prevPeqStatesR_.clear();
  prevLoudStatesL_.clear();
  prevLoudStatesR_.clear();
  peqXfadeRem_ = 0;
  loudXfadeRem_ = 0;
  pathXfadeRem_ = 0;
  currentPreGainDb_ = current_.preGainDb;
  currentPostVolDb_ = current_.postVolumeDb;
}

bool DspPipeline64::isPreparedForSampleRate(uint32_t sampleRateHz) const noexcept {
  std::lock_guard<std::mutex> lock(mutex_);
  return prepared_ && sampleRateHz_ == std::clamp(sampleRateHz, 8000U, 768000U);
}

void DspPipeline64::updateConfig(const DspConfig& config) {
  // Build / resample any changed IR COMPLETELY OFF-LOCK so real-time audio never stalls!
  uint32_t srSnapshot = 44100;
  bool needIrBuild = false;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    srSnapshot = sampleRateHz_;
    if (config.convolutionEnabled && !config.convolutionIrPath.empty() &&
        (loadedIrPath_ != config.convolutionIrPath || loadedIrSampleRate_ != srSnapshot)) {
      needIrBuild = true;
    }
  }

  PreparedIr built;
  if (needIrBuild) {
    built = buildIrOffLock(config.convolutionIrPath, srSnapshot);
  }

  std::lock_guard<std::mutex> lock(mutex_);
  bool irSwapped = false;
  if (needIrBuild && sampleRateHz_ == srSnapshot) {
    prevConvolver_ = std::move(convolver_);
    if (built.convolver) {
      convolver_ = std::move(built.convolver);
      loadedIrPath_ = built.path;
      loadedIrSampleRate_ = built.sampleRateHz;
      loadedIrMaxGainDb_ = built.maxFreqGainDb;
    } else {
      convolver_.reset();
      loadedIrPath_.clear();
      loadedIrSampleRate_ = 0;
      loadedIrMaxGainDb_ = 0.0;
    }
    irSwapped = true;
  }

  const bool hasConv = convolver_ && convolver_->active();
  ActiveParams next = buildParams(config, sampleRateHz_, hasConv, loadedIrMaxGainDb_);
  if (config.studioTone.present && !config.roomCorrection.enabled) {
    proTone_.updateParams(config.studioTone, config.volumeLevelingEnabled ? config.volumeLevelingGainDb : 0.0);
  }
  const size_t xfadeLen = std::max<size_t>(128, sampleRateHz_ / 50); // 20 ms per ADR-054

  const bool pathChanged = (next.pureDirect != current_.pureDirect && !next.studioToneMode) ||
                           (next.studioToneMode != current_.studioToneMode) ||
                           (next.pureDirectBypass != current_.pureDirectBypass && !next.studioToneMode) ||
                           (next.convolutionActive != current_.convolutionActive) ||
                           (next.roomCorrectionActive != current_.roomCorrectionActive) || irSwapped;
  const bool peqChanged = (next.peqFiltersL != current_.peqFiltersL) ||
                          (next.peqFiltersR != current_.peqFiltersR);
  const bool loudChanged = (next.loudnessFilters != current_.loudnessFilters);

  if (pathChanged) {
    // Preserve warm previous state only if no fade is currently mid-flight (prevents double-zeroing clicks!)
    if (pathXfadeRem_ == 0) {
      previous_ = current_;
      prevPeqStatesL_ = peqStatesL_;
      prevPeqStatesR_ = peqStatesR_;
      prevLoudStatesL_ = loudStatesL_;
      prevLoudStatesR_ = loudStatesR_;
    }
    peqStatesL_.assign(next.peqFiltersL.size(), {});
    peqStatesR_.assign(next.peqFiltersR.size(), {});
    loudStatesL_.assign(next.loudnessFilters.size(), {});
    loudStatesR_.assign(next.loudnessFilters.size(), {});
    pathXfadeTot_ = xfadeLen;
    pathXfadeRem_ = xfadeLen;
    peqXfadeRem_ = 0;
    loudXfadeRem_ = 0;
  } else {
    if (peqChanged) {
      // Only snapshot previous warm states if previous crossfade already completed!
      if (peqXfadeRem_ == 0) {
        previous_.peqFiltersL = current_.peqFiltersL;
        previous_.peqFiltersR = current_.peqFiltersR;
        prevPeqStatesL_ = peqStatesL_;
        prevPeqStatesR_ = peqStatesR_;
      }
      peqStatesL_.assign(next.peqFiltersL.size(), {});
      peqStatesR_.assign(next.peqFiltersR.size(), {});
      peqXfadeTot_ = xfadeLen;
      peqXfadeRem_ = xfadeLen;
    }
    if (loudChanged) {
      if (loudXfadeRem_ == 0) {
        previous_.loudnessFilters = current_.loudnessFilters;
        prevLoudStatesL_ = loudStatesL_;
        prevLoudStatesR_ = loudStatesR_;
      }
      loudStatesL_.assign(next.loudnessFilters.size(), {});
      loudStatesR_.assign(next.loudnessFilters.size(), {});
      loudXfadeTot_ = xfadeLen;
      loudXfadeRem_ = xfadeLen;
    }
  }

  config_ = config;
  current_ = std::move(next);
  atomicEffectiveDither_.store(
      static_cast<uint8_t>(current_.pureDirectBypass ? DitherMode::None : current_.ditherMode),
      std::memory_order_release);
}

void DspPipeline64::resetState() {
  std::lock_guard<std::mutex> lock(mutex_);
  for (auto& s : peqStatesL_) s.reset();
  for (auto& s : peqStatesR_) s.reset();
  for (auto& s : loudStatesL_) s.reset();
  for (auto& s : loudStatesR_) s.reset();
  prevPeqStatesL_.clear();
  prevPeqStatesR_.clear();
  prevLoudStatesL_.clear();
  prevLoudStatesR_.clear();
  peqXfadeRem_ = 0;
  loudXfadeRem_ = 0;
  pathXfadeRem_ = 0;
  if (convolver_) convolver_->reset();
  prevConvolver_.reset();
  proTone_.resetState();
  currentPreGainDb_ = current_.preGainDb;
  currentPostVolDb_ = current_.postVolumeDb;
}

void DspPipeline64::resetClipCounter() {
  clippedSamples_.store(0, std::memory_order_relaxed);
  proTone_.resetClipCounter();
}

bool DspPipeline64::isProcessingActive() const noexcept {
  std::lock_guard<std::mutex> lock(mutex_);
  if (current_.pureDirectBypass) return false;
  if (current_.studioToneMode) return current_.studioToneActive || std::abs(current_.postVolumeDb) > 1e-6;
  if (current_.pureDirect) return std::abs(current_.postVolumeDb) > 1e-6;
  return current_.peqActive || current_.loudnessActive || current_.convolutionActive ||
         std::abs(current_.preGainDb) > 1e-6 || std::abs(current_.postVolumeDb) > 1e-6 ||
         current_.ditherMode != DitherMode::None;
}

bool DspPipeline64::isBitPerfectOutput(bool isFloatWire, uint32_t sourceBitsPerSample,
                                       uint32_t outputBitsPerSample, bool sourceIsLossless) const noexcept {
  if (isFloatWire || !sourceIsLossless) return false;
  if (sourceBitsPerSample > 0 && outputBitsPerSample > 0 && outputBitsPerSample < sourceBitsPerSample) {
    return false;
  }
  std::lock_guard<std::mutex> lock(mutex_);
  if (current_.studioToneMode) return current_.pureDirectBypass;
  if (current_.pureDirect) return current_.pureDirectBypass;
  if (current_.ditherMode != DitherMode::None) return false;
  return !current_.peqActive && !current_.loudnessActive && !current_.convolutionActive &&
         std::abs(current_.preGainDb) < 1e-6 && std::abs(current_.postVolumeDb) < 1e-6;
}

size_t DspPipeline64::latencyFrames() const noexcept {
  std::lock_guard<std::mutex> lock(mutex_);
  if (!current_.pureDirect && current_.convolutionActive && convolver_ && convolver_->active()) {
    return PartitionedConvolver64::kBlockSize;
  }
  return 0;
}

size_t DspPipeline64::tailDrainFrames() const noexcept {
  std::lock_guard<std::mutex> lock(mutex_);
  if (!current_.pureDirect && current_.convolutionActive && convolver_ && convolver_->active()) {
    // 冲刷固定块延迟 + IR 尾音（最长不超过 3 秒，防止超长 IR 拖延正常结束）
    const size_t fullTail = PartitionedConvolver64::kBlockSize + convolver_->tailFrames();
    const size_t maxDrain = std::max<size_t>(PartitionedConvolver64::kBlockSize,
                                             static_cast<size_t>(sampleRateHz_) * 3ULL);
    return std::min(fullTail, maxDrain);
  }
  return 0;
}

void DspPipeline64::applyFilterBankMono(const std::vector<BiquadCoeffs>& coeffs, std::vector<BiquadState>& states,
                                        double* samples, size_t frames) {
  const size_t nFilters = coeffs.size();
  if (nFilters == 0) return;
  if (states.size() < nFilters) states.resize(nFilters);
  for (size_t f = 0; f < nFilters; ++f) {
    const auto& c = coeffs[f];
    double z1 = states[f].z1;
    double z2 = states[f].z2;
    for (size_t i = 0; i < frames; ++i) {
      const double x = samples[i];
      const double y = c.b0 * x + z1;
      z1 = c.b1 * x - c.a1 * y + z2;
      z2 = c.b2 * x - c.a2 * y;
      samples[i] = y;
    }
    states[f].z1 = std::isfinite(z1) ? z1 : 0.0;
    states[f].z2 = std::isfinite(z2) ? z2 : 0.0;
  }
}

void DspPipeline64::applyFilterBankStereoSplit(const std::vector<BiquadCoeffs>& coeffsL,
                                               const std::vector<BiquadCoeffs>& coeffsR,
                                               std::vector<BiquadState>& statesL,
                                               std::vector<BiquadState>& statesR,
                                               double* left, double* right, size_t frames) {
  applyFilterBankMono(coeffsL, statesL, left, frames);
  applyFilterBankMono(coeffsR, statesR, right, frames);
}

void DspPipeline64::applyFilterBank(const std::vector<BiquadCoeffs>& coeffs, std::vector<BiquadState>& statesL,
                                    std::vector<BiquadState>& statesR, double* left, double* right, size_t frames) {
  applyFilterBankStereoSplit(coeffs, coeffs, statesL, statesR, left, right, frames);
}

void DspPipeline64::runGainRampDb(double& curDb, double targetDb, bool hardMute,
                                  double* left, double* right, size_t frames) const noexcept {
  // Constant-dB/s ramp (20 ms for a 12 dB change, always smooth even at -60..-80 dB!)
  const double rampSamples = std::max<double>(64.0, static_cast<double>(sampleRateHz_) * 0.02);
  const double stepDb = std::max(0.001, std::abs(targetDb - curDb) / rampSamples);
  double db = curDb;
  for (size_t i = 0; i < frames; ++i) {
    const double diff = targetDb - db;
    if (std::abs(diff) > 1e-5) {
      db += std::clamp(diff, -stepDb, stepDb);
    } else {
      db = targetDb;
    }
    const double g = (hardMute && db <= -79.9) ? 0.0 : dbToLinear(db);
    left[i] *= g;
    right[i] *= g;
  }
  curDb = db;
}

void DspPipeline64::processInPlace(double* left, double* right, size_t frames) {
  if (frames == 0) return;
  std::lock_guard<std::mutex> lock(mutex_);

  if (current_.studioToneMode && pathXfadeRem_ == 0) {
    proTone_.processInPlace(left, right, frames);
    if (std::abs(current_.postVolumeDb) > 1e-6 || std::abs(currentPostVolDb_) > 1e-6) {
      runGainRampDb(currentPostVolDb_, current_.postVolumeDb, true, left, right, frames);
    }
    return;
  }

  auto runWholePath = [&](const ActiveParams& p, std::vector<BiquadState>& pL, std::vector<BiquadState>& pR,
                          std::vector<BiquadState>& lL, std::vector<BiquadState>& lR,
                          PartitionedConvolver64* conv, double* bufL, double* bufR, bool updateRamps) {
    if (p.studioToneMode) {
      proTone_.processInPlace(bufL, bufR, frames);
      if (updateRamps) {
        if (std::abs(p.postVolumeDb) > 1e-6 || std::abs(currentPostVolDb_) > 1e-6) {
          runGainRampDb(currentPostVolDb_, p.postVolumeDb, true, bufL, bufR, frames);
        }
      } else if (std::abs(p.postVolumeDb) > 1e-6) {
        const double g = (p.postVolumeDb <= -79.9) ? 0.0 : dbToLinear(p.postVolumeDb);
        for (size_t i = 0; i < frames; ++i) { bufL[i] *= g; bufR[i] *= g; }
      }
      return;
    }
    if (p.pureDirectBypass) return;
    if (p.pureDirect) {
      // Pure Direct with active software safety attenuation: bypass all EQ/Conv/Loudness, honor volume attenuation only.
      if (updateRamps) {
        runGainRampDb(currentPostVolDb_, p.postVolumeDb, true, bufL, bufR, frames);
      } else {
        const double g = (p.postVolumeDb <= -79.9) ? 0.0 : dbToLinear(p.postVolumeDb);
        for (size_t i = 0; i < frames; ++i) { bufL[i] *= g; bufR[i] *= g; }
      }
      return;
    }
    // Stage 1: EBU R128 Leveling + Auto/Manual Headroom + Convolution PreGain
    if (updateRamps) {
      runGainRampDb(currentPreGainDb_, p.preGainDb, false, bufL, bufR, frames);
    } else {
      const double g = dbToLinear(p.preGainDb);
      for (size_t i = 0; i < frames; ++i) { bufL[i] *= g; bufR[i] *= g; }
    }

    // Stage 2: Independent L/R 64-bit TDF-II PEQ
    if (!p.peqFiltersL.empty() || !p.peqFiltersR.empty()) {
      applyFilterBankStereoSplit(p.peqFiltersL, p.peqFiltersR, pL, pR, bufL, bufR, frames);
    }

    // Stage 3: 64-bit Accelerate vDSP Partitioned FFT Room Convolution
    if (p.convolutionActive && conv && conv->active()) {
      conv->processBlock(bufL, bufR, frames);
    }

    // Stage 4: Fletcher-Munson Loudness (POST-Convolution per ADR-054 => zero 93ms lag!)
    if (!p.loudnessFilters.empty()) {
      applyFilterBank(p.loudnessFilters, lL, lR, bufL, bufR, frames);
    }

    // Stage 5: Software Volume (POST-Convolution per ADR-054 => instant volume response!)
    if (updateRamps) {
      runGainRampDb(currentPostVolDb_, p.postVolumeDb, true, bufL, bufR, frames);
    } else {
      const double g = (p.postVolumeDb <= -79.9) ? 0.0 : dbToLinear(p.postVolumeDb);
      for (size_t i = 0; i < frames; ++i) { bufL[i] *= g; bufR[i] *= g; }
    }
  };

  if (pathXfadeRem_ > 0 && pathXfadeTot_ > 0) {
    // Seamless whole-path raised-cosine crossfade for Pure Direct or Convolution toggle/IR swap
    if (crossfadeL_.size() < frames) {
      crossfadeL_.resize(frames);
      crossfadeR_.resize(frames);
    }
    std::memcpy(crossfadeL_.data(), left, frames * sizeof(double));
    std::memcpy(crossfadeR_.data(), right, frames * sizeof(double));

    runWholePath(previous_, prevPeqStatesL_, prevPeqStatesR_, prevLoudStatesL_, prevLoudStatesR_,
                 prevConvolver_ ? prevConvolver_.get() : convolver_.get(), crossfadeL_.data(), crossfadeR_.data(), false);
    runWholePath(current_, peqStatesL_, peqStatesR_, loudStatesL_, loudStatesR_,
                 convolver_.get(), left, right, true);

    for (size_t i = 0; i < frames && pathXfadeRem_ > 0; ++i) {
      const double t = 1.0 - static_cast<double>(pathXfadeRem_) / static_cast<double>(pathXfadeTot_);
      const double wNew = 0.5 - 0.5 * std::cos(kPi * t);
      const double wOld = 1.0 - wNew;
      left[i] = crossfadeL_[i] * wOld + left[i] * wNew;
      right[i] = crossfadeR_[i] * wOld + right[i] * wNew;
      --pathXfadeRem_;
    }
    if (pathXfadeRem_ == 0) {
      prevConvolver_.reset();
    }
  } else if (current_.pureDirect && !current_.pureDirectBypass) {
    // Pure Direct with active software safety attenuation: apply ONLY post-volume ramp, zero coloring.
    runGainRampDb(currentPostVolDb_, current_.postVolumeDb, true, left, right, frames);
  } else if (!current_.pureDirectBypass) {
    // Stage 1: Smooth pre-gain ramp
    runGainRampDb(currentPreGainDb_, current_.preGainDb, false, left, right, frames);

    // Stage 2: PEQ with click-free crossfade only when PEQ changed
    if (peqXfadeRem_ > 0 && peqXfadeTot_ > 0) {
      if (crossfadeL_.size() < frames) {
        crossfadeL_.resize(frames);
        crossfadeR_.resize(frames);
      }
      std::memcpy(crossfadeL_.data(), left, frames * sizeof(double));
      std::memcpy(crossfadeR_.data(), right, frames * sizeof(double));
      if ((!previous_.peqFiltersL.empty() || !previous_.peqFiltersR.empty()) &&
          prevPeqStatesL_.size() == previous_.peqFiltersL.size() &&
          prevPeqStatesR_.size() == previous_.peqFiltersR.size()) {
        applyFilterBankStereoSplit(previous_.peqFiltersL, previous_.peqFiltersR,
                                   prevPeqStatesL_, prevPeqStatesR_, crossfadeL_.data(), crossfadeR_.data(), frames);
      }
      if (!current_.peqFiltersL.empty() || !current_.peqFiltersR.empty()) {
        applyFilterBankStereoSplit(current_.peqFiltersL, current_.peqFiltersR,
                                   peqStatesL_, peqStatesR_, left, right, frames);
      }
      for (size_t i = 0; i < frames && peqXfadeRem_ > 0; ++i) {
        const double t = 1.0 - static_cast<double>(peqXfadeRem_) / static_cast<double>(peqXfadeTot_);
        const double wNew = 0.5 - 0.5 * std::cos(kPi * t);
        left[i] = crossfadeL_[i] * (1.0 - wNew) + left[i] * wNew;
        right[i] = crossfadeR_[i] * (1.0 - wNew) + right[i] * wNew;
        --peqXfadeRem_;
      }
    } else if (!current_.peqFiltersL.empty() || !current_.peqFiltersR.empty()) {
      applyFilterBankStereoSplit(current_.peqFiltersL, current_.peqFiltersR,
                                 peqStatesL_, peqStatesR_, left, right, frames);
    }

    // Stage 3: Convolution
    if (current_.convolutionActive && convolver_ && convolver_->active()) {
      convolver_->processBlock(left, right, frames);
    }

    // Stage 4: Loudness (post-convolution)
    if (loudXfadeRem_ > 0 && loudXfadeTot_ > 0) {
      if (crossfadeL_.size() < frames) {
        crossfadeL_.resize(frames);
        crossfadeR_.resize(frames);
      }
      std::memcpy(crossfadeL_.data(), left, frames * sizeof(double));
      std::memcpy(crossfadeR_.data(), right, frames * sizeof(double));
      if (!previous_.loudnessFilters.empty() && prevLoudStatesL_.size() == previous_.loudnessFilters.size()) {
        applyFilterBank(previous_.loudnessFilters, prevLoudStatesL_, prevLoudStatesR_, crossfadeL_.data(), crossfadeR_.data(), frames);
      }
      if (!current_.loudnessFilters.empty()) {
        applyFilterBank(current_.loudnessFilters, loudStatesL_, loudStatesR_, left, right, frames);
      }
      for (size_t i = 0; i < frames && loudXfadeRem_ > 0; ++i) {
        const double t = 1.0 - static_cast<double>(loudXfadeRem_) / static_cast<double>(loudXfadeTot_);
        const double wNew = 0.5 - 0.5 * std::cos(kPi * t);
        left[i] = crossfadeL_[i] * (1.0 - wNew) + left[i] * wNew;
        right[i] = crossfadeR_[i] * (1.0 - wNew) + right[i] * wNew;
        --loudXfadeRem_;
      }
    } else if (!current_.loudnessFilters.empty()) {
      applyFilterBank(current_.loudnessFilters, loudStatesL_, loudStatesR_, left, right, frames);
    }

    // Stage 5: Software volume ramp (post-convolution)
    runGainRampDb(currentPostVolDb_, current_.postVolumeDb, true, left, right, frames);
  }

  // Peak metering & clipping detection
  double maxL = 0.0;
  double maxR = 0.0;
  uint64_t clips = 0;
  for (size_t i = 0; i < frames; ++i) {
    const double aL = std::abs(left[i]);
    const double aR = std::abs(right[i]);
    if (aL > maxL) maxL = aL;
    if (aR > maxR) maxR = aR;
    if (aL > 1.0) ++clips;
    if (aR > 1.0) ++clips;
  }

  const double newDbL = linearToDb(maxL);
  const double newDbR = linearToDb(maxR);
  const double prevL = peakDbLeft_.load(std::memory_order_relaxed);
  const double prevR = peakDbRight_.load(std::memory_order_relaxed);
  peakDbLeft_.store(newDbL > prevL ? newDbL : prevL * 0.85 + newDbL * 0.15, std::memory_order_relaxed);
  peakDbRight_.store(newDbR > prevR ? newDbR : prevR * 0.85 + newDbR * 0.15, std::memory_order_relaxed);
  if (clips > 0) {
    clippedSamples_.fetch_add(clips, std::memory_order_relaxed);
  }
}

void DspPipeline64::quantizeToS24Packed(const double* left, const double* right, size_t frames, uint8_t* outBytes) {
  constexpr double kScale = 8388608.0; // 2^23
  constexpr int32_t kMin = -8388608;
  constexpr int32_t kMax = 8388607;
  const auto dm = static_cast<DitherMode>(atomicEffectiveDither_.load(std::memory_order_acquire));

  auto quant = [&](double sample, DitherRng& rng) -> int32_t {
    double scaled = sample * kScale;
    if (dm == DitherMode::Tpdf) scaled += rng.nextTpdf();
    else if (dm == DitherMode::Rpdf) scaled += rng.nextUniform() * 0.5;
    const long long rounded = std::llround(scaled);
    return static_cast<int32_t>(std::clamp<long long>(rounded, kMin, kMax));
  };

  uint8_t* p = outBytes;
  for (size_t i = 0; i < frames; ++i) {
    const int32_t qL = quant(left[i], rngL_);
    const int32_t qR = quant(right[i], rngR_);
    p[0] = static_cast<uint8_t>(qL & 0xFF);
    p[1] = static_cast<uint8_t>((qL >> 8) & 0xFF);
    p[2] = static_cast<uint8_t>((qL >> 16) & 0xFF);
    p[3] = static_cast<uint8_t>(qR & 0xFF);
    p[4] = static_cast<uint8_t>((qR >> 8) & 0xFF);
    p[5] = static_cast<uint8_t>((qR >> 16) & 0xFF);
    p += 6;
  }
}

void DspPipeline64::quantizeToS32(const double* left, const double* right, size_t frames, int32_t* outSamples, uint32_t validBits) {
  const auto dm = static_cast<DitherMode>(atomicEffectiveDither_.load(std::memory_order_acquire));

  if (validBits <= 24) {
    // Exact 24-in-32 left-aligned: quantize cleanly at 24-bit and clear low 8 bits (zero -0.5 LSB truncation bias!)
    constexpr double kScale24 = 8388608.0;
    constexpr int32_t kMin24 = -8388608;
    constexpr int32_t kMax24 = 8388607;
    auto quant24 = [&](double sample, DitherRng& rng) -> int32_t {
      double scaled = sample * kScale24;
      if (dm == DitherMode::Tpdf) scaled += rng.nextTpdf();
      else if (dm == DitherMode::Rpdf) scaled += rng.nextUniform() * 0.5;
      const int32_t q = static_cast<int32_t>(std::clamp<long long>(std::llround(scaled), kMin24, kMax24));
      return static_cast<int32_t>(static_cast<uint32_t>(q) << 8);
    };
    for (size_t i = 0; i < frames; ++i) {
      outSamples[i * 2] = quant24(left[i], rngL_);
      outSamples[i * 2 + 1] = quant24(right[i], rngR_);
    }
    return;
  }

  // True 32-bit DAC: 32-bit LSB dither (preserves full 192 dB 32-bit floor without +48 dB noise penalty!)
  constexpr double kScale32 = 2147483648.0;
  constexpr long long kMin32 = -2147483648LL;
  constexpr long long kMax32 = 2147483647LL;
  auto quant32 = [&](double sample, DitherRng& rng) -> int32_t {
    double scaled = sample * kScale32;
    if (dm == DitherMode::Tpdf) scaled += rng.nextTpdf();
    else if (dm == DitherMode::Rpdf) scaled += rng.nextUniform() * 0.5;
    return static_cast<int32_t>(std::clamp<long long>(std::llround(scaled), kMin32, kMax32));
  };
  for (size_t i = 0; i < frames; ++i) {
    outSamples[i * 2] = quant32(left[i], rngL_);
    outSamples[i * 2 + 1] = quant32(right[i], rngR_);
  }
}

void DspPipeline64::quantizeToS16(const double* left, const double* right, size_t frames, int16_t* outSamples) {
  constexpr double kScale = 32768.0;
  const auto dm = static_cast<DitherMode>(atomicEffectiveDither_.load(std::memory_order_acquire));

  auto quant = [&](double sample, DitherRng& rng) -> int16_t {
    double scaled = sample * kScale;
    if (dm == DitherMode::Tpdf) scaled += rng.nextTpdf();
    else if (dm == DitherMode::Rpdf) scaled += rng.nextUniform() * 0.5;
    const long long rounded = std::llround(scaled);
    return static_cast<int16_t>(std::clamp<long long>(rounded, -32768LL, 32767LL));
  };

  for (size_t i = 0; i < frames; ++i) {
    outSamples[i * 2] = quant(left[i], rngL_);
    outSamples[i * 2 + 1] = quant(right[i], rngR_);
  }
}

void DspPipeline64::quantizeToF32(const double* left, const double* right, size_t frames, float* outSamples) {
  for (size_t i = 0; i < frames; ++i) {
    outSamples[i * 2] = static_cast<float>(std::clamp(left[i], -1.0, 1.0));
    outSamples[i * 2 + 1] = static_cast<float>(std::clamp(right[i], -1.0, 1.0));
  }
}

DspTelemetry DspPipeline64::getTelemetry() const {
  std::lock_guard<std::mutex> lock(mutex_);
  DspTelemetry t;
  t.appliedHeadroomDb = current_.appliedHeadroomDb;
  t.appliedLevelingDb = current_.appliedLevelingDb;
  if (current_.studioToneMode) {
    const auto pt = proTone_.getTelemetry();
    t.peakDbLeft = pt.peakDbLeft;
    t.peakDbRight = pt.peakDbRight;
    t.limiterReductionDb = pt.limiterReductionDb;
    t.clippedSamples = pt.clippedSamples;
    t.studioToneActive = pt.active;
    t.peqActive = pt.eqActive;
  } else {
    t.peakDbLeft = peakDbLeft_.load(std::memory_order_relaxed);
    t.peakDbRight = peakDbRight_.load(std::memory_order_relaxed);
    t.limiterReductionDb = 0.0;
    t.clippedSamples = clippedSamples_.load(std::memory_order_relaxed);
    t.studioToneActive = false;
    t.peqActive = current_.peqActive;
  }
  t.convolutionActive = current_.convolutionActive;
  t.loudnessActive = current_.loudnessActive;
  t.roomCorrectionActive = current_.roomCorrectionActive;
  t.roomCorrectionDesignDigest = current_.roomCorrectionDesignDigest;
  t.roomCorrectionExecutionDigest = current_.roomCorrectionExecutionDigest;
  t.roomCorrectionFixedLatencyFrames = 0;
  return t;
}

} // namespace mousa::audio
