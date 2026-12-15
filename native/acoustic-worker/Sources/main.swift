import Foundation
import Accelerate
import AVFoundation
import CoreML
import Darwin
import SQLite3

private var gAcousticStopRequested: sig_atomic_t = 0

private func handleAcousticStopSignal(_ sig: Int32) {
    gAcousticStopRequested = 1
}

@inline(__always)
func computeMonoRms(_ mono: [Float]) -> Float {
    guard !mono.isEmpty else { return 0 }
    var sumSq: Float = 0
    vDSP_svesq(mono, 1, &sumSq, vDSP_Length(mono.count))
    return sqrtf(max(0, sumSq / Float(mono.count)))
}

func decodeNonSilentSlice48kStereo(
    decoders: AudioDecoderPaths,
    audioPath: String,
    startSec: Double,
    durationSec: Double,
    minStartSec: Double,
    maxStartSec: Double
) -> (mono: [Float], stereo: [Float], backend: String)? {
    guard let first = decodeAudioSlice48kStereo(decoders: decoders, audioPath: audioPath, startSec: startSec, durationSec: durationSec) else {
        return nil
    }
    let silenceThreshold: Float = 0.004 // ~ -48 dBFS
    var best = first
    var bestRms = computeMonoRms(first.mono)
    if bestRms >= silenceThreshold {
        return best
    }
    // Shift +10s then -10s within track/CUE segment bounds to avoid silent intros / applause gaps
    let candidates = [
        min(maxStartSec, startSec + 10.0),
        max(minStartSec, startSec - 10.0),
    ]
    for altStart in candidates {
        if abs(altStart - startSec) < 1.0 { continue }
        guard let alt = decodeAudioSlice48kStereo(decoders: decoders, audioPath: audioPath, startSec: altStart, durationSec: durationSec) else {
            continue
        }
        let altRms = computeMonoRms(alt.mono)
        if altRms > bestRms {
            best = alt
            bestRms = altRms
        }
        if bestRms >= silenceThreshold {
            break
        }
    }
    return best
}

// MARK: - IEEE-754 Float32 -> Float16 Bit Encoder

@inline(__always)
func float32ToFloat16Bits(_ value: Float) -> UInt16 {
    let f16 = Float16(value)
    return f16.bitPattern
}

@inline(__always)
func float16BitsToFloat32(_ bits: UInt16) -> Float {
    return Float(Float16(bitPattern: bits))
}

func l2Normalize(_ v: inout [Float]) {
    var sumSq: Float = 0
    vDSP_svesq(v, 1, &sumSq, vDSP_Length(v.count))
    let inv = sumSq > 1e-12 ? 1.0 / sqrtf(sumSq) : 1.0
    var scale = inv
    vDSP_vsmul(v, 1, &scale, &v, 1, vDSP_Length(v.count))
}

// MARK: - Native Swift RoBERTa Byte-Level BPE Tokenizer (Zero Python!)

final class RobertaBPETokenizer {
    private let encoder: [String: Int]
    private let bpeRanks: [String: Int]
    private let byteEncoder: [UInt8: Character]
    private let tokenRegex: NSRegularExpression
    private var cache: [String: [String]] = [:]

    let bosId = 0
    let padId = 1
    let eosId = 2
    let unkId = 3

    init(tokenizerDir: URL) throws {
        let vocabUrl = tokenizerDir.appendingPathComponent("vocab.json")
        let mergesUrl = tokenizerDir.appendingPathComponent("merges.txt")
        let vocabData = try Data(contentsOf: vocabUrl)
        guard let rawVocab = try JSONSerialization.jsonObject(with: vocabData) as? [String: Int] else {
            throw NSError(domain: "MousaAcousticWorker", code: 101, userInfo: [NSLocalizedDescriptionKey: "Invalid vocab.json"])
        }
        self.encoder = rawVocab

        let mergesText = try String(contentsOf: mergesUrl, encoding: .utf8)
        var ranks: [String: Int] = [:]
        var idx = 0
        for line in mergesText.split(separator: "\n", omittingEmptySubsequences: true) {
            if line.hasPrefix("#") { continue }
            ranks[String(line)] = idx
            idx += 1
        }
        self.bpeRanks = ranks
        self.byteEncoder = Self.buildByteToUnicode()
        self.tokenRegex = try NSRegularExpression(
            pattern: "'s|'t|'re|'ve|'m|'ll|'d| ?\\p{L}+| ?\\p{N}+| ?[^\\s\\p{L}\\p{N}]+|\\s+(?!\\S)|\\s+",
            options: []
        )
    }

    static func buildByteToUnicode() -> [UInt8: Character] {
        var bs: [Int] = []
        bs.append(contentsOf: 33...126)   // '!'...'~'
        bs.append(contentsOf: 161...172)  // '¡'...'¬'
        bs.append(contentsOf: 174...255)  // '®'...'ÿ'
        var cs = bs
        var n = 0
        for b in 0..<256 {
            if !bs.contains(b) {
                bs.append(b)
                cs.append(256 + n)
                n += 1
            }
        }
        var map: [UInt8: Character] = [:]
        for i in 0..<bs.count {
            if let scalar = UnicodeScalar(cs[i]) {
                map[UInt8(bs[i])] = Character(scalar)
            }
        }
        return map
    }

    private func bpe(_ token: String) -> [String] {
        if let hit = cache[token] { return hit }
        var word = token.map { String($0) }
        if word.count <= 1 { return word }

        while true {
            var bestPair: (String, String)? = nil
            var bestRank = Int.max
            for i in 0..<(word.count - 1) {
                let key = "\(word[i]) \(word[i + 1])"
                if let rank = bpeRanks[key], rank < bestRank {
                    bestRank = rank
                    bestPair = (word[i], word[i + 1])
                }
            }
            guard let (first, second) = bestPair else { break }
            var newWord: [String] = []
            var i = 0
            while i < word.count {
                if i < word.count - 1 && word[i] == first && word[i + 1] == second {
                    newWord.append(first + second)
                    i += 2
                } else {
                    newWord.append(word[i])
                    i += 1
                }
            }
            word = newWord
            if word.count == 1 { break }
        }
        cache[token] = word
        return word
    }

    func encode(_ text: String, maxLength: Int = 77) -> (inputIds: [Int32], attentionMask: [Int32]) {
        let nsText = text as NSString
        let matches = tokenRegex.matches(in: text, options: [], range: NSRange(location: 0, length: nsText.length))
        var tokenIds: [Int32] = [Int32(bosId)]
        for m in matches {
            let piece = nsText.substring(with: m.range)
            var encodedPiece = ""
            for byte in piece.utf8 {
                if let ch = byteEncoder[byte] {
                    encodedPiece.append(ch)
                }
            }
            for sub in bpe(encodedPiece) {
                if tokenIds.count >= maxLength - 1 { break }
                tokenIds.append(Int32(encoder[sub] ?? unkId))
            }
            if tokenIds.count >= maxLength - 1 { break }
        }
        tokenIds.append(Int32(eosId))

        let activeLen = tokenIds.count
        var mask = [Int32](repeating: 1, count: activeLen)
        if activeLen < maxLength {
            tokenIds.append(contentsOf: repeatElement(Int32(padId), count: maxLength - activeLen))
            mask.append(contentsOf: repeatElement(Int32(0), count: maxLength - activeLen))
        }
        return (tokenIds, mask)
    }
}

// MARK: - Accelerate / vDSP Log-Mel Spectrogram & 11-Dim Audiophile DSP

struct AudiophileDspProfile {
    var subBass30_60: Float = 0
    var bass60_120: Float = 0
    var lowMid120_250: Float = 0
    var sustainedBassVsKick: Float = 0.5
    var dynamicRangeDb: Float = 10.0
    var loudnessLufs: Float = -14.0
    var spectralCentroidHz: Float = 1500.0
    var vocalRatio: Float = 0.35
    var harmonicRatio: Float = 0.65
    var onsetDensity: Float = 0.12
    var stereoWidth: Float = 0.55
}

final class AudioFeatureDSP {
    let sampleRate: Int = 48_000
    let nFFT: Int = 1024
    let hopLength: Int = 480
    let nFreqs: Int = 513
    let nMels: Int = 64
    let nFrames: Int = 1001
    let targetSamples: Int = 480_000

    private let hannWindow: [Float]
    private let melFilters513x64: [Float] // Row-major (513 x 64)
    private let fftSetup: FFTSetup
    private let log2n: vDSP_Length

    init(melFilterbankPath: URL?) {
        // Periodic Hann window matching transformers/scipy hann(1024, sym=False)
        var win = [Float](repeating: 0, count: 1024)
        for i in 0..<1024 {
            win[i] = 0.5 - 0.5 * cosf(2.0 * Float.pi * Float(i) / 1024.0)
        }
        self.hannWindow = win
        self.log2n = 10 // 2^10 = 1024
        self.fftSetup = vDSP_create_fftsetup(10, FFTRadix(kFFTRadix2))!

        if let path = melFilterbankPath, let data = try? Data(contentsOf: path), data.count == 513 * 64 * 4 {
            var arr = [Float](repeating: 0, count: 513 * 64)
            _ = arr.withUnsafeMutableBytes { data.copyBytes(to: $0) }
            self.melFilters513x64 = arr
        } else {
            self.melFilters513x64 = Self.buildFallbackSlaneyMelFilters()
        }
    }

    deinit {
        vDSP_destroy_fftsetup(fftSetup)
    }

    private static func hzToMel(_ f: Double) -> Double {
        let fMin = 0.0
        let fSp = 200.0 / 3.0
        let minLogHz = 1000.0
        let minLogMel = (minLogHz - fMin) / fSp
        let logStep = log(6.4) / 27.0
        if f >= minLogHz { return minLogMel + log(f / minLogHz) / logStep }
        return (f - fMin) / fSp
    }

    private static func melToHz(_ m: Double) -> Double {
        let fMin = 0.0
        let fSp = 200.0 / 3.0
        let minLogHz = 1000.0
        let minLogMel = (minLogHz - fMin) / fSp
        let logStep = log(6.4) / 27.0
        if m >= minLogMel { return minLogHz * exp(logStep * (m - minLogMel)) }
        return fMin + fSp * m
    }

    private static func buildFallbackSlaneyMelFilters() -> [Float] {
        let nFreqs = 513
        let nMels = 64
        let sr = 48000.0
        let mMin = hzToMel(50.0)
        let mMax = hzToMel(14000.0)
        var mPts = [Double](repeating: 0, count: nMels + 2)
        for i in 0..<(nMels + 2) {
            mPts[i] = melToHz(mMin + (mMax - mMin) * Double(i) / Double(nMels + 1))
        }
        var mat = [Float](repeating: 0, count: nFreqs * nMels)
        for m in 0..<nMels {
            let fLeft = mPts[m], fCenter = mPts[m + 1], fRight = mPts[m + 2]
            let enorm = 2.0 / max(fRight - fLeft, 1e-9)
            for k in 0..<nFreqs {
                let freq = Double(k) * sr / 1024.0
                var w = 0.0
                if freq >= fLeft && freq <= fCenter {
                    w = (freq - fLeft) / max(fCenter - fLeft, 1e-9)
                } else if freq > fCenter && freq <= fRight {
                    w = (fRight - freq) / max(fRight - fCenter, 1e-9)
                }
                mat[k * nMels + m] = Float(w * enorm)
            }
        }
        return mat
    }

