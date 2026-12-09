#include "acoustics_dsp.hpp"
#include "coreaudio_input.hpp"
#include "../audio-engine/json_util.hpp"

#include <cmath>
#include <fstream>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>

namespace {

using namespace mousa::acoustics;
namespace json = mousa::json;

std::string serializeInputDevices(const std::vector<InputDeviceInfo>& devices) {
  std::ostringstream os;
  os << '[';
  for (size_t i = 0; i < devices.size(); ++i) {
    if (i > 0) os << ',';
    const auto& d = devices[i];
    os << "{\"uid\":" << json::escape(d.uid)
       << ",\"name\":" << json::escape(d.name)
       << ",\"manufacturer\":" << json::escape(d.manufacturer)
       << ",\"transportType\":" << json::escape(d.transportType)
       << ",\"sampleRates\":[";
    for (size_t r = 0; r < d.sampleRates.size(); ++r) {
      if (r > 0) os << ',';
      os << d.sampleRates[r];
    }
    os << "],\"activeSampleRateHz\":" << d.activeSampleRateHz
       << ",\"totalChannels\":" << d.totalChannels
       << ",\"mappingVersion\":" << json::escape(d.mappingVersion)
       << ",\"isLikelyLoopbackOrVirtual\":" << (d.isLikelyLoopbackOrVirtual ? "true" : "false")
       << ",\"streams\":[";
    for (size_t s = 0; s < d.streams.size(); ++s) {
      if (s > 0) os << ',';
      const auto& st = d.streams[s];
      os << "{\"streamIndex\":" << st.streamIndex
         << ",\"startingChannel\":" << st.startingChannel
         << ",\"channelCount\":" << st.channelCount
         << ",\"isInterleaved\":" << (st.isInterleaved ? "true" : "false")
         << ",\"channelLabels\":[";
      for (size_t l = 0; l < st.channelLabels.size(); ++l) {
        if (l > 0) os << ',';
        os << json::escape(st.channelLabels[l]);
      }
      os << "]}";
    }
    os << "]}";
  }
  os << ']';
  return os.str();
}

std::string serializeCal(const CalibrationData& cal) {
  std::ostringstream os;
  os << "{\"valid\":" << (cal.valid ? "true" : "false")
     << ",\"error\":" << (cal.error.empty() ? "null" : json::escape(cal.error))
     << ",\"sha256\":" << json::escape(cal.sha256)
     << ",\"orientation\":" << json::escape(
            cal.orientation == CalOrientation::FreeField0Deg
                ? "free_field_0deg"
                : (cal.orientation == CalOrientation::DiffuseField90Deg ? "diffuse_field_90deg" : "unknown"))
     << ",\"direction\":" << json::escape(
            cal.inferredDirection == CalDirection::CorrectionOffset ? "correction_offset" : "mic_response")
     << ",\"hasPhaseData\":" << (cal.hasPhase ? "true" : "false")
     << ",\"sensitivityHeaderDb\":" << (cal.hasSensitivityHeader ? json::formatDouble(cal.sensitivityHeaderDb) : "null")
     << ",\"sourceEncoding\":" << json::escape(cal.sourceEncoding)
     << ",\"minFreqHz\":" << json::formatDouble(cal.minFreqHz)
     << ",\"maxFreqHz\":" << json::formatDouble(cal.maxFreqHz)
     << ",\"pointCount\":" << cal.points.size()
     << ",\"headerPreview\":[";
  for (size_t i = 0; i < cal.headerLines.size() && i < 8; ++i) {
    if (i > 0) os << ',';
    os << json::escape(cal.headerLines[i]);
  }
  os << "],\"points\":[";
  for (size_t i = 0; i < cal.points.size(); ++i) {
    if (i > 0) os << ',';
    const auto& p = cal.points[i];
    os << "{\"freqHz\":" << json::formatDouble(p.freqHz)
       << ",\"db\":" << json::formatDouble(p.db);
    if (p.hasPhase) os << ",\"phaseDeg\":" << json::formatDouble(p.phaseDeg);
    os << '}';
  }
  os << "]}";
  return os.str();
}

std::string readAllStdin() {
  std::ostringstream ss;
  ss << std::cin.rdbuf();
  return ss.str();
}

int runSelfTest() {
  struct Check { std::string id; std::string label; bool passed; std::string detail; };
  std::vector<Check> checks;

  // 1. A01: Unit transfer function + polarity
  {
    StimulusSpec sp;
    sp.tier = SweepTier::Fast4s;
    sp.levelDbfs = -18.0;
    const auto stim = generateStimulus(sp);
    AnalysisConfig ac;
    ac.sameClockMode = true;
    ac.smoothingOctave = 0.0;
    const auto an = analyzeMeasurement(stim.sentLeft, stim, ac);
    double maxMagErr = 0.0, maxPhErr = 0.0;
    for (size_t i = 0; i < an.freqGridHz.size(); ++i) {
      if (an.freqGridHz[i] >= 30.0 && an.freqGridHz[i] <= 16000.0 && an.magValid[i]) {
        maxMagErr = std::max(maxMagErr, std::abs(an.rawMagDb[i]));
        if (an.phaseValid[i]) maxPhErr = std::max(maxPhErr, std::abs(an.wrappedPhaseDeg[i]));
      }
    }
    const bool ok = an.valid && maxMagErr <= 0.05 && maxPhErr <= 1.0;
    checks.push_back({"A01", "传递函数与零延迟解析真值", ok,
                      "maxMagErr=" + json::formatDouble(maxMagErr) + "dB maxPhErr=" + json::formatDouble(maxPhErr) + "deg"});
  }

  // 2. A02: +50 ppm clock drift estimation & compensation
  {
    StimulusSpec sp;
    sp.tier = SweepTier::Fast4s;
    sp.levelDbfs = -18.0;
    const auto stim = generateStimulus(sp);
    const double driftRatio = 1.0 + 50e-6;
    const size_t nOut = static_cast<size_t>(stim.totalFrames * driftRatio) + 200;
    std::vector<double> drifted(nOut, 0.0);
    for (size_t i = 0; i < nOut; ++i) {
      const double srcT = static_cast<double>(i) / driftRatio;
      const size_t i0 = static_cast<size_t>(std::floor(srcT));
      const double f = srcT - static_cast<double>(i0);
      if (i0 + 1 < stim.sentLeft.size()) {
        drifted[i] = stim.sentLeft[i0] * (1.0 - f) + stim.sentLeft[i0 + 1] * f;
      }
    }
    const auto al = alignAndResampleCapture(drifted, stim, false);
    const bool ok = al.headFound && al.tailFound && al.continuityOk && std::abs(al.estimatedDriftPpm - 50.0) <= 1.0;
    checks.push_back({"A02", "异钟 +50 ppm 估计与重采样补偿", ok,
                      "estPpm=" + json::formatDouble(al.estimatedDriftPpm)});
  }

  // 3. Q01: 8-frame mid-sweep drop detection without timestamp error
  {
    StimulusSpec sp;
    sp.tier = SweepTier::Fast4s;
    sp.levelDbfs = -18.0;
    const auto stim = generateStimulus(sp);
    std::vector<double> dropped = stim.sentLeft;
    const size_t dropAt = stim.sweepStartFrame + stim.sweepFrames / 2;
    dropped.erase(dropped.begin() + static_cast<ptrdiff_t>(dropAt),
                  dropped.begin() + static_cast<ptrdiff_t>(dropAt + 8));
    const auto al = alignAndResampleCapture(dropped, stim, false);
    checks.push_back({"Q01", "中途无时标 8 帧丢失连续性拦截", !al.continuityOk,
                      "continuityOk=" + std::string(al.continuityOk ? "true" : "false") +
                          " maxRes=" + json::formatDouble(al.maxLocalTimingResidualSamples) + " samples"});
  }

  // 4. S04: Feedback Guard catches rising narrowband tone & passes clean noise floor
  {
    const uint32_t sr = 48000;
    std::vector<double> clean(sr, 0.0);
    uint64_t rng = 0x12345678ULL;
    for (double& s : clean) {
      rng = rng * 6364136223846793005ULL + 1ULL;
      s = 1e-4 * (static_cast<double>((rng >> 33) & 0x7FFFFFFF) / 2147483647.0 - 0.5);
    }
    auto cleanRep = analyzeFeedbackGuard(clean, sr);

    std::vector<double> fb = clean;
    for (size_t i = 0; i < fb.size(); ++i) {
      const double t = static_cast<double>(i) / sr;
      const double amp = 0.002 * std::pow(10.0, (t * 24.0) / 20.0); // +24 dB/s narrowband feedback at 2500 Hz
      fb[i] += std::min(0.4, amp) * std::sin(2.0 * kPi * 2500.0 * t);
    }
    auto fbRep = analyzeFeedbackGuard(fb, sr);
    const bool ok = cleanRep.passed && !fbRep.passed && fbRep.feedbackRiskDetected;
    checks.push_back({"S04", "声卡硬件直通防啸叫检测 (Feedback Guard)", ok,
                      "cleanPass=" + std::string(cleanRep.passed ? "true" : "false") +
                          " fbRise=" + json::formatDouble(fbRep.maxNarrowbandRiseDb) + "dB"});
  }

  // 5. V01: Pre-correction reference verifies exact -4.5 dB cut (not canceled out!)
  {
    StimulusSpec baseSpec;
    baseSpec.tier = SweepTier::Fast4s;
    baseSpec.levelDbfs = -18.0;
    const auto baseStim = generateStimulus(baseSpec);

    StimulusSpec revSpec = baseSpec;
    revSpec.leftPeq.push_back(PeqBand{"cut-52", true, 52.0, -4.5, 4.0, "left", "s52"});
    const auto revStim = generateStimulus(revSpec);

    AnalysisConfig ac;
    ac.sameClockMode = true;
    ac.smoothingOctave = 0.0;
    // Deconvolve filtered sent signal using UNFILTERED analysisRefSweep (baseStim)!
    const auto revAn = analyzeMeasurement(revStim.sentLeft, baseStim, ac);
    double measuredAt52 = 0.0;
    double bestDist = 1e9;
    for (size_t i = 0; i < revAn.freqGridHz.size(); ++i) {
      const double d = std::abs(revAn.freqGridHz[i] - 52.0);
      if (d < bestDist) { bestDist = d; measuredAt52 = revAn.rawMagDb[i]; }
    }
    const bool ok = revAn.valid && std::abs(measuredAt52 - (-4.5)) <= 0.15;
    checks.push_back({"V01", "复测采用校正前参考反卷积验证", ok,
                      "measuredAt52Hz=" + json::formatDouble(measuredAt52) + "dB (expected -4.50 dB)"});
  }

  bool allPassed = true;
  for (const auto& c : checks) {
    if (!c.passed) allPassed = false;
  }

  std::ostringstream os;
  os << "{\"passed\":" << (allPassed ? "true" : "false")
     << ",\"engineVersion\":\"1.0.0\",\"checks\":[";
  for (size_t i = 0; i < checks.size(); ++i) {
    if (i > 0) os << ',';
    os << "{\"id\":" << json::escape(checks[i].id)
       << ",\"label\":" << json::escape(checks[i].label)
       << ",\"passed\":" << (checks[i].passed ? "true" : "false")
       << ",\"detail\":" << json::escape(checks[i].detail) << '}';
  }
  os << "]}";
  std::cout << os.str() << '\n';
  return allPassed ? 0 : 1;
}

} // namespace

