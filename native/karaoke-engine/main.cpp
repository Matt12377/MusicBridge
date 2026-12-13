#include "../audio-engine/json_util.hpp"
#include "coreaudio_duplex.hpp"
#include "karaoke_dsp.hpp"

#include <atomic>
#include <chrono>
#include <cmath>
#include <iostream>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

namespace {

using mousa::json::Object;
using mousa::json::Parser;
using mousa::json::Value;
using mousa::karaoke::PcmBuffer;
using mousa::karaoke::AudioDeviceDescriptor;
using mousa::karaoke::KaraokeDuplexSession;
using mousa::karaoke::MusicAnalysisResult;
using mousa::karaoke::RenderMixResult;
using mousa::karaoke::SessionConfig;
using mousa::karaoke::SessionTelemetry;
using mousa::karaoke::StopRecordResult;
using mousa::karaoke::VocalMixParams;

std::string jsonStr(const std::string& s) {
  std::string out = "\"";
  for (unsigned char c : s) {
    if (c == '"') out += "\\\"";
    else if (c == '\\') out += "\\\\";
    else if (c == '\b') out += "\\b";
    else if (c == '\f') out += "\\f";
    else if (c == '\n') out += "\\n";
    else if (c == '\r') out += "\\r";
    else if (c == '\t') out += "\\t";
    else if (c < 0x20) {
      char buf[8];
      std::snprintf(buf, sizeof(buf), "\\u%04x", c);
      out += buf;
    } else {
      out.push_back(static_cast<char>(c));
    }
  }
  out.push_back('"');
  return out;
}

std::string jsonNum(double v) {
  if (!std::isfinite(v)) return "0";
  std::ostringstream oss;
  oss << v;
  return oss.str();
}

std::string formatDeviceJson(const AudioDeviceDescriptor& d) {
  std::ostringstream os;
  os << "{"
     << "\"uid\":" << jsonStr(d.uid)
     << ",\"name\":" << jsonStr(d.name)
     << ",\"manufacturer\":" << jsonStr(d.manufacturer)
     << ",\"transportType\":" << jsonStr(d.transportType)
     << ",\"activeSampleRateHz\":" << d.activeSampleRateHz
     << ",\"sampleRates\":[";
  for (size_t i = 0; i < d.sampleRates.size(); ++i) {
    if (i) os << ',';
    os << d.sampleRates[i];
  }
  os << "],\"inputChannels\":" << d.inputChannels
     << ",\"outputChannels\":" << d.outputChannels
     << ",\"inputChannelLabels\":[";
  for (size_t i = 0; i < d.inputChannelLabels.size(); ++i) {
    if (i) os << ',';
    os << jsonStr(d.inputChannelLabels[i]);
  }
  os << "],\"isDefaultInput\":" << (d.isDefaultInput ? "true" : "false")
     << ",\"isDefaultOutput\":" << (d.isDefaultOutput ? "true" : "false")
     << ",\"isDuplexCapable\":" << (d.isDuplexCapable ? "true" : "false")
     << ",\"isVirtualOrLoopback\":" << (d.isVirtualOrLoopback ? "true" : "false")
     << ",\"inputLatencyMs\":" << jsonNum(std::round(d.inputLatencyMs * 100.0) / 100.0)
     << ",\"outputLatencyMs\":" << jsonNum(std::round(d.outputLatencyMs * 100.0) / 100.0)
     << ",\"estimatedRoundTripLatencyMs\":" << jsonNum(std::round(d.estimatedRoundTripLatencyMs * 100.0) / 100.0)
     << "}";
  return os.str();
}

std::string formatAnalysisJson(const MusicAnalysisResult& r) {
  std::ostringstream os;
  os << "{"
     << "\"ok\":" << (r.ok ? "true" : "false")
     << ",\"error\":" << (r.error.empty() ? "null" : jsonStr(r.error))
     << ",\"sampleRateHz\":" << r.sampleRateHz
     << ",\"channels\":" << r.channels
     << ",\"durationMs\":" << jsonNum(std::round(r.durationMs))
     << ",\"bpm\":" << jsonNum(r.bpm)
     << ",\"bpmConfidence\":" << jsonNum(std::round(r.bpmConfidence * 1000.0) / 1000.0)
     << ",\"keyName\":" << jsonStr(r.keyName)
     << ",\"camelotKey\":" << jsonStr(r.camelotKey)
     << ",\"pitchClass\":" << r.pitchClass
     << ",\"mode\":" << jsonStr(r.mode)
     << ",\"keyConfidence\":" << jsonNum(std::round(r.keyConfidence * 1000.0) / 1000.0)
     << ",\"peakDbfs\":" << jsonNum(std::round(r.peakDbfs * 100.0) / 100.0)
     << ",\"rmsDbfs\":" << jsonNum(std::round(r.rmsDbfs * 100.0) / 100.0)
     << ",\"dynamicRangeDb\":" << jsonNum(std::round(r.dynamicRangeDb * 100.0) / 100.0)
     << ",\"waveformPeaks\":[";
  for (size_t i = 0; i < r.waveformPeaks.size(); ++i) {
    if (i) os << ',';
    os << jsonNum(std::round(static_cast<double>(r.waveformPeaks[i]) * 1000.0) / 1000.0);
  }
  os << "]}";
  return os.str();
}

std::string formatTelemetryJson(const SessionTelemetry& t) {
  std::ostringstream os;
  os << "{\"event\":\"telemetry\""
     << ",\"state\":" << jsonStr(t.state)
     << ",\"positionMs\":" << jsonNum(std::round(t.positionMs))
     << ",\"durationMs\":" << jsonNum(std::round(t.durationMs))
     << ",\"sampleRateHz\":" << t.sampleRateHz
     << ",\"inputPeakDbfs\":" << jsonNum(std::round(t.inputPeakDbfs * 10.0) / 10.0)
     << ",\"outputPeakDbfs\":" << jsonNum(std::round(t.outputPeakDbfs * 10.0) / 10.0)
     << ",\"clippedSamples\":" << t.clippedSamples
     << ",\"overflowCount\":" << t.overflowCount
     << ",\"autoLatencyOffsetMs\":" << jsonNum(std::round(t.autoLatencyOffsetMs * 100.0) / 100.0)
     << ",\"countInRemaining\":" << t.countInRemaining
     << ",\"duplexSameClock\":" << (t.duplexSameClock ? "true" : "false")
     << ",\"hasInputActive\":" << (t.hasInputActive ? "true" : "false")
     << "}";
  return os.str();
}

VocalMixParams parseVocalMixParams(const Value& root) {
  VocalMixParams p;
  if (const auto* v = root.get("vocalOffsetMs")) p.vocalOffsetMs = v->asDouble(0.0);
  if (const auto* v = root.get("backingGainDb")) p.backingGainDb = v->asDouble(0.0);
  if (const auto* v = root.get("guideGainDb")) p.guideGainDb = v->asDouble(-120.0);
  if (const auto* v = root.get("vocalGainDb")) p.vocalGainDb = v->asDouble(0.0);
  if (const auto* v = root.get("hpfHz")) p.hpfHz = v->asDouble(80.0);
  if (const auto* v = root.get("deEsserAmount")) p.deEsserAmount = v->asDouble(0.35);
  if (const auto* v = root.get("compressorPreset")) p.compressorPreset = v->asString("studio");
  if (const auto* v = root.get("reverbPreset")) p.reverbPreset = v->asString("plate");
  if (const auto* v = root.get("reverbWet")) p.reverbWet = v->asDouble(0.16);
  if (const auto* v = root.get("masterCeilingDbfs")) p.masterCeilingDbfs = v->asDouble(-1.0);
  return p;
}

int runRenderMixFromStdin() {
  std::ostringstream ss;
  ss << std::cin.rdbuf();
  const std::string raw = ss.str();
  Value req;
  if (!Parser(raw).parse(req) || !req.isObject()) {
    std::cout << "{\"ok\":false,\"error\":\"混音请求 JSON 无效\"}\n";
    return 1;
  }

  const std::string backingPath = req.get("backingWavPath") ? req.get("backingWavPath")->asString() : "";
  const std::string guidePath = req.get("guideWavPath") ? req.get("guideWavPath")->asString() : "";
  const std::string vocalPath = req.get("vocalWavPath") ? req.get("vocalWavPath")->asString() : "";
  const std::string outputMixPath = req.get("outputMixWavPath") ? req.get("outputMixWavPath")->asString() : "";
  const std::string outputWetPath = req.get("outputVocalWetWavPath") ? req.get("outputVocalWetWavPath")->asString() : "";

  if (backingPath.empty() || outputMixPath.empty()) {
    std::cout << "{\"ok\":false,\"error\":\"缺少伴奏或输出路径\"}\n";
    return 1;
  }

  std::string err;
  PcmBuffer backing;
  if (!mousa::karaoke::readWavFile(backingPath, backing, err)) {
    std::cout << "{\"ok\":false,\"error\":" << jsonStr(err) << "}\n";
    return 1;
  }

  PcmBuffer guide;
  const PcmBuffer* guidePtr = nullptr;
  if (!guidePath.empty()) {
    std::string gErr;
    if (mousa::karaoke::readWavFile(guidePath, guide, gErr)) guidePtr = &guide;
  }

  PcmBuffer vocal;
  const PcmBuffer* vocalPtr = nullptr;
  if (!vocalPath.empty()) {
    if (!mousa::karaoke::readWavFile(vocalPath, vocal, err)) {
      std::cout << "{\"ok\":false,\"error\":" << jsonStr(err) << "}\n";
      return 1;
    }
    vocalPtr = &vocal;
  }

  const VocalMixParams params = parseVocalMixParams(req);
  PcmBuffer outMix;
  PcmBuffer outWet;
  const RenderMixResult res = mousa::karaoke::renderKaraokeMixdown(
      backing, guidePtr, vocalPtr, params, outMix, outputWetPath.empty() ? nullptr : &outWet);

  if (!res.ok) {
    std::cout << "{\"ok\":false,\"error\":" << jsonStr(res.error) << "}\n";
    return 1;
  }

  if (!mousa::karaoke::writeWav24File(outputMixPath, outMix, err)) {
    std::cout << "{\"ok\":false,\"error\":" << jsonStr(err) << "}\n";
    return 1;
  }
  if (!outputWetPath.empty() && outWet.frameCount() > 0) {
    if (!mousa::karaoke::writeWav24File(outputWetPath, outWet, err)) {
      std::cout << "{\"ok\":false,\"error\":" << jsonStr(err) << "}\n";
      return 1;
    }
  }

  std::cout << "{\"ok\":true"
            << ",\"sampleRateHz\":" << res.sampleRateHz
            << ",\"totalFrames\":" << res.totalFrames
            << ",\"durationMs\":" << jsonNum(std::round(res.durationMs))
            << ",\"peakDbfs\":" << jsonNum(std::round(res.peakDbfs * 100.0) / 100.0)
            << ",\"rmsDbfs\":" << jsonNum(std::round(res.rmsDbfs * 100.0) / 100.0)
            << ",\"vocalPeakDbfs\":" << jsonNum(std::round(res.vocalPeakDbfs * 100.0) / 100.0)
            << ",\"limiterEngagedFrames\":" << res.limiterEngagedFrames
            << "}\n";
  return 0;
}

int runSessionDaemon() {
  KaraokeDuplexSession session;
  std::mutex stdoutMu;
  auto emitLine = [&](const std::string& line) {
    std::lock_guard<std::mutex> lk(stdoutMu);
    std::cout << line << '\n' << std::flush;
  };

  std::atomic<bool> stopTelemetry{false};
  std::thread telemetryThread([&]() {
    while (!stopTelemetry.load(std::memory_order_acquire)) {
      std::this_thread::sleep_for(std::chrono::milliseconds(55));
      if (stopTelemetry.load(std::memory_order_acquire)) break;
      const SessionTelemetry t = session.getTelemetry();
      if (t.state != "idle" || t.hasInputActive) {
        emitLine(formatTelemetryJson(t));
      }
    }
  });

  emitLine("{\"event\":\"ready\",\"version\":\"1.0.0\"}");

  std::string line;
  while (std::getline(std::cin, line)) {
    if (line.empty()) continue;
    Value msg;
    if (!Parser(line).parse(msg) || !msg.isObject()) {
      emitLine("{\"ok\":false,\"error\":\"指令 JSON 解析失败\"}");
      continue;
    }
    const std::string id = msg.get("id") ? msg.get("id")->asString() : "";
    const std::string cmd = msg.get("cmd") ? msg.get("cmd")->asString() : "";
    auto reply = [&](bool ok, const std::string& extraJson = "", const std::string& errMsg = "") {
      std::ostringstream os;
      os << "{\"id\":" << jsonStr(id) << ",\"ok\":" << (ok ? "true" : "false");
      if (!errMsg.empty()) os << ",\"error\":" << jsonStr(errMsg);
      if (!extraJson.empty()) os << "," << extraJson;
      os << "}";
      emitLine(os.str());
    };

    if (cmd == "quit") {
      session.stop();
      reply(true);
      break;
    } else if (cmd == "load") {
      SessionConfig cfg;
      if (const auto* v = msg.get("outputDeviceUid")) cfg.outputDeviceUid = v->asString();
      if (const auto* v = msg.get("inputDeviceUid")) cfg.inputDeviceUid = v->asString();
      if (const auto* v = msg.get("inputChannelIndex")) cfg.inputChannelIndex = static_cast<uint32_t>(std::max<int64_t>(0, v->asInt64(0)));
      if (const auto* v = msg.get("requestedSampleRateHz")) cfg.requestedSampleRateHz = static_cast<uint32_t>(std::max<int64_t>(44100, v->asInt64(48000)));
      if (const auto* v = msg.get("backingWavPath")) cfg.backingWavPath = v->asString();
      if (const auto* v = msg.get("guideWavPath")) cfg.guideWavPath = v->asString();
      if (const auto* v = msg.get("vocalAuditionPath")) cfg.vocalAuditionPath = v->asString();
      if (const auto* v = msg.get("backingGain")) cfg.backingGain = v->asDouble(1.0);
      if (const auto* v = msg.get("guideGain")) cfg.guideGain = v->asDouble(0.0);
      if (const auto* v = msg.get("vocalGain")) cfg.vocalGain = v->asDouble(1.0);
      if (const auto* v = msg.get("softwareMonitorEnabled")) cfg.softwareMonitorEnabled = v->asBool(false);
      if (const auto* v = msg.get("softwareMonitorGain")) cfg.softwareMonitorGain = v->asDouble(0.6);

      std::string err;
      if (!session.load(cfg, err)) {
        reply(false, "", err);
      } else {
        const SessionTelemetry t = session.getTelemetry();
        std::ostringstream extra;
        extra << "\"sampleRateHz\":" << t.sampleRateHz
              << ",\"durationMs\":" << jsonNum(std::round(t.durationMs))
              << ",\"autoLatencyOffsetMs\":" << jsonNum(std::round(t.autoLatencyOffsetMs * 100.0) / 100.0)
              << ",\"duplexSameClock\":" << (t.duplexSameClock ? "true" : "false");
        reply(true, extra.str());
      }
    } else if (cmd == "reloadVocalAudition") {
      const std::string p = msg.get("vocalWavPath") ? msg.get("vocalWavPath")->asString() : "";
      std::string err;
      if (!session.reloadVocalAudition(p, err)) reply(false, "", err);
      else reply(true);
    } else if (cmd == "play") {
      const double startMs = msg.get("startPositionMs") ? msg.get("startPositionMs")->asDouble(0.0) : 0.0;
      std::string err;
      if (!session.play(startMs, err)) reply(false, "", err);
      else reply(true);
    } else if (cmd == "pause") {
      session.pause();
      reply(true);
    } else if (cmd == "resume") {
      session.resume();
      reply(true);
    } else if (cmd == "seek") {
      const double posMs = msg.get("positionMs") ? msg.get("positionMs")->asDouble(0.0) : 0.0;
      session.seekMs(posMs);
      reply(true);
    } else if (cmd == "startRecord") {
      const double startMs = msg.get("startPositionMs") ? msg.get("startPositionMs")->asDouble(0.0) : 0.0;
      const int beats = msg.get("countInBeats") ? static_cast<int>(msg.get("countInBeats")->asInt64(4)) : 4;
      const double bpm = msg.get("bpm") ? msg.get("bpm")->asDouble(100.0) : 100.0;
      std::string err;
      if (!session.startRecord(startMs, beats, bpm, err)) reply(false, "", err);
      else reply(true);
    } else if (cmd == "stopRecord") {
      const std::string outPath = msg.get("outputWavPath") ? msg.get("outputWavPath")->asString() : "";
      if (outPath.empty()) {
        reply(false, "", "缺少录音保存路径");
      } else {
        const StopRecordResult r = session.stopRecordAndSave(outPath);
        if (!r.ok) {
          reply(false, "", r.error);
        } else {
          std::ostringstream extra;
          extra << "\"outputWavPath\":" << jsonStr(r.outputWavPath)
                << ",\"sampleRateHz\":" << r.sampleRateHz
                << ",\"recordedFrames\":" << r.recordedFrames
                << ",\"durationMs\":" << jsonNum(std::round(r.durationMs))
                << ",\"peakDbfs\":" << jsonNum(std::round(r.peakDbfs * 100.0) / 100.0)
                << ",\"autoLatencyOffsetMs\":" << jsonNum(std::round(r.autoLatencyOffsetMs * 100.0) / 100.0)
                << ",\"clippedSamples\":" << r.clippedSamples
                << ",\"overflowCount\":" << r.overflowCount;
          reply(true, extra.str());
        }
      }
    } else if (cmd == "stop") {
      session.stop();
      reply(true);
    } else if (cmd == "setGains") {
      if (const auto* v = msg.get("backingGain")) session.setBackingGain(v->asDouble(1.0));
      if (const auto* v = msg.get("guideGain")) session.setGuideGain(v->asDouble(0.0));
      if (const auto* v = msg.get("vocalGain")) session.setVocalGain(v->asDouble(1.0));
      if (const auto* v = msg.get("softwareMonitorEnabled")) {
        const double mg = msg.get("softwareMonitorGain") ? msg.get("softwareMonitorGain")->asDouble(0.6) : 0.6;
        session.setSoftwareMonitor(v->asBool(false), mg);
      }
      reply(true);
    } else if (cmd == "telemetry") {
      emitLine(formatTelemetryJson(session.getTelemetry()));
      reply(true);
    } else {
      reply(false, "", "未知指令: " + cmd);
    }
  }

  stopTelemetry.store(true, std::memory_order_release);
  session.stop();
  if (telemetryThread.joinable()) telemetryThread.join();
  return 0;
}

} // namespace