    /// Compute exact (1001 x 64) row-major log-mel spectrogram in dB + 11-dim audiophile DSP profile.
    func extractLogMelAndDsp(mono48k: [Float], stereoInterleaved48k: [Float]? = nil) -> (mel1001x64: [Float], dsp: AudiophileDspProfile) {
        // 1. Fit waveform to exact 480,000 samples (repeat-pad if shorter)
        var wav = [Float](repeating: 0, count: targetSamples)
        if !mono48k.isEmpty {
            if mono48k.count >= targetSamples {
                wav.replaceSubrange(0..<targetSamples, with: mono48k[0..<targetSamples])
            } else {
                var pos = 0
                while pos < targetSamples {
                    let take = min(mono48k.count, targetSamples - pos)
                    wav.replaceSubrange(pos..<(pos + take), with: mono48k[0..<take])
                    pos += take
                }
            }
        }

        // 2. Center reflect-pad by 512 on both sides -> 481,024 samples -> 1001 frames
        let pad = nFFT / 2
        var padded = [Float](repeating: 0, count: targetSamples + 2 * pad)
        for i in 0..<pad {
            padded[pad - 1 - i] = wav[min(i + 1, targetSamples - 1)]
            padded[pad + targetSamples + i] = wav[max(0, targetSamples - 2 - i)]
        }
        padded.replaceSubrange(pad..<(pad + targetSamples), with: wav)

        // 3. STFT power spectrum: (1001 x 513) row-major
        var powerSpec = [Float](repeating: 0, count: nFrames * nFreqs)
        var frameBuf = [Float](repeating: 0, count: nFFT)
        var realp = [Float](repeating: 0, count: nFFT / 2)
        var imagp = [Float](repeating: 0, count: nFFT / 2)

        // Audiophile DSP accumulators
        var totalEnergy: Double = 0
        var subBassE: Double = 0
        var bassE: Double = 0
        var lowMidE: Double = 0
        var vocalE: Double = 0
        var centroidNum: Double = 0
        var flatnessSum: Double = 0
        var bassFrameEnergies: [Double] = []
        bassFrameEnergies.reserveCapacity(nFrames)
        var frameRmsDb: [Double] = []
        frameRmsDb.reserveCapacity(nFrames)
        var prevMag = [Float](repeating: 0, count: nFreqs)
        var fluxVals: [Double] = []
        fluxVals.reserveCapacity(nFrames)

        let binHz = Double(sampleRate) / Double(nFFT) // 46.875 Hz/bin

        for t in 0..<nFrames {
            let start = t * hopLength
            padded.withUnsafeBufferPointer { pBuf in
                vDSP_vmul(pBuf.baseAddress! + start, 1, hannWindow, 1, &frameBuf, 1, vDSP_Length(nFFT))
            }

            // Pack real signal into split complex
            realp.withUnsafeMutableBufferPointer { rBuf in
                imagp.withUnsafeMutableBufferPointer { iBuf in
                    var split = DSPSplitComplex(realp: rBuf.baseAddress!, imagp: iBuf.baseAddress!)
                    frameBuf.withUnsafeBytes { raw in
                        let complexPtr = raw.bindMemory(to: DSPComplex.self)
                        vDSP_ctoz(complexPtr.baseAddress!, 2, &split, 1, vDSP_Length(nFFT / 2))
                    }
                    vDSP_fft_zrip(fftSetup, &split, 1, log2n, FFTDirection(kFFTDirection_Forward))
                    // vDSP_fft_zrip scales by 2.0 -> divide by 2 -> power divides by 4
                    let baseOut = t * nFreqs
                    let dc = rBuf[0] * 0.5
                    let nyq = iBuf[0] * 0.5
                    powerSpec[baseOut] = dc * dc
                    powerSpec[baseOut + 512] = nyq * nyq
                    for k in 1..<512 {
                        let re = rBuf[k] * 0.5
                        let im = iBuf[k] * 0.5
                        powerSpec[baseOut + k] = re * re + im * im
                    }
                }
            }

            // Frame-level Audiophile DSP features
            let baseOut = t * nFreqs
            var fTotal: Double = 1e-12
            var fBass: Double = 0
            var logSum: Double = 0
            var flux: Double = 0
            for k in 1..<nFreqs {
                let p = Double(powerSpec[baseOut + k])
                let mag = sqrt(p)
                let freq = Double(k) * binHz
                fTotal += p
                if freq >= 30 && freq < 60 { subBassE += p; fBass += p }
                else if freq >= 60 && freq < 120 { bassE += p; fBass += p }
                else if freq >= 120 && freq < 250 { lowMidE += p }
                if freq >= 300 && freq <= 3400 { vocalE += p }
                centroidNum += freq * mag
                logSum += log(max(p, 1e-12))
                let diff = mag - Double(prevMag[k])
                if diff > 0 { flux += diff }
                prevMag[k] = Float(mag)
            }
            totalEnergy += fTotal
            bassFrameEnergies.append(fBass)
            let geoMean = exp(logSum / Double(nFreqs - 1))
            let arithMean = fTotal / Double(nFreqs - 1)
            flatnessSum += min(1.0, geoMean / max(arithMean, 1e-12))
            fluxVals.append(flux)

            var ms: Float = 0
            padded.withUnsafeBufferPointer { pBuf in
                vDSP_measqv(pBuf.baseAddress! + start, 1, &ms, vDSP_Length(nFFT))
            }
            frameRmsDb.append(10.0 * log10(max(Double(ms), 1e-10)))
        }

        // 4. Matrix multiply powerSpec (1001 x 513) * melFilters (513 x 64) -> mel (1001 x 64) via Accelerate BLAS!
        var melOut = [Float](repeating: 0, count: nFrames * nMels)
        cblas_sgemm(
            CblasRowMajor, CblasNoTrans, CblasNoTrans,
            Int32(nFrames), Int32(nMels), Int32(nFreqs),
            1.0,
            powerSpec, Int32(nFreqs),
            melFilters513x64, Int32(nMels),
            0.0,
            &melOut, Int32(nMels)
        )

        // Convert power mel to dB: 10 * log10(max(x, 1e-10)) matching transformers ClapFeatureExtractor
        for i in 0..<melOut.count {
            melOut[i] = 10.0 * log10f(max(melOut[i], 1e-10))
        }

        // 5. Finalize 11-dim Audiophile DSP profile
        var dsp = AudiophileDspProfile()
        let safeTotal = max(totalEnergy, 1e-12)
        dsp.subBass30_60 = Float(subBassE / safeTotal)
        dsp.bass60_120 = Float(bassE / safeTotal)
        dsp.lowMid120_250 = Float(lowMidE / safeTotal)
        dsp.vocalRatio = Float(vocalE / safeTotal)

        // Sustained bass vs transient kick: mean / p95 ratio
        let sortedBass = bassFrameEnergies.sorted()
        let bassMean = bassFrameEnergies.reduce(0, +) / Double(max(1, bassFrameEnergies.count))
        let bassP95 = sortedBass[min(sortedBass.count - 1, Int(Double(sortedBass.count) * 0.95))]
        dsp.sustainedBassVsKick = Float(min(1.0, bassMean / max(bassP95, 1e-12)))

        // Dynamic range & loudness
        let activeDb = frameRmsDb.filter { $0 > -60.0 }.sorted()
        if activeDb.count >= 10 {
            let p95 = activeDb[Int(Double(activeDb.count - 1) * 0.95)]
            let p20 = activeDb[Int(Double(activeDb.count - 1) * 0.20)]
            dsp.dynamicRangeDb = Float(max(2.0, min(28.0, p95 - p20)))
            let meanDb = activeDb.reduce(0, +) / Double(activeDb.count)
            dsp.loudnessLufs = Float(meanDb - 0.691)
        }

        // Spectral centroid & harmonic ratio
        var magSum: Double = 1e-12
        for i in 0..<powerSpec.count { magSum += sqrt(Double(powerSpec[i])) }
        dsp.spectralCentroidHz = Float(min(12000.0, max(100.0, centroidNum / magSum)))
        dsp.harmonicRatio = Float(max(0.0, min(1.0, 1.0 - (flatnessSum / Double(nFrames)))))

        // Onset density
        let fluxMean = fluxVals.reduce(0, +) / Double(max(1, fluxVals.count))
        let threshold = fluxMean * 1.65
        var peaks = 0
        for i in 1..<(fluxVals.count - 1) {
            if fluxVals[i] > threshold && fluxVals[i] > fluxVals[i - 1] && fluxVals[i] >= fluxVals[i + 1] {
                peaks += 1
            }
        }
        dsp.onsetDensity = Float(Double(peaks) / Double(nFrames))

        // Stereo width from L/R side vs mid energy
        if let st = stereoInterleaved48k, st.count >= 2 {
            var midE: Double = 1e-12
            var sideE: Double = 0
            let pairs = st.count / 2
            for i in stride(from: 0, to: pairs * 2, by: 2) {
                let l = Double(st[i]), r = Double(st[i + 1])
                let m = 0.5 * (l + r)
                let s = 0.5 * (l - r)
                midE += m * m
                sideE += s * s
            }
            dsp.stereoWidth = Float(min(1.0, sqrt(sideE / (midE + sideE))))
        }

        return (melOut, dsp)
    }
}

// MARK: - CoreML Dual-Tower Runner (Caches .mlmodelc Automatically, Zero Xcode Required!)

final class ClapCoreMLRunner {
    let modelDir: URL
    private let cacheDir: URL
    private var audioModel: MLModel?
    private var textModel: MLModel?
    private var tokenizer: RobertaBPETokenizer?

    init(modelDir: URL) {
        self.modelDir = modelDir
        self.cacheDir = modelDir.appendingPathComponent(".compiled-cache", isDirectory: true)
    }

    private func loadOrCompile(packageName: String) throws -> MLModel {
        let pkgUrl = modelDir.appendingPathComponent(packageName)
        guard FileManager.default.fileExists(atPath: pkgUrl.path) else {
            throw NSError(domain: "MousaAcousticWorker", code: 201, userInfo: [NSLocalizedDescriptionKey: "Missing model package: \(packageName)"])
        }
        try FileManager.default.createDirectory(at: cacheDir, withIntermediateDirectories: true)
        let cachedCompiled = cacheDir.appendingPathComponent(packageName.replacingOccurrences(of: ".mlpackage", with: ".mlmodelc"))
        if !FileManager.default.fileExists(atPath: cachedCompiled.path) {
            let tmpCompiled = try MLModel.compileModel(at: pkgUrl)
            if FileManager.default.fileExists(atPath: cachedCompiled.path) {
                try? FileManager.default.removeItem(at: cachedCompiled)
            }
            try FileManager.default.copyItem(at: tmpCompiled, to: cachedCompiled)
            try? FileManager.default.removeItem(at: tmpCompiled)
        }
        let cfg = MLModelConfiguration()
        cfg.computeUnits = .all
        return try MLModel(contentsOf: cachedCompiled, configuration: cfg)
    }

