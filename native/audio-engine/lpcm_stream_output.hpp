#pragma once

#include <atomic>
#include <cstdint>
#include <string>

namespace mousa::audio {

// Streams processed 24-bit signed integer stereo WAV (or raw LPCM) directly to a local loopback TCP sink
// (127.0.0.1:<port>) owned by bridge-core's UPnP Media Server for Aurender N200 playback.
class LpcmStreamOutput {
 public:
  LpcmStreamOutput();
  ~LpcmStreamOutput();
  LpcmStreamOutput(const LpcmStreamOutput&) = delete;
  LpcmStreamOutput& operator=(const LpcmStreamOutput&) = delete;

  bool open(uint16_t loopbackPort, const std::string& streamId, uint32_t sampleRateHz,
            uint64_t estimatedFrames, bool writeWavHeader, std::string& error);
  bool writeS24Packed(const uint8_t* bytes, size_t frames);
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
};

} // namespace mousa::audio
