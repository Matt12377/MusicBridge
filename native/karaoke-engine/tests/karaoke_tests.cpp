#include "../coreaudio_duplex.hpp"
#include "../karaoke_dsp.hpp"

#include <atomic>
#include <cassert>
#include <cmath>
#include <cstdio>
#include <filesystem>
#include <iostream>
#include <thread>
#include <vector>

using namespace mousa::karaoke;

namespace {

constexpr double kPi = 3.14159265358979323846;

void testWavRoundTrip() {
  PcmBuffer src;
  src.sampleRateHz = 48000;
  src.channels = 2;
  src.samples.resize(4800 * 2);
  for (size_t i = 0; i < 4800; ++i) {
    src.samples[i * 2] = static_cast<float>(0.5 * std::sin(2.0 * kPi * 440.0 * static_cast<double>(i) / 48000.0));
    src.samples[i * 2 + 1] = static_cast<float>(0.3 * std::cos(2.0 * kPi * 880.0 * static_cast<double>(i) / 48000.0));
  }
  const std::string tmpPath = (std::filesystem::temp_directory_path() / "mousa_karaoke_test_24bit.wav").string();
  std::string err;
  assert(writeWav24File(tmpPath, src, err));

  PcmBuffer dst;
  assert(readWavFile(tmpPath, dst, err));
  assert(dst.sampleRateHz == 48000);
  assert(dst.channels == 2);
  assert(dst.frameCount() == 4800);
  double maxDiff = 0.0;
  for (size_t i = 0; i < src.samples.size(); ++i) {
    maxDiff = std::max(maxDiff, std::fabs(static_cast<double>(src.samples[i] - dst.samples[i])));
  }
  assert(maxDiff < 1e-5);
  std::filesystem::remove(tmpPath);
  std::cout << "[PASS] testWavRoundTrip (maxDiff=" << maxDiff << ")\n";
}

void testBpmAndKeyDetection() {
  // Synthesize 12 seconds of a 120 BPM rhythmic C Major chord progression (C4 + E4 + G4 + C5)
  const uint32_t sr = 48000;
  const size_t totalFrames = sr * 12;
  PcmBuffer buf;
  buf.sampleRateHz = sr;
  buf.channels = 2;
  buf.samples.assign(totalFrames * 2, 0.0f);

  const double beatSec = 60.0 / 120.0; // 0.5s
  const double freqs[4] = {261.6256, 329.6276, 391.9954, 523.2511}; // C major triad + octave
  for (size_t i = 0; i < totalFrames; ++i) {
    const double t = static_cast<double>(i) / static_cast<double>(sr);
    const double phaseInBeat = std::fmod(t, beatSec);
    // Sharp percussive attack + exponential decay every 0.5s
    const double env = std::exp(-phaseInBeat * 14.0);
    double s = 0.0;
    for (double f : freqs) s += 0.18 * std::sin(2.0 * kPi * f * t);
    // Add crisp percussive transient burst on beat
    const double click = (phaseInBeat < 0.015) ? (0.35 * std::sin(2.0 * kPi * 1600.0 * phaseInBeat) * (1.0 - phaseInBeat / 0.015)) : 0.0;
    const float val = static_cast<float>(s * (0.25 + 0.75 * env) + click);
    buf.samples[i * 2] = val;
    buf.samples[i * 2 + 1] = val;
  }

  const MusicAnalysisResult r = analyzeAudioBuffer(buf, 120);
  assert(r.ok);
  assert(std::fabs(r.bpm - 120.0) <= 2.5);
  assert(r.keyName == "C Major");
  assert(r.camelotKey == "8B");
  assert(r.waveformPeaks.size() == 120);
  std::cout << "[PASS] testBpmAndKeyDetection (bpm=" << r.bpm << ", key=" << r.keyName << ", conf=" << r.keyConfidence << ")\n";
}

void testVocalDspAndLimiter() {
  const uint32_t sr = 48000;
  const size_t n = sr * 2;
  // 1. HPF test: 35Hz rumble vs 1kHz tone
  std::vector<float> rumble(n), tone(n);
  for (size_t i = 0; i < n; ++i) {
    const double t = static_cast<double>(i) / sr;
    rumble[i] = static_cast<float>(0.5 * std::sin(2.0 * kPi * 35.0 * t));
    tone[i] = static_cast<float>(0.5 * std::sin(2.0 * kPi * 1000.0 * t));
  }
  VocalMixParams p;
  p.hpfHz = 100.0;
  p.deEsserAmount = 0.0;
  p.compressorPreset = "off";
  p.reverbPreset = "off";
  p.vocalGainDb = 0.0;

  double rumblePeak = 0.0, tonePeak = 0.0;
  (void)processVocalChainStereo(rumble, sr, p, &rumblePeak);
  (void)processVocalChainStereo(tone, sr, p, &tonePeak);
  assert(tonePeak - rumblePeak > 14.0); // 24 dB/oct HPF at 100Hz heavily attenuates 35Hz!

  // 2. Mixdown alignment + master ceiling limiter test
  PcmBuffer backing;
  backing.sampleRateHz = sr;
  backing.channels = 2;
  backing.samples.assign(sr * 2, 0.0f);
  for (size_t i = 0; i < sr; ++i) {
    const float b = static_cast<float>(0.85 * std::sin(2.0 * kPi * 300.0 * static_cast<double>(i) / sr));
    backing.samples[i * 2] = b;
    backing.samples[i * 2 + 1] = b;
  }

  PcmBuffer vocal;
  vocal.sampleRateHz = sr;
  vocal.channels = 1;
  vocal.samples.assign(sr, 0.0f);
  vocal.samples[sr / 2] = 0.95f; // Impulse at 500ms

  VocalMixParams mp;
  mp.vocalOffsetMs = 25.0; // delay vocal by +25ms -> lands at 525ms
  mp.backingGainDb = 0.0;
  mp.vocalGainDb = 6.0; // intentionally hot to trigger lookahead ceiling limiter
  mp.hpfHz = 0.0;
  mp.deEsserAmount = 0.0;
  mp.compressorPreset = "off";
  mp.reverbPreset = "off";
  mp.masterCeilingDbfs = -1.0;

  PcmBuffer mix, wet;
  const RenderMixResult res = renderKaraokeMixdown(backing, nullptr, &vocal, mp, mix, &wet);
  assert(res.ok);
  assert(res.peakDbfs <= -0.95); // strictly protected below -1.0 dBTP ceiling!
  assert(res.limiterEngagedFrames > 0);

  // Verify wet vocal peak shifted by +25ms (1200 frames -> 25200)
  size_t maxIdx = 0;
  float maxVal = 0.0f;
  for (size_t i = 0; i < wet.frameCount(); ++i) {
    const float a = std::fabs(wet.samples[i * 2]);
    if (a > maxVal) {
      maxVal = a;
      maxIdx = i;
    }
  }
  const size_t expectedIdx = sr / 2 + static_cast<size_t>(sr * 0.025);
  assert(std::abs(static_cast<int>(maxIdx) - static_cast<int>(expectedIdx)) <= 2);
  std::cout << "[PASS] testVocalDspAndLimiter (hpfDiffDb=" << (tonePeak - rumblePeak)
            << ", peakDbfs=" << res.peakDbfs << ", shiftedIdx=" << maxIdx << ")\n";
}

void testCoreAudioEnum() {
  const auto devices = enumerateCoreAudioDevices();
  std::cout << "[PASS] testCoreAudioEnum (devices=" << devices.size() << ")\n";
}

void testConcurrentReloadVocalAuditionNoUaf() {
  constexpr uint32_t kSr = 48000;
  constexpr size_t kBackingFrames = 48000 * 4;
  PcmBuffer backing;
  backing.sampleRateHz = kSr;
  backing.channels = 2;
  backing.samples.assign(kBackingFrames * 2, 0.0f);

  KaraokeDuplexSession session;
  session.setBackingGain(0.0);
  session.setVocalGain(1.0);
  session.loadBuffersForTest(std::move(backing), kSr);
  session.setStateForTest(SessionState::Playing, 0);

  // 提前写两个临时 WAV 文件以同时压测真实 reloadVocalAudition 磁盘路径与内存换槽路径
  const std::string wavA = (std::filesystem::temp_directory_path() / "mousa_karaoke_rcu_a.wav").string();
  const std::string wavB = (std::filesystem::temp_directory_path() / "mousa_karaoke_rcu_b.wav").string();
  {
    PcmBuffer a;
    a.sampleRateHz = kSr;
    a.channels = 2;
    a.samples.assign(8192 * 2, 0.25f);
    std::string err;
    assert(writeWav24File(wavA, a, err));

    PcmBuffer b;
    b.sampleRateHz = kSr;
    b.channels = 2;
    b.samples.assign(16384 * 2, -0.35f);
    assert(writeWav24File(wavB, b, err));
  }

  std::atomic<bool> stopRt{false};
  std::atomic<uint64_t> callbacksRun{0};
  std::atomic<bool> sawCorruption{false};

  // RT 模拟线程高频反复调用 processOutputCallback 读取试听人声槽位
  std::thread rtThread([&]() {
    std::vector<float> outBuf(256 * 2, 0.0f);
    AudioBufferList abl{};
    abl.mNumberBuffers = 1;
    abl.mBuffers[0].mNumberChannels = 2;
    abl.mBuffers[0].mData = outBuf.data();
    abl.mBuffers[0].mDataByteSize = static_cast<UInt32>(outBuf.size() * sizeof(float));

    while (!stopRt.load(std::memory_order_acquire)) {
      session.setStateForTest(SessionState::Playing, 128);
      session.invokeOutputCallbackForTest(&abl);
      for (float s : outBuf) {
        if (!std::isfinite(s) || std::fabs(s) > 0.6f) {
          sawCorruption.store(true, std::memory_order_release);
        }
      }
      callbacksRun.fetch_add(1, std::memory_order_relaxed);
    }
  });

  // 写线程高频并发切换不同长度/幅值的人声试听缓冲（含清空与真实 WAV 重载）
  for (int iter = 0; iter < 150; ++iter) {
    std::string err;
    if (iter % 15 == 0) {
      assert(session.reloadVocalAudition((iter % 30 == 0) ? wavA : wavB, err));
    } else if (iter % 7 == 0) {
      assert(session.reloadVocalAudition("", err));
    } else {
      PcmBuffer next;
      next.sampleRateHz = kSr;
      next.channels = 2;
      const size_t n = 1024 + static_cast<size_t>((iter * 733) % 12000);
      const float val = (iter & 1) ? 0.4f : -0.2f;
      next.samples.assign(n * 2, val);
      assert(session.swapVocalAuditionForTest(std::move(next), err));
    }
  }

  stopRt.store(true, std::memory_order_release);
  rtThread.join();
  std::filesystem::remove(wavA);
  std::filesystem::remove(wavB);

  assert(!sawCorruption.load(std::memory_order_acquire));
  assert(callbacksRun.load(std::memory_order_acquire) > 100);
  std::cout << "[PASS] testConcurrentReloadVocalAuditionNoUaf (callbacks=" << callbacksRun.load() << ")\n";
}

void testSoftwareMonitorSpscFidelity() {
  // 1. 直接压测 MonitorSpscRing：跨容量回绕、欠载归零、trim 丢旧、双线程并发位精确传输
  {
    MonitorSpscRing ring;
    assert(ring.popOrZero() == 0.0f);
    constexpr size_t kTotal = MonitorSpscRing::kCapacity * 3 + 321;
    std::vector<float> produced(kTotal);
    for (size_t i = 0; i < kTotal; ++i) {
      produced[i] = static_cast<float>(std::sin(2.0 * kPi * 1000.0 * static_cast<double>(i) / 48000.0));
    }
    std::vector<float> consumed;
    consumed.reserve(kTotal);

    std::thread prod([&]() {
      size_t sent = 0;
      while (sent < kTotal) {
        const size_t n = ring.pushBlock(produced.data() + sent, std::min<size_t>(256, kTotal - sent), 1);
        sent += n;
        if (n == 0) std::this_thread::yield();
      }
    });
    while (consumed.size() < kTotal) {
      if (ring.available() > 0) {
        consumed.push_back(ring.popOrZero());
      } else {
        std::this_thread::yield();
      }
    }
    prod.join();
    assert(consumed.size() == kTotal);
    for (size_t i = 0; i < kTotal; ++i) {
      assert(consumed[i] == produced[i]);
    }
    assert(ring.popOrZero() == 0.0f);

    // 溢出安全截断 + trim 丢弃最旧样本
    for (size_t i = 0; i < MonitorSpscRing::kCapacity + 128; ++i) {
      const bool ok = ring.push(static_cast<float>(i));
      assert(ok == (i < MonitorSpscRing::kCapacity));
    }
    const size_t dropped = ring.trimToMaxBuffered(16);
    assert(dropped == MonitorSpscRing::kCapacity - 16);
    assert(ring.available() == 16);
    assert(ring.popOrZero() == static_cast<float>(MonitorSpscRing::kCapacity - 16));
  }

  // 2. 端到端通过 KaraokeDuplexSession 输入/输出回调验证 1 kHz 正弦波 + 脉冲监听逐帧保真（绝非 93 Hz 方波！）
  constexpr uint32_t kSr = 48000;
  constexpr size_t kBlock = 512;
  constexpr size_t kBlocks = 8;
  constexpr size_t kTotalFrames = kBlock * kBlocks;
  constexpr float kMonGain = 0.75f;

  PcmBuffer silentBacking;
  silentBacking.sampleRateHz = kSr;
  silentBacking.channels = 2;
  silentBacking.samples.assign(kTotalFrames * 2, 0.0f);

  KaraokeDuplexSession session;
  session.setBackingGain(0.0);
  session.setGuideGain(0.0);
  session.setVocalGain(0.0);
  session.setSoftwareMonitor(true, kMonGain);
  session.loadBuffersForTest(std::move(silentBacking), kSr);
  session.setStateForTest(SessionState::Recording, 0);

  std::vector<float> inputMono(kTotalFrames, 0.0f);
  for (size_t i = 0; i < kTotalFrames; ++i) {
    inputMono[i] = static_cast<float>(0.6 * std::sin(2.0 * kPi * 1000.0 * static_cast<double>(i) / kSr));
  }
  inputMono[123] = 0.9f; // 注入单样本脉冲，验证逐帧精确透传

  std::vector<float> outStereo(kBlock * 2, 0.0f);
  double maxErr = 0.0;
  for (size_t blk = 0; blk < kBlocks; ++blk) {
    AudioBufferList inAbl{};
    inAbl.mNumberBuffers = 1;
    inAbl.mBuffers[0].mNumberChannels = 1;
    inAbl.mBuffers[0].mData = inputMono.data() + blk * kBlock;
    inAbl.mBuffers[0].mDataByteSize = static_cast<UInt32>(kBlock * sizeof(float));

    AudioBufferList outAbl{};
    outAbl.mNumberBuffers = 1;
    outAbl.mBuffers[0].mNumberChannels = 2;
    outAbl.mBuffers[0].mData = outStereo.data();
    outAbl.mBuffers[0].mDataByteSize = static_cast<UInt32>(outStereo.size() * sizeof(float));

    session.invokeInputCallbackForTest(&inAbl);
    session.invokeOutputCallbackForTest(&outAbl);

    for (size_t i = 0; i < kBlock; ++i) {
      const float expected = inputMono[blk * kBlock + i] * kMonGain;
      maxErr = std::max(maxErr, static_cast<double>(std::fabs(outStereo[i * 2] - expected)));
      maxErr = std::max(maxErr, static_cast<double>(std::fabs(outStereo[i * 2 + 1] - expected)));
    }
  }
  assert(maxErr < 1e-6);

  // 3. 验证单声道输出设备监听与欠载归零
  std::vector<float> outMono(kBlock, 1.0f);
  AudioBufferList monoOutAbl{};
  monoOutAbl.mNumberBuffers = 1;
  monoOutAbl.mBuffers[0].mNumberChannels = 1;
  monoOutAbl.mBuffers[0].mData = outMono.data();
  monoOutAbl.mBuffers[0].mDataByteSize = static_cast<UInt32>(outMono.size() * sizeof(float));
  // 此时监听环为空（欠载），输出必须精确为 0.0f
  session.invokeOutputCallbackForTest(&monoOutAbl);
  for (float s : outMono) assert(s == 0.0f);

  std::cout << "[PASS] testSoftwareMonitorSpscFidelity (maxErr=" << maxErr << ", exact sine + impulse + mono underrun)\n";
}

void testFloat32StreamFormatValidation() {
  AudioStreamBasicDescription f32{};
  f32.mSampleRate = 48000.0;
  f32.mFormatID = kAudioFormatLinearPCM;
  f32.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked;
  f32.mBitsPerChannel = 32;
  f32.mChannelsPerFrame = 2;
  f32.mFramesPerPacket = 1;
  f32.mBytesPerFrame = 8;
  f32.mBytesPerPacket = 8;
  assert(isNativeFloat32StreamFormat(f32));

  AudioStreamBasicDescription f32Planar = f32;
  f32Planar.mFormatFlags |= kAudioFormatFlagIsNonInterleaved;
  f32Planar.mBytesPerFrame = 4;
  f32Planar.mBytesPerPacket = 4;
  assert(isNativeFloat32StreamFormat(f32Planar));

  AudioStreamBasicDescription s32 = f32;
  s32.mFormatFlags = kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked;
  assert(!isNativeFloat32StreamFormat(s32));

  AudioStreamBasicDescription s16 = s32;
  s16.mBitsPerChannel = 16;
  s16.mBytesPerFrame = 4;
  assert(!isNativeFloat32StreamFormat(s16));

  AudioStreamBasicDescription beF32 = f32;
  beF32.mFormatFlags |= kAudioFormatFlagIsBigEndian;
  assert(!isNativeFloat32StreamFormat(beF32));

  std::cout << "[PASS] testFloat32StreamFormatValidation\n";
}

} // namespace

int main() {
  testWavRoundTrip();
  testBpmAndKeyDetection();
  testVocalDspAndLimiter();
  testCoreAudioEnum();
  testConcurrentReloadVocalAuditionNoUaf();
  testSoftwareMonitorSpscFidelity();
  testFloat32StreamFormatValidation();
  std::cout << "ALL KARAOKE ENGINE TESTS PASSED\n";
  return 0;
}