    func encodeText(_ prompt: String) throws -> [Float] {
        if tokenizer == nil {
            tokenizer = try RobertaBPETokenizer(tokenizerDir: modelDir.appendingPathComponent("tokenizer"))
        }
        if textModel == nil {
            textModel = try loadOrCompile(packageName: "clap_text_fp16.mlpackage")
        }
        guard let tok = tokenizer, let model = textModel else {
            throw NSError(domain: "MousaAcousticWorker", code: 202, userInfo: [NSLocalizedDescriptionKey: "Text tower not loaded"])
        }
        let (ids, mask) = tok.encode(prompt, maxLength: 77)
        let idsArr = try MLMultiArray(shape: [1, 77], dataType: .int32)
        let maskArr = try MLMultiArray(shape: [1, 77], dataType: .int32)
        let idsPtr = idsArr.dataPointer.assumingMemoryBound(to: Int32.self)
        let maskPtr = maskArr.dataPointer.assumingMemoryBound(to: Int32.self)
        for i in 0..<77 {
            idsPtr[i] = ids[i]
            maskPtr[i] = mask[i]
        }
        let provider = try MLDictionaryFeatureProvider(dictionary: [
            "input_ids": MLFeatureValue(multiArray: idsArr),
            "attention_mask": MLFeatureValue(multiArray: maskArr),
        ])
        let out = try model.prediction(from: provider)
        guard let embArr = out.featureValue(for: "text_embedding")?.multiArrayValue else {
            throw NSError(domain: "MousaAcousticWorker", code: 203, userInfo: [NSLocalizedDescriptionKey: "Missing text_embedding output"])
        }
        var emb = [Float](repeating: 0, count: 512)
        for i in 0..<512 { emb[i] = embArr[i].floatValue }
        l2Normalize(&emb)
        return emb
    }

    func warmupAudioModel() throws {
        if audioModel == nil {
            audioModel = try loadOrCompile(packageName: "clap_audio_fp16.mlpackage")
        }
    }

    func encodeAudio(mel1001x64: [Float]) throws -> [Float] {
        if audioModel == nil {
            audioModel = try loadOrCompile(packageName: "clap_audio_fp16.mlpackage")
        }
        guard let model = audioModel else {
            throw NSError(domain: "MousaAcousticWorker", code: 204, userInfo: [NSLocalizedDescriptionKey: "Audio tower not loaded"])
        }
        let melArr = try MLMultiArray(shape: [1, 1, 1001, 64], dataType: .float32)
        let ptr = melArr.dataPointer.assumingMemoryBound(to: Float.self)
        mel1001x64.withUnsafeBufferPointer { src in
            ptr.update(from: src.baseAddress!, count: min(src.count, 1001 * 64))
        }
        let provider = try MLDictionaryFeatureProvider(dictionary: [
            "input_features": MLFeatureValue(multiArray: melArr),
        ])
        let out = try model.prediction(from: provider)
        guard let embArr = out.featureValue(for: "audio_embedding")?.multiArrayValue else {
            throw NSError(domain: "MousaAcousticWorker", code: 205, userInfo: [NSLocalizedDescriptionKey: "Missing audio_embedding output"])
        }
        var emb = [Float](repeating: 0, count: 512)
        for i in 0..<512 { emb[i] = embArr[i].floatValue }
        l2Normalize(&emb)
        return emb
    }
}

// MARK: - Prototype Classifier (9 Primary x 55 Sub-Genres + Vocal + Mood)

struct PrototypeItem: Decodable {
    let kind: String
    let code: String
    let parent: String
}
struct PrototypeMetaFile: Decodable {
    let count: Int
    let dim: Int
    let items: [PrototypeItem]
}

final class DualAxisPrototypeScorer {
    let items: [PrototypeItem]
    let matrix: [Float] // (count x 512) row-major

    init?(modelDir: URL) {
        let metaUrl = modelDir.appendingPathComponent("dual_axis_prototypes.json")
        let binUrl = modelDir.appendingPathComponent("dual_axis_prototypes.f32")
        guard let metaData = try? Data(contentsOf: metaUrl),
              let meta = try? JSONDecoder().decode(PrototypeMetaFile.self, from: metaData),
              let binData = try? Data(contentsOf: binUrl),
              binData.count == meta.count * meta.dim * 4 else { return nil }
        self.items = meta.items
        var arr = [Float](repeating: 0, count: meta.count * meta.dim)
        _ = arr.withUnsafeMutableBytes { binData.copyBytes(to: $0) }
        self.matrix = arr
    }

    func classify(_ emb: [Float]) -> (primary: String, subs: [String], vocal: String, moods: [String], confidence: Float) {
        var bestPrimary = ("pop", Float(-2.0))
        var subScores: [(String, String, Float)] = []
        var bestVocal = ("female_vocal", Float(-2.0))
        var moodScores: [(String, Float)] = []

        for (i, item) in items.enumerated() {
            var dot: Float = 0
            matrix.withUnsafeBufferPointer { mBuf in
                vDSP_dotpr(mBuf.baseAddress! + i * 512, 1, emb, 1, &dot, 512)
            }
            switch item.kind {
            case "primary_genre":
                if dot > bestPrimary.1 { bestPrimary = (item.code, dot) }
            case "sub_genre":
                subScores.append((item.parent, item.code, dot))
            case "vocal":
                if dot > bestVocal.1 { bestVocal = (item.code, dot) }
            case "mood":
                moodScores.append((item.code, dot))
            default: break
            }
        }
        let matchingSubs = subScores.filter { $0.0 == bestPrimary.0 }.sorted { $0.2 > $1.2 }.prefix(2).map { $0.1 }
        let topMoods = moodScores.sorted { $0.1 > $1.1 }.prefix(2).map { $0.0 }
        let conf = max(0.35, min(0.95, (bestPrimary.1 + 0.15) * 1.6))
        return (bestPrimary.0, Array(matchingSubs), bestVocal.0, Array(topMoods), conf)
    }
}

// MARK: - Multi-Tier Zero-Dependency Audio Decoder (CoreAudio -> Bundled FFmpeg fd: -> Bundled CUE-FFmpeg fd: -> System FFmpeg)

struct AudioDecoderPaths {
    let dsdFfmpeg: String?
    let cueFfmpeg: String?
    let systemFfmpeg: String?

    static func resolve(cliFfmpeg: String?, cliDsdFfmpeg: String?, cliCueFfmpeg: String?) -> AudioDecoderPaths {
        let fm = FileManager.default
        let isExec: (String?) -> String? = { p in
            guard let p = p, !p.isEmpty, fm.isExecutableFile(atPath: p) else { return nil }
            return p
        }

        // Discover sibling Mousa.app/Contents/Resources/{ffmpeg,cue-ffmpeg}/darwin-arm64/bin/ffmpeg
        var candidateRoots: [URL] = []
        let exeUrl = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath()
        // .../Resources/acoustic-worker/darwin-arm64/bin/mousa-acoustic-worker -> up 4 = .../Resources
        candidateRoots.append(exeUrl.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent())
        // Also support dev repo apps/desktop/native/... -> up 4 = apps/desktop/native
        if let cli = cliFfmpeg, !cli.isEmpty {
            let cliUrl = URL(fileURLWithPath: cli).resolvingSymlinksInPath()
            candidateRoots.append(cliUrl.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent())
        }

        var dsdPath = isExec(cliDsdFfmpeg)
        var cuePath = isExec(cliCueFfmpeg)

        if let cli = isExec(cliFfmpeg) {
            if cli.contains("cue-ffmpeg") {
                cuePath = cuePath ?? cli
            } else if cli.contains("/Resources/ffmpeg/") || cli.contains("/native/ffmpeg/") {
                dsdPath = dsdPath ?? cli
            }
        }

        for root in candidateRoots {
            if dsdPath == nil {
                dsdPath = isExec(root.appendingPathComponent("ffmpeg/darwin-arm64/bin/ffmpeg").path)
            }
            if cuePath == nil {
                cuePath = isExec(root.appendingPathComponent("cue-ffmpeg/darwin-arm64/bin/ffmpeg").path)
            }
        }

        let sysPath: String? = {
            if let cli = isExec(cliFfmpeg), cli != dsdPath, cli != cuePath {
                return cli
            }
            return isExec("/opt/homebrew/bin/ffmpeg") ?? isExec("/usr/local/bin/ffmpeg")
        }()

        return AudioDecoderPaths(dsdFfmpeg: dsdPath, cueFfmpeg: cuePath, systemFfmpeg: sysPath)
    }
}

