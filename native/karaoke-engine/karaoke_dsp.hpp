#pragma once

#include <cstdint>
#include <string>
#include <vector>

namespace mousa::karaoke {

struct PcmBuffer {
  uint32_t sampleRateHz = 48000;
  uint32_t channels = 2;
  // Interleaved float32 samples: length == frames * channels
  std::vector<float> samples;

  size_t frameCount() const noexcept {
    return channels == 0 ? 0 : samples.size() / channels;
  }
  double durationMs() const noexcept {
    return sampleRateHz == 0 ? 0.0 : (static_cast<double>(frameCount()) * 1000.0) / static_cast<double>(sampleRateHz);
  }
};

struct MusicAnalysisResult {
  bool ok = false;
  std::string error;
  uint32_t sampleRateHz = 0;
  uint32_t channels = 0;
  double durationMs = 0.0;
  double bpm = 0.0;
  double bpmConfidence = 0.0;
  std::string keyName;       // e.g. "C Major", "A Minor"
  std::string camelotKey;    // e.g. "8B", "8A"
  int pitchClass = -1;       // 0=C .. 11=B
  std::string mode;          // "major" | "minor"
  double keyConfidence = 0.0;
  double peakDbfs = -120.0;
  double rmsDbfs = -120.0;
  double dynamicRangeDb = 0.0;
  std::vector<float> waveformPeaks;
};

struct VocalMixParams {
  double vocalOffsetMs = 0.0;        // -250 .. +250 ms
  double backingGainDb = 0.0;        // -36 .. +6 dB
  double guideGainDb = -120.0;       // <= -59 dB treated as muted
  double vocalGainDb = 0.0;          // -24 .. +12 dB
  double hpfHz = 80.0;               // 0 (off) or 40..200 Hz
  double deEsserAmount = 0.35;       // 0.0 .. 1.0 (TLM 102 6.5-9.5kHz sibilance control)
  std::string compressorPreset = "studio"; // "off" | "gentle" | "studio" | "broadcast"
  std::string reverbPreset = "plate";      // "off" | "room" | "plate" | "hall"
  double reverbWet = 0.16;           // 0.0 .. 0.55
  double masterCeilingDbfs = -1.0;   // true-peak safety ceiling
};

struct RenderMixResult {
  bool ok = false;
  std::string error;
  uint32_t sampleRateHz = 48000;
  size_t totalFrames = 0;
  double durationMs = 0.0;
  double peakDbfs = -120.0;
  double rmsDbfs = -120.0;
  double vocalPeakDbfs = -120.0;
  size_t limiterEngagedFrames = 0;
};

// Reads PCM WAV (16-bit, 24-bit, 32-bit int, 32-bit float; mono or stereo).
bool readWavFile(const std::string& path, PcmBuffer& out, std::string& error);

// Writes 24-bit signed PCM WAV (1 or 2 channels).
bool writeWav24File(const std::string& path, const PcmBuffer& buf, std::string& error);

// Writes 32-bit float PCM WAV (1 or 2 channels).
bool writeWavFloat32File(const std::string& path, const PcmBuffer& buf, std::string& error);

// Converts buffer to target sample rate and channel count (1 or 2) using cubic Hermite interpolation.
PcmBuffer resampleAndConvert(const PcmBuffer& src, uint32_t targetSampleRateHz, uint32_t targetChannels);

// Computes normalized [0..1] peak amplitude buckets for waveform visualization.
std::vector<float> computeWaveformPeaks(const PcmBuffer& buf, size_t bucketCount);

// Analyzes BPM, musical key/scale (Krumhansl-Schmuckler via Accelerate vDSP FFT), dynamics & peaks.
MusicAnalysisResult analyzeAudioBuffer(const PcmBuffer& buf, size_t waveformBuckets = 240);

// Applies studio vocal DSP chain (HPF -> De-Esser -> Soft-Knee Compressor -> Stereo Reverb) to a mono vocal track.
// Returns interleaved stereo float buffer at the same sampleRateHz.
PcmBuffer processVocalChainStereo(const std::vector<float>& monoVocal,
                                  uint32_t sampleRateHz,
                                  const VocalMixParams& params,
                                  double* outVocalPeakDbfs = nullptr);

// Offline lossless mixdown: aligns vocal with backing (+ optional guide stem), applies vocal DSP chain and master safety limiter.
RenderMixResult renderKaraokeMixdown(const PcmBuffer& backingStereo,
                                     const PcmBuffer* guideStereo,
                                     const PcmBuffer* rawVocalMonoOrStereo,
                                     const VocalMixParams& params,
                                     PcmBuffer& outMixStereo,
                                     PcmBuffer* outVocalWetStereo = nullptr);

} // namespace mousa::karaoke
