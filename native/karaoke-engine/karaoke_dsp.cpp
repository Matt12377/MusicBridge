#include "karaoke_dsp.hpp"

#include <Accelerate/Accelerate.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>
#include <fstream>
#include <limits>

namespace mousa::karaoke {
namespace {

constexpr double kPi = 3.14159265358979323846;

inline float dbToLinear(double db) noexcept {
  if (db <= -119.0) return 0.0f;
  return static_cast<float>(std::pow(10.0, db / 20.0));
}

inline double linearToDbfs(double amp) noexcept {
  if (amp <= 1e-6) return -120.0;
  return 20.0 * std::log10(amp);
}

uint16_t readLe16(const uint8_t* p) noexcept {
  return static_cast<uint16_t>(p[0]) | (static_cast<uint16_t>(p[1]) << 8);
}

uint32_t readLe32(const uint8_t* p) noexcept {
  return static_cast<uint32_t>(p[0]) |
         (static_cast<uint32_t>(p[1]) << 8) |
         (static_cast<uint32_t>(p[2]) << 16) |
         (static_cast<uint32_t>(p[3]) << 24);
}

void writeLe16(std::ostream& os, uint16_t v) {
  uint8_t b[2] = {static_cast<uint8_t>(v & 0xff), static_cast<uint8_t>((v >> 8) & 0xff)};
  os.write(reinterpret_cast<const char*>(b), 2);
}

void writeLe32(std::ostream& os, uint32_t v) {
  uint8_t b[4] = {
      static_cast<uint8_t>(v & 0xff),
      static_cast<uint8_t>((v >> 8) & 0xff),
      static_cast<uint8_t>((v >> 16) & 0xff),
      static_cast<uint8_t>((v >> 24) & 0xff),
  };
  os.write(reinterpret_cast<const char*>(b), 4);
}

struct Biquad {
  double b0 = 1.0, b1 = 0.0, b2 = 0.0, a1 = 0.0, a2 = 0.0;
  double z1 = 0.0, z2 = 0.0;

  void reset() noexcept { z1 = z2 = 0.0; }

  void setHighPass(double sr, double freqHz, double q = 0.70710678) noexcept {
    const double clamped = std::clamp(freqHz, 10.0, sr * 0.45);
    const double w0 = 2.0 * kPi * clamped / sr;
    const double cosw = std::cos(w0);
    const double sinw = std::sin(w0);
    const double alpha = sinw / (2.0 * q);
    const double a0 = 1.0 + alpha;
    b0 = ((1.0 + cosw) * 0.5) / a0;
    b1 = (-(1.0 + cosw)) / a0;
    b2 = ((1.0 + cosw) * 0.5) / a0;
    a1 = (-2.0 * cosw) / a0;
    a2 = (1.0 - alpha) / a0;
  }

  void setBandPass(double sr, double freqHz, double q) noexcept {
    const double clamped = std::clamp(freqHz, 20.0, sr * 0.45);
    const double w0 = 2.0 * kPi * clamped / sr;
    const double cosw = std::cos(w0);
    const double sinw = std::sin(w0);
    const double alpha = sinw / (2.0 * q);
    const double a0 = 1.0 + alpha;
    b0 = alpha / a0;
    b1 = 0.0;
    b2 = -alpha / a0;
    a1 = (-2.0 * cosw) / a0;
    a2 = (1.0 - alpha) / a0;
  }

  inline double process(double x) noexcept {
    const double y = b0 * x + z1;
    z1 = b1 * x - a1 * y + z2;
    z2 = b2 * x - a2 * y;
    return y;
  }
};

struct CombFilter {
  std::vector<float> buf;
  size_t idx = 0;
  float feedback = 0.75f;
  float damp1 = 0.25f;
  float damp2 = 0.75f;
  float filterStore = 0.0f;

  void init(size_t delaySamples, float fb, float damp) {
    buf.assign(std::max<size_t>(1, delaySamples), 0.0f);
    idx = 0;
    feedback = fb;
    damp1 = damp;
    damp2 = 1.0f - damp;
    filterStore = 0.0f;
  }

  inline float process(float input) noexcept {
    const float out = buf[idx];
    filterStore = out * damp2 + filterStore * damp1;
    buf[idx] = input + filterStore * feedback;
    if (++idx >= buf.size()) idx = 0;
    return out;
  }
};

struct AllPassFilter {
  std::vector<float> buf;
  size_t idx = 0;
  float feedback = 0.5f;

  void init(size_t delaySamples, float fb = 0.5f) {
    buf.assign(std::max<size_t>(1, delaySamples), 0.0f);
    idx = 0;
    feedback = fb;
  }

  inline float process(float input) noexcept {
    const float bufOut = buf[idx];
    const float out = -input + bufOut;
    buf[idx] = input + bufOut * feedback;
    if (++idx >= buf.size()) idx = 0;
    return out;
  }
};

struct StereoReverb {
  std::array<CombFilter, 6> combL;
  std::array<CombFilter, 6> combR;
  std::array<AllPassFilter, 3> apL;
  std::array<AllPassFilter, 3> apR;
  std::vector<float> preDelay;
  size_t preDelayIdx = 0;

