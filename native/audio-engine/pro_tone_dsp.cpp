#include "pro_tone_dsp.hpp"

#include <algorithm>
#include <cmath>
#include <cstring>

namespace mousa::audio {
namespace {

constexpr double kPi = 3.14159265358979323846264338327950288;

inline double clampDouble(double v, double lo, double hi) noexcept {
  if (!std::isfinite(v)) return lo;
  return v < lo ? lo : (v > hi ? hi : v);
}

inline double dbToLinear(double db) noexcept {
  return std::pow(10.0, db / 20.0);
}

inline double linearToDb(double v) noexcept {
  if (v <= 1e-6) return -120.0;
  return 20.0 * std::log10(v);
}

inline double proportionalQ(int32_t type, double baseQ, double gainDb, bool enabled) noexcept {
  if (!enabled || type != 0) return baseQ;
  const double factor = 0.62 + 0.085 * std::abs(gainDb);
  return clampDouble(baseQ * factor, 0.55, 2.8);
}

inline double shapeTube(double z, double d) noexcept {
  const double c = clampDouble(z, -2.0, 2.0);
  const double y = c + d * (0.34 * c * c - 0.075 * c * c * c);
  return y / (1.0 + 0.04 * d);
}

inline double shapeTape(double z, double d) noexcept {
  const double c = clampDouble(z, -2.2, 2.2);
  const double k = 1.0 + 1.35 * d;
  const double refArg = k * 0.45;
  const double makeup = refArg / std::max(1e-6, std::tanh(refArg));
  return (std::tanh(k * c) / k) * makeup + 0.08 * d * c * c;
}

inline double shapeVinylStage(double z, double d) noexcept {
  const double c = clampDouble(z, -2.0, 2.0);
  const double y = c + d * (0.18 * c * c - 0.03 * c * c * c);
  return y / (1.0 + 0.02 * d);
}

inline double shapeTubeLinearGain(double d) noexcept {
  return 1.0 / (1.0 + 0.04 * d);
}

inline double shapeTubeDelta(double z, double d) noexcept {
  return shapeTube(z, d) - z * shapeTubeLinearGain(d);
}

inline double shapeTapeLinearGain(double d) noexcept {
  const double k = 1.0 + 1.35 * d;
  const double refArg = k * 0.45;
  return refArg / std::max(1e-6, std::tanh(refArg));
}

inline double shapeTapeDelta(double z, double d) noexcept {
  return shapeTape(z, d) - z * shapeTapeLinearGain(d);
}

inline double shapeVinylLinearGain(double d) noexcept {
  return 1.0 / (1.0 + 0.02 * d);
}

inline double shapeVinylDelta(double z, double d) noexcept {
  return shapeVinylStage(z, d) - z * shapeVinylLinearGain(d);
}

inline double shapeAirHarmonics(double n) noexcept {
  const double c = clampDouble(n, -2.4, 2.4);
  const double h2 = 0.50 * c * c;
  const double h3 = 0.28 * (std::tanh(1.8 * c) - 1.8 * c);
  return h2 - h3;
}

inline double softGuardBass(double v) noexcept {
  constexpr double kT = 0.56;
  constexpr double kM = 0.72;
  const double a = std::abs(v);
  if (a <= kT) return v;
  const double span = kM - kT;
  const double out = kT + span * std::tanh((a - kT) / span);
  return v >= 0.0 ? out : -out;
}

inline double hermitePeak4(const double h[4]) noexcept {
  double p = std::max(std::abs(h[1]), std::abs(h[2]));
  const double c0 = h[1];
  const double c1 = 0.5 * (h[2] - h[0]);
  const double c2 = h[0] - 2.5 * h[1] + 2.0 * h[2] - 0.5 * h[3];
  const double c3 = 0.5 * (h[3] - h[0]) + 1.5 * (h[1] - h[2]);
  const double v25 = ((c3 * 0.25 + c2) * 0.25 + c1) * 0.25 + c0;
  const double v50 = ((c3 * 0.50 + c2) * 0.50 + c1) * 0.50 + c0;
  const double v75 = ((c3 * 0.75 + c2) * 0.75 + c1) * 0.75 + c0;
  p = std::max(p, std::abs(v25));
  p = std::max(p, std::abs(v50));
  p = std::max(p, std::abs(v75));
  return p;
}

inline double softCeiling(double v) noexcept {
  constexpr double kT = 0.9660508789898133; // -0.3 dBFS
  constexpr double kM = 0.995;
  const double a = std::abs(v);
  if (a <= kT) return v;
  const double span = kM - kT;
  const double out = kT + span * std::tanh((a - kT) / span);
  return v >= 0.0 ? out : -out;
}

bool paramsHaveEffect(const ProToneParams& p, double volumeLevelingDb) noexcept {
  if (std::isfinite(volumeLevelingDb) && std::abs(volumeLevelingDb) >= 0.05) return true;
  if (!p.enabled) return false;
  return p.hasToneEffects();
}

} // namespace

bool ProToneParams::hasToneEffects() const noexcept {
  if (!present) return false;
  if (std::abs(preampDb) >= 0.05) return true;
  if (eqEnabled) {
    for (const auto& b : bands) {
      if (!b.enabled) continue;
      if (b.type == 3 || b.type == 4 || std::abs(b.gainDb) >= 0.05) return true;
    }
  }
  if (clearBass >= 0.05) return true;
  if (std::abs(tiltDb) >= 0.05) return true;
  if (std::abs(vocalFocus) >= 0.05) return true;
  if (std::abs(spatialStage) >= 0.01) return true;
  if (std::abs(transientPunch) >= 0.01) return true;
  if (analogMode >= 1 && analogMode <= 3 && analogDepth >= 0.01) return true;
  if (airAmount >= 0.01) return true;
  return false;
}

ProToneDsp64::ProToneDsp64() {
  initProtector(protector_, 44100.0);
}

ProToneDsp64::BiquadCoeff ProToneDsp64::makeBiquad(int32_t type, double rate, double freqHz,
                                                   double gainDb, double q) noexcept {
  BiquadCoeff identity{};
  if (!std::isfinite(rate) || rate < 8000.0) return identity;
  const double nyq = rate * 0.485;
  const double f = clampDouble(freqHz, 12.0, nyq);
  const double safeQ = clampDouble(q, 0.15, 16.0);
  const double safeGain = clampDouble(gainDb, -18.0, 18.0);
  const double w0 = 2.0 * kPi * f / rate;
  const double cw = std::cos(w0);
  const double sw = std::sin(w0);
  const double alpha = sw / (2.0 * safeQ);
  const double A = std::pow(10.0, safeGain / 40.0);

  double b0 = 1.0, b1 = 0.0, b2 = 0.0;
  double a0 = 1.0, a1 = 0.0, a2 = 0.0;

  switch (type) {
    case 0: // Peaking
      if (std::abs(safeGain) < 1e-4) return identity;
      b0 = 1.0 + alpha * A;
      b1 = -2.0 * cw;
      b2 = 1.0 - alpha * A;
      a0 = 1.0 + alpha / A;
      a1 = -2.0 * cw;
      a2 = 1.0 - alpha / A;
      break;
    case 1: { // LowShelf
      if (std::abs(safeGain) < 1e-4) return identity;
      const double s = 2.0 * std::sqrt(A) * alpha;
      b0 = A * ((A + 1.0) - (A - 1.0) * cw + s);
      b1 = 2.0 * A * ((A - 1.0) - (A + 1.0) * cw);
      b2 = A * ((A + 1.0) - (A - 1.0) * cw - s);
      a0 = (A + 1.0) + (A - 1.0) * cw + s;
      a1 = -2.0 * ((A - 1.0) + (A + 1.0) * cw);
      a2 = (A + 1.0) + (A - 1.0) * cw - s;
      break;
    }
    case 2: { // HighShelf
      if (std::abs(safeGain) < 1e-4) return identity;
      const double s = 2.0 * std::sqrt(A) * alpha;
      b0 = A * ((A + 1.0) + (A - 1.0) * cw + s);
      b1 = -2.0 * A * ((A - 1.0) + (A + 1.0) * cw);
      b2 = A * ((A + 1.0) + (A - 1.0) * cw - s);
      a0 = (A + 1.0) - (A - 1.0) * cw + s;
      a1 = 2.0 * ((A - 1.0) - (A + 1.0) * cw);
      a2 = (A + 1.0) - (A - 1.0) * cw - s;
      break;
    }
    case 3: // LowPass
      b0 = (1.0 - cw) * 0.5;
      b1 = 1.0 - cw;
      b2 = (1.0 - cw) * 0.5;
      a0 = 1.0 + alpha;
      a1 = -2.0 * cw;
      a2 = 1.0 - alpha;
      break;
    case 4: // HighPass
      b0 = (1.0 + cw) * 0.5;
      b1 = -(1.0 + cw);
      b2 = (1.0 + cw) * 0.5;
      a0 = 1.0 + alpha;
      a1 = -2.0 * cw;
      a2 = 1.0 - alpha;
      break;
    default:
      return identity;
  }

  if (std::abs(a0) < 1e-12) return identity;
  const double inv = 1.0 / a0;
  BiquadCoeff out{b0 * inv, b1 * inv, b2 * inv, a1 * inv, a2 * inv};
  const bool stable = std::isfinite(out.b0) && std::isfinite(out.b1) && std::isfinite(out.b2) &&
                      std::isfinite(out.a1) && std::isfinite(out.a2) &&
                      std::abs(out.a2) < (1.0 - 1e-12) &&
                      std::abs(out.a1) < (1.0 + out.a2 - 1e-12);
  return stable ? out : identity;
}

ProToneDsp64::SecondOrderFilter ProToneDsp64::makeSecondOrder(BiquadCoeff c) noexcept {
  return SecondOrderFilter{c.b0, c.b1, c.b2, c.a1, c.a2, 0.0, 0.0};
}

double ProToneDsp64::runSecondOrder(SecondOrderFilter& f, double x) noexcept {
  const double y = f.b0 * x + f.z1;
  f.z1 = f.b1 * x - f.a1 * y + f.z2;
  f.z2 = f.b2 * x - f.a2 * y;
  return y;
}

void ProToneDsp64::buildChain(Chain& chain, const ProToneParams& p, double volumeLevelingDb, double rate) noexcept {
  std::memset(&chain, 0, sizeof(chain));
  if (!paramsHaveEffect(p, volumeLevelingDb) || rate < 8000.0) {
    chain.active = false;
    chain.preampLin = 1.0;
    chain.levelingLin = 1.0;
    chain.levelingBoosts = false;
    return;
  }

  double levelDb = clampDouble(volumeLevelingDb, -24.0, 12.0);
  if (std::abs(levelDb) < 0.05) levelDb = 0.0;

  const bool toneEnabled = p.enabled;
  chain.active = true;
  chain.levelingLin = dbToLinear(levelDb);
  chain.levelingBoosts = (levelDb >= 0.05);
  chain.bypassEffects = (!toneEnabled || p.comparingOriginal);
  chain.levelMode = (p.levelMode == 1) ? 1 : 0;
  const double preampDb = toneEnabled ? clampDouble(p.preampDb, -12.0, 6.0) : 0.0;
  chain.preampLin = dbToLinear(preampDb);

  if (chain.bypassEffects) {
    return;
  }

  // 1. 10-band Proportional-Q EQ / PEQ
  if (p.eqEnabled) {
    for (size_t i = 0; i < kProToneMaxBands; ++i) {
      const auto& b = p.bands[i];
      if (!b.enabled) continue;
      if (b.type != 3 && b.type != 4 && std::abs(b.gainDb) < 1e-4) continue;
      const double effQ = proportionalQ(b.type, b.q, b.gainDb, p.eqProportionalQ);
      chain.eqCoeffs[chain.eqCount++] = makeBiquad(b.type, rate, b.frequencyHz, b.gainDb, effQ);
    }
  }

  // 2a. Clear Bass
  const double cb = clampDouble(p.clearBass, 0.0, 10.0) / 10.0;
  if (cb >= 0.005) {
    chain.clearBass = cb;
    const auto shelf = makeBiquad(1, rate, 74.0, 8.5 * cb, 0.72);
    const auto mudDip = makeBiquad(0, rate, 215.0, -2.5 * cb, 1.15);
    const auto subLp = makeBiquad(3, rate, 95.0, 0.0, 0.707);
    const auto harmHp = makeBiquad(4, rate, 88.0, 0.0, 0.707);
    const auto harmLp = makeBiquad(3, rate, 250.0, 0.0, 0.707);
    for (int ch = 0; ch < 2; ++ch) {
      chain.cbShelf[ch] = makeSecondOrder(shelf);
      chain.cbMudDip[ch] = makeSecondOrder(mudDip);
      chain.cbSubLp[ch] = makeSecondOrder(subLp);
      chain.cbHarmHp[ch] = makeSecondOrder(harmHp);
      chain.cbHarmLp[ch] = makeSecondOrder(harmLp);
    }
    chain.cbEnv = 0.08;
    chain.cbEnvCoeff = std::exp(-1.0 / (rate * 0.055));
  }

  // 2b. Mastering Tilt EQ (~880 Hz pivot)
  const double tilt = clampDouble(p.tiltDb, -6.0, 6.0);
  if (std::abs(tilt) >= 0.05) {
    chain.hasTilt = true;
    const auto low = makeBiquad(1, rate, 320.0, tilt, 0.50);
    const auto high = makeBiquad(2, rate, 2400.0, -tilt, 0.50);
    for (int ch = 0; ch < 2; ++ch) {
      chain.tiltLow[ch] = makeSecondOrder(low);
      chain.tiltHigh[ch] = makeSecondOrder(high);
    }
  }

  // 2c. Vocal Focus
  const double vf = clampDouble(p.vocalFocus, -6.0, 6.0) / 6.0;
  if (std::abs(vf) >= 0.008) {
    chain.vocalFocus = vf;
    chain.vfPresenceM = makeSecondOrder(makeBiquad(0, rate, 2500.0, 4.2 * vf, 0.92));
    chain.vfBodyM = makeSecondOrder(makeBiquad(0, rate, 260.0, 2.0 * vf, 0.85));
    const double deEssDb = (vf > 0.0) ? (-1.6 * vf) : 0.0;
    chain.vfDeEssM = makeSecondOrder(makeBiquad(0, rate, 6800.0, deEssDb, 2.1));
    chain.vfMidBoost = dbToLinear(1.5 * vf);
  }

  // 2d. Bi-Directional Spatial Stage
  const double sp = clampDouble(p.spatialStage, -1.0, 1.0);
  if (sp >= 0.01) {
    chain.spatialStage = sp;
    const auto lowLp = makeBiquad(3, rate, 130.0, 0.0, 0.70710678);
    const auto highHp = makeBiquad(4, rate, 130.0, 0.0, 0.70710678);
    for (int ch = 0; ch < 2; ++ch) {
      chain.stLowLp1[ch] = makeSecondOrder(lowLp);
      chain.stLowLp2[ch] = makeSecondOrder(lowLp);
      chain.stHighHp1[ch] = makeSecondOrder(highHp);
      chain.stHighHp2[ch] = makeSecondOrder(highHp);
    }
    chain.stSideGain = 1.0 + 0.90 * sp;
    chain.stMidComp = 1.0 / std::sqrt(1.0 + 0.14 * sp * sp);
    chain.stLowSideScale = 1.0 - 0.65 * sp;
  } else if (sp <= -0.01) {
    chain.spatialStage = sp;
    const double amt = -sp;
    const double delayUs = 215.0 + 85.0 * amt;
    const double fcHz = 820.0 - 170.0 * amt;
    const double feedDb = -10.5 + 6.5 * amt;
    uint32_t d = static_cast<uint32_t>(std::llround(rate * (delayUs * 1e-6)));
    d = std::clamp<uint32_t>(d, 1U, static_cast<uint32_t>(kCrossfeedDelayMax - 1));
    chain.cfDelaySamples = d;
    chain.cfLpAlpha = 1.0 - std::exp(-2.0 * kPi * fcHz / rate);
    const double feedGain = dbToLinear(feedDb);
    const double lowShelfCutDb = -20.0 * std::log10(1.0 + feedGain);
    const auto directShelf = makeBiquad(1, rate, fcHz, lowShelfCutDb, 0.707);
    for (int ch = 0; ch < 2; ++ch) {
      chain.cfDirectShelf[ch] = makeSecondOrder(directShelf);
    }
    chain.cfFeedScale = feedGain / (1.0 + feedGain);
  }

  // 2e. Transient Punch
  const double tp = clampDouble(p.transientPunch, -1.0, 1.0);
  if (std::abs(tp) >= 0.01) {
    chain.transientPunch = tp;
    chain.trFastCoeff = std::exp(-1.0 / (rate * 0.004));
    chain.trSlowCoeff = std::exp(-1.0 / (rate * 0.038));
  }

  // 3a. RMS-Adaptive Analog Character
  const double aDepth = clampDouble(p.analogDepth, 0.0, 1.0);
  if (p.analogMode >= 1 && p.analogMode <= 3 && aDepth >= 0.01) {
    chain.analogMode = p.analogMode;
    chain.analogDepth = aDepth;
    chain.analogRmsSq = 0.025;
    chain.analogRmsCoeff = std::exp(-1.0 / (rate * 0.120));
    chain.analogDcR = std::exp(-2.0 * kPi * 12.0 / rate);

    if (p.analogMode == 1) {
      const auto body = makeBiquad(0, rate, 135.0, 1.5 * aDepth, 0.80);
      const auto shelf = makeBiquad(2, rate, 12500.0, -0.7 * aDepth, 0.71);
      for (int ch = 0; ch < 2; ++ch) {
        chain.analogBody[ch] = makeSecondOrder(body);
        chain.analogShelf[ch] = makeSecondOrder(shelf);
      }
    } else if (p.analogMode == 2) {
      const auto body = makeBiquad(0, rate, 68.0, 2.2 * aDepth, 1.0);
      const auto shelf = makeBiquad(2, rate, 10500.0, -2.2 * aDepth, 0.68);
      for (int ch = 0; ch < 2; ++ch) {
        chain.analogBody[ch] = makeSecondOrder(body);
        chain.analogShelf[ch] = makeSecondOrder(shelf);
      }
    } else {
      const auto arm = makeBiquad(0, rate, 32.0, 1.8 * aDepth, 1.35);
      const auto body = makeBiquad(0, rate, 108.0, 1.5 * aDepth, 0.85);
      const auto shelf = makeBiquad(2, rate, 12000.0, -1.7 * aDepth, 0.71);
      const auto refHp = makeBiquad(4, rate, 140.0, 0.0, 0.707);
      const auto refLp = makeBiquad(3, rate, 1800.0, 0.0, 0.707);
      uint32_t vd = static_cast<uint32_t>(std::llround(rate * 0.0065));
      vd = std::clamp<uint32_t>(vd, 8U, static_cast<uint32_t>(kVinylDelayMax - 1));
      chain.vinylDelaySamples = vd;
      for (int ch = 0; ch < 2; ++ch) {
        chain.vinylArmLift[ch] = makeSecondOrder(arm);
        chain.analogBody[ch] = makeSecondOrder(body);
        chain.analogShelf[ch] = makeSecondOrder(shelf);
        chain.vinylRefHp[ch] = makeSecondOrder(refHp);
        chain.vinylRefLp[ch] = makeSecondOrder(refLp);
      }
    }
  }

  // 3b. True Harmonic Air Exciter
  const double air = clampDouble(p.airAmount, 0.0, 1.0);
  if (air >= 0.01) {
    chain.airAmount = air;
    const auto preHp = makeBiquad(4, rate, 3000.0, 0.0, 0.707);
    const auto preLp = makeBiquad(3, rate, 6800.0, 0.0, 0.707);
    const auto postHp = makeBiquad(4, rate, 6800.0, 0.0, 0.707);
    const auto shelf = makeBiquad(2, rate, 10000.0, 2.5 * air, 0.71);
    for (int ch = 0; ch < 2; ++ch) {
      chain.airPreHp[ch] = makeSecondOrder(preHp);
      chain.airPreLp[ch] = makeSecondOrder(preLp);
      chain.airPostHp[ch] = makeSecondOrder(postHp);
      chain.airShelf[ch] = makeSecondOrder(shelf);
    }
    chain.airEnv = 0.0;
    chain.airEnvCoeff = std::exp(-1.0 / (rate * 0.055));
  }
}

void ProToneDsp64::processStereoFrame(Chain& c, double inL, double inR, double& outL, double& outR) noexcept {
  if (!c.active) {
    outL = inL;
    outR = inR;
    return;
  }

  const double totalGain = c.levelingLin * c.preampLin;
  double xL = inL * totalGain;
  double xR = inR * totalGain;
  if (c.bypassEffects) {
    outL = xL;
    outR = xR;
    return;
  }

  // 1. 10-Band EQ / PEQ
  for (uint32_t i = 0; i < c.eqCount; ++i) {
    const auto& k = c.eqCoeffs[i];
    auto& sL = c.eqState[0][i];
    const double yL = k.b0 * xL + sL.z1;
    sL.z1 = k.b1 * xL - k.a1 * yL + sL.z2;
    sL.z2 = k.b2 * xL - k.a2 * yL;
    xL = yL;

    auto& sR = c.eqState[1][i];
    const double yR = k.b0 * xR + sR.z1;
    sR.z1 = k.b1 * xR - k.a1 * yR + sR.z2;
    sR.z2 = k.b2 * xR - k.a2 * yR;
    xR = yR;
  }

  // 2a. Clear Bass
  if (c.clearBass >= 0.005) {
    const double subL = runSecondOrder(c.cbSubLp[0], xL);
    const double subR = runSecondOrder(c.cbSubLp[1], xR);
    const double subMag = 0.5 * (std::abs(subL) + std::abs(subR));
    c.cbEnv = c.cbEnvCoeff * c.cbEnv + (1.0 - c.cbEnvCoeff) * subMag;

    xL = runSecondOrder(c.cbShelf[0], xL);
    xR = runSecondOrder(c.cbShelf[1], xR);
    xL = runSecondOrder(c.cbMudDip[0], xL);
    xR = runSecondOrder(c.cbMudDip[1], xR);

    if (c.cbEnv > 0.0015) {
      const double norm = 1.0 / std::max(c.cbEnv, 0.03);
      const double nL = clampDouble(subL * norm, -2.0, 2.0);
      const double nR = clampDouble(subR * norm, -2.0, 2.0);
      double hL = (0.55 * nL * nL + 0.14 * nL * nL * nL) * c.cbEnv;
      double hR = (0.55 * nR * nR + 0.14 * nR * nR * nR) * c.cbEnv;
      hL = runSecondOrder(c.cbHarmLp[0], runSecondOrder(c.cbHarmHp[0], hL));
      hR = runSecondOrder(c.cbHarmLp[1], runSecondOrder(c.cbHarmHp[1], hR));
      const double blend = 0.30 * c.clearBass;
      xL += hL * blend;
      xR += hR * blend;
    }
  }

  // 2b. Tilt EQ
  if (c.hasTilt) {
    xL = runSecondOrder(c.tiltHigh[0], runSecondOrder(c.tiltLow[0], xL));
    xR = runSecondOrder(c.tiltHigh[1], runSecondOrder(c.tiltLow[1], xR));
  }

  // 2c. Vocal Focus
  if (std::abs(c.vocalFocus) >= 0.008) {
    double mid = 0.5 * (xL + xR);
    const double side = 0.5 * (xL - xR);
    mid = runSecondOrder(c.vfBodyM, mid);
    mid = runSecondOrder(c.vfPresenceM, mid);
    if (c.vocalFocus > 0.0) {
      mid = runSecondOrder(c.vfDeEssM, mid);
    }
    mid *= c.vfMidBoost;
    xL = mid + side;
    xR = mid - side;
  }

  // 2d. Bi-Directional Spatial Stage
  if (c.spatialStage >= 0.01) {
    const double lowL = runSecondOrder(c.stLowLp2[0], runSecondOrder(c.stLowLp1[0], xL));
    const double lowR = runSecondOrder(c.stLowLp2[1], runSecondOrder(c.stLowLp1[1], xR));
    const double hiL = runSecondOrder(c.stHighHp2[0], runSecondOrder(c.stHighHp1[0], xL));
    const double hiR = runSecondOrder(c.stHighHp2[1], runSecondOrder(c.stHighHp1[1], xR));

    const double lowM = 0.5 * (lowL + lowR);
    const double lowS = 0.5 * (lowL - lowR) * c.stLowSideScale;
    const double hiM = 0.5 * (hiL + hiR) * c.stMidComp;
    const double hiS = 0.5 * (hiL - hiR) * c.stSideGain;

    xL = (lowM + lowS) + (hiM + hiS);
    xR = (lowM - lowS) + (hiM - hiS);
  } else if (c.spatialStage <= -0.01) {
    const uint32_t wIdx = c.cfWriteIdx;
    const uint32_t rIdx = (wIdx + static_cast<uint32_t>(kCrossfeedDelayMax) - c.cfDelaySamples) &
                          static_cast<uint32_t>(kCrossfeedDelayMax - 1);
    c.cfDelay[0][wIdx] = xL;
    c.cfDelay[1][wIdx] = xR;
    c.cfWriteIdx = (wIdx + 1) & static_cast<uint32_t>(kCrossfeedDelayMax - 1);

    const double dL = c.cfDelay[0][rIdx];
    const double dR = c.cfDelay[1][rIdx];
    c.cfLpState[0] += c.cfLpAlpha * (dL - c.cfLpState[0]);
    c.cfLpState[1] += c.cfLpAlpha * (dR - c.cfLpState[1]);

    const double dirL = runSecondOrder(c.cfDirectShelf[0], xL);
    const double dirR = runSecondOrder(c.cfDirectShelf[1], xR);
    xL = dirL + c.cfLpState[1] * c.cfFeedScale;
    xR = dirR + c.cfLpState[0] * c.cfFeedScale;
  }

  // 2e. Transient Punch
  if (std::abs(c.transientPunch) >= 0.01) {
    const double level = 0.5 * (std::abs(xL) + std::abs(xR));
    c.trFastEnv = c.trFastCoeff * c.trFastEnv + (1.0 - c.trFastCoeff) * level;
    c.trSlowEnv = c.trSlowCoeff * c.trSlowEnv + (1.0 - c.trSlowCoeff) * level;

    const double diff = c.trFastEnv - c.trSlowEnv;
    if (diff > 0.0) {
      const double norm = clampDouble(diff / std::max(c.trSlowEnv, 0.012), 0.0, 1.5);
      const double dbDelta = (c.transientPunch > 0.0)
                                 ? (6.5 * c.transientPunch * std::min(norm, 1.0))
                                 : (5.5 * c.transientPunch * std::min(norm, 1.0));
      const double gain = dbToLinear(dbDelta);
      xL *= gain;
      xR *= gain;
    }
  }

  // 3a. RMS-Adaptive Analog Character
  if (c.analogMode >= 1 && c.analogMode <= 3 && c.analogDepth >= 0.01) {
    const double d = c.analogDepth;
    const double energy = 0.5 * (xL * xL + xR * xR);
    c.analogRmsSq = c.analogRmsCoeff * c.analogRmsSq + (1.0 - c.analogRmsCoeff) * energy;
    const double rms = std::sqrt(std::max(c.analogRmsSq, 1e-8));
    const double driveGain = clampDouble(0.45 / clampDouble(rms, 0.04, 0.55), 0.65, 3.8);
    const double invDrive = 1.0 / driveGain;

    const double linGain = (c.analogMode == 1)
                               ? shapeTubeLinearGain(d)
                               : ((c.analogMode == 2) ? shapeTapeLinearGain(d) : shapeVinylLinearGain(d));
    auto evalAnalogDelta = [&](double z) noexcept -> double {
      if (c.analogMode == 1) return shapeTubeDelta(z, d);
      if (c.analogMode == 2) return shapeTapeDelta(z, d);
      return shapeVinylDelta(z, d);
    };

    // 仅对纯非线性谐波增量 delta(z) = f(z) - g_lin*z 执行 2x 半带抗混叠（4 点拉格朗日中点 + 7 抽头半带抽取），
    // 线性干声 g_lin * x[n-3] 零滚降直通（20 kHz @ 44.1 kHz 保持 0.0 dB 平直响应且与谐波严格同相）
    double inCh[2] = {xL, xR};
    double sOut[2] = {0.0, 0.0};
    for (int ch = 0; ch < 2; ++ch) {
      const double xm3 = c.analogX[ch][0];
      const double xm2 = c.analogX[ch][1];
      const double xm1 = c.analogX[ch][2];
      const double x0 = inCh[ch];
      c.analogX[ch][0] = xm2;
      c.analogX[ch][1] = xm1;
      c.analogX[ch][2] = x0;

      const double mid = (-xm3 + 9.0 * xm2 + 9.0 * xm1 - x0) * 0.0625;
      const double dMidNew = evalAnalogDelta(mid * driveGain);
      const double dm0 = c.analogDm[ch][0];
      const double dm1 = c.analogDm[ch][1];
      const double dm2 = c.analogDm[ch][2];
      const double dm3 = dMidNew;
      c.analogDm[ch][0] = dm1;
      c.analogDm[ch][1] = dm2;
      c.analogDm[ch][2] = dm3;

      const double dCenter = evalAnalogDelta(xm3 * driveGain);
      const double deltaOut = (-dm0 + 9.0 * dm1 + 16.0 * dCenter + 9.0 * dm2 - dm3) * 0.03125;
      sOut[ch] = linGain * xm3 + deltaOut * invDrive;
    }

    const double sL = sOut[0];
    const double sR = sOut[1];

    const double yL = sL - c.analogDcX1[0] + c.analogDcR * c.analogDcY1[0];
    c.analogDcX1[0] = sL;
    c.analogDcY1[0] = yL;
    const double yR = sR - c.analogDcX1[1] + c.analogDcR * c.analogDcY1[1];
    c.analogDcX1[1] = sR;
    c.analogDcY1[1] = yR;
    xL = yL;
    xR = yR;

    if (c.analogMode == 3) {
      xL = runSecondOrder(c.vinylArmLift[0], xL);
      xR = runSecondOrder(c.vinylArmLift[1], xR);
    }
    xL = runSecondOrder(c.analogBody[0], xL);
    xR = runSecondOrder(c.analogBody[1], xR);
    xL = runSecondOrder(c.analogShelf[0], xL);
    xR = runSecondOrder(c.analogShelf[1], xR);

    if (c.analogMode == 3 && c.vinylDelaySamples > 0) {
      const uint32_t wIdx = c.vinylWriteIdx;
      const uint32_t rIdx = (wIdx + static_cast<uint32_t>(kVinylDelayMax) - c.vinylDelaySamples) &
                            static_cast<uint32_t>(kVinylDelayMax - 1);
      const double refInL = runSecondOrder(c.vinylRefLp[0], runSecondOrder(c.vinylRefHp[0], xL));
      const double refInR = runSecondOrder(c.vinylRefLp[1], runSecondOrder(c.vinylRefHp[1], xR));
      c.vinylDelay[0][wIdx] = refInL;
      c.vinylDelay[1][wIdx] = refInR;
      c.vinylWriteIdx = (wIdx + 1) & static_cast<uint32_t>(kVinylDelayMax - 1);

      const double fb = 0.15 * d;
      xL += c.vinylDelay[1][rIdx] * fb;
      xR += c.vinylDelay[0][rIdx] * fb;
    }
  }

  // 3b. True Harmonic Air Exciter
  if (c.airAmount >= 0.01) {
    const double bandL = runSecondOrder(c.airPreLp[0], runSecondOrder(c.airPreHp[0], xL));
    const double bandR = runSecondOrder(c.airPreLp[1], runSecondOrder(c.airPreHp[1], xR));
    const double bMag = 0.5 * (std::abs(bandL) + std::abs(bandR));
    c.airEnv = c.airEnvCoeff * c.airEnv + (1.0 - c.airEnvCoeff) * bMag;

    xL = runSecondOrder(c.airShelf[0], xL);
    xR = runSecondOrder(c.airShelf[1], xR);

    const bool activeEnv = (c.airEnv > 0.0005);
    const double invEnv = activeEnv ? (1.0 / std::max(c.airEnv, 0.015)) : 0.0;
    const double nIn[2] = {bandL * invEnv, bandR * invEnv};
    double hOut[2] = {0.0, 0.0};
    for (int ch = 0; ch < 2; ++ch) {
      const double nm3 = c.airN[ch][0];
      const double nm2 = c.airN[ch][1];
      const double nm1 = c.airN[ch][2];
      const double n0 = nIn[ch];
      c.airN[ch][0] = nm2;
      c.airN[ch][1] = nm1;
      c.airN[ch][2] = n0;

      // 空气感谐波发生器同样采用 4 点拉格朗日中点 + 7 抽头半带 2x 抗混叠抽取，保留高频空气泛音并深度抑制折叠混叠
      const double mid = (-nm3 + 9.0 * nm2 + 9.0 * nm1 - n0) * 0.0625;
      const double dMidNew = activeEnv ? shapeAirHarmonics(mid) : 0.0;
      const double dm0 = c.airDm[ch][0];
      const double dm1 = c.airDm[ch][1];
      const double dm2 = c.airDm[ch][2];
      const double dm3 = dMidNew;
      c.airDm[ch][0] = dm1;
      c.airDm[ch][1] = dm2;
      c.airDm[ch][2] = dm3;

      const double dCenter = activeEnv ? shapeAirHarmonics(nm3) : 0.0;
      hOut[ch] = (-dm0 + 9.0 * dm1 + 16.0 * dCenter + 9.0 * dm2 - dm3) * 0.03125 * c.airEnv;
    }

    if (activeEnv) {
      const double hL = runSecondOrder(c.airPostHp[0], hOut[0]);
      const double hR = runSecondOrder(c.airPostHp[1], hOut[1]);
      const double blend = 0.55 * c.airAmount;
      xL += hL * blend;
      xR += hR * blend;
    } else {
      // 静默段同步冲刷后置高通历史，防止再触发时产生瞬态爆音
      (void)runSecondOrder(c.airPostHp[0], 0.0);
      (void)runSecondOrder(c.airPostHp[1], 0.0);
    }
  }

  outL = xL;
  outR = xR;
}

void ProToneDsp64::initProtector(MasteringProtector& p, double rate) noexcept {
  std::memset(&p, 0, sizeof(p));
  const double r = std::max(rate, 8000.0);
  const auto lp = makeBiquad(3, r, 140.0, 0.0, 0.70710678);
  const auto hp = makeBiquad(4, r, 140.0, 0.0, 0.70710678);
  for (int ch = 0; ch < 2; ++ch) {
    p.bassLp1[ch] = makeSecondOrder(lp);
    p.bassLp2[ch] = makeSecondOrder(lp);
    p.bassHp1[ch] = makeSecondOrder(hp);
    p.bassHp2[ch] = makeSecondOrder(hp);
  }
  uint32_t look = static_cast<uint32_t>(std::llround(r * 0.0015)); // 1.5 ms lookahead
  look = std::clamp<uint32_t>(look, 8U, static_cast<uint32_t>(kLookaheadMax - 2));
  p.lookLen = look;
  p.lookIdx = 0;
  p.dqHead = 0;
  p.dqTail = 0;
  p.sampleCounter = 0;
  p.smoothGain = 1.0;
  p.atkCoeff = std::exp(-1.0 / std::max(1.0, static_cast<double>(look) * 0.25));
  p.relCoeff = std::exp(-1.0 / (r * 0.065));
  p.initialized = true;
  p.hasState = false;
}

void ProToneDsp64::resetProtector(MasteringProtector& p) noexcept {
  for (int ch = 0; ch < 2; ++ch) {
    p.bassLp1[ch].z1 = 0.0;
    p.bassLp1[ch].z2 = 0.0;
    p.bassLp2[ch].z1 = 0.0;
    p.bassLp2[ch].z2 = 0.0;
    p.bassHp1[ch].z1 = 0.0;
    p.bassHp1[ch].z2 = 0.0;
    p.bassHp2[ch].z1 = 0.0;
    p.bassHp2[ch].z2 = 0.0;
    std::memset(p.lookBuf[ch], 0, sizeof(p.lookBuf[ch]));
    std::memset(p.hist[ch], 0, sizeof(p.hist[ch]));
  }
  p.lookIdx = 0;
  p.dqHead = 0;
  p.dqTail = 0;
  p.sampleCounter = 0;
  p.smoothGain = 1.0;
  p.hasState = false;
}

void ProToneDsp64::applyMasteringProtector(MasteringProtector& p, double& yL, double& yR,
                                           double& minGainOut, bool bypassBassGuard) noexcept {
  p.hasState = true;
  double gL = 0.0, gR = 0.0;
  if (bypassBassGuard) {
    gL = yL;
    gR = yR;
  } else {
    const double lowL = runSecondOrder(p.bassLp2[0], runSecondOrder(p.bassLp1[0], yL));
    const double lowR = runSecondOrder(p.bassLp2[1], runSecondOrder(p.bassLp1[1], yR));
    const double hiL = runSecondOrder(p.bassHp2[0], runSecondOrder(p.bassHp1[0], yL));
    const double hiR = runSecondOrder(p.bassHp2[1], runSecondOrder(p.bassHp1[1], yR));
    gL = softGuardBass(lowL) + hiL;
    gR = softGuardBass(lowR) + hiR;
  }

  const uint32_t kMask = static_cast<uint32_t>(kLookaheadMax - 1);
  const uint32_t wIdx = p.lookIdx;
  const uint32_t rIdx = (wIdx + static_cast<uint32_t>(kLookaheadMax) - p.lookLen) & kMask;
  p.lookBuf[0][wIdx] = gL;
  p.lookBuf[1][wIdx] = gR;
  p.lookIdx = (wIdx + 1U) & kMask;

  for (int i = 0; i < 3; ++i) {
    p.hist[0][i] = p.hist[0][i + 1];
    p.hist[1][i] = p.hist[1][i + 1];
  }
  p.hist[0][3] = gL;
  p.hist[1][3] = gR;

  const double tp = std::max(std::max(std::abs(gL), std::abs(gR)),
                             std::max(hermitePeak4(p.hist[0]), hermitePeak4(p.hist[1])));
  constexpr double kCeiling = 0.9660508789898133; // -0.3 dBFS
  const double desired = (tp > kCeiling) ? (kCeiling / tp) : 1.0;

  // 单调队列维护 [n - lookLen, n] 窗口内最小所需增益，确保任意次级峰值均被完整保持至离开预读缓冲
  const uint64_t curSample = p.sampleCounter++;
  while (p.dqHead != p.dqTail) {
    const uint32_t back = (p.dqTail - 1U) & kMask;
    if (p.minDeque[back].desiredGain >= desired) {
      p.dqTail = back;
    } else {
      break;
    }
  }
  p.minDeque[p.dqTail] = PeakDequeEntry{curSample, desired};
  p.dqTail = (p.dqTail + 1U) & kMask;
  while (p.dqHead != p.dqTail && p.minDeque[p.dqHead].sampleIndex + p.lookLen < curSample) {
    p.dqHead = (p.dqHead + 1U) & kMask;
  }
  const double windowMinGain = (p.dqHead != p.dqTail) ? p.minDeque[p.dqHead].desiredGain : desired;

  if (windowMinGain < p.smoothGain) {
    p.smoothGain = p.atkCoeff * p.smoothGain + (1.0 - p.atkCoeff) * windowMinGain;
  } else {
    p.smoothGain = p.relCoeff * p.smoothGain + (1.0 - p.relCoeff) * windowMinGain;
  }

  if (p.smoothGain < minGainOut) minGainOut = p.smoothGain;
  const double dL = p.lookBuf[0][rIdx];
  const double dR = p.lookBuf[1][rIdx];
  yL = softCeiling(dL * p.smoothGain);
  yR = softCeiling(dR * p.smoothGain);
}

void ProToneDsp64::prepare(uint32_t sampleRateHz) {
  std::lock_guard<std::mutex> lock(mutex_);
  sampleRate_ = static_cast<double>(std::clamp(sampleRateHz, 8000U, 768000U));
  fadeLength_ = std::max<uint32_t>(128U, static_cast<uint32_t>(std::llround(sampleRate_ * 0.030)));
  activeChainIdx_ = 0;
  oldChainIdx_ = 1;
  fadeRemaining_ = 0;
  buildChain(chains_[0], latestParams_, latestLevelingDb_, sampleRate_);
  std::memset(&chains_[1], 0, sizeof(chains_[1]));
  initProtector(protector_, sampleRate_);
  dirty_ = false;
  atomicActive_.store(chains_[0].active, std::memory_order_release);
  atomicEqActive_.store(chains_[0].active && !chains_[0].bypassEffects && chains_[0].eqCount > 0,
                        std::memory_order_release);
  limiterReductionDb_.store(0.0, std::memory_order_release);
}

void ProToneDsp64::updateParams(const ProToneParams& params, double volumeLevelingDb) {
  std::lock_guard<std::mutex> lock(mutex_);
  latestParams_ = params;
  latestLevelingDb_ = volumeLevelingDb;
  dirty_ = true;
}

void ProToneDsp64::resetState() {
  std::lock_guard<std::mutex> lock(mutex_);
  activeChainIdx_ = 0;
  oldChainIdx_ = 1;
  fadeRemaining_ = 0;
  buildChain(chains_[0], latestParams_, latestLevelingDb_, sampleRate_);
  std::memset(&chains_[1], 0, sizeof(chains_[1]));
  initProtector(protector_, sampleRate_);
  dirty_ = false;
  atomicActive_.store(chains_[0].active, std::memory_order_release);
  atomicEqActive_.store(chains_[0].active && !chains_[0].bypassEffects && chains_[0].eqCount > 0,
                        std::memory_order_release);
  limiterReductionDb_.store(0.0, std::memory_order_release);
}

void ProToneDsp64::resetClipCounter() {
  clippedSamples_.store(0, std::memory_order_relaxed);
}

bool ProToneDsp64::isActive() const noexcept {
  return atomicActive_.load(std::memory_order_acquire);
}

bool ProToneDsp64::isBitPerfectBypass() const noexcept {
  std::lock_guard<std::mutex> lock(mutex_);
  return !paramsHaveEffect(latestParams_, latestLevelingDb_);
}

void ProToneDsp64::processInPlace(double* left, double* right, size_t frames) {
  if (frames == 0) return;
  std::lock_guard<std::mutex> lock(mutex_);

  if (dirty_ && fadeRemaining_ == 0) {
    const uint32_t prevIdx = activeChainIdx_;
    const uint32_t nextIdx = 1U - prevIdx;
    buildChain(chains_[nextIdx], latestParams_, latestLevelingDb_, sampleRate_);
    oldChainIdx_ = prevIdx;
    activeChainIdx_ = nextIdx;
    fadeRemaining_ = fadeLength_;
    dirty_ = false;
  }

  Chain& nextChain = chains_[activeChainIdx_];
  Chain& oldChain = chains_[oldChainIdx_];

  if (!nextChain.active && fadeRemaining_ == 0) {
    // 已稳定落入旁路状态：清空 1.5 ms 保护器残留缓冲，防止下次开启泄出旧音频
    if (protector_.hasState) {
      resetProtector(protector_);
    }
    // Bit-exact bypass: still update peak meter without modifying a single sample bit!
    double maxL = 0.0, maxR = 0.0;
    for (size_t i = 0; i < frames; ++i) {
      maxL = std::max(maxL, std::abs(left[i]));
      maxR = std::max(maxR, std::abs(right[i]));
    }
    const double newDbL = linearToDb(maxL);
    const double newDbR = linearToDb(maxR);
    const double prevL = peakDbLeft_.load(std::memory_order_relaxed);
    const double prevR = peakDbRight_.load(std::memory_order_relaxed);
    peakDbLeft_.store(newDbL > prevL ? newDbL : prevL * 0.85 + newDbL * 0.15, std::memory_order_relaxed);
    peakDbRight_.store(newDbR > prevR ? newDbR : prevR * 0.85 + newDbR * 0.15, std::memory_order_relaxed);
    limiterReductionDb_.store(0.0, std::memory_order_relaxed);
    atomicActive_.store(false, std::memory_order_release);
    atomicEqActive_.store(false, std::memory_order_release);
    return;
  }

  double maxL = 0.0;
  double maxR = 0.0;
  double minLimGain = 1.0;
  uint64_t clips = 0;

  const bool nextToneProtected = (nextChain.active && !nextChain.bypassEffects && nextChain.levelMode == 0);
  const bool oldToneProtected = (oldChain.active && !oldChain.bypassEffects && oldChain.levelMode == 0);
  const bool nextNeedsProt = nextToneProtected || (nextChain.active && nextChain.levelingBoosts);
  const bool oldNeedsProt = oldToneProtected || (oldChain.active && oldChain.levelingBoosts);

  for (size_t i = 0; i < frames; ++i) {
    const double inL = std::isfinite(left[i]) ? left[i] : 0.0;
    const double inR = std::isfinite(right[i]) ? right[i] : 0.0;

    double yL = inL;
    double yR = inR;
    processStereoFrame(nextChain, inL, inR, yL, yR);

    if (fadeRemaining_ > 0 && fadeLength_ > 0) {
      double oldL = inL;
      double oldR = inR;
      processStereoFrame(oldChain, inL, inR, oldL, oldR);
      const double t = static_cast<double>(fadeRemaining_) / static_cast<double>(fadeLength_);
      const double mixOld = 0.5 * (1.0 - std::cos(kPi * t));

      if (oldNeedsProt && nextNeedsProt) {
        // 两侧均需保护器：先做余弦混音，再经同一条保护器延时线保持相位连续
        yL += mixOld * (oldL - yL);
        yR += mixOld * (oldR - yR);
        applyMasteringProtector(protector_, yL, yR, minLimGain, !(nextToneProtected || oldToneProtected));
      } else if (oldNeedsProt && !nextNeedsProt) {
        // 保护器 ON -> OFF：仅旧侧走保护器、新侧直通，30 ms 平滑淡出后立即清零 lookBuf（无块边界爆音）
        applyMasteringProtector(protector_, oldL, oldR, minLimGain, !oldToneProtected);
        yL += mixOld * (oldL - yL);
        yR += mixOld * (oldR - yR);
      } else if (!oldNeedsProt && nextNeedsProt) {
        // 保护器 OFF -> ON：旧侧直通、仅新侧预热并经保护器平滑淡入
        applyMasteringProtector(protector_, yL, yR, minLimGain, !nextToneProtected);
        yL += mixOld * (oldL - yL);
        yR += mixOld * (oldR - yR);
      } else {
        if (protector_.hasState) resetProtector(protector_);
        yL += mixOld * (oldL - yL);
        yR += mixOld * (oldR - yR);
        if (std::abs(yL) > 1.0) ++clips;
        if (std::abs(yR) > 1.0) ++clips;
      }

      --fadeRemaining_;
      if (fadeRemaining_ == 0 && !nextNeedsProt && protector_.hasState) {
        resetProtector(protector_);
      }
    } else if (nextNeedsProt) {
      applyMasteringProtector(protector_, yL, yR, minLimGain, !nextToneProtected);
    } else {
      if (protector_.hasState) resetProtector(protector_);
      if (std::abs(yL) > 1.0) ++clips;
      if (std::abs(yR) > 1.0) ++clips;
    }

    const double aL = std::abs(yL);
    const double aR = std::abs(yR);
    if (aL > maxL) maxL = aL;
    if (aR > maxR) maxR = aR;

    left[i] = yL;
    right[i] = yR;
  }

  const double newDbL = linearToDb(maxL);
  const double newDbR = linearToDb(maxR);
  const double prevL = peakDbLeft_.load(std::memory_order_relaxed);
  const double prevR = peakDbRight_.load(std::memory_order_relaxed);
  peakDbLeft_.store(newDbL > prevL ? newDbL : prevL * 0.85 + newDbL * 0.15, std::memory_order_relaxed);
  peakDbRight_.store(newDbR > prevR ? newDbR : prevR * 0.85 + newDbR * 0.15, std::memory_order_relaxed);
  limiterReductionDb_.store(linearToDb(minLimGain), std::memory_order_relaxed);
  if (clips > 0) {
    clippedSamples_.fetch_add(clips, std::memory_order_relaxed);
  }
  atomicActive_.store(nextChain.active, std::memory_order_release);
  atomicEqActive_.store(nextChain.active && !nextChain.bypassEffects && nextChain.eqCount > 0,
                        std::memory_order_release);
}

ProToneTelemetry ProToneDsp64::getTelemetry() const noexcept {
  ProToneTelemetry t;
  t.active = atomicActive_.load(std::memory_order_acquire);
  t.eqActive = atomicEqActive_.load(std::memory_order_acquire);
  t.peakDbLeft = peakDbLeft_.load(std::memory_order_relaxed);
  t.peakDbRight = peakDbRight_.load(std::memory_order_relaxed);
  t.limiterReductionDb = limiterReductionDb_.load(std::memory_order_relaxed);
  t.clippedSamples = clippedSamples_.load(std::memory_order_relaxed);
  return t;
}

} // namespace mousa::audio
