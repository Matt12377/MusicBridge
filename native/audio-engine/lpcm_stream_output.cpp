#include "lpcm_stream_output.hpp"

#include <algorithm>
#include <arpa/inet.h>
#include <cerrno>
#include <cstring>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

namespace mousa::audio {
namespace {

void putU16LE(uint8_t* p, uint16_t v) noexcept {
  p[0] = static_cast<uint8_t>(v & 0xFF);
  p[1] = static_cast<uint8_t>((v >> 8) & 0xFF);
}

void putU32LE(uint8_t* p, uint32_t v) noexcept {
  p[0] = static_cast<uint8_t>(v & 0xFF);
  p[1] = static_cast<uint8_t>((v >> 8) & 0xFF);
  p[2] = static_cast<uint8_t>((v >> 16) & 0xFF);
  p[3] = static_cast<uint8_t>((v >> 24) & 0xFF);
}

void pushU16BE(std::vector<uint8_t>& out, uint16_t v) {
  out.push_back(static_cast<uint8_t>((v >> 8) & 0xFF));
  out.push_back(static_cast<uint8_t>(v & 0xFF));
}

// RFC 9639 §9.1.8 CRC-8 (polynomial x^8 + x^2 + x^1 + 1 = 0x07)
uint8_t flacCrc8(const uint8_t* data, size_t len) noexcept {
  uint8_t crc = 0;
  for (size_t i = 0; i < len; ++i) {
    crc ^= data[i];
    for (int bit = 0; bit < 8; ++bit) {
      crc = (crc & 0x80U) ? static_cast<uint8_t>((crc << 1) ^ 0x07U) : static_cast<uint8_t>(crc << 1);
    }
  }
  return crc;
}

// RFC 9639 §9.3 CRC-16 (polynomial x^16 + x^15 + x^2 + 1 = 0x8005)
uint16_t flacCrc16(const uint8_t* data, size_t len) noexcept {
  static constexpr auto kTable = []() {
    std::array<uint16_t, 256> t{};
    for (uint32_t i = 0; i < 256; ++i) {
      uint16_t c = static_cast<uint16_t>(i << 8);
      for (int bit = 0; bit < 8; ++bit) {
        c = (c & 0x8000U) ? static_cast<uint16_t>((c << 1) ^ 0x8005U) : static_cast<uint16_t>(c << 1);
      }
      t[i] = c;
    }
    return t;
  }();

  uint16_t crc = 0;
  for (size_t i = 0; i < len; ++i) {
    crc = static_cast<uint16_t>((crc << 8) ^ kTable[(crc >> 8) ^ data[i]]);
  }
  return crc;
}

// RFC 9639 §9.1.5 UTF-8-like coded frame number (up to 31 bits)
void pushFlacUtf8(std::vector<uint8_t>& out, uint64_t v) {
  if (v < 0x80ULL) {
    out.push_back(static_cast<uint8_t>(v));
  } else if (v < 0x800ULL) {
    out.push_back(static_cast<uint8_t>(0xC0U | (v >> 6)));
    out.push_back(static_cast<uint8_t>(0x80U | (v & 0x3FU)));
  } else if (v < 0x10000ULL) {
    out.push_back(static_cast<uint8_t>(0xE0U | (v >> 12)));
    out.push_back(static_cast<uint8_t>(0x80U | ((v >> 6) & 0x3FU)));
    out.push_back(static_cast<uint8_t>(0x80U | (v & 0x3FU)));
  } else if (v < 0x200000ULL) {
    out.push_back(static_cast<uint8_t>(0xF0U | (v >> 18)));
    out.push_back(static_cast<uint8_t>(0x80U | ((v >> 12) & 0x3FU)));
    out.push_back(static_cast<uint8_t>(0x80U | ((v >> 6) & 0x3FU)));
    out.push_back(static_cast<uint8_t>(0x80U | (v & 0x3FU)));
  } else if (v < 0x4000000ULL) {
    out.push_back(static_cast<uint8_t>(0xF8U | (v >> 24)));
    out.push_back(static_cast<uint8_t>(0x80U | ((v >> 18) & 0x3FU)));
    out.push_back(static_cast<uint8_t>(0x80U | ((v >> 12) & 0x3FU)));
    out.push_back(static_cast<uint8_t>(0x80U | ((v >> 6) & 0x3FU)));
    out.push_back(static_cast<uint8_t>(0x80U | (v & 0x3FU)));
  } else {
    out.push_back(static_cast<uint8_t>(0xFCU | ((v >> 30) & 0x01U)));
    out.push_back(static_cast<uint8_t>(0x80U | ((v >> 24) & 0x3FU)));
    out.push_back(static_cast<uint8_t>(0x80U | ((v >> 18) & 0x3FU)));
    out.push_back(static_cast<uint8_t>(0x80U | ((v >> 12) & 0x3FU)));
    out.push_back(static_cast<uint8_t>(0x80U | ((v >> 6) & 0x3FU)));
    out.push_back(static_cast<uint8_t>(0x80U | (v & 0x3FU)));
  }
}

// Largest 32-bit signed-safe streaming WAV data byte length that is an exact multiple of blockAlign = 6 (2ch * 24-bit).
constexpr uint32_t kAlignedStreamingWavBytes = 2147483388U; // 0x7FFFFEFC, 2147483388 % 6 == 0!

} // namespace

// --- FlacStreamEncoder ---

void FlacStreamEncoder::reset(uint32_t sampleRateHz, uint64_t estimatedTotalFrames) {
  // RFC 9639 STREAMINFO supports up to 655,350 Hz (20-bit field, max 65535 * 10 Hz in frame header)
  sampleRateHz_ = std::clamp<uint32_t>(sampleRateHz, 8000U, 655350U);
  estimatedTotalFrames_ = estimatedTotalFrames & 0xFFFFFFFFFULL; // 36-bit max
  frameIndex_ = 0;
  totalFramesEncoded_ = 0;
  bufferedFrames_ = 0;
}

void FlacStreamEncoder::writeStreamHeader(std::vector<uint8_t>& out) const {
  const size_t start = out.size();
  out.resize(start + 42, 0);
  uint8_t* p = out.data() + start;

  // "fLaC" magic
  p[0] = 'f';
  p[1] = 'L';
  p[2] = 'a';
  p[3] = 'C';
  // Last-metadata-block flag (0x80) | block type STREAMINFO (0x00), length = 34 bytes
  p[4] = 0x80;
  p[5] = 0x00;
  p[6] = 0x00;
  p[7] = 34;

  // STREAMINFO body (bytes 8..41, 34 bytes):
  // [0..1] min block size = 1024, [2..3] max block size = 1024
  p[8] = static_cast<uint8_t>((kBlockSize >> 8) & 0xFF);
  p[9] = static_cast<uint8_t>(kBlockSize & 0xFF);
  p[10] = static_cast<uint8_t>((kBlockSize >> 8) & 0xFF);
  p[11] = static_cast<uint8_t>(kBlockSize & 0xFF);
  // [4..9] min/max frame size = 0 (unknown / streaming)
  // [10..17] 64-bit packed: sampleRate(20b) | (channels-1)(3b) | (bps-1)(5b) | totalSamples(36b)
  const uint64_t sr = static_cast<uint64_t>(sampleRateHz_) & 0xFFFFFULL;
  const uint64_t chMinus1 = 1ULL;  // 2 channels (stereo)
  const uint64_t bpsMinus1 = 23ULL; // 24 bits per sample
  const uint64_t total = estimatedTotalFrames_ & 0xFFFFFFFFFULL;
  const uint64_t packed = (sr << 44) | (chMinus1 << 41) | (bpsMinus1 << 36) | total;
  for (int i = 0; i < 8; ++i) {
    p[18 + i] = static_cast<uint8_t>((packed >> (56 - i * 8)) & 0xFF);
  }
  // [18..33] MD5 = 16 zero bytes (unset for live streaming, RFC 9639 §8.2)
}

void FlacStreamEncoder::emitFrame(size_t blockFrames, std::vector<uint8_t>& out) {
  if (blockFrames == 0 || blockFrames > kBlockSize) return;
  const size_t frameStart = out.size();

  // Sample rate code per FLAC 1.0–1.5 / RFC 9639 §9.1.2 Table 14.
  // IMPORTANT: codes 0x01/0x02/0x03 were RESERVED in original FLAC / libFLAC (used by MPD & Aurender N200),
  // so 88.2 / 176.4 / 192 / 352.8 / 384 kHz MUST use universal 0x0E (16-bit sampleRate / 10) for 100% compatibility!
  uint8_t srCode = 0x00; // get from STREAMINFO fallback
  uint8_t srExtraBytes = 0;
  uint16_t srExtraVal = 0;
  if (sampleRateHz_ == 44100U) {
    srCode = 0x09;
  } else if (sampleRateHz_ == 48000U) {
    srCode = 0x0A;
  } else if (sampleRateHz_ == 96000U) {
    srCode = 0x0B;
  } else if (sampleRateHz_ % 10U == 0U && sampleRateHz_ / 10U <= 65535U) {
    srCode = 0x0E; // 16-bit sample rate in tens of Hz (universal libFLAC + Apple + RFC 9639 for 88.2/176.4/192/352.8/384 kHz)
    srExtraBytes = 2;
    srExtraVal = static_cast<uint16_t>(sampleRateHz_ / 10U);
  } else if (sampleRateHz_ <= 65535U) {
    srCode = 0x0D; // 16-bit sample rate in Hz
    srExtraBytes = 2;
    srExtraVal = static_cast<uint16_t>(sampleRateHz_);
  }

  const bool isFullBlock = (blockFrames == kBlockSize);
  const uint8_t bsCode = isFullBlock ? 0x0A : 0x07; // 0xA = 1024; 0x7 = 16-bit (blocksize - 1)

  out.push_back(0xFF);
  out.push_back(0xF8); // 14-bit sync + reserved 0 + fixed-blocksize strategy (0)
  out.push_back(static_cast<uint8_t>((bsCode << 4) | srCode));
  out.push_back(0x1C); // stereo independent (0x1 << 4) | 24-bit (0x6 << 1) | reserved 0
  pushFlacUtf8(out, frameIndex_);
  if (!isFullBlock) {
    pushU16BE(out, static_cast<uint16_t>(blockFrames - 1U));
  }
  if (srExtraBytes == 2) {
    pushU16BE(out, srExtraVal);
  }
  const uint8_t hdrCrc = flacCrc8(out.data() + frameStart, out.size() - frameStart);
  out.push_back(hdrCrc);

  // Left subframe: 0 (pad) | 000001 (VERBATIM) | 0 (no wasted bits) = 0x02, then blockFrames * 3 BE bytes
  const size_t subBytes = blockFrames * 3;
  out.push_back(0x02);
  out.insert(out.end(), blockLeftBE_.begin(), blockLeftBE_.begin() + static_cast<ptrdiff_t>(subBytes));
  // Right subframe: VERBATIM 0x02 + blockFrames * 3 BE bytes
  out.push_back(0x02);
  out.insert(out.end(), blockRightBE_.begin(), blockRightBE_.begin() + static_cast<ptrdiff_t>(subBytes));

  // Frame footer: CRC-16 over entire frame (header + subframes)
  const uint16_t crc16 = flacCrc16(out.data() + frameStart, out.size() - frameStart);
  pushU16BE(out, crc16);

  ++frameIndex_;
  totalFramesEncoded_ += blockFrames;
}

void FlacStreamEncoder::encodeS24LE(const uint8_t* bytes, size_t frames, std::vector<uint8_t>& out) {
  if (!bytes || frames == 0) return;
  size_t pos = 0;
  while (pos < frames) {
    const size_t take = std::min(frames - pos, static_cast<size_t>(kBlockSize) - bufferedFrames_);
    uint8_t* dstL = blockLeftBE_.data() + bufferedFrames_ * 3;
    uint8_t* dstR = blockRightBE_.data() + bufferedFrames_ * 3;
    const uint8_t* src = bytes + pos * 6;
    for (size_t i = 0; i < take; ++i) {
      // Convert 24-bit signed little-endian [lo, mid, hi] -> FLAC big-endian [hi, mid, lo]
      dstL[0] = src[2];
      dstL[1] = src[1];
      dstL[2] = src[0];
      dstR[0] = src[5];
      dstR[1] = src[4];
      dstR[2] = src[3];
      dstL += 3;
      dstR += 3;
      src += 6;
    }
    bufferedFrames_ += take;
    pos += take;
    if (bufferedFrames_ == kBlockSize) {
      emitFrame(kBlockSize, out);
      bufferedFrames_ = 0;
    }
  }
}

void FlacStreamEncoder::finish(std::vector<uint8_t>& out) {
  if (bufferedFrames_ > 0) {
    emitFrame(bufferedFrames_, out);
    bufferedFrames_ = 0;
  }
}

// --- LpcmStreamOutput ---

LpcmStreamOutput::LpcmStreamOutput() = default;
LpcmStreamOutput::~LpcmStreamOutput() { close(); }

bool LpcmStreamOutput::sendAll(const uint8_t* data, size_t bytes) {
  const int fd = fd_.load(std::memory_order_acquire);
  if (fd < 0 || cancelled_.load(std::memory_order_acquire)) return false;
  size_t sent = 0;
  while (sent < bytes) {
    if (cancelled_.load(std::memory_order_acquire)) return false;
    const ssize_t n = ::send(fd, data + sent, bytes - sent, 0);
    if (n > 0) {
      sent += static_cast<size_t>(n);
    } else if (n < 0 && errno == EINTR) {
      continue;
    } else if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
      // Timed out waiting on backpressured renderer (e.g. renderer paused). Keep waiting unless cancelled!
      continue;
    } else {
      return false;
    }
  }
  return true;
}

