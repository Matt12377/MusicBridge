#include "lpcm_stream_output.hpp"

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

// Largest 32-bit signed-safe streaming WAV data byte length that is an exact multiple of blockAlign = 6 (2ch * 24-bit).
constexpr uint32_t kMaxAlignedWavDataBytes = 0x7FFFFEFEU; // 2147483390 = 357913898 * 6 (wait: 2147483388 is exact multiple of 6!)
constexpr uint32_t kAlignedStreamingWavBytes = 2147483388U; // 0x7FFFFEFC, 2147483388 % 6 == 0!

} // namespace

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
                            uint64_t estimatedFrames, bool writeWavHeader, std::string& error) {
  close();
  cancelled_.store(false, std::memory_order_release);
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

  // Send single-line session header for bridge-core's loopback sink router
  const std::string preamble = "MOUSA-LPCM-V1 " + streamId + " " + std::to_string(sampleRateHz) + " 24 2\n";
  if (!sendAll(reinterpret_cast<const uint8_t*>(preamble.data()), preamble.size())) {
    close();
    error = "发送 LPCM 流协议头失败";
    return false;
  }

  if (writeWavHeader) {
    // 44-byte standard RIFF/WAVE header for 24-bit stereo signed PCM, guaranteed blockAlign = 6 aligned!
    const uint64_t dataBytes64 = estimatedFrames > 0 ? (estimatedFrames * 6ULL) : 0ULL;
    const uint32_t dataBytes = (dataBytes64 > 0 && dataBytes64 <= kAlignedStreamingWavBytes)
                                   ? static_cast<uint32_t>(dataBytes64)
                                   : kAlignedStreamingWavBytes;
    (void)kMaxAlignedWavDataBytes;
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
  }
  return true;
}

bool LpcmStreamOutput::writeS24Packed(const uint8_t* bytes, size_t frames) {
  if (!isOpen() || frames == 0) return false;
  if (!sendAll(bytes, frames * 6)) return false;
  framesSent_.fetch_add(frames, std::memory_order_release);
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
