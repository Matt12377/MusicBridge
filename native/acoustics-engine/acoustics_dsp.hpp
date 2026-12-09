#pragma once

#include <Accelerate/Accelerate.h>
#include <array>
#include <complex>
#include <cstdint>
#include <string>
#include <vector>

namespace mousa::acoustics {

constexpr double kPi = 3.14159265358979323846264338327950288;

enum class SweepTier {
  Fast4s,
  Balanced6s,
  Standard8s,
};

enum class MeasChannel {
  Left,
  Right,
  BothMonoSum,
};

enum class RefSpeaker {
  Left,
  Right,
};

enum class CalDirection {
  MicResponse,      // Subtract from measured response
  CorrectionOffset, // Add to measured response
};

enum class CalOrientation {
  FreeField0Deg,
  DiffuseField90Deg,
  Unknown,
};

struct PeqBand {
  std::string id;
  bool enabled = true;
  double frequencyHz = 100.0;
  double gainDb = 0.0;
  double q = 2.0;
  std::string channel = "shared"; // "left" | "right" | "shared"
  std::string sharedGroupId;
};

struct BiquadCoeffs {
  double b0 = 1.0;
  double b1 = 0.0;
  double b2 = 0.0;
  double a1 = 0.0;
  double a2 = 0.0;
};

struct StimulusSpec {
  uint32_t sampleRateHz = 48000;
  SweepTier tier = SweepTier::Standard8s;
  double startFreqHz = 15.0;
  double endFreqHz = 22000.0;
  double levelDbfs = -30.0; // Single-channel peak ceiling; BothMonoSum scales each channel by 0.5 (-6.0206 dB)
  double markerPeakDbfs = -24.0;
  MeasChannel channel = MeasChannel::Left;
  RefSpeaker refSpeaker = RefSpeaker::Left;
  // Optional pre-validated PEQ applied ONLY to main sweep (for reverification); markers remain untouched.
  std::vector<PeqBand> leftPeq;
  std::vector<PeqBand> rightPeq;
  double commonAttenuationDb = 0.0;
};

struct GeneratedStimulus {
  uint32_t sampleRateHz = 48000;
  size_t totalFrames = 0;
  size_t headMarkerStartFrame = 0;
  size_t headMarkerFrames = 0;
  size_t sweepStartFrame = 0;
  size_t sweepFrames = 0;
  size_t tailMarkerStartFrame = 0;
  size_t tailMarkerFrames = 0;

  // Stereo interleaved/planar buffers actually sent to DAC/N200
  std::vector<double> sentLeft;
  std::vector<double> sentRight;
  // Pre-correction mono sweep reference used STRICTLY for deconvolution (v0.4 §6.3)
  std::vector<double> analysisRefSweep;
  // Exact timing marker template
  std::vector<double> markerTemplate;

  double actualPeakLeftDbfs = -120.0;
  double actualPeakRightDbfs = -120.0;
  std::string analysisReferenceDigest;
  std::string actualSentDigest;
};

struct CalibrationPoint {
  double freqHz = 0.0;
  double db = 0.0;
  bool hasPhase = false;
  double phaseDeg = 0.0;
};

struct CalibrationData {
  bool valid = false;
  std::string error;
  std::string sha256;
  CalOrientation orientation = CalOrientation::Unknown;
  CalDirection inferredDirection = CalDirection::MicResponse;
  bool hasPhase = false;
  bool hasSensitivityHeader = false;
  double sensitivityHeaderDb = 0.0;
  std::string sourceEncoding = "utf-8";
  std::vector<std::string> headerLines;
  std::vector<CalibrationPoint> points;
  double minFreqHz = 0.0;
  double maxFreqHz = 0.0;
};

struct FeedbackGuardReport {
  double silentDurationMs = 0.0;
  double noiseFloorDbfs = -120.0;
  double inputPeakDbfs = -120.0;
  double maxNarrowbandRiseDb = 0.0;
  double maxNeighborContrastDb = 0.0;
  int consecutiveRisingWindows = 0;
  uint64_t overloadSamples = 0;
  bool feedbackRiskDetected = false;
  bool passed = false;
  std::string reason;
};

struct AlignmentResult {
  bool headFound = false;
  bool tailFound = false;
  double headMarkerFrame = 0.0;
  double tailMarkerFrame = 0.0;
  double headCorr = 0.0;
  double tailCorr = 0.0;
  double headSecondaryRatio = 0.0;
  double tailSecondaryRatio = 0.0;
  double estimatedDriftPpm = 0.0;
  double compensationRatio = 1.0;
  bool continuityOk = true;
  int estimatedDroppedFrames = 0;
  double maxLocalTimingResidualSamples = 0.0;
  std::vector<double> resampledSweepRegion;
  double resampledZeroOffsetFrames = 0.0;
};

struct WaterfallSlice {
  double timeMs = 0.0;
  std::vector<double> freqHz;
  std::vector<double> magnitudeDb;
};

struct AnalysisConfig {
  uint32_t sampleRateHz = 48000;
  double windowLeftMs = 125.0;
  double windowRightMs = 500.0;
  double smoothingOctave = 12.0; // 0 = unsmoothed, 12 = 1/12 oct, 6 = 1/6 oct, 24 = 1/24 oct
  bool applyCalibration = false;
  CalDirection calDirection = CalDirection::MicResponse;
  const CalibrationData* calibration = nullptr;
  bool hasSplOffset = false;
  double splOffsetDb = 0.0;
  bool sameClockMode = false;
  uint64_t reportedOverflowCount = 0;
  uint64_t reportedTimestampGaps = 0;
};

struct MeasurementAnalysis {
  bool valid = false;
  bool partialValid = false;
  std::vector<std::string> failureCodes;

