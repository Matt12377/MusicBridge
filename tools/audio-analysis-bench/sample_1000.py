#!/usr/bin/env python3
"""
Read-only stratified sampler for Mousa Batch B audio analysis benchmark.
Strictly opens collection.v1.sqlite in read-only immutable URI mode and NEVER writes to it.
"""
from __future__ import annotations

import argparse
import json
import os
import random
import sqlite3
from collections import defaultdict
from pathlib import Path
from typing import Any


DEFAULT_DB_PATH = Path.home() / "Library/Application Support/Mousa/data/collection.v1.sqlite"


def classify_bucket(ext: str, is_cue: bool) -> str:
    if is_cue:
        return "cue_segment"
    e = ext.lower()
    if e == ".wav":
        return "wav"
    if e == ".flac":
        return "flac"
    if e in (".dsf", ".dff"):
        return "dsd"
    if e == ".ape":
        return "ape"
    if e in (".mp3", ".m4a", ".aac", ".ogg", ".opus"):
        return "lossy"
    return "other"


def load_candidates(db_path: Path) -> dict[str, list[dict[str, Any]]]:
    uri = f"file:{db_path}?mode=ro&immutable=1"
    con = sqlite3.connect(uri, uri=True)
    cur = con.cursor()

    roots: dict[str, str] = {}
    for root_id, raw in cur.execute("SELECT id, data FROM source_roots"):
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict) and isinstance(parsed.get("path"), str):
                roots[root_id] = parsed["path"]
        except Exception:
            continue

    assets: dict[str, tuple[str, str]] = {}
    for asset_id, source_root_id, relative in cur.execute(
        "SELECT id, source_root_id, relative FROM local_catalog_assets"
    ):
        root_path = roots.get(source_root_id)
        if not root_path or not relative:
            continue
        assets[asset_id] = (os.path.join(root_path, relative), os.path.splitext(relative)[1].lower())

    observations: dict[str, dict[str, Any]] = {}
    for track_id, raw in cur.execute("SELECT track_id, data FROM local_catalog_observations"):
        if track_id in observations:
            continue
        try:
            parsed = json.loads(raw)
            fields = parsed.get("fields", {}) if isinstance(parsed, dict) else {}
            if isinstance(fields, dict):
                observations[track_id] = fields
        except Exception:
            continue

    buckets: dict[str, list[dict[str, Any]]] = defaultdict(list)

    for track_id, asset_id, raw in cur.execute("SELECT id, asset_id, data FROM local_catalog_tracks"):
        asset_info = assets.get(asset_id)
        if not asset_info:
            continue
        full_path, ext = asset_info
        fields = observations.get(track_id, {})
        bucket = classify_bucket(ext, is_cue=False)
        buckets[bucket].append(
            {
                "id": track_id,
                "asset_id": asset_id,
                "path": full_path,
                "ext": ext,
                "bucket": bucket,
                "is_cue": False,
                "start_sec": None,
                "end_sec": None,
                "title": fields.get("title") or Path(full_path).stem,
                "artist": fields.get("artist") or "",
                "album": fields.get("album") or "",
                "year": fields.get("year") or "",
            }
        )

    # Multi-track CUE segments (start/end frames @ 75 fps)
    for snapshot_id, ordinal, asset_id, raw in cur.execute(
        "SELECT snapshot_id, ordinal, asset_id, data FROM local_cue_tracks"
    ):
        asset_info = assets.get(asset_id)
        if not asset_info:
            continue
        full_path, ext = asset_info
        try:
            parsed = json.loads(raw)
        except Exception:
            continue
        fps = parsed.get("framesPerSecond") or 75
        idx01 = parsed.get("index01Frames")
        end_frames = parsed.get("endFrames")
        # Include genuine multi-track segments (nonzero start or explicit endFrames)
        if idx01 is None and end_frames is None:
            continue
        if (idx01 or 0) == 0 and end_frames is None:
            continue
        start_sec = float(idx01 or 0) / float(fps)
        end_sec = float(end_frames) / float(fps) if isinstance(end_frames, (int, float)) else None
        if end_sec is not None and end_sec <= start_sec + 5.0:
            continue
        buckets["cue_segment"].append(
            {
                "id": f"cue:{snapshot_id}:{ordinal}",
                "asset_id": asset_id,
                "path": full_path,
                "ext": ext,
                "bucket": "cue_segment",
                "is_cue": True,
                "start_sec": round(start_sec, 3),
                "end_sec": round(end_sec, 3) if end_sec is not None else None,
                "title": parsed.get("title") or f"CUE Track {ordinal + 1}",
                "artist": parsed.get("performer") or "",
                "album": "",
                "year": "",
            }
        )

    con.close()
    return buckets


def build_stratified_sample(
    buckets: dict[str, list[dict[str, Any]]],
    total_count: int,
    seed: int,
    verify_exists: bool,
) -> list[dict[str, Any]]:
    rng = random.Random(seed)
    # Stratified quotas matching library composition while guaranteeing coverage of DSD/APE/lossy/CUE
    weights = {
        "wav": 0.42,
        "flac": 0.25,
        "cue_segment": 0.14,
        "dsd": 0.08,
        "ape": 0.05,
        "lossy": 0.06,
    }
    selected: list[dict[str, Any]] = []
    seen_ids: set[str] = set()

    for bucket, weight in weights.items():
        pool = list(buckets.get(bucket, []))
        rng.shuffle(pool)
        quota = max(1, int(round(total_count * weight))) if pool else 0
        picked = 0
        for item in pool:
            if picked >= quota:
                break
            if item["id"] in seen_ids:
                continue
            if verify_exists and not os.path.isfile(item["path"]):
                continue
            seen_ids.add(item["id"])
            selected.append(item)
            picked += 1

    # Top up remaining slots proportionally from wav/flac/cue if any small bucket fell short
    if len(selected) < total_count:
        remainder_pool: list[dict[str, Any]] = []
        for b in ("wav", "flac", "cue_segment", "dsd", "lossy", "ape"):
            remainder_pool.extend(buckets.get(b, []))
        rng.shuffle(remainder_pool)
        for item in remainder_pool:
            if len(selected) >= total_count:
                break
            if item["id"] in seen_ids:
                continue
            if verify_exists and not os.path.isfile(item["path"]):
                continue
            seen_ids.add(item["id"])
            selected.append(item)

    rng.shuffle(selected)
    return selected[:total_count]


def main() -> None:
    parser = argparse.ArgumentParser(description="Stratified read-only sampler from collection.v1.sqlite")
    parser.add_argument("--db", type=Path, default=DEFAULT_DB_PATH)
    parser.add_argument("--count", type=int, default=1000)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--verify-exists", action="store_true", help="Only include files currently reachable on NAS")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()

    buckets = load_candidates(args.db)
    sample = build_stratified_sample(buckets, args.count, args.seed, verify_exists=args.verify_exists)

    bucket_counts: dict[str, int] = defaultdict(int)
    for item in sample:
        bucket_counts[item["bucket"]] += 1

    payload = {
        "source_db": str(args.db),
        "seed": args.seed,
        "requested_count": args.count,
        "actual_count": len(sample),
        "library_bucket_totals": {k: len(v) for k, v in sorted(buckets.items())},
        "sample_bucket_counts": dict(sorted(bucket_counts.items())),
        "items": sample,
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Wrote {len(sample)} stratified items to {args.output}")
    print("Sample buckets:", dict(sorted(bucket_counts.items())))


if __name__ == "__main__":
    main()
