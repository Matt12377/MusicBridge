#include "audio_decoder.hpp"

#include <algorithm>
#include <arpa/inet.h>
#include <cctype>
#include <cerrno>
#include <cmath>
#include <csignal>
#include <cstring>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <spawn.h>
#include <sstream>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

extern char** environ;

namespace mousa::audio {
namespace {

constexpr double kPi = 3.14159265358979323846264338327950288;
constexpr size_t kHttpCacheSize = 1024 * 1024; // 1 MiB active + 1 MiB async prefetch = 2 MiB in-RAM sliding window

uint16_t u16LE(const uint8_t* p) noexcept {
  return static_cast<uint16_t>(p[0]) | (static_cast<uint16_t>(p[1]) << 8);
}
uint32_t u32LE(const uint8_t* p) noexcept {
  return static_cast<uint32_t>(p[0]) | (static_cast<uint32_t>(p[1]) << 8) |
         (static_cast<uint32_t>(p[2]) << 16) | (static_cast<uint32_t>(p[3]) << 24);
}
uint64_t u64LE(const uint8_t* p) noexcept {
  return static_cast<uint64_t>(u32LE(p)) | (static_cast<uint64_t>(u32LE(p + 4)) << 32);
}
uint16_t u16BE(const uint8_t* p) noexcept {
  return (static_cast<uint16_t>(p[0]) << 8) | static_cast<uint16_t>(p[1]);
}
uint32_t u32BE(const uint8_t* p) noexcept {
  return (static_cast<uint32_t>(p[0]) << 24) | (static_cast<uint32_t>(p[1]) << 16) |
         (static_cast<uint32_t>(p[2]) << 8) | static_cast<uint32_t>(p[3]);
}
uint64_t u64BE(const uint8_t* p) noexcept {
  return (static_cast<uint64_t>(u32BE(p)) << 32) | static_cast<uint64_t>(u32BE(p + 4));
}

uint8_t reverseBits(uint8_t b) noexcept {
  b = static_cast<uint8_t>(((b & 0xF0U) >> 4) | ((b & 0x0FU) << 4));
  b = static_cast<uint8_t>(((b & 0xCCU) >> 2) | ((b & 0x33U) << 2));
  b = static_cast<uint8_t>(((b & 0xAAU) >> 1) | ((b & 0x55U) << 1));
  return b;
}

std::string toLower(std::string s) {
  std::transform(s.begin(), s.end(), s.begin(), [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
  return s;
}

bool needsFfmpegFallback(const std::string& hint, const std::string& filePath) {
  const auto check = [](const std::string& s) {
    const auto l = toLower(s);
    return l == "ape" || l.ends_with(".ape") || l.find("audio/ape") != std::string::npos ||
           l.find("x-monkeys-audio") != std::string::npos || l == "wv" || l.ends_with(".wv") ||
           l == "ogg" || l.ends_with(".ogg") || l == "opus" || l.ends_with(".opus");
  };
  return check(hint) || check(filePath);
}

AudioFileTypeID hintForFormat(const std::string& hint) {
  const auto lower = toLower(hint);
  if (lower.find("flac") != std::string::npos) return kAudioFileFLACType;
  if (lower.find("wav") != std::string::npos || lower.find("wave") != std::string::npos) return kAudioFileWAVEType;
  if (lower.find("aif") != std::string::npos) return kAudioFileAIFFType;
  if (lower.find("m4a") != std::string::npos || lower.find("alac") != std::string::npos || lower.find("mp4") != std::string::npos) {
    return kAudioFileM4AType;
  }
  if (lower.find("mp3") != std::string::npos || lower.find("mpeg") != std::string::npos) return kAudioFileMP3Type;
  if (lower.find("aac") != std::string::npos) return kAudioFileAAC_ADTSType;
  if (lower.find("caf") != std::string::npos) return kAudioFileCAFType;
  return 0;
}

std::string labelForAudioFormat(AudioFormatID fmt, uint32_t bits) {
  switch (fmt) {
    case kAudioFormatFLAC: return "FLAC";
    case kAudioFormatAppleLossless: return "ALAC";
    case kAudioFormatLinearPCM: return bits > 0 ? ("PCM " + std::to_string(bits) + "-bit") : "PCM";
    case kAudioFormatMPEGLayer3: return "MP3";
    case kAudioFormatMPEG4AAC: return "AAC";
    default: return "Audio";
  }
}

std::string formatDsdRateLabel(const std::string& prefix, uint32_t sampleRate) {
  if (sampleRate % 44100 == 0) {
    return prefix + " DSD" + std::to_string(sampleRate / 44100);
  }
  if (sampleRate % 48000 == 0) {
    return prefix + " DSD" + std::to_string(sampleRate / 48000) + "x48";
  }
  return prefix + " DSD";
}

bool readAllCancellable(int fd, std::vector<uint8_t>& out, size_t maxBytes, const std::atomic<bool>& cancelled) {
  out.clear();
  uint8_t buf[16384];
  while (out.size() < maxBytes) {
    if (cancelled.load(std::memory_order_acquire)) return false;
    const ssize_t n = ::recv(fd, buf, std::min(sizeof(buf), maxBytes - out.size()), 0);
    if (n > 0) {
      out.insert(out.end(), buf, buf + n);
    } else if (n == 0) {
      return true;
    } else if (errno == EINTR) {
      continue;
    } else {
      return false;
    }
  }
  return true;
}

bool sendAllCancellable(int fd, const std::string& data, const std::atomic<bool>& cancelled) {
  size_t sent = 0;
  while (sent < data.size()) {
    if (cancelled.load(std::memory_order_acquire)) return false;
    const ssize_t n = ::send(fd, data.data() + sent, data.size() - sent, 0);
    if (n > 0) sent += static_cast<size_t>(n);
    else if (n < 0 && errno == EINTR) continue;
    else return false;
  }
  return true;
}

double besselI0(double x) noexcept {
  double sum = 1.0;
  double term = 1.0;
  const double half = x * 0.5;
  for (int k = 1; k <= 28; ++k) {
    term *= (half / static_cast<double>(k));
    sum += term * term;
  }
  return sum;
}

// 使用 poll() 联合监听管道读端与取消自管道，避免跨线程关闭正在 read() 的 FD
size_t readPipeCancellable(int fd, int cancelReadFd, uint8_t* dst, size_t bytes,
                           const std::atomic<bool>& cancelled) noexcept {
  if (fd < 0 || !dst || bytes == 0) return 0;
  size_t got = 0;
  while (got < bytes) {
    if (cancelled.load(std::memory_order_acquire)) break;
    struct pollfd pfds[2]{};
    pfds[0].fd = fd;
    pfds[0].events = POLLIN;
    nfds_t nfds = 1;
    if (cancelReadFd >= 0) {
      pfds[1].fd = cancelReadFd;
      pfds[1].events = POLLIN;
      nfds = 2;
    }
    const int rc = ::poll(pfds, nfds, -1);
    if (rc < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (cancelled.load(std::memory_order_acquire)) break;
    if (nfds == 2 && (pfds[1].revents & (POLLIN | POLLHUP | POLLERR))) break;
    if (pfds[0].revents & (POLLIN | POLLHUP | POLLERR | POLLNVAL)) {
      const ssize_t n = ::read(fd, dst + got, bytes - got);
      if (n > 0) {
        got += static_cast<size_t>(n);
      } else if (n == 0) {
        break;
      } else if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) {
        continue;
      } else {
        break;
      }
    }
  }
  return got;
}

bool readExactPipe(int fd, int cancelReadFd, uint8_t* dst, size_t bytes,
                   const std::atomic<bool>& cancelled) noexcept {
  return readPipeCancellable(fd, cancelReadFd, dst, bytes, cancelled) == bytes;
}

// 解析本地源文件的真实无损属性与采样位深（避免对有损/未知格式硬编码 24-bit lossless）
void inspectFfmpegSourceMetadata(const std::string& filePath, bool& isLosslessOut,
                                 uint32_t& bitsOut, std::string& labelOut) {
  isLosslessOut = false;
  bitsOut = 0;
  labelOut = "FFmpeg PCM";
  const std::string lower = toLower(filePath);

  if (lower.ends_with(".ape")) {
    isLosslessOut = true;
    labelOut = "APE (Memory Pipe)";
    LocalFileReader lr;
    std::string err;
    if (lr.open(filePath, err)) {
      uint8_t hdr[128]{};
      const int64_t n = lr.readAt(0, hdr, sizeof(hdr));
      if (n >= 32 && std::memcmp(hdr, "MAC ", 4) == 0) {
        const uint16_t ver = u16LE(hdr + 4);
        if (ver >= 3980 && n >= 12) {
          const uint32_t descBytes = u32LE(hdr + 8);
          if (descBytes >= 52 && descBytes <= 4096) {
            uint8_t apeHdr[24]{};
            if (lr.readAt(static_cast<int64_t>(descBytes), apeHdr, sizeof(apeHdr)) >= 20) {
              const uint16_t bps = u16LE(apeHdr + 18);
              if (bps == 8 || bps == 16 || bps == 24 || bps == 32) bitsOut = bps;
            }
          }
        } else if (ver < 3980) {
          const uint16_t flags = u16LE(hdr + 8);
          if (flags & 0x0001U) bitsOut = 8;
          else if (flags & 0x0008U) bitsOut = 24;
          else bitsOut = 16;
        }
      }
    }
  } else if (lower.ends_with(".wv")) {
    isLosslessOut = true;
    labelOut = "WavPack (Memory Pipe)";
    LocalFileReader lr;
    std::string err;
    if (lr.open(filePath, err)) {
      uint8_t hdr[32]{};
      if (lr.readAt(0, hdr, sizeof(hdr)) >= 32 && std::memcmp(hdr, "wvpk", 4) == 0) {
        const uint32_t flags = u32LE(hdr + 24);
        bitsOut = ((flags & 0x03U) + 1U) * 8U;
        if ((flags & 0x08U) != 0U) {
          // WavPack 混合有损模式（无 .wvc 校验时保守视为非无损）
          isLosslessOut = false;
        }
      }
    }
  } else if (lower.ends_with(".flac")) {
    isLosslessOut = true;
    labelOut = "FLAC (Memory Pipe)";
    LocalFileReader lr;
    std::string err;
    if (lr.open(filePath, err)) {
      bitsOut = AudioDecoder::parseFlacStreamInfoBitsPerSample(lr);
    }
  } else if (lower.ends_with(".wav")) {
    isLosslessOut = true;
    labelOut = "WAV (Memory Pipe)";
  } else if (lower.ends_with(".aif") || lower.ends_with(".aiff")) {
    isLosslessOut = true;
    labelOut = "AIFF (Memory Pipe)";
  } else if (lower.ends_with(".ogg") || lower.ends_with(".oga")) {
    isLosslessOut = false;
    bitsOut = 0;
    labelOut = "Ogg Vorbis (Memory Pipe)";
  } else if (lower.ends_with(".opus")) {
    isLosslessOut = false;
    bitsOut = 0;
    labelOut = "Opus (Memory Pipe)";
  } else if (lower.ends_with(".mp3")) {
    isLosslessOut = false;
    bitsOut = 0;
    labelOut = "MP3 (Memory Pipe)";
  } else if (lower.ends_with(".aac") || lower.ends_with(".m4a")) {
    isLosslessOut = false;
    bitsOut = 0;
    labelOut = "AAC (Memory Pipe)";
  }
}

} // namespace

// --- LoopbackHttpReader ---

LoopbackHttpReader::LoopbackHttpReader() = default;
LoopbackHttpReader::~LoopbackHttpReader() {
  cancel();
  stopPrefetchThread();
}

bool LoopbackHttpReader::parseLoopbackUrl(const std::string& url, uint16_t& port, std::string& path, std::string& error) {
  size_t portStart = 0;
  const std::string p1 = "http://127.0.0.1:";
  const std::string p2 = "http://localhost:";
  if (url.rfind(p1, 0) == 0) portStart = p1.size();
  else if (url.rfind(p2, 0) == 0) portStart = p2.size();
  else {
    error = "原生音频引擎仅允许从本机回环 http://127.0.0.1 取流";
    return false;
  }
  const size_t slashPos = url.find('/', portStart);
  if (slashPos == std::string::npos) {
    error = "回环音频流 URL 缺少路径";
    return false;
  }
  const std::string portStr = url.substr(portStart, slashPos - portStart);
  try {
    const int p = std::stoi(portStr);
    if (p < 1 || p > 65535) {
      error = "回环音频流端口无效";
      return false;
    }
    port = static_cast<uint16_t>(p);
  } catch (...) {
    error = "回环音频流端口解析失败";
    return false;
  }
  path = url.substr(slashPos);
  if (path.find('\r') != std::string::npos || path.find('\n') != std::string::npos) {
    error = "回环音频流路径含非法字符";
    return false;
  }
  return true;
}

int LoopbackHttpReader::connectLoopback() {
  const int fd = ::socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) return -1;

  struct timeval tv {};
  tv.tv_sec = 8;
  tv.tv_usec = 0;
  ::setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
  ::setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
#ifdef SO_NOSIGPIPE
  int nosig = 1;
  ::setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &nosig, sizeof(nosig));
#endif

