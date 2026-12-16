#pragma once

#include <array>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace mousa::audio {

enum class LpcmStreamFormat {
  Wav,
  Flac,
};

// RFC 9639 compliant 24-bit stereo Lossless Verbatim FLAC frame encoder.
// Zero compression latency, deterministic 1024-sample framing, explicit sample rate + 24-bit + CRC-8 + CRC-16
// in every frame so UPnP/MPD renderers (e.g. Aurender N200) NEVER suffer WAV header offset or S24_3LE misalignment.
class FlacStreamEncoder {
 public:
  static constexpr uint32_t kBlockSize = 1024;

  void reset(uint32_t sampleRateHz, uint64_t estimatedTotalFrames = 0);
  // Writes 42-byte "fLaC" + last-metadata-block STREAMINFO into `out`.
  void writeStreamHeader(std::vector<uint8_t>& out) const;
  // Encodes arbitrary packed S24LE stereo frames into complete 1024-sample FLAC frames appended to `out`.
  void encodeS24LE(const uint8_t* bytes, size_t frames, std::vector<uint8_t>& out);
  // Flushes any remaining buffered frames (< 1024) as a valid RFC 9639 final partial frame appended to `out`.
  void finish(std::vector<uint8_t>& out);

  uint32_t sampleRateHz() const noexcept { return sampleRateHz_; }
  uint64_t totalFramesEncoded() const noexcept { return totalFramesEncoded_; }

 private:
  void emitFrame(size_t blockFrames, std::vector<uint8_t>& out);

  uint32_t sampleRateHz_ = 44100;
  uint64_t estimatedTotalFrames_ = 0;
  uint64_t frameIndex_ = 0;
  uint64_t totalFramesEncoded_ = 0;
  size_t bufferedFrames_ = 0;
  // Stored in 24-bit big-endian (3 bytes/sample) per channel for zero-copy VERBATIM subframe emission.
  std::array<uint8_t, kBlockSize * 3> blockLeftBE_{};
  std::array<uint8_t, kBlockSize * 3> blockRightBE_{};
};

// Streams processed 24-bit signed integer stereo FLAC (or WAV) directly to a local loopback TCP sink
// (127.0.0.1:<port>) owned by bridge-core's UPnP Media Server for Aurender N200 playback.
class LpcmStreamOutput {
 public:
  LpcmStreamOutput();
  ~LpcmStreamOutput();
  LpcmStreamOutput(const LpcmStreamOutput&) = delete;
  LpcmStreamOutput& operator=(const LpcmStreamOutput&) = delete;

  bool open(uint16_t loopbackPort, const std::string& streamId, uint32_t sampleRateHz,
            uint64_t estimatedFrames, LpcmStreamFormat format, std::string& error);
  bool writeS24Packed(const uint8_t* bytes, size_t frames);
  // Flushes any trailing buffered FLAC partial frame on natural EOF before closing.
  bool finish();
  // Thread-safe cancellation that unblocks an in-flight blocking ::send() immediately.
  void cancel() noexcept;
  void close();
  bool isOpen() const noexcept { return fd_.load(std::memory_order_acquire) >= 0; }
  uint64_t framesSent() const noexcept { return framesSent_.load(std::memory_order_acquire); }

 private:
  bool sendAll(const uint8_t* data, size_t bytes);
  std::atomic<int> fd_{-1};
  std::atomic<bool> cancelled_{false};
  std::atomic<uint64_t> framesSent_{0};
  LpcmStreamFormat format_ = LpcmStreamFormat::Wav;
  FlacStreamEncoder flac_;
  std::vector<uint8_t> flacWireBuf_;
};

} // namespace mousa::audio
