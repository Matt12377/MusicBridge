#pragma once

#include <AudioToolbox/AudioToolbox.h>
#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

namespace mousa::audio {

enum class AudioSourceKind {
  Unknown,
  PcmContainer, // FLAC, WAV, AIFF, ALAC, MP3, AAC, CAF via AudioToolbox
  FfmpegPipe,   // Read-only memory-pipe fallback for APE / WV / OGG / OPUS via bundled cue-ffmpeg
  Dsf,
  Dff,
};

struct DecodedStreamInfo {
  AudioSourceKind kind = AudioSourceKind::Unknown;
  std::string formatLabel;
  uint32_t sourceSampleRateHz = 0;  // e.g. 96000 for PCM, 2822400 for DSD64
  uint32_t pcmSampleRateHz = 0;     // PCM rate when decoded to double (e.g. 88200 for DSD64)
  uint32_t dopSampleRateHz = 0;     // DoP carrier PCM rate for DSD (e.g. 176400 for DSD64)
  uint32_t sourceBitsPerSample = 0; // 16/24/32 for PCM, 1 for DSD
  uint32_t channels = 2;
  uint64_t totalPcmFrames = 0;
  uint64_t durationMs = 0;
  bool isDsd = false;
  bool isLossless = true;
};

// Abstract seekable random-access byte reader (zero disk writes).
class RandomAccessReader {
 public:
  virtual ~RandomAccessReader() = default;
  virtual int64_t size() const = 0;
  virtual int64_t readAt(int64_t offset, uint8_t* dst, size_t maxBytes) = 0;
  virtual void cancel() = 0;
};

// Strictly loopback-only (127.0.0.1 / localhost) HTTP/1.1 Range reader with async 2 MiB in-RAM prefetch.
class LoopbackHttpReader final : public RandomAccessReader {
 public:
  LoopbackHttpReader();
  ~LoopbackHttpReader() override;

  bool open(const std::string& url, std::string& contentTypeOut, std::string& error);
  int64_t size() const override { return totalSize_; }
  int64_t readAt(int64_t offset, uint8_t* dst, size_t maxBytes) override;
  void cancel() override;

 private:
  struct HttpResponse {
    int statusCode = 0;
    int64_t contentLength = -1;
    int64_t contentRangeTotal = -1;
    bool supportsRange = false;
    std::string contentType;
    std::vector<uint8_t> body;
  };

  bool parseLoopbackUrl(const std::string& url, uint16_t& port, std::string& path, std::string& error);
  int connectLoopback();
  bool sendAndReceive(const std::string& request, size_t maxBytes, HttpResponse& resp, std::string& error);
  bool fetchChunk(int64_t offset, size_t length, std::vector<uint8_t>& out, std::string& error);
  void startPrefetchThread();
  void stopPrefetchThread();
  void prefetchLoop();

  uint16_t port_ = 0;
  std::string path_;
  int64_t totalSize_ = -1;
  bool supportsRange_ = false;
  std::atomic<bool> cancelled_{false};
  std::atomic<int> activeFd_{-1};
  std::atomic<int> prefetchFd_{-1};

  std::mutex cacheMutex_;
  int64_t cacheStart_ = 0;
  std::vector<uint8_t> cache_;

  // Async background read-ahead buffer (100% in-RAM, zero disk writes)
  std::mutex prefetchMutex_;
  std::condition_variable prefetchCv_;
  bool prefetchStop_ = false;
  int64_t prefetchWantOffset_ = -1;
  int64_t prefetchStart_ = -1;
  std::vector<uint8_t> prefetchBuf_;
  std::thread prefetchThread_;
};

// Read-only local file reader (used strictly for --analyze-loudness & local metadata inspection).
class LocalFileReader final : public RandomAccessReader {
 public:
  LocalFileReader();
  ~LocalFileReader() override;

  bool open(const std::string& filePath, std::string& error);
  int64_t size() const override { return size_; }
  int64_t readAt(int64_t offset, uint8_t* dst, size_t maxBytes) override;
  void cancel() override { cancelled_.store(true, std::memory_order_relaxed); }

 private:
  static constexpr size_t kReadAheadBytes = 256 * 1024;
  int fd_ = -1;
  int64_t size_ = 0;
  std::atomic<bool> cancelled_{false};
  std::mutex bufMutex_;
  std::vector<uint8_t> buf_;
  int64_t bufStart_ = 0;
  size_t bufLen_ = 0;
};

// Unified audiophile decoder supporting:
// - FLAC / WAV / AIFF / ALAC / MP3 / AAC / CAF (via Apple AudioToolbox, with proper ChannelLayout)
// - Native 1-bit DSF / DFF (DoP passthrough OR high-precision 2-stage 64-bit linear-phase FIR decimation)
// - APE / WV / OGG / OPUS read-only zero-disk memory-pipe decoding via bundled cue-ffmpeg
// - Precise CUE segment boundaries (startPositionMs / endPositionMs)
class AudioDecoder {
 public:
  AudioDecoder();
  ~AudioDecoder();
  AudioDecoder(const AudioDecoder&) = delete;
  AudioDecoder& operator=(const AudioDecoder&) = delete;