int main(int argc, char** argv) {
  if (argc < 2) {
    std::cout << "{\"ok\":false,\"error\":\"用法: mousa-karaoke-engine [--version|--list-devices|--analyze <wav>|--waveform <wav> [buckets]|--render-mix|--session]\"}\n";
    return 1;
  }

  const std::string mode = argv[1];
  if (mode == "--version") {
    std::cout << "{\"ok\":true,\"engineId\":\"mousa-karaoke-engine\",\"version\":\"1.0.0\"}\n";
    return 0;
  }

  if (mode == "--list-devices") {
    const auto devices = mousa::karaoke::enumerateCoreAudioDevices();
    std::ostringstream os;
    os << "{\"ok\":true,\"devices\":[";
    for (size_t i = 0; i < devices.size(); ++i) {
      if (i) os << ',';
      os << formatDeviceJson(devices[i]);
    }
    os << "]}\n";
    std::cout << os.str();
    return 0;
  }

  if (mode == "--analyze" && argc >= 3) {
    PcmBuffer buf;
    std::string err;
    if (!mousa::karaoke::readWavFile(argv[2], buf, err)) {
      std::cout << "{\"ok\":false,\"error\":" << jsonStr(err) << "}\n";
      return 1;
    }
    const size_t buckets = (argc >= 4) ? static_cast<size_t>(std::max(16, std::atoi(argv[3]))) : 240;
    const MusicAnalysisResult r = mousa::karaoke::analyzeAudioBuffer(buf, buckets);
    std::cout << formatAnalysisJson(r) << "\n";
    return r.ok ? 0 : 1;
  }

  if (mode == "--waveform" && argc >= 3) {
    PcmBuffer buf;
    std::string err;
    if (!mousa::karaoke::readWavFile(argv[2], buf, err)) {
      std::cout << "{\"ok\":false,\"error\":" << jsonStr(err) << "}\n";
      return 1;
    }
    const size_t buckets = (argc >= 4) ? static_cast<size_t>(std::max(16, std::atoi(argv[3]))) : 240;
    const auto peaks = mousa::karaoke::computeWaveformPeaks(buf, buckets);
    std::ostringstream os;
    os << "{\"ok\":true,\"durationMs\":" << jsonNum(std::round(buf.durationMs()))
       << ",\"sampleRateHz\":" << buf.sampleRateHz << ",\"peaks\":[";
    for (size_t i = 0; i < peaks.size(); ++i) {
      if (i) os << ',';
      os << jsonNum(std::round(static_cast<double>(peaks[i]) * 1000.0) / 1000.0);
    }
    os << "]}\n";
    std::cout << os.str();
    return 0;
  }

  if (mode == "--render-mix") {
    return runRenderMixFromStdin();
  }

  if (mode == "--session") {
    return runSessionDaemon();
  }

  std::cout << "{\"ok\":false,\"error\":\"不支持的参数: " << mode << "\"}\n";
  return 1;
}