  uint32_t sampleRateHz = 48000;
  double irZeroFrame = 0.0;
  std::vector<double> impulseResponse; // Unnormalized full linear IR (pre-cal)
  double directArrivalFrame = 0.0;
  double inputPeakDbfs = -120.0;
  double noiseFloorDbfs = -120.0;
  uint64_t clippedSamples = 0;
  double clockDriftPpm = 0.0;
  bool phaseReliable = false;
  double lowFreqSnr30To80Db = -120.0;
  double validCoverage30To200Pct = 0.0;

  // Log-spaced analysis grid (e.g. 1/24 oct for high res, plus 1/12 oct centers for scoring)
  std::vector<double> freqGridHz;
  std::vector<double> rawMagDb;
  std::vector<double> smoothedMagDb;
  std::vector<double> phaseDeg;      // Unwrapped within contiguous valid spans
  std::vector<double> wrappedPhaseDeg;
  std::vector<double> groupDelayMs;
  std::vector<double> snrDb;
  std::vector<bool> magValid;
  std::vector<bool> phaseValid;
  std::vector<std::complex<double>> complexH; // Aligned with freqGridHz for coherent L+R summation

  std::vector<WaterfallSlice> waterfallSlices;
};

struct PeakTargetSpec {
  std::string peakId;
  std::string channel; // "shared" | "left" | "right"
  std::string sharedGroupId;
  double centerHz = 0.0;
  double bandwidthHz = 0.0;
  double searchLowHz = 0.0;
  double searchHighHz = 0.0;
  double resolvableMinWidthHz = 4.0;
  double baselineExcessDb = 0.0;
  double predictedDeltaDb = 0.0;
  double minUsefulDeltaDb = 1.5;
  std::string action; // "cut" | "skipped_dip" | "skipped_unstable" | "skipped_narrow" | "protected_band"
  std::string reason;
};

struct FittingPositionData {
  std::string positionId;
  bool isSweetSpot = false;
  double weight = 1.0;
  std::vector<MeasurementAnalysis> leftRepeats;
  std::vector<MeasurementAnalysis> rightRepeats;
  std::vector<MeasurementAnalysis> sumRepeats;
};

struct SolverOptions {
  double strengthPercent = 60.0; // Default 60%, 0..100
  double minCorrFreqHz = 30.0;
  double maxCorrFreqHz = 200.0;
  double refBandLowHz = 300.0;
  double refBandHighHz = 500.0;
  int maxBandsPerChannel = 6;
  double minQ = 0.7;
  double maxQ = 6.0;
  double maxSingleCutDb = 6.0;
  double maxTotalCutDb = 8.0;
  double peakThresholdDb = 3.0;
  std::vector<std::pair<double, double>> lockedBandsHz;
};

struct CorrectionCandidateResult {
  bool recommended = false;
  std::string refusedReason;
  std::string designDigest;
  double referenceLevelDb = 0.0;
  double fixedHeadroomDb = 0.0;
  std::vector<PeqBand> leftBands;
  std::vector<PeqBand> rightBands;
  std::vector<PeakTargetSpec> peakSpecs;
  std::vector<std::pair<uint32_t, std::string>> executionDigestsByRate;

