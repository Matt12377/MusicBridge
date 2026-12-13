#include "../coreaudio_duplex.hpp"
#include "../karaoke_dsp.hpp"

#include <cassert>
#include <cmath>
#include <cstdio>
#include <filesystem>
#include <iostream>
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

} // namespace

int main() {
  testWavRoundTrip();
  testBpmAndKeyDetection();
  testVocalDspAndLimiter();
  testCoreAudioEnum();
  std::cout << "ALL KARAOKE ENGINE TESTS PASSED\n";
  return 0;
}