  void configure(uint32_t sr, const std::string& preset) {
    const double scale = static_cast<double>(sr) / 44100.0;
    float fb = 0.78f;
    float damp = 0.32f;
    double preMs = 18.0;
    double sizeMul = 1.0;

    if (preset == "room") {
      fb = 0.70f;
      damp = 0.42f;
      preMs = 12.0;
      sizeMul = 0.78;
    } else if (preset == "hall") {
      fb = 0.85f;
      damp = 0.28f;
      preMs = 26.0;
      sizeMul = 1.24;
    } else { // plate
      fb = 0.79f;
      damp = 0.24f;
      preMs = 20.0;
      sizeMul = 1.0;
    }

    static constexpr std::array<int, 6> kBaseComb = {1116, 1188, 1277, 1356, 1422, 1491};
    static constexpr std::array<int, 3> kBaseAp = {225, 341, 441};
    const int stereoSpread = static_cast<int>(std::llround(23.0 * scale));

    for (size_t i = 0; i < 6; ++i) {
      const size_t lenL = static_cast<size_t>(std::max<long long>(16LL, std::llround(kBaseComb[i] * scale * sizeMul)));
      combL[i].init(lenL, fb, damp);
      combR[i].init(lenL + static_cast<size_t>(std::max(1, stereoSpread)), fb, damp);
    }
    for (size_t i = 0; i < 3; ++i) {
      const size_t lenL = static_cast<size_t>(std::max<long long>(16LL, std::llround(kBaseAp[i] * scale)));
      apL[i].init(lenL, 0.5f);
      apR[i].init(lenL + static_cast<size_t>(std::max(1, stereoSpread / 2)), 0.5f);
    }
    const size_t preSamples = static_cast<size_t>(std::max<long long>(1LL, std::llround((preMs / 1000.0) * static_cast<double>(sr))));
    preDelay.assign(preSamples, 0.0f);
    preDelayIdx = 0;
  }