func parseWavTo48kStereo(_ data: Data) -> (mono: [Float], stereo: [Float])? {
    guard data.count >= 44 else { return nil }
    return data.withUnsafeBytes { raw -> (mono: [Float], stereo: [Float])? in
        guard let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return nil }
        // Check "RIFF" ... "WAVE"
        guard base[0] == 0x52, base[1] == 0x49, base[2] == 0x46, base[3] == 0x46,
              base[8] == 0x57, base[9] == 0x41, base[10] == 0x56, base[11] == 0x45 else {
            return nil
        }

        func readU16(_ off: Int) -> UInt16 {
            UInt16(base[off]) | (UInt16(base[off + 1]) << 8)
        }
        func readU32(_ off: Int) -> UInt32 {
            UInt32(base[off])
                | (UInt32(base[off + 1]) << 8)
                | (UInt32(base[off + 2]) << 16)
                | (UInt32(base[off + 3]) << 24)
        }

        var isFloat = false
        var channels = 2
        var bitsPerSample = 16
        var dataOffset: Int? = nil
        var dataSize = 0

        var pos = 12
        while pos + 8 <= data.count {
            let c0 = base[pos], c1 = base[pos + 1], c2 = base[pos + 2], c3 = base[pos + 3]
            let chunkSize = Int(readU32(pos + 4))
            let bodyStart = pos + 8
            if c0 == 0x66 && c1 == 0x6D && c2 == 0x74 && c3 == 0x20 { // "fmt "
                if bodyStart + 16 <= data.count {
                    let fmtTag = readU16(bodyStart)
                    channels = max(1, Int(readU16(bodyStart + 2)))
                    bitsPerSample = Int(readU16(bodyStart + 14))
                    if fmtTag == 3 {
                        isFloat = true
                    } else if fmtTag == 0xFFFE && chunkSize >= 40 && bodyStart + 26 <= data.count {
                        isFloat = readU16(bodyStart + 24) == 3
                    } else {
                        isFloat = false
                    }
                }
            } else if c0 == 0x64 && c1 == 0x61 && c2 == 0x74 && c3 == 0x61 { // "data"
                dataOffset = bodyStart
                // When muxing WAV to non-seekable fd:1, FFmpeg sets chunkSize to 0xFFFFFFFF or 0
                let remaining = data.count - bodyStart
                if chunkSize <= 0 || chunkSize == 0x7FFFFFFF || UInt32(truncatingIfNeeded: chunkSize) == 0xFFFFFFFF || chunkSize > remaining {
                    dataSize = remaining
                } else {
                    dataSize = chunkSize
                }
                break
            }
            if chunkSize < 0 || bodyStart + chunkSize > data.count { break }
            pos = bodyStart + chunkSize + (chunkSize & 1)
        }

        guard let start = dataOffset, dataSize > 0 else { return nil }
        let bytesPerSample = max(1, bitsPerSample / 8)
        let bytesPerFrame = bytesPerSample * channels
        let frameCount = dataSize / bytesPerFrame
        guard frameCount >= 24_000 else { return nil } // >= 0.5s at 48kHz

        var stereo = [Float](repeating: 0, count: frameCount * 2)
        var mono = [Float](repeating: 0, count: frameCount)
        let srcPtr = raw.baseAddress!.advanced(by: start)

        if isFloat && bitsPerSample == 32 {
            let fPtr = srcPtr.assumingMemoryBound(to: Float.self)
            if channels == 2 {
                for i in 0..<frameCount {
                    let l = fPtr[i * 2]
                    let r = fPtr[i * 2 + 1]
                    stereo[i * 2] = l
                    stereo[i * 2 + 1] = r
                    mono[i] = 0.5 * (l + r)
                }
            } else {
                for i in 0..<frameCount {
                    let v = fPtr[i * channels]
                    stereo[i * 2] = v
                    stereo[i * 2 + 1] = v
                    mono[i] = v
                }
            }
            return (mono, stereo)
        } else if !isFloat && bitsPerSample == 16 {
            let iPtr = srcPtr.assumingMemoryBound(to: Int16.self)
            let scale: Float = 1.0 / 32768.0
            if channels == 2 {
                for i in 0..<frameCount {
                    let l = Float(Int16(littleEndian: iPtr[i * 2])) * scale
                    let r = Float(Int16(littleEndian: iPtr[i * 2 + 1])) * scale
                    stereo[i * 2] = l
                    stereo[i * 2 + 1] = r
                    mono[i] = 0.5 * (l + r)
                }
            } else {
                for i in 0..<frameCount {
                    let v = Float(Int16(littleEndian: iPtr[i * channels])) * scale
                    stereo[i * 2] = v
                    stereo[i * 2 + 1] = v
                    mono[i] = v
                }
            }
            return (mono, stereo)
        } else if !isFloat && bitsPerSample == 32 {
            let iPtr = srcPtr.assumingMemoryBound(to: Int32.self)
            let scale: Float = 1.0 / 2147483648.0
            if channels == 2 {
                for i in 0..<frameCount {
                    let l = Float(Int32(littleEndian: iPtr[i * 2])) * scale
                    let r = Float(Int32(littleEndian: iPtr[i * 2 + 1])) * scale
                    stereo[i * 2] = l
                    stereo[i * 2 + 1] = r
                    mono[i] = 0.5 * (l + r)
                }
            } else {
                for i in 0..<frameCount {
                    let v = Float(Int32(littleEndian: iPtr[i * channels])) * scale
                    stereo[i * 2] = v
                    stereo[i * 2 + 1] = v
                    mono[i] = v
                }
            }
            return (mono, stereo)
        }
        return nil
    }
}

func decodeViaCoreAudio(audioPath: String, startSec: Double, durationSec: Double) -> (mono: [Float], stereo: [Float])? {
    let url = URL(fileURLWithPath: audioPath)
    guard let file = try? AVAudioFile(forReading: url) else { return nil }
    let srcFormat = file.processingFormat
    guard srcFormat.channelCount >= 1 && srcFormat.channelCount <= 2,
          srcFormat.sampleRate > 0,
          file.length > 0 else { return nil }

    let fileDurSec = Double(file.length) / srcFormat.sampleRate
    let clampedStart = startSec >= max(0.0, fileDurSec - 1.0)
        ? max(0.0, fileDurSec - durationSec)
        : max(0.0, startSec)
    let startFrame = min(max(0, AVAudioFramePosition(clampedStart * srcFormat.sampleRate)), max(0, file.length - 1))
    file.framePosition = startFrame

    guard let dstFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 48_000.0, channels: 2, interleaved: true),
          let converter = AVAudioConverter(from: srcFormat, to: dstFormat) else { return nil }

    let targetOutFrames = Int(durationSec * 48_000.0)
    let inChunkFrames: AVAudioFrameCount = 8192
    let outChunkFrames: AVAudioFrameCount = 8192
    guard let inBuf = AVAudioPCMBuffer(pcmFormat: srcFormat, frameCapacity: inChunkFrames),
          let outBuf = AVAudioPCMBuffer(pcmFormat: dstFormat, frameCapacity: outChunkFrames) else { return nil }

    var stereo: [Float] = []
    stereo.reserveCapacity(targetOutFrames * 2)
    var reachedEof = false

    while stereo.count < targetOutFrames * 2 {
        outBuf.frameLength = outChunkFrames
        var convError: NSError?
        let status = converter.convert(to: outBuf, error: &convError) { _, outStatus in
            if reachedEof {
                outStatus.pointee = .endOfStream
                return nil
            }
            do {
                try file.read(into: inBuf, frameCount: inChunkFrames)
                if inBuf.frameLength == 0 {
                    reachedEof = true
                    outStatus.pointee = .endOfStream
                    return nil
                }
                outStatus.pointee = .haveData
                return inBuf
            } catch {
                reachedEof = true
                outStatus.pointee = .endOfStream
                return nil
            }
        }
        if status == .error || convError != nil {
            break
        }
        let gotFrames = Int(outBuf.frameLength)
        if gotFrames > 0, let rawPtr = outBuf.audioBufferList.pointee.mBuffers.mData {
            let fPtr = rawPtr.assumingMemoryBound(to: Float.self)
            let neededFrames = min(gotFrames, targetOutFrames - (stereo.count / 2))
            if neededFrames > 0 {
                stereo.append(contentsOf: UnsafeBufferPointer(start: fPtr, count: neededFrames * 2))
            }
        }
        if status == .endOfStream || gotFrames == 0 {
            break
        }
    }

    let frames = stereo.count / 2
    guard frames >= 24_000 else { return nil }
    var mono = [Float](repeating: 0, count: frames)
    for i in 0..<frames {
        mono[i] = 0.5 * (stereo[i * 2] + stereo[i * 2 + 1])
    }
    return (mono, stereo)
}

func decodeViaFdFfmpeg(ffmpegPath: String, audioPath: String, startSec: Double, durationSec: Double, sampleCodec: String) -> (mono: [Float], stereo: [Float])? {
    guard let inHandle = FileHandle(forReadingAtPath: audioPath) else { return nil }
    defer { try? inHandle.close() }

    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: ffmpegPath)
    var argv: [String] = ["-v", "error", "-protocol_whitelist", "fd"]
    if startSec > 0.01 {
        argv += ["-ss", String(format: "%.2f", startSec)]
    }
    argv += [
        "-fd", "0",
        "-i", "fd:",
        "-t", String(format: "%.2f", durationSec),
        "-vn",
        "-ac", "2",
        "-ar", "48000",
        "-c:a", sampleCodec,
        "-f", "wav",
        "-fd", "1",
        "fd:",
    ]
    proc.arguments = argv
    proc.standardInput = inHandle
    let outPipe = Pipe()
    proc.standardOutput = outPipe
    proc.standardError = FileHandle.nullDevice
    defer {
        try? outPipe.fileHandleForReading.close()
        try? outPipe.fileHandleForWriting.close()
    }
    do {
        try proc.run()
    } catch {
        return nil
    }
    let data = outPipe.fileHandleForReading.readDataToEndOfFile()
    proc.waitUntilExit()
    guard proc.terminationStatus == 0 else { return nil }
    return parseWavTo48kStereo(data)
}

func decodeViaSystemFfmpeg(ffmpegPath: String, audioPath: String, startSec: Double, durationSec: Double) -> (mono: [Float], stereo: [Float])? {
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: ffmpegPath)
    var argv: [String] = ["-v", "error"]
    if startSec > 0.01 {
        argv += ["-ss", String(format: "%.2f", startSec)]
    }
    argv += [
        "-t", String(format: "%.2f", durationSec),
        "-i", audioPath,
        "-vn",
        "-ac", "2",
        "-ar", "48000",
        "-f", "f32le",
        "pipe:1",
    ]
    proc.arguments = argv
    let outPipe = Pipe()
    proc.standardOutput = outPipe
    proc.standardError = FileHandle.nullDevice
    defer {
        try? outPipe.fileHandleForReading.close()
        try? outPipe.fileHandleForWriting.close()
    }
    do {
        try proc.run()
    } catch {
        return nil
    }
    let data = outPipe.fileHandleForReading.readDataToEndOfFile()
    proc.waitUntilExit()
    guard proc.terminationStatus == 0, data.count >= 24_000 * 8 else { return nil }
    let floatCount = data.count / 4
    var stereo = [Float](repeating: 0, count: floatCount)
    _ = stereo.withUnsafeMutableBytes { data.copyBytes(to: $0) }
    let frames = floatCount / 2
    var mono = [Float](repeating: 0, count: frames)
    for i in 0..<frames {
        mono[i] = 0.5 * (stereo[i * 2] + stereo[i * 2 + 1])
    }
    return (mono, stereo)
}

func decodeAudioSlice48kStereo(
    decoders: AudioDecoderPaths,
    audioPath: String,
    startSec: Double,
    durationSec: Double = 10.0
) -> (mono: [Float], stereo: [Float], backend: String)? {
    let ext = URL(fileURLWithPath: audioPath).pathExtension.lowercased()
    let coreAudioExts: Set<String> = ["wav", "flac", "aiff", "aif", "aifc", "caf", "m4a", "mp3", "aac", "alac"]
    let dsdExts: Set<String> = ["dsf", "dff", "dsdiff"]
    let cueExts: Set<String> = ["ape", "wv", "ogg", "opus", "tta", "mpc", "tak", "wma", "asf"]

    // Tier 1: Native macOS CoreAudio (zero subprocess overhead, instant seek, works on every Mac)
    if coreAudioExts.contains(ext) {
        if let res = decodeViaCoreAudio(audioPath: audioPath, startSec: startSec, durationSec: durationSec) {
            return (res.mono, res.stereo, "coreaudio")
        }
    }

    // Tier 2: Bundled Mousa Resources/ffmpeg (supports DSF/DFF/FLAC/WAV/AIFF via fd:0 -> wav fd:1)
    if (dsdExts.contains(ext) || coreAudioExts.contains(ext)), let dsdBin = decoders.dsdFfmpeg {
        if let res = decodeViaFdFfmpeg(ffmpegPath: dsdBin, audioPath: audioPath, startSec: startSec, durationSec: durationSec, sampleCodec: "pcm_f32le") {
            return (res.mono, res.stereo, "bundled-ffmpeg-fd")
        }
    }

    // Tier 3: Bundled Mousa Resources/cue-ffmpeg (supports APE/WV/OGG/TTA/MPC/TAK/FLAC/MP3/M4A via fd:0 -> wav fd:1)
    if (cueExts.contains(ext) || !dsdExts.contains(ext)), let cueBin = decoders.cueFfmpeg {
        if let res = decodeViaFdFfmpeg(ffmpegPath: cueBin, audioPath: audioPath, startSec: startSec, durationSec: durationSec, sampleCodec: "pcm_s16le") {
            return (res.mono, res.stereo, "bundled-cue-ffmpeg-fd")
        }
    }

    // Tier 4: Final fallback for uncommon extensions via CoreAudio, dsdFfmpeg, or optional system FFmpeg
    if !coreAudioExts.contains(ext) && !dsdExts.contains(ext) {
        if let res = decodeViaCoreAudio(audioPath: audioPath, startSec: startSec, durationSec: durationSec) {
            return (res.mono, res.stereo, "coreaudio")
        }
    }
    if let dsdBin = decoders.dsdFfmpeg, !dsdExts.contains(ext) && !coreAudioExts.contains(ext) {
        if let res = decodeViaFdFfmpeg(ffmpegPath: dsdBin, audioPath: audioPath, startSec: startSec, durationSec: durationSec, sampleCodec: "pcm_f32le") {
            return (res.mono, res.stereo, "bundled-ffmpeg-fd")
        }
    }
    if let sysBin = decoders.systemFfmpeg {
        if let res = decodeViaSystemFfmpeg(ffmpegPath: sysBin, audioPath: audioPath, startSec: startSec, durationSec: durationSec) {
            return (res.mono, res.stereo, "system-ffmpeg")
        }
    }
    return nil
}