  struct sockaddr_in addr {};
  addr.sin_family = AF_INET;
  addr.sin_port = htons(port_);
  ::inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr);

  if (::connect(fd, reinterpret_cast<struct sockaddr*>(&addr), sizeof(addr)) != 0) {
    ::close(fd);
    return -1;
  }
  return fd;
}

bool LoopbackHttpReader::sendAndReceive(const std::string& request, size_t maxBytes, HttpResponse& resp, std::string& error) {
  resp = {};
  if (cancelled_.load(std::memory_order_acquire)) {
    error = "已取消读取";
    return false;
  }
  const int fd = connectLoopback();
  if (fd < 0) {
    error = "无法连接本机 StreamGateway 回环端口";
    return false;
  }
  // Track active fd so cancel() can ::shutdown() immediately!
  const bool isPrefetchThread = (std::this_thread::get_id() == prefetchThread_.get_id());
  auto& trackedFd = isPrefetchThread ? prefetchFd_ : activeFd_;
  trackedFd.store(fd, std::memory_order_release);

  struct FdGuard {
    int fd;
    std::atomic<int>& tracked;
    ~FdGuard() {
      tracked.store(-1, std::memory_order_release);
      ::close(fd);
    }
  } guard{fd, trackedFd};

  if (cancelled_.load(std::memory_order_acquire)) {
    error = "已取消读取";
    return false;
  }
  if (!sendAllCancellable(fd, request, cancelled_)) {
    error = "发送回环音频流请求失败";
    return false;
  }

  std::vector<uint8_t> raw;
  const bool ok = readAllCancellable(fd, raw, maxBytes, cancelled_);
  if (!ok || raw.empty()) {
    error = cancelled_.load(std::memory_order_acquire) ? "已取消读取" : "读取回环音频流响应失败";
    return false;
  }

  const char sep[] = "\r\n\r\n";
  auto it = std::search(raw.begin(), raw.end(), sep, sep + 4);
  if (it == raw.end()) {
    error = "回环音频流 HTTP 响应头无效";
    return false;
  }
  const std::string headerStr(raw.begin(), it);
  const size_t bodyOffset = static_cast<size_t>(std::distance(raw.begin(), it)) + 4;

  std::istringstream hs(headerStr);
  std::string statusLine;
  std::getline(hs, statusLine);
  {
    std::istringstream sl(statusLine);
    std::string proto;
    sl >> proto >> resp.statusCode;
  }
  if (resp.statusCode != 200 && resp.statusCode != 206) {
    error = "回环音频流返回 HTTP " + std::to_string(resp.statusCode);
    return false;
  }

  bool chunked = false;
  std::string line;
  while (std::getline(hs, line)) {
    if (!line.empty() && line.back() == '\r') line.pop_back();
    const size_t colon = line.find(':');
    if (colon == std::string::npos) continue;
    const std::string key = toLower(line.substr(0, colon));
    std::string val = line.substr(colon + 1);
    while (!val.empty() && (val.front() == ' ' || val.front() == '\t')) val.erase(val.begin());
    if (key == "content-type") {
      resp.contentType = val;
    } else if (key == "content-length") {
      try { resp.contentLength = std::stoll(val); } catch (...) {}
    } else if (key == "content-range") {
      const size_t slash = val.find('/');
      if (slash != std::string::npos) {
        const std::string tot = val.substr(slash + 1);
        if (tot != "*") {
          try { resp.contentRangeTotal = std::stoll(tot); } catch (...) {}
        }
      }
    } else if (key == "accept-ranges" && toLower(val).find("bytes") != std::string::npos) {
      resp.supportsRange = true;
    } else if (key == "transfer-encoding" && toLower(val).find("chunked") != std::string::npos) {
      chunked = true;
    }
  }

  if (chunked) {
    size_t pos = bodyOffset;
    while (pos < raw.size()) {
      const char crlf[] = "\r\n";
      auto endLine = std::search(raw.begin() + static_cast<ptrdiff_t>(pos), raw.end(), crlf, crlf + 2);
      if (endLine == raw.end()) break;
      const std::string hexLen(raw.begin() + static_cast<ptrdiff_t>(pos), endLine);
      size_t chunkLen = 0;
      try { chunkLen = std::stoull(hexLen, nullptr, 16); } catch (...) { break; }
      pos = static_cast<size_t>(std::distance(raw.begin(), endLine)) + 2;
      if (chunkLen == 0) break;
      if (pos + chunkLen > raw.size()) chunkLen = raw.size() - pos;
      resp.body.insert(resp.body.end(), raw.begin() + static_cast<ptrdiff_t>(pos),
                       raw.begin() + static_cast<ptrdiff_t>(pos + chunkLen));
      pos += chunkLen + 2;
    }
  } else {
    resp.body.assign(raw.begin() + static_cast<ptrdiff_t>(bodyOffset), raw.end());
  }
  return true;
}

bool LoopbackHttpReader::open(const std::string& url, std::string& contentTypeOut, std::string& error) {
  stopPrefetchThread();
  cancelled_.store(false, std::memory_order_release);
  if (!parseLoopbackUrl(url, port_, path_, error)) return false;

  std::ostringstream req;
  req << "GET " << path_ << " HTTP/1.1\r\n"
      << "Host: 127.0.0.1:" << port_ << "\r\n"
      << "Range: bytes=0-" << (kHttpCacheSize - 1) << "\r\n"
      << "Connection: close\r\n\r\n";

  HttpResponse resp;
  // Cap non-range 200 OK body to 128 MiB to prevent runaway memory allocation
  if (!sendAndReceive(req.str(), 128 * 1024 * 1024, resp, error)) return false;

  contentTypeOut = resp.contentType;
  if (resp.statusCode == 206) {
    supportsRange_ = true;
    totalSize_ = (resp.contentRangeTotal > 0) ? resp.contentRangeTotal : static_cast<int64_t>(resp.body.size());
  } else {
    supportsRange_ = resp.supportsRange;
    if (resp.contentLength > 0 && static_cast<size_t>(resp.contentLength) > resp.body.size()) {
      error = "回环音频流响应不完整或超出内存窗口上限";
      return false;
    }
    totalSize_ = static_cast<int64_t>(resp.body.size());
  }

  {
    std::lock_guard<std::mutex> lock(cacheMutex_);
    cacheStart_ = 0;
    cache_ = std::move(resp.body);
  }
  if (supportsRange_ && totalSize_ > static_cast<int64_t>(kHttpCacheSize)) {
    startPrefetchThread();
    // Kick off async prefetch of the next 1 MiB block immediately!
    std::lock_guard<std::mutex> plock(prefetchMutex_);
    prefetchWantOffset_ = static_cast<int64_t>(cache_.size());
    prefetchCv_.notify_one();
  }
  return totalSize_ > 0;
}