bool LpcmStreamOutput::open(uint16_t loopbackPort, const std::string& streamId, uint32_t sampleRateHz,
                            uint64_t estimatedFrames, LpcmStreamFormat format, std::string& error) {
  close();
  cancelled_.store(false, std::memory_order_release);
  format_ = format;
  if (loopbackPort == 0) {
    error = "UPnP 内部 LPCM 回环端口无效";
    return false;
  }
  const int fd = ::socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) {
    error = "创建回环 TCP 套接字失败";
    return false;
  }

  int nodelay = 1;
  ::setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &nodelay, sizeof(nodelay));
#ifdef SO_NOSIGPIPE
  int nosig = 1;
  ::setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &nosig, sizeof(nosig));
#endif
  // 500ms send timeout ensures cancel()/pause responsiveness even under full TCP backpressure.
  struct timeval tv {};
  tv.tv_sec = 0;
  tv.tv_usec = 500000;
  ::setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
  // Modest 64 KiB socket send buffer keeps live DSP tuning latency low on UPnP!
  int sndBuf = 65536;
  ::setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &sndBuf, sizeof(sndBuf));

  struct sockaddr_in addr {};
  addr.sin_family = AF_INET;
  addr.sin_port = htons(loopbackPort);
  ::inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr);

  if (::connect(fd, reinterpret_cast<struct sockaddr*>(&addr), sizeof(addr)) != 0) {
    ::close(fd);
    error = "无法连接 UPnP 内部流媒体回环接收端";
    return false;
  }
  fd_.store(fd, std::memory_order_release);
  framesSent_.store(0, std::memory_order_relaxed);

  if (format_ == LpcmStreamFormat::Flac) {
    flac_.reset(sampleRateHz, estimatedFrames);
    const std::string preamble = "MOUSA-FLAC-V1 " + streamId + " " + std::to_string(flac_.sampleRateHz()) + " 24 2\n";
    if (!sendAll(reinterpret_cast<const uint8_t*>(preamble.data()), preamble.size())) {
      close();
      error = "发送 FLAC 流协议头失败";
      return false;
    }
    flacWireBuf_.clear();
    flac_.writeStreamHeader(flacWireBuf_);
    if (!sendAll(flacWireBuf_.data(), flacWireBuf_.size())) {
      close();
      error = "发送 FLAC STREAMINFO 头失败";
      return false;
    }
    return true;
  }

  // Legacy WAV mode: single-line session header + 44-byte RIFF/WAVE header
  const std::string preamble = "MOUSA-LPCM-V1 " + streamId + " " + std::to_string(sampleRateHz) + " 24 2\n";
  if (!sendAll(reinterpret_cast<const uint8_t*>(preamble.data()), preamble.size())) {
    close();
    error = "发送 LPCM 流协议头失败";
    return false;
  }

  const uint64_t dataBytes64 = estimatedFrames > 0 ? (estimatedFrames * 6ULL) : 0ULL;
  const uint32_t dataBytes = (dataBytes64 > 0 && dataBytes64 <= kAlignedStreamingWavBytes)
                                 ? static_cast<uint32_t>(dataBytes64)
                                 : kAlignedStreamingWavBytes;
  uint8_t wav[44]{};
  std::memcpy(wav + 0, "RIFF", 4);
  putU32LE(wav + 4, dataBytes + 36U);
  std::memcpy(wav + 8, "WAVE", 4);
  std::memcpy(wav + 12, "fmt ", 4);
  putU32LE(wav + 16, 16U);
  putU16LE(wav + 20, 1U); // Linear PCM
  putU16LE(wav + 22, 2U); // Stereo
  putU32LE(wav + 24, sampleRateHz);
  putU32LE(wav + 28, sampleRateHz * 6U); // byte rate: sr * 2ch * 3bytes
  putU16LE(wav + 32, 6U);                // block align
  putU16LE(wav + 34, 24U);               // bits per sample
  std::memcpy(wav + 36, "data", 4);
  putU32LE(wav + 40, dataBytes);
  if (!sendAll(wav, sizeof(wav))) {
    close();
    error = "发送 WAV 流头失败";
    return false;
  }
  return true;
}