// MARK: - JSON Helper

func printJson(_ obj: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
       let text = String(data: data, encoding: .utf8) {
        print(text)
        fflush(stdout)
    }
}

// MARK: - Incremental Indexer Runner

func runIncrementalIndex(dataDir: URL, modelDir: URL, decoders: AudioDecoderPaths, workers: Int, limit: Int, remapOnly: Bool, trackScope: Set<String>?) -> Int32 {
    let collectionDbPath = dataDir.appendingPathComponent("collection.v1.sqlite").path
    let indexRoot = dataDir.appendingPathComponent("recommendations-index", isDirectory: true)
    let pointerPath = indexRoot.appendingPathComponent("current.json")

    guard FileManager.default.fileExists(atPath: collectionDbPath) else {
        printJson(["type": "error", "message": "collection.v1.sqlite not found at \(collectionDbPath)"])
        return 1
    }

    // 1. Inspect existing bundle (preserve ALL already-indexed tracks untouched!)
    var existingBundleDir: URL? = nil
    var existingTrackCount = 0
    var existingCueCount = 0
    var existingSourceIds = Set<String>()
    var existingLocalTrackIds = Set<String>()
    var existingAssetIds = Set<String>()
    var existingNonCueRelPaths = Set<String>()
    var existingCueRelKeys = Set<String>()

    func makeCueRelKey(_ rel: String, _ startFrame: Int64, _ endFrame: Int64?, _ timebaseHz: Int) -> String {
        let nfc = rel.precomposedStringWithCanonicalMapping
        let efStr = endFrame.map(String.init) ?? ""
        return "\(nfc)\u{0}\(startFrame)\u{0}\(efStr)\u{0}\(timebaseHz)"
    }

    if let pData = try? Data(contentsOf: pointerPath),
       let pJson = try? JSONSerialization.jsonObject(with: pData) as? [String: Any],
       let dirName = (pJson["dir"] as? String) ?? (pJson["version"] as? String) {
        let bDir = indexRoot.appendingPathComponent(dirName)
        let dbFile = bDir.appendingPathComponent("audio_features.v1.sqlite")
        let binFile = bDir.appendingPathComponent("embeddings_fp16.bin")
        if FileManager.default.fileExists(atPath: dbFile.path) && FileManager.default.fileExists(atPath: binFile.path) {
            existingBundleDir = bDir
            var db: OpaquePointer?
            if sqlite3_open_v2(dbFile.path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK {
                var stmt: OpaquePointer?
                if sqlite3_prepare_v2(db, "SELECT source_entity_id, local_track_id, asset_id, is_cue_segment, relative_path, cue_start_frame, cue_end_frame, cue_timebase_hz FROM acoustic_tracks", -1, &stmt, nil) == SQLITE_OK {
                    while sqlite3_step(stmt) == SQLITE_ROW {
                        if let cStr = sqlite3_column_text(stmt, 0) {
                            existingSourceIds.insert(String(cString: cStr))
                        }
                        if let lStr = sqlite3_column_text(stmt, 1) {
                            existingLocalTrackIds.insert(String(cString: lStr))
                        }
                        let isCue = sqlite3_column_int(stmt, 3) == 1
                        if let aStr = sqlite3_column_text(stmt, 2), !isCue {
                            existingAssetIds.insert(String(cString: aStr))
                        }
                        if let rStr = sqlite3_column_text(stmt, 4) {
                            let relPath = String(cString: rStr)
                            if !relPath.isEmpty {
                                if !isCue {
                                    existingNonCueRelPaths.insert(relPath.precomposedStringWithCanonicalMapping)
                                } else if sqlite3_column_type(stmt, 5) == SQLITE_INTEGER && sqlite3_column_type(stmt, 7) == SQLITE_INTEGER {
                                    let sf = sqlite3_column_int64(stmt, 5)
                                    let ef: Int64? = sqlite3_column_type(stmt, 6) == SQLITE_INTEGER ? sqlite3_column_int64(stmt, 6) : nil
                                    let tb = Int(sqlite3_column_int(stmt, 7))
                                    if tb > 0 {
                                        existingCueRelKeys.insert(makeCueRelKey(relPath, sf, ef, tb))
                                    }
                                }
                            }
                        }
                        if isCue { existingCueCount += 1 }
                        existingTrackCount += 1
                    }
                }
                sqlite3_finalize(stmt)
                sqlite3_close(db)
            }
        }
    }

    if remapOnly {
        printJson(["type": "progress", "current": existingTrackCount, "total": max(1, existingTrackCount), "rate": 0, "detail": "已完成旧版索引双轴映射核验"])
        printJson(["type": "done", "indexed": 0, "total": existingTrackCount])
        return 0
    }

    // 2. Collect unindexed playable tracks from collection.v1.sqlite (read-only)
    struct AuthorizedRoot {
        let sourceRootId: String
        let path: String
        let resolvedPath: String
    }

    struct PendingTrack {
        let trackId: String
        let assetId: String
        let sourceRootId: String
        let rootResolvedPath: String
        let relativePath: String
        let fullPath: String
        let title: String
        let artist: String
        let album: String
        let year: Int?
        let durationMs: Int?
        let audioFormat: String
        let isCueSegment: Bool
        let cueStartFrame: Int64?
        let cueEndFrame: Int64?
        let cueTimebaseHz: Int?
        let segStartSec: Double
        let segDurationSec: Double?
    }

    func parseInt64Field(_ value: Any?) -> Int64? {
        if let n = value as? NSNumber { return n.int64Value }
        if let s = value as? String { return Int64(s.trimmingCharacters(in: .whitespacesAndNewlines)) }
        return nil
    }

    func isPathContained(_ candidatePath: String, insideRoot resolvedRootPath: String) -> Bool {
        let resolvedCandidate = URL(fileURLWithPath: candidatePath).resolvingSymlinksInPath().standardizedFileURL.path
        if resolvedCandidate == resolvedRootPath { return true }
        let prefix = resolvedRootPath.hasSuffix("/") ? resolvedRootPath : resolvedRootPath + "/"
        return resolvedCandidate.hasPrefix(prefix)
    }

    var pending: [PendingTrack] = []
    var colDb: OpaquePointer?
    guard sqlite3_open_v2(collectionDbPath, &colDb, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else {
        printJson(["type": "error", "message": "Unable to open collection.v1.sqlite"])
        return 1
    }
    defer { sqlite3_close(colDb) }

    // IX01: 仅加载已授权的来源根目录（authorized = 1），并记录 sourceRootId 以在打开音频前实时复核
    var roots: [String: AuthorizedRoot] = [:]
    var rStmt: OpaquePointer?
    let rootSql = """
    SELECT r.id, r.source_root_id, json_extract(s.data, '$.path')
    FROM local_catalog_roots r
    JOIN source_roots s ON s.id = r.source_root_id
    WHERE json_extract(s.data, '$.authorized') = 1
    """
    if sqlite3_prepare_v2(colDb, rootSql, -1, &rStmt, nil) == SQLITE_OK {
        while sqlite3_step(rStmt) == SQLITE_ROW {
            if let idC = sqlite3_column_text(rStmt, 0),
               let srIdC = sqlite3_column_text(rStmt, 1),
               let pC = sqlite3_column_text(rStmt, 2) {
                let rawPath = String(cString: pC)
                let resolved = URL(fileURLWithPath: rawPath).resolvingSymlinksInPath().standardizedFileURL.path
                roots[String(cString: idC)] = AuthorizedRoot(
                    sourceRootId: String(cString: srIdC),
                    path: rawPath,
                    resolvedPath: resolved
                )
            }
        }
    }
    sqlite3_finalize(rStmt)

    let qSql = """
    SELECT
      t.id,
      t.asset_id,
      a.root_id,
      a.relative,
      COALESCE(json_extract(ov.data, '$.fields.title'), json_extract(ob.data, '$.fields.title')),
      COALESCE(json_extract(ov.data, '$.fields.artist'), json_extract(ob.data, '$.fields.artist')),
      COALESCE(json_extract(ov.data, '$.fields.album'), json_extract(ob.data, '$.fields.album')),
      COALESCE(json_extract(ov.data, '$.fields.year'), json_extract(ob.data, '$.fields.year')),
      json_extract(ob.data, '$.fields.durationMs'),
      json_extract(t.data, '$.segment')
    FROM local_catalog_tracks t
    JOIN local_catalog_assets a ON a.id = t.asset_id
    LEFT JOIN local_catalog_overrides ov ON ov.track_id = t.id
    LEFT JOIN (
      SELECT track_id, data, MAX(rowid) FROM local_catalog_observations GROUP BY track_id
    ) ob ON ob.track_id = t.id
    """
    var tStmt: OpaquePointer?
    if sqlite3_prepare_v2(colDb, qSql, -1, &tStmt, nil) == SQLITE_OK {
        while sqlite3_step(tStmt) == SQLITE_ROW {
            let tid = sqlite3_column_text(tStmt, 0).map { String(cString: $0) } ?? ""
            if let scope = trackScope, !scope.contains(tid) { continue }
            let aid = sqlite3_column_text(tStmt, 1).map { String(cString: $0) } ?? ""
            let rid = sqlite3_column_text(tStmt, 2).map { String(cString: $0) } ?? ""
            let rel = sqlite3_column_text(tStmt, 3).map { String(cString: $0) } ?? ""
            let segJsonStr = sqlite3_column_text(tStmt, 9).map { String(cString: $0) }
            let isSegment = segJsonStr != nil && !segJsonStr!.isEmpty
            let srcId = "local:\(tid)"
            if existingSourceIds.contains(srcId) || existingSourceIds.contains(tid) || existingLocalTrackIds.contains(tid) { continue }
            if !isSegment && (existingAssetIds.contains(aid) || (!rel.isEmpty && existingNonCueRelPaths.contains(rel.precomposedStringWithCanonicalMapping))) { continue }
            let ext = URL(fileURLWithPath: rel).pathExtension.lowercased()
            if ext == "iso" || ext == "cue" || ext == "rar" || ext == "zip" { continue }
            guard let authRoot = roots[rid] else { continue }
            let full = URL(fileURLWithPath: authRoot.path).appendingPathComponent(rel).standardizedFileURL.path
            // IX01: 防相对路径越界与符号链接逃逸
            guard isPathContained(full, insideRoot: authRoot.resolvedPath) else { continue }
            guard FileManager.default.fileExists(atPath: full) else { continue }
            let title = sqlite3_column_text(tStmt, 4).map { String(cString: $0) } ?? URL(fileURLWithPath: rel).deletingPathExtension().lastPathComponent
            let artist = sqlite3_column_text(tStmt, 5).map { String(cString: $0) } ?? "未知艺人"
            let album = sqlite3_column_text(tStmt, 6).map { String(cString: $0) } ?? "未知专辑"
            let year = sqlite3_column_type(tStmt, 7) == SQLITE_INTEGER ? Int(sqlite3_column_int(tStmt, 7)) : nil
            let durMs = sqlite3_column_type(tStmt, 8) == SQLITE_INTEGER ? Int(sqlite3_column_int(tStmt, 8)) : nil

            // IX02: 解析 CUE 段落起止帧与时基，保证同一母带的不同分轨在各自时间段内取样
            var cueStartFrame: Int64? = nil
            var cueEndFrame: Int64? = nil
            var cueTimebaseHz: Int? = nil
            var segStartSec: Double = 0.0
            var segDurationSec: Double? = nil
            var resolvedIsCueSegment = false

            if let segStr = segJsonStr,
               let segData = segStr.data(using: .utf8),
               let segObj = try? JSONSerialization.jsonObject(with: segData) as? [String: Any] {
                let sf = parseInt64Field(segObj["startFrame"])
                let ef = parseInt64Field(segObj["endFrameExclusive"]) ?? parseInt64Field(segObj["endFrame"])
                let tbRaw = (segObj["timebaseHz"] as? NSNumber)?.doubleValue
                if let sfVal = sf, let tbVal = tbRaw, tbVal > 0 {
                    resolvedIsCueSegment = true
                    cueStartFrame = sfVal
                    cueTimebaseHz = Int(tbVal.rounded())
                    segStartSec = max(0.0, Double(sfVal) / tbVal)
                    if let efVal = ef, efVal > sfVal {
                        cueEndFrame = efVal
                        segDurationSec = Double(efVal - sfVal) / tbVal
                    } else if let d = durMs, d > 0 {
                        segDurationSec = Double(d) / 1000.0
                    }
                }
            }
            if resolvedIsCueSegment, let sfVal = cueStartFrame, let tbVal = cueTimebaseHz, tbVal > 0,
               existingCueRelKeys.contains(makeCueRelKey(rel, sfVal, cueEndFrame, tbVal)) {
                continue
            }

            let fmt = ext.uppercased()
            pending.append(PendingTrack(
                trackId: tid,
                assetId: aid,
                sourceRootId: authRoot.sourceRootId,
                rootResolvedPath: authRoot.resolvedPath,
                relativePath: rel,
                fullPath: full,
                title: title,
                artist: artist,
                album: album,
                year: year,
                durationMs: durMs,
                audioFormat: fmt,
                isCueSegment: resolvedIsCueSegment,
                cueStartFrame: cueStartFrame,
                cueEndFrame: cueEndFrame,
                cueTimebaseHz: cueTimebaseHz,
                segStartSec: segStartSec,
                segDurationSec: segDurationSec
            ))
            if limit > 0 && pending.count >= limit { break }
        }
    }
    sqlite3_finalize(tStmt)

    if pending.isEmpty {
        printJson(["type": "progress", "current": existingTrackCount, "total": max(1, existingTrackCount), "rate": 0, "detail": "所有本地曲目均已完成声学索引"])
        printJson(["type": "done", "indexed": 0, "total": existingTrackCount])
        return 0
    }

    // 3. Prepare staged new version directory (copy existing bundle so previous version stays intact until atomic swap!)
    let newVersion = "v2-\(Int(Date().timeIntervalSince1970))"
    let stagingDir = indexRoot.appendingPathComponent(newVersion, isDirectory: true)
    let newDbUrl = stagingDir.appendingPathComponent("audio_features.v1.sqlite")
    let newBinUrl = stagingDir.appendingPathComponent("embeddings_fp16.bin")

    do {
        try FileManager.default.createDirectory(at: stagingDir, withIntermediateDirectories: true)
        if let prev = existingBundleDir {
            try FileManager.default.copyItem(at: prev.appendingPathComponent("audio_features.v1.sqlite"), to: newDbUrl)
            try FileManager.default.copyItem(at: prev.appendingPathComponent("embeddings_fp16.bin"), to: newBinUrl)
        } else {
            FileManager.default.createFile(atPath: newBinUrl.path, contents: Data())
        }
    } catch {
        printJson(["type": "error", "message": "Failed to stage incremental index: \(error.localizedDescription)"])
        return 1
    }

    var outDb: OpaquePointer?
    guard sqlite3_open(newDbUrl.path, &outDb) == SQLITE_OK else {
        printJson(["type": "error", "message": "Unable to open staged acoustic SQLite"])
        return 1
    }
    defer { sqlite3_close(outDb) }

    let createSql = """
    CREATE TABLE IF NOT EXISTS acoustic_tracks (
      row_index INTEGER PRIMARY KEY,
      source_entity_id TEXT, recording_id TEXT, work_key TEXT, folded_work_key TEXT, folded_artist_key TEXT,
      local_track_id TEXT, asset_id TEXT, is_cue_segment INTEGER DEFAULT 0,
      cue_start_frame INTEGER, cue_end_frame INTEGER, cue_timebase_hz INTEGER,
      title TEXT, artists_json TEXT, album TEXT, year INTEGER, duration_ms INTEGER,
      audio_format TEXT, edition_label TEXT, label_hint TEXT, relative_path TEXT,
      primary_genre TEXT, sub_genres_json TEXT, vocal_type TEXT, mood_tags_json TEXT,
      genre_confidence REAL, genre_sources_json TEXT,
      sub_bass_30_60 REAL, bass_60_120 REAL, low_mid_120_250 REAL, sustained_bass_vs_kick REAL,
      dynamic_range_db REAL, loudness_lufs REAL, spectral_centroid_hz REAL,
      vocal_ratio REAL, harmonic_ratio REAL, onset_density REAL, stereo_width REAL
    );
    """
    sqlite3_exec(outDb, createSql, nil, nil, nil)

    let melPath = modelDir.appendingPathComponent("mel_filterbank_513x64.f32")
    let dspEngine = AudioFeatureDSP(melFilterbankPath: melPath)
    let coreml = ClapCoreMLRunner(modelDir: modelDir)
    let protoScorer = DualAxisPrototypeScorer(modelDir: modelDir)

    guard let binHandle = try? FileHandle(forUpdating: newBinUrl) else {
        printJson(["type": "error", "message": "Unable to open staged embeddings_fp16.bin"])
        return 1
    }
    defer { try? binHandle.close() }
    binHandle.seekToEndOfFile()

    let insertSql = """
    INSERT INTO acoustic_tracks (
      row_index, source_entity_id, recording_id, work_key, folded_work_key, folded_artist_key,
      local_track_id, asset_id, is_cue_segment, cue_start_frame, cue_end_frame, cue_timebase_hz,
      title, artists_json, album, year, duration_ms,
      audio_format, relative_path, primary_genre, sub_genres_json, vocal_type, mood_tags_json,
      genre_confidence, genre_sources_json,
      sub_bass_30_60, bass_60_120, low_mid_120_250, sustained_bass_vs_kick,
      dynamic_range_db, loudness_lufs, spectral_centroid_hz, vocal_ratio, harmonic_ratio, onset_density, stereo_width
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?);
    """

    let tStart = Date()
    var nextRow = existingTrackCount
    var indexedCount = 0
    var cueIndexedCount = 0
    var skippedCount = 0
    var txOpen = false

    func beginTx() {
        if !txOpen {
            sqlite3_exec(outDb, "BEGIN IMMEDIATE;", nil, nil, nil)
            txOpen = true
        }
    }
    @discardableResult
    func commitTx() -> Bool {
        if txOpen {
            let rc = sqlite3_exec(outDb, "COMMIT;", nil, nil, nil)
            txOpen = false
            return rc == SQLITE_OK
        }
        return true
    }

    // Warm up Audio Tower once before spawning concurrent worker threads
    try? coreml.warmupAudioModel()

    gAcousticStopRequested = 0
    signal(SIGTERM, handleAcousticStopSignal)
    signal(SIGINT, handleAcousticStopSignal)

    let effectiveWorkers = max(1, min(8, min(workers, pending.count)))
    printJson([
        "type": "progress",
        "current": 0,
        "total": pending.count,
        "rate": 0,
        "detail": "正在以 \(effectiveWorkers) 并发核心分析 \(pending.count) 首新增曲目…",
    ])

    let indexLock = NSLock()
    let colDbLock = NSLock()
    let writeLock = NSLock()
    var cursor = 0
    var completedCount = 0

    // IX01: 打开音频文件前实时复核来源根授权与路径边界，防止任务排队期间被撤权后仍继续读取
    func verifyTrackSourceStillAuthorized(_ tr: PendingTrack) -> Bool {
        colDbLock.lock()
        defer { colDbLock.unlock() }
        var chkStmt: OpaquePointer?
        let sql = "SELECT json_extract(data, '$.authorized'), json_extract(data, '$.path') FROM source_roots WHERE id = ?"
        guard sqlite3_prepare_v2(colDb, sql, -1, &chkStmt, nil) == SQLITE_OK else { return false }
        defer { sqlite3_finalize(chkStmt) }
        let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        sqlite3_bind_text(chkStmt, 1, tr.sourceRootId, -1, transient)
        guard sqlite3_step(chkStmt) == SQLITE_ROW else { return false }
        guard sqlite3_column_int(chkStmt, 0) == 1,
              let pathC = sqlite3_column_text(chkStmt, 1) else {
            return false
        }
        let liveResolvedRoot = URL(fileURLWithPath: String(cString: pathC)).resolvingSymlinksInPath().standardizedFileURL.path
        return liveResolvedRoot == tr.rootResolvedPath && isPathContained(tr.fullPath, insideRoot: liveResolvedRoot)
    }

    beginTx()
    let group = DispatchGroup()
    let queue = DispatchQueue.global(qos: .userInitiated)

    for _ in 0..<effectiveWorkers {
        group.enter()
        queue.async {
            defer { group.leave() }
            while true {
                if gAcousticStopRequested != 0 {
                    return
                }
                indexLock.lock()
                if gAcousticStopRequested != 0 || cursor >= pending.count {
                    indexLock.unlock()
                    return
                }
                let idx = cursor
                cursor += 1
                indexLock.unlock()

                let tr = pending[idx]

                // IX01: 领取并打开音频文件前复核来源授权
                if !verifyTrackSourceStillAuthorized(tr) {
                    writeLock.lock()
                    skippedCount += 1
                    completedCount += 1
                    writeLock.unlock()
                    continue
                }

                // IX02: CUE 分轨严格限定在各自段落时间窗内取样；普通单曲按全曲比例取样
                let durSec = tr.segDurationSec ?? (Double(tr.durationMs ?? 180_000) / 1000.0)
                let sliceDur = tr.isCueSegment ? min(10.0, max(1.0, durSec)) : 10.0
                let segBase = tr.isCueSegment ? tr.segStartSec : 0.0
                let maxSliceStart: Double = {
                    if tr.isCueSegment, let segDur = tr.segDurationSec {
                        return segBase + max(0.0, segDur - sliceDur)
                    }
                    return .greatestFiniteMagnitude
                }()
                let rawOffsets: [Double]
                if durSec > 45.0 {
                    rawOffsets = [segBase + durSec * 0.2, segBase + durSec * 0.5, segBase + durSec * 0.78]
                } else if tr.isCueSegment && durSec > sliceDur + 2.0 {
                    rawOffsets = [segBase + (durSec - sliceDur) * 0.5]
                } else {
                    rawOffsets = [segBase]
                }
                var offsets: [Double] = []
                for off in rawOffsets {
                    let clamped = min(off, maxSliceStart)
                    if offsets.last.map({ abs($0 - clamped) > 0.25 }) ?? true {
                        offsets.append(clamped)
                    }
                }
                var accumEmb = [Float](repeating: 0, count: 512)
                var sliceCount = 0
                var lastDsp = AudiophileDspProfile()

                for off in offsets {
                    if gAcousticStopRequested != 0 { break }
                    guard let pcm = decodeNonSilentSlice48kStereo(
                        decoders: decoders,
                        audioPath: tr.fullPath,
                        startSec: off,
                        durationSec: sliceDur,
                        minStartSec: segBase,
                        maxStartSec: maxSliceStart
                    ) else { continue }
                    let (mel, dsp) = dspEngine.extractLogMelAndDsp(mono48k: pcm.mono, stereoInterleaved48k: pcm.stereo)
                    if let emb = try? coreml.encodeAudio(mel1001x64: mel) {
                        vDSP_vadd(accumEmb, 1, emb, 1, &accumEmb, 1, 512)
                        sliceCount += 1
                        lastDsp = dsp
                    }
                }
                if gAcousticStopRequested != 0 && sliceCount == 0 {
                    return
                }
                if sliceCount == 0 && (offsets.first ?? segBase) > segBase + 0.05 {
                    if let pcm = decodeNonSilentSlice48kStereo(
                        decoders: decoders,
                        audioPath: tr.fullPath,
                        startSec: segBase,
                        durationSec: sliceDur,
                        minStartSec: segBase,
                        maxStartSec: maxSliceStart
                    ) {
                        let (mel, dsp) = dspEngine.extractLogMelAndDsp(mono48k: pcm.mono, stereoInterleaved48k: pcm.stereo)
                        if let emb = try? coreml.encodeAudio(mel1001x64: mel) {
                            vDSP_vadd(accumEmb, 1, emb, 1, &accumEmb, 1, 512)
                            sliceCount += 1
                            lastDsp = dsp
                        }
                    }
                }

                if sliceCount == 0 {
                    writeLock.lock()
                    skippedCount += 1
                    completedCount += 1
                    if completedCount % 10 == 0 || completedCount == pending.count {
                        let elapsed = max(0.01, Date().timeIntervalSince(tStart))
                        let rate = Double(completedCount) / elapsed
                        printJson([
                            "type": "progress",
                            "current": completedCount,
                            "total": pending.count,
                            "rate": round(rate * 100) / 100,
                            "detail": "已入库 \(indexedCount) 首（跳过 \(skippedCount)）· \(tr.artist) - \(tr.title)",
                        ])
                    }
                    writeLock.unlock()
                    continue
                }

                l2Normalize(&accumEmb)
                var f16Bytes = Data(capacity: 1024)
                for v in accumEmb {
                    var bits = float32ToFloat16Bits(v).littleEndian
                    withUnsafeBytes(of: &bits) { f16Bytes.append(contentsOf: $0) }
                }
                let cls: (primary: String, subs: [String], vocal: String, moods: [String], confidence: Float) =
                    protoScorer?.classify(accumEmb) ?? (primary: "pop", subs: [], vocal: "female_vocal", moods: [], confidence: 0.5)
                let artistsJson = (try? String(data: JSONSerialization.data(withJSONObject: [tr.artist]), encoding: .utf8)) ?? "[]"
                let subsJson = (try? String(data: JSONSerialization.data(withJSONObject: cls.subs), encoding: .utf8)) ?? "[]"
                let moodsJson = (try? String(data: JSONSerialization.data(withJSONObject: cls.moods), encoding: .utf8)) ?? "[]"

                writeLock.lock()
                binHandle.write(f16Bytes)
                var insStmt: OpaquePointer?
                if sqlite3_prepare_v2(outDb, insertSql, -1, &insStmt, nil) == SQLITE_OK {
                    let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
                    sqlite3_bind_int(insStmt, 1, Int32(nextRow))
                    sqlite3_bind_text(insStmt, 2, tr.trackId, -1, transient)
                    sqlite3_bind_text(insStmt, 3, "rec:local:\(tr.trackId)", -1, transient)
                    sqlite3_bind_text(insStmt, 4, "wk:\(tr.artist.lowercased()):\(tr.title.lowercased())", -1, transient)
                    sqlite3_bind_text(insStmt, 5, "fwk:\(tr.artist.lowercased()):\(tr.title.lowercased())", -1, transient)
                    sqlite3_bind_text(insStmt, 6, tr.artist.lowercased(), -1, transient)
                    sqlite3_bind_text(insStmt, 7, tr.trackId, -1, transient)
                    sqlite3_bind_text(insStmt, 8, tr.assetId, -1, transient)
                    sqlite3_bind_int(insStmt, 9, tr.isCueSegment ? 1 : 0)
                    if let sf = tr.cueStartFrame { sqlite3_bind_int64(insStmt, 10, sf) } else { sqlite3_bind_null(insStmt, 10) }
                    if let ef = tr.cueEndFrame { sqlite3_bind_int64(insStmt, 11, ef) } else { sqlite3_bind_null(insStmt, 11) }
                    if let tb = tr.cueTimebaseHz { sqlite3_bind_int(insStmt, 12, Int32(tb)) } else { sqlite3_bind_null(insStmt, 12) }
                    sqlite3_bind_text(insStmt, 13, tr.title, -1, transient)
                    sqlite3_bind_text(insStmt, 14, artistsJson, -1, transient)
                    sqlite3_bind_text(insStmt, 15, tr.album, -1, transient)
                    if let y = tr.year { sqlite3_bind_int(insStmt, 16, Int32(y)) } else { sqlite3_bind_null(insStmt, 16) }
                    if let d = tr.durationMs { sqlite3_bind_int(insStmt, 17, Int32(d)) } else { sqlite3_bind_null(insStmt, 17) }
                    sqlite3_bind_text(insStmt, 18, tr.audioFormat, -1, transient)
                    sqlite3_bind_text(insStmt, 19, tr.relativePath, -1, transient)
                    sqlite3_bind_text(insStmt, 20, cls.primary, -1, transient)
                    sqlite3_bind_text(insStmt, 21, subsJson, -1, transient)
                    sqlite3_bind_text(insStmt, 22, cls.vocal, -1, transient)
                    sqlite3_bind_text(insStmt, 23, moodsJson, -1, transient)
                    sqlite3_bind_double(insStmt, 24, Double(cls.confidence))
                    sqlite3_bind_text(insStmt, 25, "[\"clap-coreml-fp16\"]", -1, transient)
                    sqlite3_bind_double(insStmt, 26, Double(lastDsp.subBass30_60))
                    sqlite3_bind_double(insStmt, 27, Double(lastDsp.bass60_120))
                    sqlite3_bind_double(insStmt, 28, Double(lastDsp.lowMid120_250))
                    sqlite3_bind_double(insStmt, 29, Double(lastDsp.sustainedBassVsKick))
                    sqlite3_bind_double(insStmt, 30, Double(lastDsp.dynamicRangeDb))
                    sqlite3_bind_double(insStmt, 31, Double(lastDsp.loudnessLufs))
                    sqlite3_bind_double(insStmt, 32, Double(lastDsp.spectralCentroidHz))
                    sqlite3_bind_double(insStmt, 33, Double(lastDsp.vocalRatio))
                    sqlite3_bind_double(insStmt, 34, Double(lastDsp.harmonicRatio))
                    sqlite3_bind_double(insStmt, 35, Double(lastDsp.onsetDensity))
                    sqlite3_bind_double(insStmt, 36, Double(lastDsp.stereoWidth))
                    sqlite3_step(insStmt)
                }
                sqlite3_finalize(insStmt)

                nextRow += 1
                indexedCount += 1
                if tr.isCueSegment { cueIndexedCount += 1 }
                completedCount += 1
                if indexedCount % 25 == 0 {
                    commitTx()
                    try? binHandle.synchronize()
                    beginTx()
                }
                if indexedCount <= 5 || indexedCount % 5 == 0 || completedCount == pending.count {
                    let elapsed = max(0.01, Date().timeIntervalSince(tStart))
                    let rate = Double(indexedCount) / elapsed
                    let skipText = skippedCount > 0 ? "（跳过 \(skippedCount)）" : ""
                    printJson([
                        "type": "progress",
                        "current": completedCount,
                        "total": pending.count,
                        "rate": round(rate * 100) / 100,
                        "detail": "已入库 \(indexedCount) 首\(skipText) · \(tr.artist) - \(tr.title)",
                    ])
                }
                writeLock.unlock()
            }
        }
    }
    group.wait()
    let commitOk = commitTx()
    let syncOk: Bool = {
        do {
            try binHandle.synchronize()
            return true
        } catch {
            printJson(["type": "error", "message": "声学向量文件同步落盘失败：\(error.localizedDescription)"])
            return false
        }
    }()
    if !commitOk || !syncOk {
        if !commitOk {
            printJson(["type": "error", "message": "声学元数据 SQLite 事务提交失败，已保留原有效索引"])
        }
        try? binHandle.close()
        sqlite3_close(outDb)
        outDb = nil
        try? FileManager.default.removeItem(at: stagingDir)
        return 1
    }

    let stoppedEarly = gAcousticStopRequested != 0
    if indexedCount == 0 {
        // Avoid publishing an identical empty staging copy if nothing decoded
        try? binHandle.close()
        sqlite3_close(outDb)
        outDb = nil
        try? FileManager.default.removeItem(at: stagingDir)
        if stoppedEarly {
            printJson(["type": "done", "indexed": 0, "total": existingTrackCount, "partial": true])
            return 0
        }
        printJson([
            "type": "error",
            "message": "本次待索引 \(pending.count) 首均未能解码（跳过 \(skippedCount) 首），请检查音频挂载盘或格式支持",
        ])
        return 1
    }

    // Close DB and binary handle cleanly BEFORE publishing manifest & current.json
    do {
        try binHandle.close()
    } catch {
        printJson(["type": "error", "message": "声学向量文件关闭失败：\(error.localizedDescription)"])
        sqlite3_close(outDb)
        outDb = nil
        try? FileManager.default.removeItem(at: stagingDir)
        return 1
    }
    let closeRc = sqlite3_close(outDb)
    outDb = nil
    if closeRc != SQLITE_OK {
        printJson(["type": "error", "message": "声学索引库关闭失败（SQLite rc=\(closeRc)），已保留原有效索引"])
        try? FileManager.default.removeItem(at: stagingDir)
        return 1
    }

    // 4. Write manifest.json and atomically swap current.json (also checkpoints partial progress on SIGTERM!)
    let manifest: [String: Any] = [
        "schemaVersion": 2,
        "indexVersion": newVersion,
        "embeddingDim": 512,
        "trackCount": nextRow,
        "cueTrackCount": existingCueCount + cueIndexedCount,
        "updatedAt": Int(Date().timeIntervalSince1970 * 1000),
    ]
    let pointer: [String: Any] = ["version": newVersion, "dir": newVersion, "updatedAt": Int(Date().timeIntervalSince1970 * 1000)]
    do {
        let mData = try JSONSerialization.data(withJSONObject: manifest, options: [.prettyPrinted])
        try mData.write(to: stagingDir.appendingPathComponent("manifest.json"), options: .atomic)
        let pData = try JSONSerialization.data(withJSONObject: pointer, options: [.prettyPrinted])
        try pData.write(to: pointerPath, options: .atomic)
    } catch {
        printJson(["type": "error", "message": "声学索引清单/指针写入失败：\(error.localizedDescription)"])
        try? FileManager.default.removeItem(at: stagingDir)
        return 1
    }

    printJson(["type": "done", "indexed": indexedCount, "total": nextRow, "version": newVersion, "partial": stoppedEarly])
    return 0
}

// MARK: - Self-Test Suite

func runSelfTest(modelDirPath: String?) -> Int32 {
    var checks: [[String: Any]] = []

    // Check 1: IEEE-754 Float16 roundtrip
    let testVals: [Float] = [-0.875, -0.1234, 0.0, 0.25, 0.7071, 1.0]
    var maxF16Err: Float = 0
    for v in testVals {
        let rt = float16BitsToFloat32(float32ToFloat16Bits(v))
        maxF16Err = max(maxF16Err, abs(v - rt))
    }
    checks.append(["name": "float16_roundtrip", "ok": maxF16Err < 0.001, "maxErr": maxF16Err])

    // Check 2: Accelerate vDSP Log-Mel + 11-dim Audiophile DSP on synthetic 55Hz + 440Hz tone
    let dspEngine = AudioFeatureDSP(melFilterbankPath: modelDirPath.map { URL(fileURLWithPath: $0).appendingPathComponent("mel_filterbank_513x64.f32") })
    var wav = [Float](repeating: 0, count: 480_000)
    for i in 0..<480_000 {
        let t = Float(i) / 48_000.0
        wav[i] = 0.4 * sinf(2.0 * Float.pi * 55.0 * t) + 0.25 * sinf(2.0 * Float.pi * 440.0 * t)
    }
    let (mel, dsp) = dspEngine.extractLogMelAndDsp(mono48k: wav)
    let melFinite = mel.count == 1001 * 64 && mel.allSatisfy { $0.isFinite }
    let subBassDetected = dsp.subBass30_60 > 0.35
    checks.append(["name": "vdsp_logmel_1001x64", "ok": melFinite, "elements": mel.count])
    checks.append(["name": "audiophile_dsp_11dim", "ok": subBassDetected, "subBass30_60": dsp.subBass30_60, "loudnessLufs": dsp.loudnessLufs])

    // Check 3: Byte-to-Unicode bijection & silence RMS guard
    let b2u = RobertaBPETokenizer.buildByteToUnicode()
    checks.append(["name": "roberta_byte_bijection", "ok": b2u.count == 256, "size": b2u.count])
    let silentRms = computeMonoRms([Float](repeating: 0.0001, count: 4096))
    let toneRms = computeMonoRms(wav)
    checks.append(["name": "silence_rms_guard", "ok": silentRms < 0.004 && toneRms > 0.1, "silentRms": silentRms, "toneRms": toneRms])

    // Check 4 (optional when --model-dir supplied): Live CoreML Audio + Text Dual-Tower inference!
    if let mDir = modelDirPath {
        let url = URL(fileURLWithPath: mDir)
        let runner = ClapCoreMLRunner(modelDir: url)
        do {
            let t0 = Date()
            let textEmb = try runner.encodeText("late night intimate warm female vocal jazz")
            let textMs = Date().timeIntervalSince(t0) * 1000.0
            let t1 = Date()
            let audioEmb = try runner.encodeAudio(mel1001x64: mel)
            let audioMs = Date().timeIntervalSince(t1) * 1000.0
            var textNorm: Float = 0
            vDSP_svesq(textEmb, 1, &textNorm, 512)
            var audioNorm: Float = 0
            vDSP_svesq(audioEmb, 1, &audioNorm, 512)
            checks.append([
                "name": "coreml_text_tower_fp16",
                "ok": abs(sqrtf(textNorm) - 1.0) < 0.01,
                "latencyMs": round(textMs * 10) / 10,
            ])
            checks.append([
                "name": "coreml_audio_tower_fp16",
                "ok": abs(sqrtf(audioNorm) - 1.0) < 0.01,
                "latencyMs": round(audioMs * 10) / 10,
            ])
        } catch {
            checks.append(["name": "coreml_dual_tower", "ok": false, "error": error.localizedDescription])
        }
    }

    let allOk = checks.allSatisfy { ($0["ok"] as? Bool) == true }
    printJson([
        "ok": allOk,
        "version": "7.3.0",
        "backend": "coreml-ane",
        "checks": checks,
    ])
    return allOk ? 0 : 1
}

// MARK: - CLI Entrypoint

let args = Array(CommandLine.arguments.dropFirst())

func argValue(_ flag: String) -> String? {
    guard let idx = args.firstIndex(of: flag), idx + 1 < args.count else { return nil }
    return args[idx + 1]
}

if args.contains("--self-test") {
    exit(runSelfTest(modelDirPath: argValue("--model-dir")))
}

if args.contains("--encode-text") {
    let rawPrompt = argValue("--text") ?? argValue("--encode-text")
    guard let prompt = rawPrompt, !prompt.isEmpty, !prompt.hasPrefix("--") else {
        printJson(["ok": false, "error": "Missing prompt text for --encode-text"])
        exit(1)
    }
    guard let modelDirStr = argValue("--model-dir") else {
        printJson(["ok": false, "error": "Missing --model-dir"])
        exit(1)
    }
    do {
        let runner = ClapCoreMLRunner(modelDir: URL(fileURLWithPath: modelDirStr))
        let emb = try runner.encodeText(prompt)
        printJson(["ok": true, "dim": emb.count, "embedding": emb])
        exit(0)
    } catch {
        printJson(["ok": false, "error": error.localizedDescription])
        exit(1)
    }
}

if args.contains("--decode-test") {
    guard let audioPath = argValue("--decode-test"), !audioPath.isEmpty else {
        printJson(["ok": false, "error": "Missing audio file path for --decode-test"])
        exit(1)
    }
    let startSec = Double(argValue("--start") ?? "10.0") ?? 10.0
    let decoders = AudioDecoderPaths.resolve(
        cliFfmpeg: argValue("--ffmpeg"),
        cliDsdFfmpeg: argValue("--dsd-ffmpeg"),
        cliCueFfmpeg: argValue("--cue-ffmpeg")
    )
    let t0 = Date()
    let decoded = decodeAudioSlice48kStereo(decoders: decoders, audioPath: audioPath, startSec: startSec)
        ?? (startSec > 0 ? decodeAudioSlice48kStereo(decoders: decoders, audioPath: audioPath, startSec: 0.0) : nil)
    let elapsedMs = round(Date().timeIntervalSince(t0) * 10000) / 10
    guard let pcm = decoded else {
        printJson([
            "ok": false,
            "path": audioPath,
            "dsdFfmpeg": decoders.dsdFfmpeg ?? "",
            "cueFfmpeg": decoders.cueFfmpeg ?? "",
            "systemFfmpeg": decoders.systemFfmpeg ?? "",
            "elapsedMs": elapsedMs,
            "error": "All audio decoder tiers returned nil",
        ])
        exit(1)
    }
    var sumSq: Float = 0
    vDSP_svesq(pcm.mono, 1, &sumSq, vDSP_Length(pcm.mono.count))
    let rms = sqrtf(max(1e-12, sumSq / Float(max(1, pcm.mono.count))))
    let rmsDb = round(20.0 * log10f(rms) * 10) / 10
    printJson([
        "ok": true,
        "path": audioPath,
        "backend": pcm.backend,
        "frames": pcm.mono.count,
        "sampleRate": 48000,
        "rmsDb": rmsDb,
        "elapsedMs": elapsedMs,
    ])
    exit(0)
}

if args.contains("--index-incremental") {
    guard let dataDirStr = argValue("--data-dir"), let modelDirStr = argValue("--model-dir") else {
        printJson(["type": "error", "message": "Missing --data-dir or --model-dir"])
        exit(1)
    }
    let decoders = AudioDecoderPaths.resolve(
        cliFfmpeg: argValue("--ffmpeg"),
        cliDsdFfmpeg: argValue("--dsd-ffmpeg"),
        cliCueFfmpeg: argValue("--cue-ffmpeg")
    )
    let workers = max(1, min(16, Int(argValue("--workers") ?? "4") ?? 4))
    let limit = Int(argValue("--limit") ?? "0") ?? 0
    let remapOnly = args.contains("--remap-legacy-only")
    // 扫描后只读取本批曲目。输入损坏时不允许扩大到全库。
    var trackScope: Set<String>?
    if args.contains("--track-ids-stdin") {
        guard let ids = try? JSONDecoder().decode([String].self, from: FileHandle.standardInput.readDataToEndOfFile()),
              !ids.isEmpty, ids.allSatisfy({ !$0.isEmpty }) else {
            printJson(["type": "error", "message": "无法读取本批声学索引范围"])
            exit(2)
        }
        trackScope = Set(ids)
    }
    exit(runIncrementalIndex(
        dataDir: URL(fileURLWithPath: dataDirStr),
        modelDir: URL(fileURLWithPath: modelDirStr),
        decoders: decoders,
        workers: workers,
        limit: limit,
        remapOnly: remapOnly, trackScope: trackScope
    ))
}

printJson(["ok": false, "error": "Usage: mousa-acoustic-worker --self-test | --encode-text <prompt> --model-dir <dir> | --index-incremental --data-dir <dir> --model-dir <dir>"])
exit(2)