bool LoopbackHttpReader::fetchChunk(int64_t offset, size_t length, std::vector<uint8_t>& out, std::string& error) {
  if (cancelled_.load(std::memory_order_acquire)) {
    error = "已取消读取";
    return false;
  }
  const int64_t end = std::min<int64_t>(totalSize_ - 1, offset + static_cast<int64_t>(length) - 1);
  if (end < offset) return false;
  std::ostringstream req;
  req << "GET " << path_ << " HTTP/1.1\r\n"
      << "Host: 127.0.0.1:" << port_ << "\r\n"
      << "Range: bytes=" << offset << "-" << end << "\r\n"
      << "Connection: close\r\n\r\n";

  HttpResponse resp;
  if (!sendAndReceive(req.str(), length + 65536, resp, error)) return false;
  if (resp.statusCode == 206) {
    out = std::move(resp.body);
    return !out.empty();
  }
  // Upstream ignored Range and returned 200 OK from byte 0: slice safely at offset!
  if (resp.statusCode == 200 && offset < static_cast<int64_t>(resp.body.size())) {
    const size_t take = std::min(length, resp.body.size() - static_cast<size_t>(offset));
    out.assign(resp.body.begin() + static_cast<ptrdiff_t>(offset),
               resp.body.begin() + static_cast<ptrdiff_t>(offset + static_cast<int64_t>(take)));
    return !out.empty();
  }
  error = "Range 响应状态或偏移不匹配";
  return false;
}

void LoopbackHttpReader::startPrefetchThread() {
  std::lock_guard<std::mutex> lock(prefetchMutex_);
  prefetchStop_ = false;
  prefetchWantOffset_ = -1;
  prefetchStart_ = -1;
  prefetchBuf_.clear();
  prefetchThread_ = std::thread([this]() { prefetchLoop(); });
}

void LoopbackHttpReader::stopPrefetchThread() {
  {
    std::lock_guard<std::mutex> lock(prefetchMutex_);
    prefetchStop_ = true;
    prefetchCv_.notify_all();
  }
  const int pfd = prefetchFd_.load(std::memory_order_acquire);
  if (pfd >= 0) ::shutdown(pfd, SHUT_RDWR);
  if (prefetchThread_.joinable()) prefetchThread_.join();
}

void LoopbackHttpReader::prefetchLoop() {
  while (true) {
    int64_t want = -1;
    {
      std::unique_lock<std::mutex> lock(prefetchMutex_);
      prefetchCv_.wait(lock, [&]() {
        return prefetchStop_ || cancelled_.load(std::memory_order_acquire) || prefetchWantOffset_ >= 0;
      });
      if (prefetchStop_ || cancelled_.load(std::memory_order_acquire)) return;
      want = prefetchWantOffset_;
      prefetchWantOffset_ = -1;
      if (want >= totalSize_ || (prefetchStart_ == want && !prefetchBuf_.empty())) continue;
    }
    std::vector<uint8_t> fetched;
    std::string err;
    if (fetchChunk(want, kHttpCacheSize, fetched, err) && !fetched.empty()) {
      std::lock_guard<std::mutex> lock(prefetchMutex_);
      prefetchStart_ = want;
      prefetchBuf_ = std::move(fetched);
    }
  }
}

int64_t LoopbackHttpReader::readAt(int64_t offset, uint8_t* dst, size_t maxBytes) {
  if (cancelled_.load(std::memory_order_acquire) || offset < 0 || totalSize_ <= 0 || offset >= totalSize_ || maxBytes == 0) {
    return 0;
  }
  const size_t clamped = static_cast<size_t>(std::min<int64_t>(static_cast<int64_t>(maxBytes), totalSize_ - offset));

  std::lock_guard<std::mutex> lock(cacheMutex_);
  if (offset >= cacheStart_ && offset + static_cast<int64_t>(clamped) <= cacheStart_ + static_cast<int64_t>(cache_.size())) {
    std::memcpy(dst, cache_.data() + (offset - cacheStart_), clamped);
    // Trigger async read-ahead when cursor passes 50% of current 1 MiB window!
    if (supportsRange_) {
      const int64_t cacheEnd = cacheStart_ + static_cast<int64_t>(cache_.size());
      if (cacheEnd < totalSize_ && offset >= cacheStart_ + static_cast<int64_t>(cache_.size() / 2)) {
        std::lock_guard<std::mutex> plock(prefetchMutex_);
        if (prefetchStart_ != cacheEnd && prefetchWantOffset_ != cacheEnd) {
          prefetchWantOffset_ = cacheEnd;
          prefetchCv_.notify_one();
        }
      }
    }
    return static_cast<int64_t>(clamped);
  }

  if (!supportsRange_) {
    if (offset >= cacheStart_ && offset < cacheStart_ + static_cast<int64_t>(cache_.size())) {
      const size_t avail = static_cast<size_t>(cacheStart_ + static_cast<int64_t>(cache_.size()) - offset);
      const size_t take = std::min(clamped, avail);
      std::memcpy(dst, cache_.data() + (offset - cacheStart_), take);
      return static_cast<int64_t>(take);
    }
    return 0;
  }

  // Check if async background prefetch already has this block ready in RAM!
  {
    std::lock_guard<std::mutex> plock(prefetchMutex_);
    if (prefetchStart_ >= 0 && offset >= prefetchStart_ &&
        offset + static_cast<int64_t>(clamped) <= prefetchStart_ + static_cast<int64_t>(prefetchBuf_.size())) {
      cacheStart_ = prefetchStart_;
      cache_ = std::move(prefetchBuf_);
      prefetchStart_ = -1;
      const int64_t nextEnd = cacheStart_ + static_cast<int64_t>(cache_.size());
      if (nextEnd < totalSize_) {
        prefetchWantOffset_ = nextEnd;
        prefetchCv_.notify_one();
      }
      std::memcpy(dst, cache_.data() + (offset - cacheStart_), clamped);
      return static_cast<int64_t>(clamped);
    }
  }

  const size_t fetchLen = std::max(clamped, kHttpCacheSize);
  std::vector<uint8_t> fetched;
  std::string err;
  if (!fetchChunk(offset, fetchLen, fetched, err) || fetched.empty()) {
    return 0;
  }
  cacheStart_ = offset;
  cache_ = std::move(fetched);
  const int64_t nextEnd = cacheStart_ + static_cast<int64_t>(cache_.size());
  if (nextEnd < totalSize_) {
    std::lock_guard<std::mutex> plock(prefetchMutex_);
    prefetchWantOffset_ = nextEnd;
    prefetchCv_.notify_one();
  }
  const size_t take = std::min(clamped, cache_.size());
  std::memcpy(dst, cache_.data(), take);
  return static_cast<int64_t>(take);
}

void LoopbackHttpReader::cancel() {
  cancelled_.store(true, std::memory_order_release);
  const int fd = activeFd_.load(std::memory_order_acquire);
  if (fd >= 0) ::shutdown(fd, SHUT_RDWR);
  const int pfd = prefetchFd_.load(std::memory_order_acquire);
  if (pfd >= 0) ::shutdown(pfd, SHUT_RDWR);
  prefetchCv_.notify_all();
}

// --- LocalFileReader ---

LocalFileReader::LocalFileReader() = default;
LocalFileReader::~LocalFileReader() {
  if (fd_ >= 0) ::close(fd_);
}

bool LocalFileReader::open(const std::string& filePath, std::string& error) {
  fd_ = ::open(filePath.c_str(), O_RDONLY);
  if (fd_ < 0) {
    error = "无法以只读方式打开音频文件";
    return false;
  }
  struct stat st {};
  if (::fstat(fd_, &st) != 0 || !S_ISREG(st.st_mode) || st.st_size <= 0) {
    ::close(fd_);
    fd_ = -1;
    error = "音频文件状态无效或为空";
    return false;
  }
  size_ = static_cast<int64_t>(st.st_size);
  return true;
}

int64_t LocalFileReader::readAt(int64_t offset, uint8_t* dst, size_t maxBytes) {
  if (cancelled_.load(std::memory_order_acquire) || fd_ < 0 || offset < 0 || offset >= size_ || maxBytes == 0) {
    return 0;
  }
  const size_t clamped = static_cast<size_t>(std::min<int64_t>(static_cast<int64_t>(maxBytes), size_ - offset));
  if (clamped >= kReadAheadBytes) {
    size_t total = 0;
    while (total < clamped) {
      const ssize_t n = ::pread(fd_, dst + total, clamped - total, static_cast<off_t>(offset + static_cast<int64_t>(total)));
      if (n > 0) total += static_cast<size_t>(n);
      else if (n < 0 && errno == EINTR) continue;
      else break;
    }
    return static_cast<int64_t>(total);
  }

  std::lock_guard<std::mutex> lock(bufMutex_);
  if (buf_.empty()) buf_.resize(kReadAheadBytes);
  size_t total = 0;
  while (total < clamped && !cancelled_.load(std::memory_order_acquire)) {
    const int64_t cur = offset + static_cast<int64_t>(total);
    if (cur < bufStart_ || cur >= bufStart_ + static_cast<int64_t>(bufLen_)) {
      const size_t want = static_cast<size_t>(std::min<int64_t>(static_cast<int64_t>(kReadAheadBytes), size_ - cur));
      size_t filled = 0;
      while (filled < want) {
        const ssize_t n = ::pread(fd_, buf_.data() + filled, want - filled, static_cast<off_t>(cur + static_cast<int64_t>(filled)));
        if (n > 0) filled += static_cast<size_t>(n);
        else if (n < 0 && errno == EINTR) continue;
        else break;
      }
      bufStart_ = cur;
      bufLen_ = filled;
      if (filled == 0) break;
    }
    const size_t inBufOff = static_cast<size_t>(cur - bufStart_);
    const size_t avail = bufLen_ - inBufOff;
    const size_t take = std::min(clamped - total, avail);
    std::memcpy(dst + total, buf_.data() + inBufOff, take);
    total += take;
  }
  return static_cast<int64_t>(total);
}