  // Curves aligned with common frequency grid
  std::vector<double> freqGridHz;
  std::vector<double> baselineLeftDb;
  std::vector<double> baselineRightDb;
  std::vector<double> baselineSumDb;
  std::vector<double> targetDb;
  std::vector<double> predictedLeftDb;
  std::vector<double> predictedRightDb;
  std::vector<double> predictedSumDb;
  std::vector<double> filterLeftDb;
  std::vector<double> filterRightDb;
  double coherentSumResidualDb = 0.0;
};

struct PeakVerificationCheck {
  std::string peakId;
  double centerHz = 0.0;
  std::string channel;
  double baselineExcessDb = 0.0;
  double predictedDeltaDb = 0.0;
  double measuredDeltaDb = 0.0;
  double residualDb = 0.0;
  double centerShiftHz = 0.0;
  double bandwidthErrorPct = 0.0;
  bool timeRegressed = false;
  bool passed = false;
  std::string reason;
};

struct ReverificationEvaluation {
  std::string verdict; // reproducible_improvement | no_clear_difference | insufficient_evidence | local_regression | prediction_mismatch | incomparable_or_unsafe
  bool executionMatched = false;
  bool acousticImproved = false;
  bool stereoProtectionPassed = true;
  double baselineRmsErrorDb = 0.0;
  double reverifiedRmsErrorDb = 0.0;
  double rmsImprovementDb = 0.0;
  double validCoveragePct = 0.0;
  double medianResidualDb = 0.0;
  std::vector<PeakVerificationCheck> peakChecks;
  std::vector<std::string> localRegressions;
  std::vector<std::string> failureReasons;
};

// --- Utility & Digest Functions ---
std::string sha256Hex(const uint8_t* data, size_t len);
std::string sha256HexDoubles(const std::vector<double>& values);

// --- Biquad & PEQ Math (RBJ double-precision, identical to audio-engine) ---
BiquadCoeffs computePeakingBiquad(double sampleRateHz, double freqHz, double gainDb, double q) noexcept;
bool isBiquadStable(const BiquadCoeffs& c) noexcept;
std::complex<double> evaluateBiquadComplex(const BiquadCoeffs& c, double sampleRateHz, double freqHz) noexcept;
double evaluateBiquadBankDb(const std::vector<PeqBand>& bands, double sampleRateHz, double freqHz) noexcept;
std::complex<double> evaluateBiquadBankComplex(const std::vector<PeqBand>& bands, double sampleRateHz, double freqHz) noexcept;
void applyPeqBankInPlace(const std::vector<PeqBand>& bands, double sampleRateHz, std::vector<double>& samples);
std::string computePeqRateExecutionDigest(uint32_t sampleRateHz, double fixedHeadroomDb,
                                          const std::vector<PeqBand>& leftBands,
                                          const std::vector<PeqBand>& rightBands);

// --- Stimulus Generation & WAV Encoding ---
GeneratedStimulus generateStimulus(const StimulusSpec& spec);
std::vector<uint8_t> encodeWavS24Stereo(const std::vector<double>& left, const std::vector<double>& right, uint32_t sampleRateHz);
std::vector<uint8_t> encodeWavF32Mono(const std::vector<double>& samples, uint32_t sampleRateHz);
bool decodeWavF32Mono(const std::vector<uint8_t>& bytes, std::vector<double>& outSamples, uint32_t& outSampleRateHz);

// --- Calibration Parsing & Exchange Formats ---
CalibrationData parseCalibrationText(const std::string& rawBytes,
                                     const std::string& directionOverride = "",
                                     const std::string& orientationOverride = "");
bool interpolateCalibration(const CalibrationData& cal, double freqHz, double& outDb, bool& hasPhase, double& outPhaseDeg) noexcept;
std::string exportFreqCurveText(const MeasurementAnalysis& analysis, bool csvFormat, bool includePhase);

// --- Feedback Guard ---
FeedbackGuardReport analyzeFeedbackGuard(const std::vector<double>& samples, uint32_t sampleRateHz);

// --- Timing Alignment, Clock-Drift Resampling & Continuity ---
AlignmentResult alignAndResampleCapture(const std::vector<double>& capturedMono,
                                        const GeneratedStimulus& stimulus,
                                        bool sameClockMode,
                                        uint64_t reportedOverflowCount = 0,
                                        uint64_t reportedTimestampGaps = 0);

// --- Deconvolution & Acoustic Analysis ---
MeasurementAnalysis analyzeMeasurement(const std::vector<double>& capturedMono,
                                       const GeneratedStimulus& stimulus,
                                       const AnalysisConfig& config);

// --- Power Averaging & Coherent Summation ---
std::vector<double> computeEqualWeightPowerAverageDb(const std::vector<std::vector<double>>& curvesDb,
                                                     const std::vector<std::vector<bool>>& validMasks,
                                                     std::vector<bool>& outValid,
                                                     std::vector<int>& outCounts);
void evaluateCoherentSum(const std::vector<std::complex<double>>& hLeft,
                         const std::vector<std::complex<double>>& hRight,
                         const std::vector<PeqBand>& leftBands,
                         const std::vector<PeqBand>& rightBands,
                         const std::vector<double>& freqGridHz,
                         uint32_t sampleRateHz,
                         std::vector<double>& outMagDb);

// --- B「原声保护」Automatic PEQ Solver & Per-Peak Reverification ---
CorrectionCandidateResult solvePreserveOriginalPeq(const std::vector<FittingPositionData>& fittingPositions,
                                                   const SolverOptions& opts,
                                                   uint32_t analysisSampleRateHz = 48000);

ReverificationEvaluation evaluateReverification(const CorrectionCandidateResult& candidate,
                                                const MeasurementAnalysis& baselineLeft,
                                                const MeasurementAnalysis& baselineRight,
                                                const MeasurementAnalysis* baselineSum,
                                                const MeasurementAnalysis& reverifiedLeft,
                                                const MeasurementAnalysis& reverifiedRight,
                                                const MeasurementAnalysis* reverifiedSum,
                                                double repeatabilityFloorDb = 0.5,
                                                const MeasurementAnalysis* holdoutBaseLeft = nullptr,
                                                const MeasurementAnalysis* holdoutRevLeft = nullptr);

} // namespace mousa::acoustics