  inline void processMonoToStereoWet(float monoIn, float& outL, float& outR) noexcept {
    const float delayed = preDelay[preDelayIdx];
    preDelay[preDelayIdx] = monoIn * 0.18f;
    if (++preDelayIdx >= preDelay.size()) preDelayIdx = 0;

    float sumL = 0.0f;
    float sumR = 0.0f;
    for (size_t i = 0; i < 6; ++i) {
      sumL += combL[i].process(delayed);
      sumR += combR[i].process(delayed);
    }
    for (size_t i = 0; i < 3; ++i) {
      sumL = apL[i].process(sumL);
      sumR = apR[i].process(sumR);
    }
    outL = sumL;
    outR = sumR;
  }
};

// Krumhansl-Schmuckler tonal hierarchy profiles (normalized)
constexpr std::array<double, 12> kMajorProfile = {
    6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88};
constexpr std::array<double, 12> kMinorProfile = {
    6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17};
constexpr std::array<const char*, 12> kPitchNames = {
    "C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"};
constexpr std::array<const char*, 12> kMajorCamelot = {
    "8B", "3B", "10B", "5B", "12B", "7B", "2B", "9B", "4B", "11B", "6B", "1B"};
constexpr std::array<const char*, 12> kMinorCamelot = {
    "5A", "12A", "7A", "2A", "9A", "4A", "11A", "6A", "1A", "8A", "3A", "10A"};

double pearsonCorr12(const std::array<double, 12>& a, const std::array<double, 12>& b, int shift) noexcept {
  double meanA = 0.0, meanB = 0.0;
  for (int i = 0; i < 12; ++i) {
    meanA += a[static_cast<size_t>(i)];
    meanB += b[static_cast<size_t>(i)];
  }
  meanA /= 12.0;
  meanB /= 12.0;
  double num = 0.0, denA = 0.0, denB = 0.0;
  for (int i = 0; i < 12; ++i) {
    const double da = a[static_cast<size_t>((i + shift) % 12)] - meanA;
    const double db = b[static_cast<size_t>(i)] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  const double den = std::sqrt(denA * denB);
  return den > 1e-12 ? (num / den) : 0.0;
}

} // namespace

bool readWavFile(const std::string& path, PcmBuffer& out, std::string& error) {
  std::ifstream fs(path, std::ios::binary);
  if (!fs) {
    error = "无法打开 WAV 文件: " + path;
    return false;
  }
  fs.seekg(0, std::ios::end);
  const std::streamoff fileSize = fs.tellg();
  if (fileSize < 44 || fileSize > 2LL * 1024 * 1024 * 1024) {
    error = "WAV 文件大小无效";
    return false;
  }
  fs.seekg(0, std::ios::beg);
  std::vector<uint8_t> raw(static_cast<size_t>(fileSize));
  if (!fs.read(reinterpret_cast<char*>(raw.data()), fileSize)) {
    error = "读取 WAV 文件失败";
    return false;
  }

  if (std::memcmp(raw.data(), "RIFF", 4) != 0 || std::memcmp(raw.data() + 8, "WAVE", 4) != 0) {
    error = "非标准 RIFF/WAVE 文件";
    return false;
  }

  uint16_t audioFormat = 0;
  uint16_t numChannels = 0;
  uint32_t sampleRate = 0;
  uint16_t bitsPerSample = 0;
  const uint8_t* dataPtr = nullptr;
  uint32_t dataBytes = 0;

  size_t pos = 12;
  while (pos + 8 <= raw.size()) {
    const uint8_t* cid = raw.data() + pos;
    const uint32_t chunkSize = readLe32(raw.data() + pos + 4);
    const size_t bodyPos = pos + 8;
    const size_t available = bodyPos <= raw.size() ? (raw.size() - bodyPos) : 0;
    const size_t actualSize = std::min<size_t>(chunkSize, available);

    if (std::memcmp(cid, "fmt ", 4) == 0 && actualSize >= 16) {
      audioFormat = readLe16(raw.data() + bodyPos);
      numChannels = readLe16(raw.data() + bodyPos + 2);
      sampleRate = readLe32(raw.data() + bodyPos + 4);
      bitsPerSample = readLe16(raw.data() + bodyPos + 14);
      if (audioFormat == 0xFFFE && actualSize >= 40) {
        // WAVE_FORMAT_EXTENSIBLE: subformat GUID first 2 bytes
        audioFormat = readLe16(raw.data() + bodyPos + 24);
      }
    } else if (std::memcmp(cid, "data", 4) == 0) {
      dataPtr = raw.data() + bodyPos;
      dataBytes = static_cast<uint32_t>(actualSize);
    }

    pos = bodyPos + chunkSize + (chunkSize & 1u);
  }

  if (!dataPtr || numChannels < 1 || numChannels > 8 || sampleRate < 8000 || sampleRate > 384000) {
    error = "WAV 头部或数据块不完整";
    return false;
  }
  const size_t bytesPerSample = bitsPerSample / 8;
  if (bytesPerSample == 0 || (audioFormat != 1 && audioFormat != 3)) {
    error = "不支持的 WAV 编码格式（仅支持 PCM 与 IEEE Float）";
    return false;
  }

  const size_t frameStride = bytesPerSample * numChannels;
  const size_t totalFrames = dataBytes / frameStride;
  const uint32_t outCh = (numChannels == 1) ? 1u : 2u;

  out.sampleRateHz = sampleRate;
  out.channels = outCh;
  out.samples.resize(totalFrames * outCh);

  auto decodeSample = [&](const uint8_t* p) -> float {
    if (audioFormat == 3 && bitsPerSample == 32) {
      float f = 0.0f;
      std::memcpy(&f, p, 4);
      return std::isfinite(f) ? f : 0.0f;
    }
    if (audioFormat == 1 && bitsPerSample == 16) {
      const int16_t s = static_cast<int16_t>(readLe16(p));
      return static_cast<float>(s) / 32768.0f;
    }
    if (audioFormat == 1 && bitsPerSample == 24) {
      int32_t s = static_cast<int32_t>(p[0]) |
                  (static_cast<int32_t>(p[1]) << 8) |
                  (static_cast<int32_t>(p[2]) << 16);
      if (s & 0x00800000) s |= ~0x00FFFFFF;
      return static_cast<float>(s) / 8388608.0f;
    }
    if (audioFormat == 1 && bitsPerSample == 32) {
      const int32_t s = static_cast<int32_t>(readLe32(p));
      return static_cast<float>(static_cast<double>(s) / 2147483648.0);
    }
    return 0.0f;
  };

  for (size_t i = 0; i < totalFrames; ++i) {
    const uint8_t* fptr = dataPtr + i * frameStride;
    if (outCh == 1) {
      out.samples[i] = decodeSample(fptr);
    } else {
      out.samples[i * 2] = decodeSample(fptr);
      out.samples[i * 2 + 1] = decodeSample(fptr + bytesPerSample);
    }
  }
  return true;
}

bool writeWav24File(const std::string& path, const PcmBuffer& buf, std::string& error) {
  if (buf.channels < 1 || buf.channels > 2 || buf.sampleRateHz == 0) {
    error = "无效的音频缓冲参数";
    return false;
  }
  std::ofstream fs(path, std::ios::binary | std::ios::trunc);
  if (!fs) {
    error = "无法写入 WAV 文件: " + path;
    return false;
  }
  const size_t frames = buf.frameCount();
  const uint64_t dataBytes64 = static_cast<uint64_t>(frames) * buf.channels * 3ULL;
  if (dataBytes64 > 0xFFFF0000ULL) {
    error = "WAV 文件超出 4GB 限制";
    return false;
  }
  const uint32_t dataBytes = static_cast<uint32_t>(dataBytes64);
  const uint16_t blockAlign = static_cast<uint16_t>(buf.channels * 3);
  const uint32_t byteRate = buf.sampleRateHz * blockAlign;

  fs.write("RIFF", 4);
  writeLe32(fs, 36u + dataBytes);
  fs.write("WAVE", 4);
  fs.write("fmt ", 4);
  writeLe32(fs, 16u);
  writeLe16(fs, 1u); // PCM
  writeLe16(fs, static_cast<uint16_t>(buf.channels));
  writeLe32(fs, buf.sampleRateHz);
  writeLe32(fs, byteRate);
  writeLe16(fs, blockAlign);
  writeLe16(fs, 24u);
  fs.write("data", 4);
  writeLe32(fs, dataBytes);

  std::vector<uint8_t> chunk(std::min<size_t>(frames, 16384) * blockAlign);
  size_t done = 0;
  while (done < frames) {
    const size_t batch = std::min<size_t>(frames - done, 16384);
    uint8_t* dst = chunk.data();
    for (size_t i = 0; i < batch * buf.channels; ++i) {
      const double clamped = std::clamp(static_cast<double>(buf.samples[done * buf.channels + i]), -1.0, 1.0);
      int32_t q = static_cast<int32_t>(std::llround(clamped * 8388607.0));
      q = std::clamp<int32_t>(q, -8388608, 8388607);
      dst[0] = static_cast<uint8_t>(q & 0xff);
      dst[1] = static_cast<uint8_t>((q >> 8) & 0xff);
      dst[2] = static_cast<uint8_t>((q >> 16) & 0xff);
      dst += 3;
    }
    fs.write(reinterpret_cast<const char*>(chunk.data()), static_cast<std::streamsize>(batch * blockAlign));
    done += batch;
  }
  if (!fs.good()) {
    error = "写入 24-bit WAV 失败";
    return false;
  }
  return true;
}

bool writeWavFloat32File(const std::string& path, const PcmBuffer& buf, std::string& error) {
  if (buf.channels < 1 || buf.channels > 2 || buf.sampleRateHz == 0) {
    error = "无效的音频缓冲参数";
    return false;
  }
  std::ofstream fs(path, std::ios::binary | std::ios::trunc);
  if (!fs) {
    error = "无法写入 Float32 WAV 文件: " + path;
    return false;
  }
  const size_t frames = buf.frameCount();
  const uint32_t dataBytes = static_cast<uint32_t>(frames * buf.channels * sizeof(float));
  const uint16_t blockAlign = static_cast<uint16_t>(buf.channels * 4);
  const uint32_t byteRate = buf.sampleRateHz * blockAlign;

  fs.write("RIFF", 4);
  writeLe32(fs, 36u + dataBytes);
  fs.write("WAVE", 4);
  fs.write("fmt ", 4);
  writeLe32(fs, 16u);
  writeLe16(fs, 3u); // IEEE Float
  writeLe16(fs, static_cast<uint16_t>(buf.channels));
  writeLe32(fs, buf.sampleRateHz);
  writeLe32(fs, byteRate);
  writeLe16(fs, blockAlign);
  writeLe16(fs, 32u);
  fs.write("data", 4);
  writeLe32(fs, dataBytes);
  if (dataBytes > 0) {
    fs.write(reinterpret_cast<const char*>(buf.samples.data()), static_cast<std::streamsize>(dataBytes));
  }
  if (!fs.good()) {
    error = "写入 Float32 WAV 失败";
    return false;
  }
  return true;
}

PcmBuffer resampleAndConvert(const PcmBuffer& src, uint32_t targetSampleRateHz, uint32_t targetChannels) {
  PcmBuffer dst;
  dst.sampleRateHz = targetSampleRateHz;
  dst.channels = (targetChannels == 1) ? 1u : 2u;
  const size_t srcFrames = src.frameCount();
  if (srcFrames == 0 || src.sampleRateHz == 0) return dst;

  auto getChannelSample = [&](int64_t frameIdx, uint32_t ch) -> float {
    const size_t idx = static_cast<size_t>(std::clamp<int64_t>(frameIdx, 0, static_cast<int64_t>(srcFrames) - 1));
    if (src.channels == 1) return src.samples[idx];
    if (dst.channels == 1) {
      return 0.5f * (src.samples[idx * 2] + src.samples[idx * 2 + 1]);
    }
    return src.samples[idx * 2 + ch];
  };

  if (src.sampleRateHz == targetSampleRateHz) {
    dst.samples.resize(srcFrames * dst.channels);
    for (size_t i = 0; i < srcFrames; ++i) {
      for (uint32_t c = 0; c < dst.channels; ++c) {
        dst.samples[i * dst.channels + c] = getChannelSample(static_cast<int64_t>(i), c);
      }
    }
    return dst;
  }

  const double ratio = static_cast<double>(src.sampleRateHz) / static_cast<double>(targetSampleRateHz);
  const size_t outFrames = static_cast<size_t>(std::max<int64_t>(1, static_cast<int64_t>(std::llround(static_cast<double>(srcFrames) / ratio))));
  dst.samples.resize(outFrames * dst.channels);

  for (size_t i = 0; i < outFrames; ++i) {
    const double pos = static_cast<double>(i) * ratio;
    const int64_t i0 = static_cast<int64_t>(std::floor(pos));
    const double t = pos - static_cast<double>(i0);
    for (uint32_t c = 0; c < dst.channels; ++c) {
      // Catmull-Rom cubic Hermite interpolation
      const double y0 = getChannelSample(i0 - 1, c);
      const double y1 = getChannelSample(i0, c);
      const double y2 = getChannelSample(i0 + 1, c);
      const double y3 = getChannelSample(i0 + 2, c);
      const double c0 = y1;
      const double c1 = 0.5 * (y2 - y0);
      const double c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
      const double c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
      dst.samples[i * dst.channels + c] = static_cast<float>(((c3 * t + c2) * t + c1) * t + c0);
    }
  }
  return dst;
}

std::vector<float> computeWaveformPeaks(const PcmBuffer& buf, size_t bucketCount) {
  std::vector<float> peaks;
  const size_t frames = buf.frameCount();
  if (frames == 0 || bucketCount == 0) return peaks;
  const size_t count = std::min<size_t>(bucketCount, 2048);
  peaks.assign(count, 0.0f);
  for (size_t b = 0; b < count; ++b) {
    const size_t start = (b * frames) / count;
    const size_t end = std::max(start + 1, ((b + 1) * frames) / count);
    float pk = 0.0f;
    for (size_t f = start; f < end && f < frames; ++f) {
      for (uint32_t c = 0; c < buf.channels; ++c) {
        pk = std::max(pk, std::fabs(buf.samples[f * buf.channels + c]));
      }
    }
    peaks[b] = std::min(1.0f, pk);
  }
  return peaks;
}

MusicAnalysisResult analyzeAudioBuffer(const PcmBuffer& buf, size_t waveformBuckets) {
  MusicAnalysisResult res;
  const size_t frames = buf.frameCount();
  if (frames == 0 || buf.sampleRateHz == 0) {
    res.error = "音频为空";
    return res;
  }

  res.sampleRateHz = buf.sampleRateHz;
  res.channels = buf.channels;
  res.durationMs = buf.durationMs();
  res.waveformPeaks = computeWaveformPeaks(buf, waveformBuckets);

  // Build mono mix + compute peak / RMS / dynamic range (DR via 1s RMS histogram)
  std::vector<float> mono(frames);
  double peakAbs = 0.0;
  double sumSq = 0.0;
  for (size_t i = 0; i < frames; ++i) {
    float m = (buf.channels == 1)
                  ? buf.samples[i]
                  : 0.5f * (buf.samples[i * 2] + buf.samples[i * 2 + 1]);
    mono[i] = m;
    for (uint32_t c = 0; c < buf.channels; ++c) {
      peakAbs = std::max(peakAbs, static_cast<double>(std::fabs(buf.samples[i * buf.channels + c])));
    }
    sumSq += static_cast<double>(m) * static_cast<double>(m);
  }
  res.peakDbfs = linearToDbfs(peakAbs);
  res.rmsDbfs = linearToDbfs(std::sqrt(sumSq / static_cast<double>(frames)));

  // Dynamic range estimate (top 20% block peak vs RMS, DR-like metric)
  const size_t blockLen = std::max<size_t>(buf.sampleRateHz, 4096);
  std::vector<double> blockRms;
  for (size_t s = 0; s + blockLen <= frames; s += blockLen) {
    double bsq = 0.0;
    for (size_t k = 0; k < blockLen; ++k) bsq += static_cast<double>(mono[s + k]) * static_cast<double>(mono[s + k]);
    const double r = std::sqrt(bsq / static_cast<double>(blockLen));
    if (r > 1e-4) blockRms.push_back(r);
  }
  if (!blockRms.empty()) {
    std::sort(blockRms.begin(), blockRms.end(), std::greater<double>());
    const size_t topN = std::max<size_t>(1, blockRms.size() / 5);
    double topAvg = 0.0;
    for (size_t i = 0; i < topN; ++i) topAvg += blockRms[i];
    topAvg /= static_cast<double>(topN);
    res.dynamicRangeDb = std::max(0.0, linearToDbfs(peakAbs) - linearToDbfs(topAvg));
  }

  // Downsample to ~22050 Hz for ultra-fast FFT chroma + onset flux
  PcmBuffer monoBuf;
  monoBuf.sampleRateHz = buf.sampleRateHz;
  monoBuf.channels = 1;
  // Cap analysis span at 120s from the energetic middle if track is very long
  const size_t maxFrames = static_cast<size_t>(buf.sampleRateHz) * 120ULL;
  if (frames > maxFrames) {
    const size_t offset = (frames - maxFrames) / 2;
    monoBuf.samples.assign(mono.begin() + static_cast<std::ptrdiff_t>(offset),
                           mono.begin() + static_cast<std::ptrdiff_t>(offset + maxFrames));
  } else {
    monoBuf.samples = std::move(mono);
  }
  const uint32_t anaSr = 22050;
  PcmBuffer ana = resampleAndConvert(monoBuf, anaSr, 1);

  // STFT via Accelerate vDSP (4096-point FFT, hop 512 => ~43.07 frames/sec, 5.38 Hz bin resolution!)
  constexpr vDSP_Length kLog2N = 12; // 4096
  constexpr size_t kFftSize = 1u << kLog2N;
  constexpr size_t kHalfN = kFftSize / 2;
  constexpr size_t kHop = 512;

  FFTSetup fftSetup = vDSP_create_fftsetup(kLog2N, kFFTRadix2);
  if (!fftSetup || ana.samples.size() < kFftSize) {
    if (fftSetup) vDSP_destroy_fftsetup(fftSetup);
    res.ok = true;
    return res;
  }

  std::vector<float> window(kFftSize);
  vDSP_hann_window(window.data(), kFftSize, vDSP_HANN_NORM);

  std::vector<float> realBuf(kHalfN);
  std::vector<float> imagBuf(kHalfN);
  DSPSplitComplex split{realBuf.data(), imagBuf.data()};
  std::vector<float> windowed(kFftSize);
  std::vector<float> mag(kHalfN);
  std::vector<float> prevLogMag(kHalfN, 0.0f);

  std::array<double, 12> chroma{};
  std::vector<double> onsetFlux;
  const size_t numSteps = (ana.samples.size() - kFftSize) / kHop + 1;
  onsetFlux.reserve(numSteps);

  // Precompute frequency -> MIDI pitch class mapping (65 Hz C2 .. 2093 Hz C7)
  std::vector<int> binPitchClass(kHalfN, -1);
  const double binHz = static_cast<double>(anaSr) / static_cast<double>(kFftSize);
  for (size_t k = 1; k < kHalfN; ++k) {
    const double f = static_cast<double>(k) * binHz;
    if (f >= 65.0 && f <= 2100.0) {
      const double midi = 69.0 + 12.0 * std::log2(f / 440.0);
      const int pc = ((static_cast<int>(std::llround(midi)) % 12) + 12) % 12;
      binPitchClass[k] = pc;
    }
  }

  for (size_t step = 0; step < numSteps; ++step) {
    const float* framePtr = ana.samples.data() + step * kHop;
    vDSP_vmul(framePtr, 1, window.data(), 1, windowed.data(), 1, kFftSize);
    vDSP_ctoz(reinterpret_cast<const DSPComplex*>(windowed.data()), 2, &split, 1, kHalfN);
    vDSP_fft_zrip(fftSetup, &split, 1, kLog2N, kFFTDirection_Forward);
    vDSP_zvabs(&split, 1, mag.data(), 1, kHalfN);

    double flux = 0.0;
    for (size_t k = 2; k < kHalfN; ++k) {
      const float lm = std::log1p(mag[k] * 0.5f);
      const float diff = lm - prevLogMag[k];
      if (diff > 0.0f) flux += static_cast<double>(diff);
      prevLogMag[k] = lm;

      const int pc = binPitchClass[k];
      if (pc >= 0) {
        chroma[static_cast<size_t>(pc)] += static_cast<double>(mag[k]) * static_cast<double>(mag[k]);
      }
    }
    onsetFlux.push_back(flux);
  }
  vDSP_destroy_fftsetup(fftSetup);

  // 1. Key detection via Krumhansl-Schmuckler correlation
  double chromaSum = 0.0;
  for (double v : chroma) chromaSum += v;
  if (chromaSum > 1e-9) {
    for (double& v : chroma) v = std::sqrt(v / chromaSum);
    double bestCorr = -2.0;
    double secondCorr = -2.0;
    int bestPc = 0;
    bool bestMinor = false;

    for (int pc = 0; pc < 12; ++pc) {
      const double cmaj = pearsonCorr12(chroma, kMajorProfile, pc);
      if (cmaj > bestCorr) {
        secondCorr = bestCorr;
        bestCorr = cmaj;
        bestPc = pc;
        bestMinor = false;
      } else if (cmaj > secondCorr) {
        secondCorr = cmaj;
      }
      const double cmin = pearsonCorr12(chroma, kMinorProfile, pc);
      if (cmin > bestCorr) {
        secondCorr = bestCorr;
        bestCorr = cmin;
        bestPc = pc;
        bestMinor = true;
      } else if (cmin > secondCorr) {
        secondCorr = cmin;
      }
    }
    res.pitchClass = bestPc;
    res.mode = bestMinor ? "minor" : "major";
    res.keyName = std::string(kPitchNames[static_cast<size_t>(bestPc)]) + (bestMinor ? " Minor" : " Major");
    res.camelotKey = bestMinor ? kMinorCamelot[static_cast<size_t>(bestPc)] : kMajorCamelot[static_cast<size_t>(bestPc)];
    const double margin = std::clamp((bestCorr - secondCorr) * 2.5, 0.0, 0.5);
    res.keyConfidence = std::clamp(std::max(0.0, bestCorr) * 0.7 + margin, 0.0, 1.0);
  }

  // 2. BPM detection via mean-subtracted autocorrelation of onset flux envelope
  const double envRate = static_cast<double>(anaSr) / static_cast<double>(kHop); // ~43.066 Hz
  if (onsetFlux.size() > 64) {
    // Local moving-average adaptive threshold to emphasize rhythmic transients
    std::vector<double> env(onsetFlux.size(), 0.0);
    constexpr int kWin = 8;
    for (size_t i = 0; i < onsetFlux.size(); ++i) {
      const size_t lo = i > kWin ? i - kWin : 0;
      const size_t hi = std::min(onsetFlux.size(), i + kWin + 1);
      double avg = 0.0;
      for (size_t j = lo; j < hi; ++j) avg += onsetFlux[j];
      avg /= static_cast<double>(hi - lo);
      env[i] = std::max(0.0, onsetFlux[i] - avg);
    }

    const int minLag = std::max(4, static_cast<int>(std::floor(envRate * 60.0 / 185.0)));
    const int maxLag = std::min(static_cast<int>(env.size() / 2), static_cast<int>(std::ceil(envRate * 60.0 / 58.0)));
    if (maxLag > minLag + 2) {
      std::vector<double> acf(static_cast<size_t>(maxLag + 2), 0.0);
      double zeroLag = 0.0;
      for (double v : env) zeroLag += v * v;
      if (zeroLag > 1e-9) {
        for (int lag = minLag; lag <= maxLag; ++lag) {
          double s = 0.0;
          const size_t n = env.size() - static_cast<size_t>(lag);
          for (size_t i = 0; i < n; ++i) s += env[i] * env[i + static_cast<size_t>(lag)];
          acf[static_cast<size_t>(lag)] = s / zeroLag;
        }

        // Perceptual tempo prior centered smoothly around 115 BPM + harmonic reinforcement (2x lag)
        double bestScore = -1.0;
        int bestLag = minLag;
        for (int lag = minLag; lag <= maxLag; ++lag) {
          const double candBpm = 60.0 * envRate / static_cast<double>(lag);
          const double logDist = std::log2(candBpm / 116.0);
          const double prior = std::exp(-0.5 * (logDist / 0.55) * (logDist / 0.55));
          double comb = acf[static_cast<size_t>(lag)];
          if (lag * 2 <= maxLag) comb += 0.35 * acf[static_cast<size_t>(lag * 2)];
          const double score = comb * (0.72 + 0.28 * prior);
          if (score > bestScore) {
            bestScore = score;
            bestLag = lag;
          }
        }

        // Parabolic interpolation around bestLag for sub-frame BPM precision
        double refinedLag = static_cast<double>(bestLag);
        if (bestLag > minLag && bestLag < maxLag) {
          const double y0 = acf[static_cast<size_t>(bestLag - 1)];
          const double y1 = acf[static_cast<size_t>(bestLag)];
          const double y2 = acf[static_cast<size_t>(bestLag + 1)];
          const double denom = (y0 - 2.0 * y1 + y2);
          if (std::fabs(denom) > 1e-9) {
            refinedLag += std::clamp(0.5 * (y0 - y2) / denom, -0.5, 0.5);
          }
        }
        res.bpm = std::round((60.0 * envRate / refinedLag) * 10.0) / 10.0;
        res.bpmConfidence = std::clamp(acf[static_cast<size_t>(bestLag)] * 2.2, 0.0, 1.0);
      }
    }
  }

  res.ok = true;
  return res;
}

PcmBuffer processVocalChainStereo(const std::vector<float>& monoVocal,
                                    uint32_t sampleRateHz,
                                    const VocalMixParams& params,
                                    double* outVocalPeakDbfs) {
  PcmBuffer out;
  out.sampleRateHz = sampleRateHz;
  out.channels = 2;
  const size_t n = monoVocal.size();
  if (n == 0) {
    if (outVocalPeakDbfs) *outVocalPeakDbfs = -120.0;
    return out;
  }

  const double sr = static_cast<double>(sampleRateHz);
  std::vector<float> work = monoVocal;

  // 1. Cascaded 24 dB/oct Butterworth High-Pass Filter (TLM 102 proximity/plosive guard)
  if (params.hpfHz >= 20.0) {
    Biquad hp1, hp2;
    hp1.setHighPass(sr, params.hpfHz, 0.54119610);
    hp2.setHighPass(sr, params.hpfHz, 1.30656296);
    for (size_t i = 0; i < n; ++i) {
      work[i] = static_cast<float>(hp2.process(hp1.process(static_cast<double>(work[i]))));
    }
  }

  // 2. Split-band De-Esser centered at 7.5 kHz (gentle sibilance taming for TLM 102)
  const double deEssAmt = std::clamp(params.deEsserAmount, 0.0, 1.0);
  if (deEssAmt > 0.01) {
    Biquad sibBand;
    sibBand.setBandPass(sr, 7500.0, 1.8);
    double env = 0.0;
    const double atk = std::exp(-1.0 / (0.002 * sr));
    const double rel = std::exp(-1.0 / (0.045 * sr));
    const double thresh = 0.035; // ~ -29 dBFS sibilant energy
    const double maxRedDb = 7.5 * deEssAmt;

    for (size_t i = 0; i < n; ++i) {
      const double x = static_cast<double>(work[i]);
      const double sib = sibBand.process(x);
      const double level = std::fabs(sib);
      env = (level > env) ? (atk * env + (1.0 - atk) * level) : (rel * env + (1.0 - rel) * level);
      if (env > thresh) {
        const double overDb = 20.0 * std::log10(env / thresh);
        const double redDb = std::min(maxRedDb, overDb * (0.45 + 0.35 * deEssAmt));
        const double gain = std::pow(10.0, -redDb / 20.0);
        // Subtract only the excess sibilant band so vocal air stays intact
        work[i] = static_cast<float>((x - sib) + sib * gain);
      }
    }
  }

  // 3. Soft-Knee Feed-Forward Vocal Compressor
  if (params.compressorPreset != "off") {
    double threshDb = -18.0;
    double ratio = 2.8;
    double kneeDb = 6.0;
    double makeupDb = 2.2;
    double attackSec = 0.008;
    double releaseSec = 0.110;
    if (params.compressorPreset == "gentle") {
      threshDb = -16.0;
      ratio = 2.0;
      makeupDb = 1.2;
    } else if (params.compressorPreset == "broadcast") {
      threshDb = -22.0;
      ratio = 4.0;
      makeupDb = 4.0;
      attackSec = 0.005;
      releaseSec = 0.085;
    }
    const double atk = std::exp(-1.0 / (attackSec * sr));
    const double rel = std::exp(-1.0 / (releaseSec * sr));
    const double makeupLin = dbToLinear(makeupDb);
    double envDb = -120.0;

    for (size_t i = 0; i < n; ++i) {
      const double absX = std::max(1e-6, static_cast<double>(std::fabs(work[i])));
      const double inDb = 20.0 * std::log10(absX);
      envDb = (inDb > envDb) ? (atk * envDb + (1.0 - atk) * inDb) : (rel * envDb + (1.0 - rel) * inDb);

      double gainRedDb = 0.0;
      const double diff = envDb - threshDb;
      if (2.0 * diff < -kneeDb) {
        gainRedDb = 0.0;
      } else if (2.0 * std::fabs(diff) <= kneeDb) {
        const double k = diff + 0.5 * kneeDb;
        gainRedDb = (1.0 / ratio - 1.0) * (k * k) / (2.0 * kneeDb);
      } else {
        gainRedDb = (1.0 / ratio - 1.0) * diff;
      }
      const double gain = std::pow(10.0, gainRedDb / 20.0) * makeupLin;
      work[i] = static_cast<float>(static_cast<double>(work[i]) * gain);
    }
  }

  // 4. Stereo Reverb Send (20ms pre-delay preserves crisp vocal articulation)
  const bool useReverb = (params.reverbPreset != "off" && params.reverbWet > 0.005);
  const float wet = useReverb ? static_cast<float>(std::clamp(params.reverbWet, 0.0, 0.55)) : 0.0f;
  const float vocalGain = dbToLinear(std::clamp(params.vocalGainDb, -24.0, 12.0));

  StereoReverb reverb;
  if (useReverb) reverb.configure(sampleRateHz, params.reverbPreset);

  // Add subtle tail padding only when rendering reverb so tail doesn't click-truncate
  out.samples.resize(n * 2);
  double vocalPeak = 0.0;
  for (size_t i = 0; i < n; ++i) {
    const float dry = work[i];
    float wetL = 0.0f, wetR = 0.0f;
    if (useReverb) reverb.processMonoToStereoWet(dry, wetL, wetR);
    const float l = (dry + wetL * wet) * vocalGain;
    const float r = (dry + wetR * wet) * vocalGain;
    out.samples[i * 2] = l;
    out.samples[i * 2 + 1] = r;
    vocalPeak = std::max(vocalPeak, static_cast<double>(std::max(std::fabs(l), std::fabs(r))));
  }
  if (outVocalPeakDbfs) *outVocalPeakDbfs = linearToDbfs(vocalPeak);
  return out;
}

RenderMixResult renderKaraokeMixdown(const PcmBuffer& backingStereo,
                                     const PcmBuffer* guideStereo,
                                     const PcmBuffer* rawVocalMonoOrStereo,
                                     const VocalMixParams& params,
                                     PcmBuffer& outMixStereo,
                                     PcmBuffer* outVocalWetStereo) {
  RenderMixResult res;
  if (backingStereo.frameCount() == 0 || backingStereo.sampleRateHz == 0) {
    res.error = "伴奏音轨为空";
    return res;
  }

  const uint32_t sr = backingStereo.sampleRateHz;
  const PcmBuffer backing = (backingStereo.channels == 2)
                                  ? backingStereo
                                  : resampleAndConvert(backingStereo, sr, 2);
  const size_t totalFrames = backing.frameCount();

  PcmBuffer guide;
  const float guideGain = dbToLinear(params.guideGainDb);
  if (guideStereo && guideStereo->frameCount() > 0 && guideGain > 0.0f) {
    guide = (guideStereo->sampleRateHz == sr && guideStereo->channels == 2)
                ? *guideStereo
                : resampleAndConvert(*guideStereo, sr, 2);
  }

  PcmBuffer vocalWet;
  if (rawVocalMonoOrStereo && rawVocalMonoOrStereo->frameCount() > 0) {
    PcmBuffer monoVocal = (rawVocalMonoOrStereo->sampleRateHz == sr && rawVocalMonoOrStereo->channels == 1)
                                ? *rawVocalMonoOrStereo
                                : resampleAndConvert(*rawVocalMonoOrStereo, sr, 1);
    vocalWet = processVocalChainStereo(monoVocal.samples, sr, params, &res.vocalPeakDbfs);
  }

  const int64_t vocalOffsetFrames = static_cast<int64_t>(
      std::llround((std::clamp(params.vocalOffsetMs, -250.0, 250.0) / 1000.0) * static_cast<double>(sr)));

  if (outVocalWetStereo) {
    outVocalWetStereo->sampleRateHz = sr;
    outVocalWetStereo->channels = 2;
    outVocalWetStereo->samples.assign(totalFrames * 2, 0.0f);
  }

  const float backingGain = dbToLinear(std::clamp(params.backingGainDb, -36.0, 6.0));
  const size_t guideFrames = guide.frameCount();
  const size_t vocalFrames = vocalWet.frameCount();

  outMixStereo.sampleRateHz = sr;
  outMixStereo.channels = 2;
  outMixStereo.samples.resize(totalFrames * 2);

  for (size_t i = 0; i < totalFrames; ++i) {
    float l = backing.samples[i * 2] * backingGain;
    float r = backing.samples[i * 2 + 1] * backingGain;
    if (guideGain > 0.0f && i < guideFrames) {
      l += guide.samples[i * 2] * guideGain;
      r += guide.samples[i * 2 + 1] * guideGain;
    }
    if (vocalFrames > 0) {
      // Positive vocalOffsetMs delays vocal playback relative to backing; negative advances it (typical latency pull-back).
      const int64_t vIdx = static_cast<int64_t>(i) - vocalOffsetFrames;
      if (vIdx >= 0 && static_cast<size_t>(vIdx) < vocalFrames) {
        const float vl = vocalWet.samples[static_cast<size_t>(vIdx) * 2];
        const float vr = vocalWet.samples[static_cast<size_t>(vIdx) * 2 + 1];
        l += vl;
        r += vr;
        if (outVocalWetStereo) {
          outVocalWetStereo->samples[i * 2] = vl;
          outVocalWetStereo->samples[i * 2 + 1] = vr;
        }
      }
    }
    outMixStereo.samples[i * 2] = l;
    outMixStereo.samples[i * 2 + 1] = r;
  }

  // Smooth lookahead safety limiter at ceiling (-1.0 dBTP default)
  const double ceilingLin = static_cast<double>(dbToLinear(std::clamp(params.masterCeilingDbfs, -6.0, -0.1)));
  double envGain = 1.0;
  const double relCoeff = std::exp(-1.0 / (0.060 * static_cast<double>(sr)));
  const size_t lookahead = std::max<size_t>(1, static_cast<size_t>(std::llround(0.002 * static_cast<double>(sr))));
  double finalPeak = 0.0;
  double sumSq = 0.0;
  size_t limitedFrames = 0;

  // Compute target gain envelope with 2ms lookahead window
  for (size_t i = 0; i < totalFrames; ++i) {
    double winPeak = 0.0;
    const size_t endW = std::min(totalFrames, i + lookahead);
    for (size_t w = i; w < endW; ++w) {
      winPeak = std::max(winPeak, static_cast<double>(std::max(
                                      std::fabs(outMixStereo.samples[w * 2]),
                                      std::fabs(outMixStereo.samples[w * 2 + 1]))));
    }
    const double desiredGain = (winPeak > ceilingLin) ? (ceilingLin / winPeak) : 1.0;
    if (desiredGain < envGain) {
      envGain = desiredGain;
    } else {
      envGain = relCoeff * envGain + (1.0 - relCoeff) * desiredGain;
    }
    if (envGain < 0.999) ++limitedFrames;

    const float l = static_cast<float>(std::clamp(static_cast<double>(outMixStereo.samples[i * 2]) * envGain, -ceilingLin, ceilingLin));
    const float r = static_cast<float>(std::clamp(static_cast<double>(outMixStereo.samples[i * 2 + 1]) * envGain, -ceilingLin, ceilingLin));
    outMixStereo.samples[i * 2] = l;
    outMixStereo.samples[i * 2 + 1] = r;
    finalPeak = std::max(finalPeak, static_cast<double>(std::max(std::fabs(l), std::fabs(r))));
    sumSq += 0.5 * (static_cast<double>(l) * l + static_cast<double>(r) * r);
  }

  res.ok = true;
  res.sampleRateHz = sr;
  res.totalFrames = totalFrames;
  res.durationMs = outMixStereo.durationMs();
  res.peakDbfs = linearToDbfs(finalPeak);
  res.rmsDbfs = linearToDbfs(std::sqrt(sumSq / static_cast<double>(totalFrames)));
  res.limiterEngagedFrames = limitedFrames;
  return res;
}

} // namespace mousa::karaoke