// --- AudioDecoder ---

AudioDecoder::AudioDecoder() {
  int fds[2]{-1, -1};
  if (::pipe(fds) == 0) {
    for (int fd : fds) {
      const int fl = ::fcntl(fd, F_GETFL, 0);
      if (fl >= 0) ::fcntl(fd, F_SETFL, fl | O_NONBLOCK);
      ::fcntl(fd, F_SETFD, FD_CLOEXEC);
    }
    cancelPipeReadFd_ = fds[0];
    cancelPipeWriteFd_ = fds[1];
  }
}

AudioDecoder::~AudioDecoder() {
  close();
  if (cancelPipeReadFd_ >= 0) {
    ::close(cancelPipeReadFd_);
    cancelPipeReadFd_ = -1;
  }
  if (cancelPipeWriteFd_ >= 0) {
    ::close(cancelPipeWriteFd_);
    cancelPipeWriteFd_ = -1;
  }
}

uint32_t AudioDecoder::bitsPerSampleFromAlacFlags(uint32_t formatFlags) noexcept {
  switch (formatFlags) {
    case kAppleLosslessFormatFlag_16BitSourceData: return 16;
    case kAppleLosslessFormatFlag_20BitSourceData: return 20;
    case kAppleLosslessFormatFlag_24BitSourceData: return 24;
    case kAppleLosslessFormatFlag_32BitSourceData: return 32;
    default: return 0;
  }
}

uint32_t AudioDecoder::parseFlacStreamInfoBitsPerSample(RandomAccessReader& reader) noexcept {
  const int64_t totalSize = reader.size();
  int64_t offset = 0;

  // 跳过可能位于 FLAC 头部之前的 ID3v2 标签（最多 4 层，防止畸形文件死循环）
  for (int guard = 0; guard < 4 && offset + 10 <= totalSize; ++guard) {
    uint8_t id3[10]{};
    if (reader.readAt(offset, id3, sizeof(id3)) < 10) return 0;
    if (std::memcmp(id3, "ID3", 3) != 0) break;
    const uint32_t tagSize = (static_cast<uint32_t>(id3[6] & 0x7FU) << 21) |
                             (static_cast<uint32_t>(id3[7] & 0x7FU) << 14) |
                             (static_cast<uint32_t>(id3[8] & 0x7FU) << 7) |
                             static_cast<uint32_t>(id3[9] & 0x7FU);
    const int64_t footer = (id3[5] & 0x10U) ? 10 : 0;
    const int64_t nextOffset = offset + 10 + static_cast<int64_t>(tagSize) + footer;
    if (nextOffset <= offset || nextOffset > totalSize) return 0;
    offset = nextOffset;
  }

  // 读取 "fLaC"(4) + STREAMINFO 块头(4) + STREAMINFO 内容(34) = 42 字节
  uint8_t buf[42]{};
  if (offset + 42 > totalSize || reader.readAt(offset, buf, sizeof(buf)) < 42) return 0;
  if (std::memcmp(buf, "fLaC", 4) != 0) return 0;
  const uint8_t blockType = buf[4] & 0x7FU;
  const uint32_t blockLen = (static_cast<uint32_t>(buf[5]) << 16) |
                            (static_cast<uint32_t>(buf[6]) << 8) |
                            static_cast<uint32_t>(buf[7]);
  if (blockType != 0 || blockLen < 34) return 0;

  // STREAMINFO 起始于 buf + 8：位深-1 位于 si[12] 最低 1 位与 si[13] 高 4 位
  const uint8_t* si = buf + 8;
  const uint32_t bps = ((static_cast<uint32_t>(si[12] & 0x01U) << 4) |
                        static_cast<uint32_t>(si[13] >> 4)) + 1U;
  return (bps >= 4U && bps <= 32U) ? bps : 0U;
}

void AudioDecoder::drainCancelPipe() noexcept {
  if (cancelPipeReadFd_ < 0) return;
  uint8_t sink[64];
  while (::read(cancelPipeReadFd_, sink, sizeof(sink)) > 0) {}
}

std::vector<double> AudioDecoder::buildKaiserLowpass(size_t taps, double normalizedCutoff, double beta) {
  std::vector<double> h(taps, 0.0);
  const double half = static_cast<double>(taps - 1) * 0.5;
  const double invI0 = 1.0 / besselI0(beta);
  double sum = 0.0;
  for (size_t i = 0; i < taps; ++i) {
    const double n = static_cast<double>(i) - half;
    const double norm = (half > 0.0) ? (n / half) : 0.0;
    const double win = besselI0(beta * std::sqrt(std::max(0.0, 1.0 - norm * norm))) * invI0;
    const double x = 2.0 * kPi * normalizedCutoff * n;
    const double sinc = (std::abs(x) < 1e-12) ? (2.0 * normalizedCutoff) : (std::sin(x) / (kPi * n));
    h[i] = sinc * win;
    sum += h[i];
  }
  if (std::abs(sum) > 1e-12) {
    for (double& v : h) v /= sum;
  }
  return h;
}