bool LpcmStreamOutput::writeS24Packed(const uint8_t* bytes, size_t frames) {
  if (!isOpen() || frames == 0) return false;
  if (format_ == LpcmStreamFormat::Flac) {
    flacWireBuf_.clear();
    flac_.encodeS24LE(bytes, frames, flacWireBuf_);
    if (!flacWireBuf_.empty()) {
      if (!sendAll(flacWireBuf_.data(), flacWireBuf_.size())) return false;
    }
    framesSent_.fetch_add(frames, std::memory_order_release);
    return true;
  }
  if (!sendAll(bytes, frames * 6)) return false;
  framesSent_.fetch_add(frames, std::memory_order_release);
  return true;
}

bool LpcmStreamOutput::finish() {
  if (!isOpen()) return true;
  if (format_ == LpcmStreamFormat::Flac) {
    flacWireBuf_.clear();
    flac_.finish(flacWireBuf_);
    if (!flacWireBuf_.empty()) {
      return sendAll(flacWireBuf_.data(), flacWireBuf_.size());
    }
  }
  return true;
}

void LpcmStreamOutput::cancel() noexcept {
  cancelled_.store(true, std::memory_order_release);
  const int fd = fd_.load(std::memory_order_acquire);
  if (fd >= 0) {
    ::shutdown(fd, SHUT_RDWR);
  }
}

void LpcmStreamOutput::close() {
  cancelled_.store(true, std::memory_order_release);
  const int fd = fd_.exchange(-1, std::memory_order_acq_rel);
  if (fd >= 0) {
    ::shutdown(fd, SHUT_RDWR);
    ::close(fd);
  }
}

} // namespace mousa::audio
