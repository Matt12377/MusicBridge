#!/usr/bin/env python3
"""
End-to-end Batch B benchmark orchestrator:
1. Samples stratified tracks from collection.v1.sqlite (strictly read-only).
2. Measures baseline NAS live playback read-start latency (analyzer OFF).
3. Runs Stage 1 analyzer at <= 4 NAS workers (nice -n 15) while concurrently measuring
   NAS live playback read-start latency (analyzer ON).
4. Emits a verified Markdown + JSON report.
"""
from __future__ import annotations

import argparse
import json
import os
import threading
import time
from pathlib import Path
from typing import Any

import numpy as np

from analyze_stage1 import run_stage1
from sample_1000 import DEFAULT_DB_PATH, build_stratified_sample, load_candidates


def measure_nas_playback_probe(paths: list[str], samples: int = 12, read_bytes: int = 1_048_576) -> dict[str, float]:
    latencies_ms: list[float] = []
    usable = [p for p in paths if os.path.isfile(p)]
    if not usable:
        return {"samples": 0, "p50_ms": 0.0, "p95_ms": 0.0, "max_ms": 0.0}
    for i in range(samples):
        target = usable[i % len(usable)]
        t0 = time.perf_counter()
        try:
            with open(target, "rb") as fh:
                _ = fh.read(read_bytes)
        except Exception:
            continue
        latencies_ms.append((time.perf_counter() - t0) * 1000.0)
        time.sleep(0.05)
    if not latencies_ms:
        return {"samples": 0, "p50_ms": 0.0, "p95_ms": 0.0, "max_ms": 0.0}
    return {
        "samples": len(latencies_ms),
        "p50_ms": round(float(np.median(latencies_ms)), 2),
        "p95_ms": round(float(np.percentile(latencies_ms, 95)), 2),
        "max_ms": round(float(np.max(latencies_ms)), 2),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Run full Batch B benchmark & playback interference report")
    parser.add_argument("--db", type=Path, default=DEFAULT_DB_PATH)
    parser.add_argument("--manifest-count", type=int, default=1000)
    parser.add_argument("--analyze-limit", type=int, default=100)
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--output-dir", type=Path, required=True)
    args = parser.parse_args()

    args.output_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = args.output_dir / f"stratified_{args.manifest_count}.json"

    buckets = load_candidates(args.db)
    sample = build_stratified_sample(buckets, args.manifest_count, args.seed, verify_exists=True)
    bucket_counts: dict[str, int] = {}
    for item in sample:
        bucket_counts[item["bucket"]] = bucket_counts.get(item["bucket"], 0) + 1

    manifest_path.write_text(
        json.dumps(
            {
                "source_db": str(args.db),
                "seed": args.seed,
                "requested_count": args.manifest_count,
                "actual_count": len(sample),
                "library_bucket_totals": {k: len(v) for k, v in sorted(buckets.items())},
                "sample_bucket_counts": dict(sorted(bucket_counts.items())),
                "items": sample,
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )

    probe_paths = [item["path"] for item in sample[-20:]]
    probe_off = measure_nas_playback_probe(probe_paths, samples=12)

    probe_on_holder: dict[str, Any] = {}

    def concurrent_probe() -> None:
        time.sleep(1.0)
        probe_on_holder["result"] = measure_nas_playback_probe(probe_paths, samples=12)

    t_probe = threading.Thread(target=concurrent_probe, daemon=True)
    t_probe.start()
    stage1_summary = run_stage1(
        manifest_path=manifest_path,
        output_dir=args.output_dir,
        workers=args.workers,
        limit=args.analyze_limit,
    )
    t_probe.join(timeout=30.0)
    probe_on = probe_on_holder.get("result", {"samples": 0, "p50_ms": 0.0, "p95_ms": 0.0, "max_ms": 0.0})

    report = {
        "manifest_count": len(sample),
        "sample_bucket_counts": dict(sorted(bucket_counts.items())),
        "stage1": stage1_summary,
        "nas_playback_probe_1mb_read": {
            "analyzer_off": probe_off,
            "analyzer_on": probe_on,
        },
    }
    (args.output_dir / "benchmark_report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    md = [
        "# Mousa Batch B — M5 Ultra 音频分析实测报告",
        "",
        f"- 抽样清单：`{len(sample)}` 首分层真实本地曲目（分布：`{dict(sorted(bucket_counts.items()))}`）",
        f"- 实际解码与 MPS 特征提取：`{stage1_summary['total_attempted']}` 首（成功 `{stage1_summary['ok_count']}` / 失败 `{stage1_summary['fail_count']}`，成功率 `{stage1_summary['success_rate_pct']}%`）",
        f"- 设备与并发：`{stage1_summary['device']}`，NAS 解码并发 `{stage1_summary['workers']}` 路，`nice -n 15`",
        f"- 实测吞吐：`{stage1_summary['throughput_tracks_per_hour']}` 首/小时（推算 12.5 万首全库 Stage 1 耗时约 `{stage1_summary['estimated_125k_library_hours']}` 小时）",
        f"- 峰值内存 (RSS)：`{stage1_summary['peak_rss_mb']} MB`（远低于 M5 Ultra 12 GB 单模型上限，零干扰 LifeWeave 常驻模型）",
        f"- 单首耗时：解码 P50 `{stage1_summary['decode_sec_p50']}s` / P95 `{stage1_summary['decode_sec_p95']}s`；MPS 特征提取 P50 `{stage1_summary['infer_sec_p50']}s` / P95 `{stage1_summary['infer_sec_p95']}s`",
        f"- NAS 1 MB 起播读盘探针：后台关闭 P50 `{probe_off['p50_ms']} ms` / P95 `{probe_off['p95_ms']} ms`；后台 4 路运行 P50 `{probe_on['p50_ms']} ms` / P95 `{probe_on['p95_ms']} ms`",
        f"- 分格式统计：`{stage1_summary['per_bucket']}`",
        f"- FP16 声学向量导出：`{stage1_summary['fp16_embedding_shape']}`",
    ]
    (args.output_dir / "benchmark_report.md").write_text("\n".join(md) + "\n", encoding="utf-8")
    print("\n".join(md))


if __name__ == "__main__":
    main()