void AudioDecoder::closeFfmpegPipe() {
  pid_t pid = -1;
  {
    std::lock_guard<std::mutex> lock(ffmpegProcMutex_);
    pid = ffmpegPid_.exchange(-1, std::memory_order_acq_rel);
    if (pid > 0) {
      ::kill(pid, SIGKILL);
    }
  }
  // 仅由持有端通过原子 exchange(-1) 关闭 ffmpegPipeFd_，杜绝 double-close 与关闭在读 FD 竞态
  const int fd = ffmpegPipeFd_.exchange(-1, std::memory_order_acq_rel);
  if (fd >= 0) {
    ::close(fd);
  }
  if (pid > 0) {
    int status = 0;
    while (::waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
  }
  ffmpegOpenedAtMs_ = 0;
  ffmpegHasReadData_ = false;
}

void AudioDecoder::close() {
  closeFfmpegPipe();
  if (extFile_) {
    ExtAudioFileDispose(extFile_);
    extFile_ = nullptr;
  }
  if (audioFile_) {
    AudioFileClose(audioFile_);
    audioFile_ = nullptr;
  }
  {
    std::lock_guard<std::mutex> lock(readerMutex_);
    if (reader_) reader_->cancel();
    reader_.reset();
  }
  info_ = {};
  segmentStartMs_ = 0;
  segmentEndMs_ = 0;
  endPcmFrame_ = 0;
  endDsdBitOffset_ = 0;
  currentPcmFrame_ = 0;
  dsdCurrentBitOffset_ = 0;
  dopMarkerToggle_ = 0;
}

void AudioDecoder::cancel() {
  {
    std::lock_guard<std::mutex> lock(ffmpegProcMutex_);
    ffmpegCancelled_.store(true, std::memory_order_release);
    // 通过取消自管道立即唤醒阻塞在 poll() 的读线程，并对子进程发送 SIGKILL，绝不在此处 close(ffmpegPipeFd_)
    if (cancelPipeWriteFd_ >= 0) {
      const uint8_t wake = 1;
      const ssize_t ignored = ::write(cancelPipeWriteFd_, &wake, 1);
      (void)ignored;
    }
    const pid_t pid = ffmpegPid_.load(std::memory_order_acquire);
    if (pid > 0) {
      ::kill(pid, SIGKILL);
    }
  }
  std::lock_guard<std::mutex> lock(readerMutex_);
  if (reader_) reader_->cancel();
}

OSStatus AudioDecoder::afReadProc(void* clientData, SInt64 inPosition, UInt32 requestCount, void* buffer, UInt32* actualCount) {
  auto* reader = static_cast<RandomAccessReader*>(clientData);
  if (!reader || !buffer || !actualCount) return kAudioFileUnspecifiedError;
  if (inPosition < 0 || inPosition >= reader->size()) {
    *actualCount = 0;
    return noErr;
  }
  const int64_t n = reader->readAt(inPosition, static_cast<uint8_t*>(buffer), requestCount);
  *actualCount = static_cast<UInt32>(std::max<int64_t>(0, n));
  return noErr;
}

SInt64 AudioDecoder::afGetSizeProc(void* clientData) {
  auto* reader = static_cast<RandomAccessReader*>(clientData);
  return reader ? reader->size() : 0;
}

bool AudioDecoder::openFfmpegPipe(const std::string& filePath, const std::string& ffmpegPath, uint64_t startMs, std::string& error) {
  closeFfmpegPipe();
  if (ffmpegCancelled_.load(std::memory_order_acquire)) {
    error = "FFmpeg 解码已取消";
    return false;
  }
  if (filePath.empty() || ffmpegPath.empty()) {
    error = "缺少本地文件路径或 FFmpeg 解码器路径";
    return false;
  }
  ffmpegPath_ = ffmpegPath;
  ffmpegFilePath_ = filePath;

  const int rawSrcFd = ::open(filePath.c_str(), O_RDONLY);
  if (rawSrcFd < 0) {
    error = "无法只读打开本地音频文件";
    return false;
  }
  int srcFd = rawSrcFd;
  if (srcFd <= 3) {
    srcFd = ::fcntl(rawSrcFd, F_DUPFD, 4);
    ::close(rawSrcFd);
    if (srcFd < 0) {
      error = "分配 FFmpeg 输入文件描述符失败";
      return false;
    }
  }

  int pipeFds[2]{-1, -1};
  if (::pipe(pipeFds) != 0) {
    ::close(srcFd);
    error = "创建 FFmpeg 内存管道失败";
    return false;
  }

  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_adddup2(&actions, pipeFds[1], STDOUT_FILENO);
  posix_spawn_file_actions_addclose(&actions, pipeFds[0]);
  if (pipeFds[1] != STDOUT_FILENO) posix_spawn_file_actions_addclose(&actions, pipeFds[1]);
  posix_spawn_file_actions_adddup2(&actions, srcFd, 3);
  if (srcFd != 3) posix_spawn_file_actions_addclose(&actions, srcFd);
  posix_spawn_file_actions_addopen(&actions, STDIN_FILENO, "/dev/null", O_RDONLY, 0);
  posix_spawn_file_actions_addopen(&actions, STDERR_FILENO, "/dev/null", O_WRONLY, 0);

  // Strictly read-only fd:3 -> memory pipe fd:1, zero disk cache!
  // Uses bundled cue-ffmpeg's compiled-in fd protocol & lossless pcm_s32le WAV muxer.
  std::vector<std::string> argStrs;
  argStrs.push_back(ffmpegPath);
  argStrs.push_back("-nostdin");
  argStrs.push_back("-v");
  argStrs.push_back("error");
  if (startMs > 0) {
    std::ostringstream ss;
    ss.imbue(std::locale::classic());
    ss << (static_cast<double>(startMs) / 1000.0);
    argStrs.push_back("-ss");
    argStrs.push_back(ss.str());
  }
  argStrs.push_back("-fd");
  argStrs.push_back("3");
  argStrs.push_back("-i");
  argStrs.push_back("fd:");
  argStrs.push_back("-vn");
  argStrs.push_back("-sn");
  argStrs.push_back("-ac");
  argStrs.push_back("2");
  argStrs.push_back("-c:a");
  argStrs.push_back("pcm_s32le");
  argStrs.push_back("-f");
  argStrs.push_back("wav");
  argStrs.push_back("-fd");
  argStrs.push_back("1");
  argStrs.push_back("fd:");

  std::vector<char*> argv;
  argv.reserve(argStrs.size() + 1);
  for (auto& s : argStrs) argv.push_back(s.data());
  argv.push_back(nullptr);

  pid_t pid = -1;
  const int spawnRes = ::posix_spawn(&pid, ffmpegPath.c_str(), &actions, nullptr, argv.data(), environ);
  posix_spawn_file_actions_destroy(&actions);
  ::close(pipeFds[1]);
  ::close(srcFd);
  if (spawnRes != 0 || pid <= 0) {
    ::close(pipeFds[0]);
    error = "启动 FFmpeg 内存管道解码器失败";
    return false;
  }
  // 将管道读端设为非阻塞 + CLOEXEC，配合 poll() 实现零竞态可中断读取
  {
    const int fl = ::fcntl(pipeFds[0], F_GETFL, 0);
    if (fl >= 0) ::fcntl(pipeFds[0], F_SETFL, fl | O_NONBLOCK);
    ::fcntl(pipeFds[0], F_SETFD, FD_CLOEXEC);
  }
  {
    std::lock_guard<std::mutex> lock(ffmpegProcMutex_);
    if (ffmpegCancelled_.load(std::memory_order_acquire)) {
      ::kill(pid, SIGKILL);
      ::close(pipeFds[0]);
      int st = 0;
      while (::waitpid(pid, &st, 0) < 0 && errno == EINTR) {}
      error = "FFmpeg 解码已取消";
      return false;
    }
    ffmpegPipeFd_.store(pipeFds[0], std::memory_order_release);
    ffmpegPid_.store(pid, std::memory_order_release);
  }

  const int pipeFd = ffmpegPipeFd_.load(std::memory_order_acquire);
  // Parse streamed RIFF/WAVE header until "data" chunk to extract exact native sample rate!
  uint8_t riff[12]{};
  if (!readExactPipe(pipeFd, cancelPipeReadFd_, riff, 12, ffmpegCancelled_) ||
      std::memcmp(riff, "RIFF", 4) != 0 || std::memcmp(riff + 8, "WAVE", 4) != 0) {
    closeFfmpegPipe();
    error = "FFmpeg 管道输出不是有效的 WAV PCM 流";
    return false;
  }

  uint32_t sampleRate = 44100;
  uint16_t channels = 2;
  bool foundData = false;
  for (int guard = 0; guard < 16; ++guard) {
    uint8_t chHdr[8]{};
    if (!readExactPipe(pipeFd, cancelPipeReadFd_, chHdr, 8, ffmpegCancelled_)) break;
    const uint32_t sz = u32LE(chHdr + 4);
    if (std::memcmp(chHdr, "data", 4) == 0) {
      foundData = true;
      break;
    }
    if (sz > 65536) break;
    std::vector<uint8_t> chunk(sz + (sz & 1U));
    if (!chunk.empty() && !readExactPipe(pipeFd, cancelPipeReadFd_, chunk.data(), chunk.size(), ffmpegCancelled_)) break;
    if (std::memcmp(chHdr, "fmt ", 4) == 0 && sz >= 16) {
      channels = u16LE(chunk.data() + 2);
      sampleRate = std::clamp(u32LE(chunk.data() + 4), 8000U, 768000U);
    }
  }
  if (!foundData) {
    closeFfmpegPipe();
    error = "FFmpeg 管道未能输出音频数据块";
    return false;
  }

  bool srcLossless = false;
  uint32_t srcBits = 0;
  std::string srcLabel;
  inspectFfmpegSourceMetadata(filePath, srcLossless, srcBits, srcLabel);

  info_.kind = AudioSourceKind::FfmpegPipe;
  info_.isDsd = false;
  info_.isLossless = srcLossless;
  info_.channels = channels;
  info_.sourceSampleRateHz = sampleRate;
  info_.pcmSampleRateHz = sampleRate;
  info_.dopSampleRateHz = 0;
  info_.sourceBitsPerSample = srcBits;
  info_.formatLabel = std::move(srcLabel);
  currentPcmFrame_ = (startMs * static_cast<uint64_t>(sampleRate)) / 1000ULL;
  ffmpegOpenedAtMs_ = startMs;
  ffmpegHasReadData_ = false;
  return true;
}

bool AudioDecoder::openLoopbackUrl(const std::string& url, const std::string& formatHint, std::string& error,
                                   const std::string& localFilePath, const std::string& ffmpegPath,
                                   uint64_t initialStartMs) {
  close();
  {
    std::lock_guard<std::mutex> lock(ffmpegProcMutex_);
    ffmpegCancelled_.store(false, std::memory_order_release);
    drainCancelPipe();
  }
  if (!localFilePath.empty() && !ffmpegPath.empty() && needsFfmpegFallback(formatHint, localFilePath)) {
    return openFfmpegPipe(localFilePath, ffmpegPath, initialStartMs, error);
  }
  auto http = std::make_unique<LoopbackHttpReader>();
  std::string contentType;
  if (!http->open(url, contentType, error)) return false;
  const std::string mergedHint = formatHint.empty() ? contentType : formatHint;
  if (openFromReader(std::move(http), mergedHint, error)) return true;
  if (!localFilePath.empty() && !ffmpegPath.empty()) {
    return openFfmpegPipe(localFilePath, ffmpegPath, initialStartMs, error);
  }
  return false;
}

bool AudioDecoder::openLocalFile(const std::string& filePath, std::string& error, const std::string& ffmpegPath,
                                 uint64_t initialStartMs) {
  close();
  {
    std::lock_guard<std::mutex> lock(ffmpegProcMutex_);
    ffmpegCancelled_.store(false, std::memory_order_release);
    drainCancelPipe();
  }
  const size_t dot = filePath.rfind('.');
  const std::string ext = (dot != std::string::npos) ? filePath.substr(dot + 1) : "";
  if (!ffmpegPath.empty() && needsFfmpegFallback(ext, filePath)) {
    return openFfmpegPipe(filePath, ffmpegPath, initialStartMs, error);
  }
  auto local = std::make_unique<LocalFileReader>();
  if (!local->open(filePath, error)) return false;
  if (openFromReader(std::move(local), ext, error)) return true;
  if (!ffmpegPath.empty()) {
    return openFfmpegPipe(filePath, ffmpegPath, initialStartMs, error);
  }
  return false;
}

bool AudioDecoder::openFromReader(std::unique_ptr<RandomAccessReader> reader, const std::string& formatHint, std::string& error) {
  {
    std::lock_guard<std::mutex> lock(readerMutex_);
    reader_ = std::move(reader);
  }
  uint8_t magic[16]{};
  if (reader_->readAt(0, magic, sizeof(magic)) < 12) {
    error = "音频头部数据不足";
    return false;
  }
  if (std::memcmp(magic, "DSD ", 4) == 0) {
    return tryOpenDsf(error);
  }
  if (std::memcmp(magic, "FRM8", 4) == 0 && std::memcmp(magic + 12, "DSD ", 4) == 0) {
    return tryOpenDff(error);
  }
  return openAudioToolbox(formatHint, error);
}

void AudioDecoder::setSegmentBounds(uint64_t startMs, uint64_t endMs) {
  segmentStartMs_ = startMs;
  segmentEndMs_ = (endMs > startMs) ? endMs : 0;
  if (segmentEndMs_ > 0) {
    if (info_.isDsd && info_.sourceSampleRateHz > 0) {
      endDsdBitOffset_ = std::min<uint64_t>(
          dsdTotalBitsPerChannel_,
          static_cast<uint64_t>(std::llround(static_cast<double>(segmentEndMs_) * static_cast<double>(info_.sourceSampleRateHz) / 1000.0)));
    } else if (info_.pcmSampleRateHz > 0) {
      endPcmFrame_ = static_cast<uint64_t>(std::llround(static_cast<double>(segmentEndMs_) * static_cast<double>(info_.pcmSampleRateHz) / 1000.0));
    }
  } else {
    endPcmFrame_ = 0;
    endDsdBitOffset_ = 0;
  }
  if (segmentStartMs_ > 0) {
    // 若 FFmpeg 管道已在打开时直接定位到 segmentStartMs_ 且尚未消费帧，避免二次重复启动 FFmpeg
    if (!(info_.kind == AudioSourceKind::FfmpegPipe && !ffmpegHasReadData_ && ffmpegOpenedAtMs_ == segmentStartMs_)) {
      seekMs(0);
    }
  }
}

uint64_t AudioDecoder::effectiveDurationMs() const noexcept {
  if (segmentEndMs_ > segmentStartMs_) return segmentEndMs_ - segmentStartMs_;
  if (info_.durationMs > segmentStartMs_) return info_.durationMs - segmentStartMs_;
  return info_.durationMs;
}

void AudioDecoder::initDsdDecimator(uint32_t decimationFactor) {
  dsdDecimFactor_ = decimationFactor;
  // 2-stage cascade: Stage 1 = 8x (65 taps, cutoff 0.45/8, beta 9.5 -> >95 dB rejection of aliasing images)
  // Stage 2 = 4x (DSD64, 129 taps) or 8x (DSD128/256, 257 taps), cutoff 0.435/M2, beta 10.5 (>105 dB stopband, <0.03 dB @ 20kHz!)
  dsdStage1Factor_ = 8;
  dsdStage2Factor_ = std::max<uint32_t>(1, decimationFactor / dsdStage1Factor_);
  const size_t taps1 = 65;
  const size_t taps2 = static_cast<size_t>(dsdStage2Factor_) * 32 + 1;

  dsdFir1_ = buildKaiserLowpass(taps1, 0.45 / static_cast<double>(dsdStage1Factor_), 9.5);
  dsdHist1L_.assign(taps1, 0.0);
  dsdHist1R_.assign(taps1, 0.0);
  dsdHist1Pos_ = 0;

  dsdFir2_ = buildKaiserLowpass(taps2, 0.435 / static_cast<double>(dsdStage2Factor_), 10.5);
  dsdHist2L_.assign(taps2, 0.0);
  dsdHist2R_.assign(taps2, 0.0);
  dsdHist2Pos_ = 0;
}

bool AudioDecoder::tryOpenDsf(std::string& error) {
  uint8_t hdr[92]{};
  if (reader_->readAt(0, hdr, sizeof(hdr)) < 92) {
    error = "DSF 文件头不完整";
    return false;
  }
  const uint64_t dsdChunkSize = u64LE(hdr + 4);
  if (dsdChunkSize != 28 || std::memcmp(hdr + 28, "fmt ", 4) != 0) {
    error = "DSF fmt 块格式无效";
    return false;
  }
  const uint64_t fmtSize = u64LE(hdr + 32);
  const uint32_t formatId = u32LE(hdr + 44);
  const uint32_t channels = u32LE(hdr + 52);
  const uint32_t sampleRate = u32LE(hdr + 56);
  const uint32_t bitsPerSample = u32LE(hdr + 60);
  const uint64_t sampleCount = u64LE(hdr + 64);
  const uint32_t blockSize = u32LE(hdr + 72);

  if (formatId != 0 || channels < 1 || channels > 2 || blockSize < 16 || blockSize > 65536 ||
      sampleRate < 2822400 || sampleRate > 24576000) {
    error = "不支持的 DSF 参数（仅支持单/双声道 DSD64–DSD512）";
    return false;
  }

  const int64_t dataChunkPos = static_cast<int64_t>(28 + fmtSize);
  uint8_t dataHdr[12]{};
  if (reader_->readAt(dataChunkPos, dataHdr, sizeof(dataHdr)) < 12 || std::memcmp(dataHdr, "data", 4) != 0) {
    error = "DSF 缺少 data 块";
    return false;
  }
  const uint64_t dataChunkSize = u64LE(dataHdr + 4);
  dsdDataOffset_ = dataChunkPos + 12;
  dsdDataBytes_ = static_cast<int64_t>(dataChunkSize >= 12 ? dataChunkSize - 12 : 0);
  dsdTotalBitsPerChannel_ = sampleCount;
  dsdBlockSizePerChannel_ = blockSize;
  dsdLsbFirst_ = (bitsPerSample == 1);
  dsdCurrentBitOffset_ = 0;

  const uint32_t decim = (sampleRate >= 22579200) ? 128 : ((sampleRate >= 11289600) ? 64 : 32);
  initDsdDecimator(decim);

  info_.kind = AudioSourceKind::Dsf;
  info_.isDsd = true;
  info_.isLossless = true;
  info_.channels = channels;
  info_.sourceSampleRateHz = sampleRate;
  info_.sourceBitsPerSample = 1;
  info_.pcmSampleRateHz = sampleRate / decim;
  // CoreAudio DoP supports up to 768 kHz carrier (DSD256); DSD512 gracefully uses 64-bit FIR PCM!
  info_.dopSampleRateHz = (sampleRate / 16 <= 768000) ? (sampleRate / 16) : 0;
  info_.totalPcmFrames = sampleCount / decim;
  info_.durationMs = static_cast<uint64_t>(std::llround(static_cast<double>(sampleCount) * 1000.0 / static_cast<double>(sampleRate)));
  info_.formatLabel = formatDsdRateLabel("DSF", sampleRate);
  return true;
}

bool AudioDecoder::tryOpenDff(std::string& error) {
  int64_t offset = 16; // after FRM8 + size + DSD
  const int64_t fileSize = reader_->size();
  uint32_t sampleRate = 0;
  uint32_t channels = 0;
  bool uncompressed = true;
  int64_t dsdOff = 0;
  int64_t dsdLen = 0;

  // Scan ALL top-level chunks (handles DSD before PROP as well as PROP before DSD!) with strict overflow checks
  while (offset + 12 <= fileSize) {
    uint8_t ch[12]{};
    if (reader_->readAt(offset, ch, 12) < 12) break;
    const uint64_t sz = u64BE(ch + 4);
    const int64_t body = offset + 12;
    if (sz > static_cast<uint64_t>(fileSize - body)) break;
    const int64_t chunkEnd = body + static_cast<int64_t>(sz);

    if (std::memcmp(ch, "PROP", 4) == 0 && sz >= 4) {
      int64_t sub = body + 4; // skip "SND "
      while (sub + 12 <= chunkEnd) {
        uint8_t sc[12]{};
        if (reader_->readAt(sub, sc, 12) < 12) break;
        const uint64_t ssz = u64BE(sc + 4);
        const int64_t sbody = sub + 12;
        if (ssz > static_cast<uint64_t>(chunkEnd - sbody)) break;
        if (std::memcmp(sc, "FS  ", 4) == 0 && ssz >= 4) {
          uint8_t b[4]{};
          reader_->readAt(sbody, b, 4);
          sampleRate = u32BE(b);
        } else if (std::memcmp(sc, "CHNL", 4) == 0 && ssz >= 2) {
          uint8_t b[2]{};
          reader_->readAt(sbody, b, 2);
          channels = u16BE(b);
        } else if (std::memcmp(sc, "CMPR", 4) == 0 && ssz >= 4) {
          uint8_t b[4]{};
          reader_->readAt(sbody, b, 4);
          uncompressed = (std::memcmp(b, "DSD ", 4) == 0);
        }
        const int64_t nextSub = sbody + static_cast<int64_t>(ssz) + static_cast<int64_t>(ssz & 1U);
        if (nextSub <= sub) break;
        sub = nextSub;
      }
    } else if (std::memcmp(ch, "DSD ", 4) == 0) {
      dsdOff = body;
      dsdLen = static_cast<int64_t>(sz);
    }
    const int64_t nextOff = chunkEnd + static_cast<int64_t>(sz & 1U);
    if (nextOff <= offset) break;
    offset = nextOff;
  }

  if (!uncompressed || sampleRate < 2822400 || sampleRate > 24576000 || channels < 1 || channels > 2 || dsdOff <= 0 || dsdLen <= 0) {
    error = "不支持的 DFF（暂不支持 DST 压缩或超多声道）";
    return false;
  }

  dsdDataOffset_ = dsdOff;
  dsdDataBytes_ = dsdLen;
  dsdTotalBitsPerChannel_ = static_cast<uint64_t>(dsdLen / channels) * 8ULL;
  dsdBlockSizePerChannel_ = 1;
  dsdLsbFirst_ = false;
  dsdCurrentBitOffset_ = 0;

  const uint32_t decim = (sampleRate >= 22579200) ? 128 : ((sampleRate >= 11289600) ? 64 : 32);
  initDsdDecimator(decim);

  info_.kind = AudioSourceKind::Dff;
  info_.isDsd = true;
  info_.isLossless = true;
  info_.channels = channels;
  info_.sourceSampleRateHz = sampleRate;
  info_.sourceBitsPerSample = 1;
  info_.pcmSampleRateHz = sampleRate / decim;
  info_.dopSampleRateHz = (sampleRate / 16 <= 768000) ? (sampleRate / 16) : 0;
  info_.totalPcmFrames = dsdTotalBitsPerChannel_ / decim;
  info_.durationMs = static_cast<uint64_t>(std::llround(static_cast<double>(dsdTotalBitsPerChannel_) * 1000.0 / static_cast<double>(sampleRate)));
  info_.formatLabel = formatDsdRateLabel("DFF", sampleRate);
  return true;
}

bool AudioDecoder::openAudioToolbox(const std::string& formatHint, std::string& error) {
  const AudioFileTypeID hint = hintForFormat(formatHint);
  OSStatus st = AudioFileOpenWithCallbacks(reader_.get(), afReadProc, nullptr, afGetSizeProc, nullptr, hint, &audioFile_);
  if (st != noErr && hint != 0) {
    st = AudioFileOpenWithCallbacks(reader_.get(), afReadProc, nullptr, afGetSizeProc, nullptr, 0, &audioFile_);
  }
  if (st != noErr || !audioFile_) {
    error = "AudioToolbox 无法识别该音频容器（OSStatus " + std::to_string(st) + "）";
    return false;
  }

  st = ExtAudioFileWrapAudioFileID(audioFile_, false, &extFile_);
  if (st != noErr || !extFile_) {
    AudioFileClose(audioFile_);
    audioFile_ = nullptr;
    error = "ExtAudioFile 初始化失败（OSStatus " + std::to_string(st) + "）";
    return false;
  }

  AudioStreamBasicDescription srcFmt{};
  UInt32 propSize = sizeof(srcFmt);
  if (ExtAudioFileGetProperty(extFile_, kExtAudioFileProperty_FileDataFormat, &propSize, &srcFmt) != noErr) {
    close();
    error = "无法读取源文件音频格式";
    return false;
  }

  SInt64 totalFrames = 0;
  propSize = sizeof(totalFrames);
  ExtAudioFileGetProperty(extFile_, kExtAudioFileProperty_FileLengthFrames, &propSize, &totalFrames);

  const uint32_t sampleRate = std::clamp(static_cast<uint32_t>(std::llround(srcFmt.mSampleRate)), 8000U, 768000U);
  const uint32_t srcChannels = std::max<uint32_t>(1, srcFmt.mChannelsPerFrame);

  // Decode natively into 64-bit IEEE double stereo PCM at exact source sample rate (NO OS resampling!)
  AudioStreamBasicDescription clientFmt{};
  clientFmt.mSampleRate = static_cast<Float64>(sampleRate);
  clientFmt.mFormatID = kAudioFormatLinearPCM;
  clientFmt.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked;
  clientFmt.mBitsPerChannel = 64;
  clientFmt.mChannelsPerFrame = 2;
  clientFmt.mFramesPerPacket = 1;
  clientFmt.mBytesPerFrame = 16;
  clientFmt.mBytesPerPacket = 16;

  st = ExtAudioFileSetProperty(extFile_, kExtAudioFileProperty_ClientDataFormat, sizeof(clientFmt), &clientFmt);
  if (st != noErr) {
    close();
    error = "设置 64-bit 解码输出格式失败（OSStatus " + std::to_string(st) + "）";
    return false;
  }

  // Properly configure Stereo channel layout / mono dual-channel mapping so 5.1/7.1 downmixes cleanly
  // and mono plays in both L & R ears (while info_.channels == 1 informs EbuR128Analyzer!)
  AudioChannelLayout stereoLayout{};
  stereoLayout.mChannelLayoutTag = kAudioChannelLayoutTag_Stereo;
  ExtAudioFileSetProperty(extFile_, kExtAudioFileProperty_ClientChannelLayout, sizeof(stereoLayout), &stereoLayout);
  if (srcChannels == 1) {
    AudioConverterRef conv = nullptr;
    UInt32 convSz = sizeof(conv);
    if (ExtAudioFileGetProperty(extFile_, kExtAudioFileProperty_AudioConverter, &convSz, &conv) == noErr && conv) {
      SInt32 chMap[2] = {0, 0};
      AudioConverterSetProperty(conv, kAudioConverterChannelMap, sizeof(chMap), chMap);
    }
  }

  uint32_t detectedBits = srcFmt.mBitsPerChannel;
  if (detectedBits == 0) {
    if (srcFmt.mFormatID == kAudioFormatAppleLossless) {
      detectedBits = bitsPerSampleFromAlacFlags(srcFmt.mFormatFlags);
    } else if (srcFmt.mFormatID == kAudioFormatFLAC) {
      // AudioToolbox 对 FLAC 常将 mBitsPerChannel 置 0，直接从 STREAMINFO 解析精确位深
      if (reader_) {
        detectedBits = parseFlacStreamInfoBitsPerSample(*reader_);
      }
      if (detectedBits == 0) {
        detectedBits = bitsPerSampleFromAlacFlags(srcFmt.mFormatFlags);
      }
    }
  }

  info_.kind = AudioSourceKind::PcmContainer;
  info_.isDsd = false;
  info_.sourceSampleRateHz = sampleRate;
  info_.pcmSampleRateHz = sampleRate;
  info_.dopSampleRateHz = 0;
  info_.channels = srcChannels;
  info_.sourceBitsPerSample = detectedBits > 0 ? detectedBits : 16;
  info_.isLossless = (srcFmt.mFormatID == kAudioFormatFLAC || srcFmt.mFormatID == kAudioFormatAppleLossless ||
                      srcFmt.mFormatID == kAudioFormatLinearPCM);
  info_.totalPcmFrames = totalFrames > 0 ? static_cast<uint64_t>(totalFrames) : 0;
  info_.durationMs = (info_.totalPcmFrames > 0)
                         ? static_cast<uint64_t>(std::llround(static_cast<double>(info_.totalPcmFrames) * 1000.0 / static_cast<double>(sampleRate)))
                         : 0;
  info_.formatLabel = labelForAudioFormat(srcFmt.mFormatID, info_.sourceBitsPerSample);
  currentPcmFrame_ = 0;
  return true;
}

size_t AudioDecoder::readDsdBitBytes(std::vector<uint8_t>& leftBytes, std::vector<uint8_t>& rightBytes, size_t byteCount) {
  if (!reader_) return 0;
  const uint64_t bitLimit = (endDsdBitOffset_ > 0) ? std::min(endDsdBitOffset_, dsdTotalBitsPerChannel_) : dsdTotalBitsPerChannel_;
  if (dsdCurrentBitOffset_ >= bitLimit) return 0;
  const uint64_t remainingBytes = (bitLimit - dsdCurrentBitOffset_) / 8ULL;
  const size_t toRead = static_cast<size_t>(std::min<uint64_t>(byteCount, remainingBytes));
  if (toRead == 0) return 0;

  leftBytes.resize(toRead);
  rightBytes.resize(toRead);

  const uint64_t startByteIdx = dsdCurrentBitOffset_ / 8ULL;
  if (info_.kind == AudioSourceKind::Dsf) {
    const size_t blk = dsdBlockSizePerChannel_;
    size_t done = 0;
    std::vector<uint8_t> blockBuf(blk * info_.channels);
    while (done < toRead) {
      const uint64_t byteIdx = startByteIdx + done;
      const uint64_t blockIdx = byteIdx / blk;
      const size_t inBlock = static_cast<size_t>(byteIdx % blk);
      const size_t take = std::min(toRead - done, blk - inBlock);
      const int64_t blockBase = dsdDataOffset_ + static_cast<int64_t>(blockIdx * blk * info_.channels);
      // Read the entire stereo block contiguously so DSF L/R interleave NEVER thrashes the HTTP cache boundary!
      const int64_t rBlk = reader_->readAt(blockBase, blockBuf.data(), blockBuf.size());
      if (rBlk < static_cast<int64_t>(inBlock + take)) break;
      std::memcpy(leftBytes.data() + done, blockBuf.data() + inBlock, take);
      if (info_.channels == 2 && rBlk >= static_cast<int64_t>(blk + inBlock + take)) {
        std::memcpy(rightBytes.data() + done, blockBuf.data() + blk + inBlock, take);
      } else {
        std::memcpy(rightBytes.data() + done, leftBytes.data() + done, take);
      }
      done += take;
    }
    dsdCurrentBitOffset_ += static_cast<uint64_t>(done) * 8ULL;
    leftBytes.resize(done);
    rightBytes.resize(done);
    return done;
  }

  // DFF byte-interleaved
  std::vector<uint8_t> raw(toRead * info_.channels);
  const int64_t filePos = dsdDataOffset_ + static_cast<int64_t>(startByteIdx * info_.channels);
  const int64_t n = reader_->readAt(filePos, raw.data(), raw.size());
  if (n <= 0) return 0;
  const size_t framesBytes = static_cast<size_t>(n) / info_.channels;
  for (size_t i = 0; i < framesBytes; ++i) {
    leftBytes[i] = raw[i * info_.channels];
    rightBytes[i] = (info_.channels == 2) ? raw[i * info_.channels + 1] : leftBytes[i];
  }
  dsdCurrentBitOffset_ += static_cast<uint64_t>(framesBytes) * 8ULL;
  leftBytes.resize(framesBytes);
  rightBytes.resize(framesBytes);
  return framesBytes;
}

size_t AudioDecoder::readDoubleFrames(double* left, double* right, size_t maxFrames) {
  if (maxFrames == 0) return 0;

  if (info_.kind == AudioSourceKind::FfmpegPipe) {
    const int pipeFd = ffmpegPipeFd_.load(std::memory_order_acquire);
    if (pipeFd < 0) return 0;
    size_t wantFrames = maxFrames;
    if (endPcmFrame_ > 0) {
      if (currentPcmFrame_ >= endPcmFrame_) return 0;
      wantFrames = static_cast<size_t>(std::min<uint64_t>(wantFrames, endPcmFrame_ - currentPcmFrame_));
    }
    if (interleavedScratch_.size() < wantFrames * 2) interleavedScratch_.resize(wantFrames * 2);
    const size_t reqBytes = wantFrames * 8;
    auto* dstBytes = reinterpret_cast<uint8_t*>(interleavedScratch_.data());
    const size_t gotBytes = readPipeCancellable(pipeFd, cancelPipeReadFd_, dstBytes, reqBytes, ffmpegCancelled_);
    const size_t frames = gotBytes / 8;
    constexpr double kInvInt32 = 1.0 / 2147483648.0;
    for (size_t i = 0; i < frames; ++i) {
      int32_t l = 0, r = 0;
      std::memcpy(&l, dstBytes + i * 8, 4);
      std::memcpy(&r, dstBytes + i * 8 + 4, 4);
      left[i] = static_cast<double>(l) * kInvInt32;
      right[i] = static_cast<double>(r) * kInvInt32;
    }
    currentPcmFrame_ += frames;
    if (frames > 0) ffmpegHasReadData_ = true;
    return frames;
  }

  if (!info_.isDsd) {
    if (!extFile_) return 0;
    size_t wantFrames = maxFrames;
    if (endPcmFrame_ > 0) {
      if (currentPcmFrame_ >= endPcmFrame_) return 0;
      wantFrames = static_cast<size_t>(std::min<uint64_t>(wantFrames, endPcmFrame_ - currentPcmFrame_));
    }
    if (interleavedScratch_.size() < wantFrames * 2) {
      interleavedScratch_.resize(wantFrames * 2);
    }
    AudioBufferList abl{};
    abl.mNumberBuffers = 1;
    abl.mBuffers[0].mNumberChannels = 2;
    abl.mBuffers[0].mDataByteSize = static_cast<UInt32>(wantFrames * 2 * sizeof(double));
    abl.mBuffers[0].mData = interleavedScratch_.data();

    UInt32 frames = static_cast<UInt32>(wantFrames);
    const OSStatus st = ExtAudioFileRead(extFile_, &frames, &abl);
    if (st != noErr || frames == 0) return 0;

    for (UInt32 i = 0; i < frames; ++i) {
      left[i] = interleavedScratch_[i * 2];
      right[i] = interleavedScratch_[i * 2 + 1];
    }
    currentPcmFrame_ += frames;
    return frames;
  }

  // DSD -> 64-bit double PCM via 2-stage high-precision linear-phase FIR decimator (Stage 1: 8x, Stage 2: M2x)
  const size_t bytesPerPcmFrame = dsdDecimFactor_ / 8;
  std::vector<uint8_t> bL, bR;
  const size_t gotBytes = readDsdBitBytes(bL, bR, maxFrames * bytesPerPcmFrame);
  const size_t outFrames = gotBytes / bytesPerPcmFrame;
  if (outFrames == 0) return 0;

  const size_t taps1 = dsdFir1_.size();
  const size_t taps2 = dsdFir2_.size();
  const uint32_t m2 = dsdStage2Factor_;

  for (size_t f = 0; f < outFrames; ++f) {
    const size_t baseByte = f * bytesPerPcmFrame;
    for (uint32_t s2 = 0; s2 < m2; ++s2) {
      // Stage 1: consume 1 byte (8 DSD bits) and produce 1 intermediate sample!
      const uint8_t rawL = bL[baseByte + s2];
      const uint8_t rawR = bR[baseByte + s2];
      for (int bit = 0; bit < 8; ++bit) {
        const int shift = dsdLsbFirst_ ? bit : (7 - bit);
        dsdHist1L_[dsdHist1Pos_] = ((rawL >> shift) & 1U) ? 1.0 : -1.0;
        dsdHist1R_[dsdHist1Pos_] = ((rawR >> shift) & 1U) ? 1.0 : -1.0;
        dsdHist1Pos_ = (dsdHist1Pos_ + 1) % taps1;
      }
      double midL = 0.0, midR = 0.0;
      size_t idx1 = dsdHist1Pos_;
      for (size_t t = 0; t < taps1; ++t) {
        const double c = dsdFir1_[t];
        midL += dsdHist1L_[idx1] * c;
        midR += dsdHist1R_[idx1] * c;
        idx1 = (idx1 + 1 == taps1) ? 0 : (idx1 + 1);
      }

      // Feed into Stage 2 FIR history
      dsdHist2L_[dsdHist2Pos_] = midL;
      dsdHist2R_[dsdHist2Pos_] = midR;
      dsdHist2Pos_ = (dsdHist2Pos_ + 1) % taps2;
    }

    // Stage 2 decimated output sample
    double accL = 0.0, accR = 0.0;
    size_t idx2 = dsdHist2Pos_;
    for (size_t t = 0; t < taps2; ++t) {
      const double c = dsdFir2_[t];
      accL += dsdHist2L_[idx2] * c;
      accR += dsdHist2R_[idx2] * c;
      idx2 = (idx2 + 1 == taps2) ? 0 : (idx2 + 1);
    }
    // Scale by +0 dB DSD standard (0 dB SACD = 50% modulation = -6 dBFS; scale by 1.0 preserves full 6 dB DSD headroom!)
    left[f] = accL;
    right[f] = accR;
  }
  currentPcmFrame_ += outFrames;
  return outFrames;
}

size_t AudioDecoder::readDopS32Frames(int32_t* outInterleaved, size_t maxFrames) {
  if (!info_.isDsd || maxFrames == 0) return 0;
  std::vector<uint8_t> bL, bR;
  const size_t gotBytes = readDsdBitBytes(bL, bR, maxFrames * 2);
  const size_t frames = gotBytes / 2;
  if (frames == 0) return 0;

  for (size_t i = 0; i < frames; ++i) {
    const uint8_t marker = (dopMarkerToggle_++ & 1U) ? 0xFAU : 0x05U;
    uint8_t l0 = bL[i * 2];
    uint8_t l1 = bL[i * 2 + 1];
    uint8_t r0 = bR[i * 2];
    uint8_t r1 = bR[i * 2 + 1];
    if (dsdLsbFirst_) {
      l0 = reverseBits(l0);
      l1 = reverseBits(l1);
      r0 = reverseBits(r0);
      r1 = reverseBits(r1);
    }
    const uint32_t wordL = (static_cast<uint32_t>(marker) << 24) | (static_cast<uint32_t>(l0) << 16) |
                           (static_cast<uint32_t>(l1) << 8);
    const uint32_t wordR = (static_cast<uint32_t>(marker) << 24) | (static_cast<uint32_t>(r0) << 16) |
                           (static_cast<uint32_t>(r1) << 8);
    outInterleaved[i * 2] = static_cast<int32_t>(wordL);
    outInterleaved[i * 2 + 1] = static_cast<int32_t>(wordR);
  }
  return frames;
}

bool AudioDecoder::seekMs(uint64_t relativePositionMs) {
  const uint64_t absMs = segmentStartMs_ + relativePositionMs;
  const uint64_t clampedAbsMs = (segmentEndMs_ > 0) ? std::min(absMs, segmentEndMs_) : absMs;

  if (info_.kind == AudioSourceKind::FfmpegPipe) {
    if (ffmpegCancelled_.load(std::memory_order_acquire)) return false;
    std::string err;
    return openFfmpegPipe(ffmpegFilePath_, ffmpegPath_, clampedAbsMs, err);
  }
  if (!info_.isDsd) {
    if (!extFile_ || info_.pcmSampleRateHz == 0) return false;
    SInt64 targetFrame = static_cast<SInt64>((clampedAbsMs * static_cast<uint64_t>(info_.pcmSampleRateHz)) / 1000ULL);
    if (info_.totalPcmFrames > 0 && static_cast<uint64_t>(targetFrame) > info_.totalPcmFrames) {
      targetFrame = static_cast<SInt64>(info_.totalPcmFrames);
    }
    if (ExtAudioFileSeek(extFile_, targetFrame) != noErr) return false;
    currentPcmFrame_ = static_cast<uint64_t>(targetFrame);
    return true;
  }

  uint64_t targetBits = static_cast<uint64_t>(
      std::llround(static_cast<double>(clampedAbsMs) * static_cast<double>(info_.sourceSampleRateHz) / 1000.0));
  targetBits = (targetBits / 16ULL) * 16ULL;
  if (targetBits > dsdTotalBitsPerChannel_) targetBits = (dsdTotalBitsPerChannel_ / 16ULL) * 16ULL;
  dsdCurrentBitOffset_ = targetBits;
  currentPcmFrame_ = targetBits / std::max<uint32_t>(1, dsdDecimFactor_);
  std::fill(dsdHist1L_.begin(), dsdHist1L_.end(), 0.0);
  std::fill(dsdHist1R_.begin(), dsdHist1R_.end(), 0.0);
  std::fill(dsdHist2L_.begin(), dsdHist2L_.end(), 0.0);
  std::fill(dsdHist2R_.begin(), dsdHist2R_.end(), 0.0);
  dsdHist1Pos_ = 0;
  dsdHist2Pos_ = 0;
  return true;
}

uint64_t AudioDecoder::currentPositionMs() const noexcept {
  uint64_t absMs = 0;
  if (info_.isDsd && info_.sourceSampleRateHz > 0) {
    absMs = static_cast<uint64_t>(std::llround(static_cast<double>(dsdCurrentBitOffset_) * 1000.0 /
                                               static_cast<double>(info_.sourceSampleRateHz)));
  } else if (info_.pcmSampleRateHz > 0) {
    absMs = (currentPcmFrame_ * 1000ULL) / info_.pcmSampleRateHz;
  }
  return (absMs > segmentStartMs_) ? (absMs - segmentStartMs_) : 0;
}

} // namespace mousa::audio