  bool openLoopbackUrl(const std::string& url, const std::string& formatHint, std::string& error,
                       const std::string& localFilePath = {}, const std::string& ffmpegPath = {},
                       uint64_t initialStartMs = 0);
  bool openLocalFile(const std::string& filePath, std::string& error, const std::string& ffmpegPath = {},
                     uint64_t initialStartMs = 0);
  void setSegmentBounds(uint64_t startMs, uint64_t endMs);
  void close();
  void cancel();

  const DecodedStreamInfo& info() const noexcept { return info_; }
  uint64_t effectiveDurationMs() const noexcept;

  // Read stereo 64-bit IEEE double PCM frames [-1.0, 1.0]. Returns frames read (0 on EOF/segment end/error).
  size_t readDoubleFrames(double* left, double* right, size_t maxFrames);

  // For DSD sources in Pure Direct + DoP mode: read 32-bit left-aligned DoP frames.
  size_t readDopS32Frames(int32_t* outInterleaved, size_t maxFrames);

  // Seek to position relative to segment start (0 = segmentStartMs_).
  bool seekMs(uint64_t relativePositionMs);
  uint64_t currentPositionMs() const noexcept;

  // Test helper: design & expose DSD 2-stage decimator for verification.
  static std::vector<double> buildKaiserLowpass(size_t taps, double normalizedCutoff, double beta);
  // 解析 ALAC / AudioToolbox mFormatFlags 与 FLAC STREAMINFO 原始位深（供单元测试与解码路径复用）
  static uint32_t bitsPerSampleFromAlacFlags(uint32_t formatFlags) noexcept;
  static uint32_t parseFlacStreamInfoBitsPerSample(RandomAccessReader& reader) noexcept;

 private:
  bool openFromReader(std::unique_ptr<RandomAccessReader> reader, const std::string& formatHint, std::string& error);
  bool openFfmpegPipe(const std::string& filePath, const std::string& ffmpegPath, uint64_t startMs, std::string& error);
  void closeFfmpegPipe();
  void drainCancelPipe() noexcept;
  bool tryOpenDsf(std::string& error);
  bool tryOpenDff(std::string& error);
  bool openAudioToolbox(const std::string& formatHint, std::string& error);
  void initDsdDecimator(uint32_t decimationFactor);
  size_t readDsdBitBytes(std::vector<uint8_t>& leftBytes, std::vector<uint8_t>& rightBytes, size_t byteCount);

  static OSStatus afReadProc(void* clientData, SInt64 inPosition, UInt32 requestCount, void* buffer, UInt32* actualCount);
  static SInt64 afGetSizeProc(void* clientData);

  mutable std::mutex readerMutex_;
  std::unique_ptr<RandomAccessReader> reader_;
  DecodedStreamInfo info_;

  // Segment bounds (in absolute source milliseconds; 0 end = full file)
  uint64_t segmentStartMs_ = 0;
  uint64_t segmentEndMs_ = 0;
  uint64_t endPcmFrame_ = 0;       // 0 = unlimited
  uint64_t endDsdBitOffset_ = 0;   // 0 = unlimited

  // AudioToolbox handles
  AudioFileID audioFile_ = nullptr;
  ExtAudioFileRef extFile_ = nullptr;
  std::vector<double> interleavedScratch_;
  uint64_t currentPcmFrame_ = 0;

  // Ffmpeg read-only memory pipe (for APE / WV / OGG / OPUS)
  std::string ffmpegPath_;
  std::string ffmpegFilePath_;
  std::mutex ffmpegProcMutex_;
  std::atomic<int> ffmpegPipeFd_{-1};
  std::atomic<pid_t> ffmpegPid_{-1};
  std::atomic<bool> ffmpegCancelled_{false};
  int cancelPipeReadFd_ = -1;
  int cancelPipeWriteFd_ = -1;
  uint64_t ffmpegOpenedAtMs_ = 0;
  bool ffmpegHasReadData_ = false;

  // Native DSF / DFF state
  int64_t dsdDataOffset_ = 0;
  int64_t dsdDataBytes_ = 0;
  uint64_t dsdTotalBitsPerChannel_ = 0;
  uint64_t dsdCurrentBitOffset_ = 0;
  uint32_t dsdBlockSizePerChannel_ = 4096;
  bool dsdLsbFirst_ = true;
  uint8_t dopMarkerToggle_ = 0;

  // High-precision 2-stage 64-bit linear-phase FIR DSD -> PCM decimator:
  // Stage 1: 8x (bit-rate -> bit-rate/8), Stage 2: 4x (DSD64) or 8x (DSD128/256)
  // Equivalent >1024-tap impulse length -> <0.03 dB @ 20 kHz, >100 dB ultrasonic rejection!
  uint32_t dsdDecimFactor_ = 32;
  uint32_t dsdStage1Factor_ = 8;
  uint32_t dsdStage2Factor_ = 4;
  std::vector<double> dsdFir1_;
  std::vector<double> dsdHist1L_;
  std::vector<double> dsdHist1R_;
  size_t dsdHist1Pos_ = 0;
  std::vector<double> dsdFir2_;
  std::vector<double> dsdHist2L_;
  std::vector<double> dsdHist2R_;
  size_t dsdHist2Pos_ = 0;
};

} // namespace mousa::audio