int main(int argc, char** argv) {
  if (argc >= 2) {
    const std::string cmd = argv[1];
    if (cmd == "--version") {
      std::cout << "{\"engine\":\"mousa-acoustics-engine\",\"version\":\"1.0.0\"}\n";
      return 0;
    }
    if (cmd == "--list-inputs") {
      const auto devices = enumerateCoreAudioInputDevices();
      std::cout << "{\"ok\":true,\"devices\":" << serializeInputDevices(devices) << "}\n";
      return 0;
    }
    if (cmd == "--self-test") {
      return runSelfTest();
    }
    if (cmd == "--parse-cal") {
      const std::string raw = readAllStdin();
      std::string dirOvr = (argc >= 3) ? argv[2] : "";
      std::string oriOvr = (argc >= 4) ? argv[3] : "";
      const auto cal = parseCalibrationText(raw, dirOvr, oriOvr);
      std::cout << serializeCal(cal) << '\n';
      return cal.valid ? 0 : 1;
    }
    if (cmd == "--generate-stimulus-wav" && argc >= 7) {
      // Usage: --generate-stimulus-wav <outWavPath> <tier:fast_4s|balanced_6s|standard_8s> <levelDbfs> <channel:left|right|both_mono_sum> <refSpeaker:left|right>
      StimulusSpec sp;
      const std::string outPath = argv[2];
      const std::string tierStr = argv[3];
      sp.tier = (tierStr == "fast_4s") ? SweepTier::Fast4s : (tierStr == "balanced_6s" ? SweepTier::Balanced6s : SweepTier::Standard8s);
      sp.levelDbfs = std::strtod(argv[4], nullptr);
      const std::string chStr = argv[5];
      sp.channel = (chStr == "right") ? MeasChannel::Right : (chStr == "both_mono_sum" ? MeasChannel::BothMonoSum : MeasChannel::Left);
      sp.refSpeaker = (std::string(argv[6]) == "right") ? RefSpeaker::Right : RefSpeaker::Left;

      // Optional JSON PEQ on stdin if argc >= 8 && "--peq-stdin"
      if (argc >= 8 && std::string(argv[7]) == "--peq-stdin") {
        const std::string rawJson = readAllStdin();
        json::Value root;
        json::Parser parser(rawJson);
        if (parser.parse(root) && root.isObject()) {
          auto parseList = [](const json::Value* arr, const std::string& ch) {
            std::vector<PeqBand> bands;
            if (!arr || !arr->isArray()) return bands;
            for (const auto& b : arr->asArray()) {
              PeqBand pb;
              pb.channel = ch;
              if (const auto* x = b.get("enabled")) pb.enabled = x->asBool(true);
              if (const auto* x = b.get("frequencyHz")) pb.frequencyHz = x->asDouble(100.0);
              if (const auto* x = b.get("gainDb")) pb.gainDb = x->asDouble(0.0);
              if (const auto* x = b.get("q")) pb.q = x->asDouble(2.0);
              bands.push_back(pb);
            }
            return bands;
          };
          sp.leftPeq = parseList(root.get("leftBands"), "left");
          sp.rightPeq = parseList(root.get("rightBands"), "right");
          if (const auto* x = root.get("commonAttenuationDb")) sp.commonAttenuationDb = x->asDouble(0.0);
        }
      }

      const auto stim = generateStimulus(sp);
      const auto wav = encodeWavS24Stereo(stim.sentLeft, stim.sentRight, stim.sampleRateHz);
      std::ofstream ofs(outPath, std::ios::binary);
      if (!ofs) {
        std::cout << "{\"ok\":false,\"error\":\"无法写入激励 WAV 文件\"}\n";
        return 1;
      }
      ofs.write(reinterpret_cast<const char*>(wav.data()), static_cast<std::streamsize>(wav.size()));
      ofs.close();

      std::ostringstream os;
      os << "{\"ok\":true,\"sampleRateHz\":" << stim.sampleRateHz
         << ",\"totalFrames\":" << stim.totalFrames
         << ",\"totalBytes\":" << wav.size()
         << ",\"actualPeakLeftDbfs\":" << json::formatDouble(stim.actualPeakLeftDbfs)
         << ",\"actualPeakRightDbfs\":" << json::formatDouble(stim.actualPeakRightDbfs)
         << ",\"analysisReferenceDigest\":" << json::escape(stim.analysisReferenceDigest)
         << ",\"actualSentDigest\":" << json::escape(stim.actualSentDigest) << '}';
      std::cout << os.str() << '\n';
      return 0;
    }
  }

  std::cout << "{\"ok\":false,\"error\":\"unknown_command\"}\n";
  return 1;
}
