#!/usr/bin/env python3
"""
M5 Ultra Stage 1 Audio Feature Extractor & Benchmark Runner (Batch B).

Design guardrails (locked in blueprint):
- Single-model sequential / low-priority background mode (`nice -n 15`).
- Max 4 concurrent NAS SMB decode workers (protects live Roon/Mousa playback).
- Zero writes to collection.v1.sqlite or NAS audio files.
- Extracts Neon handoff Section 4.10 low-frequency descriptors (30-60 / 60-120 / 120-250 Hz
  energy ratio median & P90, sustained-bass-vs-kick ratio, loudness, dynamic range) +
  128-dim L2-normalized FP16 log-Mel acoustic fingerprint via PyTorch (MPS when available).
"""
from __future__ import annotations

import argparse
import concurrent.futures
import json
import math
import os
import resource
import subprocess
import time
from collections import defaultdict
from pathlib import Path
from typing import Any

import numpy as np
import torch


SAMPLE_RATE = 44_100
SLICE_SECONDS = 30.0
SLICE_RATIOS = (0.15, 0.45, 0.75)
N_FFT = 4096
HOP_LENGTH = 1024
N_MELS = 64


def make_mel_filterbank(sr: int, n_fft: int, n_mels: int) -> torch.Tensor:
    def hz_to_mel(hz: np.ndarray) -> np.ndarray:
        return 2595.0 * np.log10(1.0 + hz / 700.0)

    def mel_to_hz(mel: np.ndarray) -> np.ndarray:
        return 700.0 * (10.0 ** (mel / 2595.0) - 1.0)

    fmin, fmax = 20.0, sr / 2.0
    mels = np.linspace(hz_to_mel(np.array([fmin]))[0], hz_to_mel(np.array([fmax]))[0], n_mels + 2)
    hz = mel_to_hz(mels)
    bins = np.floor((n_fft + 1) * hz / sr).astype(int)
    fb = np.zeros((n_mels, n_fft // 2 + 1), dtype=np.float32)
    for m in range(1, n_mels + 1):
        f_left, f_center, f_right = bins[m - 1], bins[m], bins[m + 1]
        if f_center > f_left:
            fb[m - 1, f_left:f_center] = (np.arange(f_left, f_center) - f_left) / (f_center - f_left)
        if f_right > f_center:
            fb[m - 1, f_center:f_right] = (f_right - np.arange(f_center, f_right)) / (f_right - f_center)
    return torch.from_numpy(fb)


def probe_duration_sec(path: str, timeout: float = 10.0) -> float | None:
    cmd = [
        "ffprobe",
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        path,
    ]
    try:
        out = subprocess.check_output(cmd, stderr=subprocess.DEVNULL, timeout=timeout)
        val = float(out.decode("utf-8", errors="ignore").strip())
        return val if math.isfinite(val) and val > 0 else None
    except Exception:
        return None


def decode_slice_pcm(path: str, start_sec: float, duration_sec: float, timeout: float = 20.0) -> np.ndarray:
    cmd = [
        "ffmpeg",
        "-v",
        "error",
        "-ss",
        f"{max(0.0, start_sec):.3f}",
        "-t",
        f"{max(1.0, duration_sec):.3f}",
        "-i",
        path,
        "-vn",
        "-ac",
        "1",
        "-ar",
        str(SAMPLE_RATE),
        "-f",
        "f32le",
        "pipe:1",
    ]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout, check=False)
    if proc.returncode != 0 or len(proc.stdout) < 4 * SAMPLE_RATE:
        err = proc.stderr.decode("utf-8", errors="ignore").strip()[:240]
        raise RuntimeError(f"ffmpeg decode failed (rc={proc.returncode}, bytes={len(proc.stdout)}): {err}")
    n_floats = len(proc.stdout) // 4
    return np.frombuffer(proc.stdout[: n_floats * 4], dtype="<f4").copy()


def decode_track_slices(item: dict[str, Any]) -> tuple[dict[str, Any], np.ndarray | None, float, str | None]:
    t0 = time.perf_counter()
    path = item["path"]
    if not os.path.isfile(path):
        return item, None, time.perf_counter() - t0, "file_not_found"

    seg_start = float(item["start_sec"]) if item.get("start_sec") is not None else 0.0
    seg_end = float(item["end_sec"]) if item.get("end_sec") is not None else None
    if seg_end is not None:
        seg_dur = max(0.0, seg_end - seg_start)
    else:
        total_dur = probe_duration_sec(path)
        seg_dur = max(0.0, (total_dur - seg_start) if total_dur else 180.0)

    if seg_dur < 5.0:
        return item, None, time.perf_counter() - t0, "too_short"

    try:
        if seg_dur <= SLICE_SECONDS * 1.5:
            pcm = decode_slice_pcm(path, seg_start, min(seg_dur, SLICE_SECONDS * 1.5))
            return item, pcm, time.perf_counter() - t0, None

        chunks: list[np.ndarray] = []
        for ratio in SLICE_RATIOS:
            offset = seg_start + max(0.0, seg_dur * ratio - SLICE_SECONDS * 0.5)
            max_end = seg_start + seg_dur
            if offset + SLICE_SECONDS > max_end:
                offset = max(seg_start, max_end - SLICE_SECONDS)
            chunks.append(decode_slice_pcm(path, offset, min(SLICE_SECONDS, max_end - offset)))
        pcm = np.concatenate(chunks, axis=0)
        return item, pcm, time.perf_counter() - t0, None
    except Exception as exc:
        return item, None, time.perf_counter() - t0, str(exc)[:200]


class Stage1AudioAnalyzer:
    def __init__(self, device_name: str = "auto") -> None:
        if device_name == "auto":
            self.device = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
        else:
            self.device = torch.device(device_name)
        self.window = torch.hann_window(N_FFT, device=self.device)
        self.mel_fb = make_mel_filterbank(SAMPLE_RATE, N_FFT, N_MELS).to(self.device)
        freqs = torch.linspace(0.0, SAMPLE_RATE / 2.0, N_FFT // 2 + 1, device=self.device)
        self.freqs = freqs
        self.mask_30_60 = (freqs >= 30.0) & (freqs < 60.0)
        self.mask_60_120 = (freqs >= 60.0) & (freqs < 120.0)
        self.mask_120_250 = (freqs >= 120.0) & (freqs < 250.0)
        self.mask_full = (freqs >= 20.0) & (freqs <= 20_000.0)

    @torch.inference_mode()
    def extract(self, pcm: np.ndarray) -> tuple[dict[str, float], np.ndarray]:
        wav = torch.from_numpy(pcm).to(self.device, dtype=torch.float32)
        if wav.numel() < N_FFT:
            wav = torch.nn.functional.pad(wav, (0, N_FFT - wav.numel()))

        # STFT power spectrum: [freq_bins, frames]
        spec = torch.stft(
            wav,
            n_fft=N_FFT,
            hop_length=HOP_LENGTH,
            win_length=N_FFT,
            window=self.window,
            return_complex=True,
        )
        power = (spec.real.square() + spec.imag.square()).clamp_min(1e-12)

        full_e = power[self.mask_full].sum(dim=0).clamp_min(1e-12)
        r_30_60 = power[self.mask_30_60].sum(dim=0) / full_e
        r_60_120 = power[self.mask_60_120].sum(dim=0) / full_e
        r_120_250 = power[self.mask_120_250].sum(dim=0) / full_e

        # Sustained low-end vs transient kick ratio: median / P95 of 30-120 Hz energy
        low_total = power[self.mask_30_60 | self.mask_60_120].sum(dim=0)
        low_med = float(torch.quantile(low_total, 0.50).item())
        low_p95 = float(torch.quantile(low_total, 0.95).item())
        sustained_vs_kick = low_med / max(low_p95, 1e-12)

        # Frame RMS & approximate integrated loudness / dynamic range
        frame_rms = torch.sqrt(power.mean(dim=0).clamp_min(1e-12))
        frame_db = 20.0 * torch.log10(frame_rms.clamp_min(1e-6))
        loudness_lufs_approx = float(10.0 * math.log10(max(float(wav.square().mean().item()), 1e-12)) - 0.691)
        dynamic_range_db = float((torch.quantile(frame_db, 0.95) - torch.quantile(frame_db, 0.10)).item())

        # Spectral centroid (Hz)
        mag = torch.sqrt(power)
        centroid_hz = float(((self.freqs[:, None] * mag).sum(dim=0) / mag.sum(dim=0).clamp_min(1e-9)).mean().item())

        # 128-dim L2-normalized FP16 log-Mel descriptor (64 means + 64 stds)
        mel_spec = torch.matmul(self.mel_fb, power).clamp_min(1e-10)
        log_mel = torch.log10(mel_spec)
        emb = torch.cat([log_mel.mean(dim=1), log_mel.std(dim=1)], dim=0)
        emb = torch.nn.functional.normalize(emb, p=2, dim=0)
        emb_fp16 = emb.detach().cpu().numpy().astype(np.float16)

        features = {
            "sub_bass_30_60_median": round(float(torch.quantile(r_30_60, 0.50).item()), 6),
            "sub_bass_30_60_p90": round(float(torch.quantile(r_30_60, 0.90).item()), 6),
            "bass_60_120_median": round(float(torch.quantile(r_60_120, 0.50).item()), 6),
            "bass_60_120_p90": round(float(torch.quantile(r_60_120, 0.90).item()), 6),
            "low_mid_120_250_median": round(float(torch.quantile(r_120_250, 0.50).item()), 6),
            "low_mid_120_250_p90": round(float(torch.quantile(r_120_250, 0.90).item()), 6),
            "sustained_bass_vs_kick": round(sustained_vs_kick, 4),
            "loudness_lufs_approx": round(loudness_lufs_approx, 2),
            "dynamic_range_db": round(dynamic_range_db, 2),
            "spectral_centroid_hz": round(centroid_hz, 1),
        }
        return features, emb_fp16


def run_stage1(
    manifest_path: Path,
    output_dir: Path,
    workers: int = 4,
    limit: int | None = None,
    device: str = "auto",
) -> dict[str, Any]:
    # Enforce background-safe low priority (never interfere with IDE / LifeWeave)
    try:
        os.nice(15)
    except OSError:
        pass
    workers = max(1, min(4, workers))

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    items: list[dict[str, Any]] = manifest["items"]
    if limit is not None and limit > 0:
        items = items[:limit]

    analyzer = Stage1AudioAnalyzer(device_name=device)
    output_dir.mkdir(parents=True, exist_ok=True)

    t_start = time.perf_counter()
    results: list[dict[str, Any]] = []
    embeddings: list[np.ndarray] = []
    embedding_ids: list[str] = []

    per_bucket_ok: dict[str, int] = defaultdict(int)
    per_bucket_fail: dict[str, int] = defaultdict(int)
    failure_reasons: dict[str, int] = defaultdict(int)
    decode_times: list[float] = []
    infer_times: list[float] = []

    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        futures = [pool.submit(decode_track_slices, item) for item in items]
        for fut in concurrent.futures.as_completed(futures):
            item, pcm, decode_sec, err = fut.result()
            decode_times.append(decode_sec)
            bucket = item["bucket"]
            if err is not None or pcm is None:
                per_bucket_fail[bucket] += 1
                failure_reasons[err or "unknown"] += 1
                results.append({"id": item["id"], "bucket": bucket, "ok": False, "error": err})
                continue
            ti0 = time.perf_counter()
            try:
                feats, emb_fp16 = analyzer.extract(pcm)
                infer_sec = time.perf_counter() - ti0
                infer_times.append(infer_sec)
                per_bucket_ok[bucket] += 1
                embeddings.append(emb_fp16)
                embedding_ids.append(item["id"])
                results.append(
                    {
                        "id": item["id"],
                        "bucket": bucket,
                        "ext": item["ext"],
                        "is_cue": item["is_cue"],
                        "ok": True,
                        "decode_sec": round(decode_sec, 4),
                        "infer_sec": round(infer_sec, 4),
                        "features": feats,
                    }
                )
            except Exception as exc:
                per_bucket_fail[bucket] += 1
                failure_reasons[str(exc)[:120]] += 1
                results.append({"id": item["id"], "bucket": bucket, "ok": False, "error": str(exc)[:120]})

    total_wall_sec = time.perf_counter() - t_start
    if analyzer.device.type == "mps":
        torch.mps.empty_cache()

    ru = resource.getrusage(resource.RUSAGE_SELF)
    # On macOS, ru_maxrss is in bytes
    peak_rss_mb = round(ru.ru_maxrss / (1024 * 1024), 2)

    ok_count = sum(per_bucket_ok.values())
    fail_count = sum(per_bucket_fail.values())
    tracks_per_hour = round((ok_count / max(total_wall_sec, 0.001)) * 3600.0, 1)
    est_125k_hours = round(125_000.0 / max(tracks_per_hour, 1.0), 2) if tracks_per_hour > 0 else None

    if embeddings:
        mat = np.stack(embeddings, axis=0)
        np.save(output_dir / "stage1_embeddings_fp16.npy", mat)
        (output_dir / "stage1_embedding_ids.json").write_text(
            json.dumps(embedding_ids, ensure_ascii=False), encoding="utf-8"
        )

    summary = {
        "device": str(analyzer.device),
        "workers": workers,
        "total_attempted": len(items),
        "ok_count": ok_count,
        "fail_count": fail_count,
        "success_rate_pct": round((ok_count / max(len(items), 1)) * 100.0, 2),
        "total_wall_sec": round(total_wall_sec, 2),
        "throughput_tracks_per_hour": tracks_per_hour,
        "estimated_125k_library_hours": est_125k_hours,
        "peak_rss_mb": peak_rss_mb,
        "decode_sec_p50": round(float(np.median(decode_times)), 4) if decode_times else 0.0,
        "decode_sec_p95": round(float(np.percentile(decode_times, 95)), 4) if decode_times else 0.0,
        "infer_sec_p50": round(float(np.median(infer_times)), 4) if infer_times else 0.0,
        "infer_sec_p95": round(float(np.percentile(infer_times, 95)), 4) if infer_times else 0.0,
        "per_bucket": {
            b: {
                "ok": per_bucket_ok.get(b, 0),
                "fail": per_bucket_fail.get(b, 0),
            }
            for b in sorted(set(per_bucket_ok) | set(per_bucket_fail))
        },
        "top_failure_reasons": dict(sorted(failure_reasons.items(), key=lambda x: -x[1])[:10]),
        "fp16_embedding_shape": [len(embeddings), 128] if embeddings else [0, 128],
    }
    (output_dir / "stage1_results.json").write_text(
        json.dumps({"summary": summary, "results": results}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    return summary


def main() -> None:
    parser = argparse.ArgumentParser(description="Run Stage 1 low-priority audio feature benchmark on M5 Ultra")
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--limit", type=int, default=None)
    parser.add_argument("--device", type=str, default="auto", choices=["auto", "mps", "cpu"])
    args = parser.parse_args()

    summary = run_stage1(args.manifest, args.output_dir, workers=args.workers, limit=args.limit, device=args.device)
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
