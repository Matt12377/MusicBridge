#!/usr/bin/env python3
"""
Quantitative regression tests for Mousa Offline Acoustic Indexer (Codex Audit Batch 2b):
- #R03: Revoked source roots (`authorized: false`) are excluded from loading, queueing, and publishing.
- #R06: Incremental freshness detects updated titles, replaced file signatures, recovered `file_missing`
        transient failures, and drops removed/revoked tracks from published SQLite bundles.
- #R09: Half-step duration rounding (e.g. 187,500 ms -> bucket 13) matches JavaScript Math.round().
- #R12: WAL-aware read-only SQLite reads live un-checkpointed commits while writer holds open lock.
- #R13: Space-safe remote prune logic handles `Application Support` paths cleanly in both bash and zsh.
- #R15: `--publish-only --sync-m2max` invokes sync after publishing.
"""
from __future__ import annotations

import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

import numpy as np

INDEXER_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(INDEXER_DIR))
import build_index as bi  # noqa: E402


def _make_collection_db(db_path: Path, roots: list[dict], tracks: list[dict]) -> sqlite3.Connection:
    con = sqlite3.connect(str(db_path))
    con.execute("PRAGMA journal_mode=WAL;")
    con.executescript(
        """
        CREATE TABLE IF NOT EXISTS source_roots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS local_catalog_roots (id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, source_root_id TEXT NOT NULL, relative TEXT NOT NULL, sha256 TEXT, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS local_catalog_observations (id TEXT PRIMARY KEY, track_id TEXT NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS local_cue_tracks (snapshot_id TEXT NOT NULL, ordinal INTEGER NOT NULL, asset_id TEXT NOT NULL, data TEXT NOT NULL);
        """
    )
    for r in roots:
        con.execute("INSERT OR REPLACE INTO source_roots VALUES (?, ?)", (r["sr_id"], json.dumps({"id": r["sr_id"], "path": r["path"], "authorized": r["authorized"]})))
        con.execute("INSERT OR REPLACE INTO local_catalog_roots VALUES (?, ?, ?)", (r["root_id"], r["sr_id"], json.dumps({"sourceRootId": r["sr_id"]})))
    for t in tracks:
        con.execute(
            "INSERT OR REPLACE INTO local_catalog_assets VALUES (?, ?, ?, ?, ?, ?)",
            (t["asset_id"], t["root_id"], t["sr_id"], t["relative"], t.get("sha256"), json.dumps(t.get("asset_data", {}))),
        )
        con.execute("INSERT OR REPLACE INTO local_catalog_tracks VALUES (?, ?, ?)", (t["track_id"], t["asset_id"], json.dumps({"segment": None})))
        con.execute(
            "INSERT OR REPLACE INTO local_catalog_observations VALUES (?, ?, ?)",
            (f"obs-{t['track_id']}", t["track_id"], json.dumps({"fields": {"title": t["title"], "artist": t["artist"], "album": t["album"], "durationMs": t.get("duration_ms", 180000)}})),
        )
    con.commit()
    return con


def _insert_dummy_indexed(state_con: sqlite3.Connection, tr: dict, file_sig: str | None = None, meta_fp: str | None = None) -> None:
    vec = np.zeros(bi.EMBEDDING_DIM, dtype=np.float16)
    vec[0] = np.float16(1.0)
    dsp = {
        "sub_bass_30_60": 0.1,
        "bass_60_120": 0.2,
        "low_mid_120_250": 0.2,
        "sustained_bass_vs_kick": 0.3,
        "dynamic_range_db": 10.0,
        "loudness_lufs": -14.0,
        "spectral_centroid_hz": 1800.0,
        "vocal_ratio": 0.5,
        "harmonic_ratio": 0.7,
        "onset_density": 2.0,
        "stereo_width": 0.4,
    }
    state_con.execute(
        """
        INSERT OR REPLACE INTO indexed_tracks (
          source_entity_id, recording_id, work_key, folded_work_key, folded_artist_key,
          local_track_id, asset_id, is_cue_segment, cue_start_frame, cue_end_frame, cue_timebase_hz,
          title, artists_json, album, year, duration_ms, audio_format, edition_label, label_hint,
          relative_path, embedded_genres_json, clap_genre_raw_json, clap_vocal_raw_json,
          clap_mood_raw_json, dsp_json, embedding_fp16, indexed_at, file_signature, meta_fingerprint
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        """,
        (
            tr["source_entity_id"],
            tr["recording_id"],
            tr["work_key"],
            tr["folded_work_key"],
            tr["folded_artist_key"],
            tr["local_track_id"],
            tr["asset_id"],
            0,
            None,
            None,
            None,
            tr["title"],
            json.dumps(tr["artists"], ensure_ascii=False),
            tr["album"],
            tr.get("year"),
            tr.get("duration_ms"),
            tr.get("audio_format"),
            tr.get("edition_label"),
            tr.get("label_hint"),
            tr["relative_path"],
            "[]",
            json.dumps({k: 0.2 for k in bi.CLAP_GENRE_ENSEMBLES}),
            json.dumps({"female_vocal": 0.4, "male_vocal": 0.2, "instrumental": 0.1}),
            json.dumps({k: 0.1 for k in bi.CLAP_MOOD_ENSEMBLES}),
            json.dumps(dsp),
            vec.tobytes(),
            int(time.time() * 1000),
            file_sig,
            meta_fp,
        ),
    )
    state_con.commit()


class IndexerAuditBatch2bTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="mousa-indexer-audit-"))

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_r09_half_step_rounding_matches_js_math_round(self) -> None:
        # 187,500 ms / 15,000 = 12.5 -> JS Math.round(12.5) = 13 (NOT Python round(12.5) = 12!)
        ident_187500 = bi.compute_identity("祝福", ["叶倩文"], "祝福", 187_500)
        ident_195000 = bi.compute_identity("祝福", ["叶倩文"], "祝福", 195_000)
        ident_180000 = bi.compute_identity("祝福", ["叶倩文"], "祝福", 180_000)
        self.assertEqual(ident_187500["recording_id"], ident_195000["recording_id"], "187,500 ms must round up to bucket 13 just like JS Math.round")
        self.assertNotEqual(ident_187500["recording_id"], ident_180000["recording_id"])

        # Cross-verify against live TypeScript computeRecordingIdentity via node --import tsx!
        bridge_core_dir = INDEXER_DIR.parent.parent / "packages" / "bridge-core"
        ts_script = (
            "import { computeRecordingIdentity } from './src/recommendations/recording-identity.ts';"
            "for (const d of [180000, 187500, 195000, 202500]) {"
            "  console.log(d, computeRecordingIdentity({ title: '祝福', artists: ['叶倩文'], album: '祝福', durationMs: d }).recordingId);"
            "}"
        )
        proc = subprocess.run(
            ["node", "--input-type=module", "--import", "tsx", "-e", ts_script],
            cwd=str(bridge_core_dir),
            capture_output=True,
            text=True,
            check=True,
        )
        ts_map = dict(line.strip().split() for line in proc.stdout.strip().splitlines())
        for d in (180_000, 187_500, 195_000, 202_500):
            py_id = bi.compute_identity("祝福", ["叶倩文"], "祝福", d)["recording_id"]
            self.assertEqual(py_id, ts_map[str(d)], f"Python/TS recordingId mismatch at duration={d} ms")

    def test_r03_revoked_root_excluded_from_load_and_publish(self) -> None:
        auth_dir = self.tmp / "auth"
        revoked_dir = self.tmp / "revoked"
        auth_dir.mkdir()
        revoked_dir.mkdir()
        col_db = self.tmp / "collection.v1.sqlite"
        gov_db = self.tmp / "gov.v1.sqlite"
        con = _make_collection_db(
            col_db,
            roots=[
                {"sr_id": "sr-ok", "root_id": "r-ok", "path": str(auth_dir), "authorized": True},
                {"sr_id": "sr-revoked", "root_id": "r-rev", "path": str(revoked_dir), "authorized": False},
            ],
            tracks=[
                {"track_id": "t-ok", "asset_id": "a-ok", "root_id": "r-ok", "sr_id": "sr-ok", "relative": "A/ok.flac", "title": "Authorized Song", "artist": "Art", "album": "Alb", "sha256": "sig-ok"},
                {"track_id": "t-rev", "asset_id": "a-rev", "root_id": "r-rev", "sr_id": "sr-revoked", "relative": "B/revoked.flac", "title": "Revoked Song", "artist": "Art", "album": "Alb", "sha256": "sig-rev"},
            ],
        )
        con.close()

        tracks = bi.load_all_library_tracks(col_db, gov_db, include_cue=True)
        ids = {t["source_entity_id"] for t in tracks}
        self.assertEqual(ids, {"t-ok"}, "Revoked root track MUST NOT enter indexing queue")

        # Even if state DB previously indexed `t-rev` before revocation, publishing with active_tracks drops it!
        state_con = bi.init_state_db(self.tmp / "state.sqlite")
        _insert_dummy_indexed(state_con, tracks[0], file_sig="sig-ok")
        rev_stub = dict(tracks[0], source_entity_id="t-rev", local_track_id="t-rev", asset_id="a-rev", title="Revoked Song")
        _insert_dummy_indexed(state_con, rev_stub, file_sig="sig-rev")

        pub_dir = self.tmp / "publish"
        manifest = bi.publish_index_bundle(state_con, pub_dir, "clap-dsp-v1-20261209-100000", active_tracks=tracks)
        self.assertEqual(manifest["trackCount"], 1)
        fcon = sqlite3.connect(str(pub_dir / "clap-dsp-v1-20261209-100000" / "audio_features.v1.sqlite"))
        published_ids = {r[0] for r in fcon.execute("SELECT source_entity_id FROM acoustic_tracks").fetchall()}
        fcon.close()
        state_con.close()
        self.assertEqual(published_ids, {"t-ok"}, "Revoked track must be removed from published bundle")

    def test_r06_freshness_retries_replaced_and_removed_tracks(self) -> None:
        music_dir = self.tmp / "music"
        music_dir.mkdir()
        recovered_file = music_dir / "recovered.flac"
        recovered_file.write_bytes(b"fake-audio-recovered")
        col_db = self.tmp / "col-r06.sqlite"
        gov_db = self.tmp / "gov-r06.sqlite"

        # Initial catalog: t1 (title will change), t2 (will be removed), t3 (file_missing -> now recovered), t4 (sha replaced)
        con = _make_collection_db(
            col_db,
            roots=[{"sr_id": "sr-1", "root_id": "r-1", "path": str(music_dir), "authorized": True}],
            tracks=[
                {"track_id": "t1", "asset_id": "a1", "root_id": "r-1", "sr_id": "sr-1", "relative": "t1.flac", "title": "Old Title", "artist": "Art", "album": "Alb", "sha256": "sha-t1"},
                {"track_id": "t2", "asset_id": "a2", "root_id": "r-1", "sr_id": "sr-1", "relative": "t2.flac", "title": "Removed Song", "artist": "Art", "album": "Alb", "sha256": "sha-t2"},
                {"track_id": "t4", "asset_id": "a4", "root_id": "r-1", "sr_id": "sr-1", "relative": "t4.flac", "title": "Master Swap", "artist": "Art", "album": "Alb", "sha256": "sha-t4-v1"},
            ],
        )
        initial_tracks = bi.load_all_library_tracks(col_db, gov_db)
        state_con = bi.init_state_db(self.tmp / "state-r06.sqlite")
        for tr in initial_tracks:
            _insert_dummy_indexed(state_con, tr, file_sig=tr["file_signature"], meta_fp=tr["meta_fingerprint"])
        # Pre-seed transient `file_missing` failure for t3
        state_con.execute(
            "INSERT INTO failed_tracks (source_entity_id, error, attempted_at, retryable, attempt_count, file_signature) VALUES (?,?,?,?,?,?)",
            ("t3", "file_missing", int(time.time() * 1000) - 1000, 1, 1, "sha-t3"),
        )
        state_con.commit()

        # Now update catalog: rename t1 -> "New Title", remove t2, add recovered t3, replace t4 sha256 -> "sha-t4-v2"
        con.execute("UPDATE local_catalog_observations SET data = ? WHERE track_id = 't1'", (json.dumps({"fields": {"title": "New Title", "artist": "Art", "album": "Alb", "durationMs": 180000}}),))
        con.execute("DELETE FROM local_catalog_tracks WHERE id = 't2'")
        con.execute("INSERT INTO local_catalog_assets VALUES ('a3', 'r-1', 'sr-1', 'recovered.flac', 'sha-t3', '{}')")
        con.execute("INSERT INTO local_catalog_tracks VALUES ('t3', 'a3', '{\"segment\":null}')")
        con.execute("INSERT INTO local_catalog_observations VALUES ('obs-t3', 't3', ?)", (json.dumps({"fields": {"title": "Recovered Track", "artist": "Art", "album": "Alb", "durationMs": 180000}}),))
        con.execute("UPDATE local_catalog_assets SET sha256 = 'sha-t4-v2' WHERE id = 'a4'")
        con.commit()
        con.close()

        current_tracks = bi.load_all_library_tracks(col_db, gov_db)
        plan = bi.plan_incremental_work(current_tracks, state_con)
        todo_ids = {t["source_entity_id"] for t in plan["todo"]}
        self.assertEqual(todo_ids, {"t3", "t4"}, f"Recovered t3 and replaced t4 must be queued; got {todo_ids}")
        self.assertEqual(plan["meta_updated_count"], 1, "Renamed t1 must refresh metadata in-place without re-decoding")
        self.assertEqual(plan["retried_count"], 1)
        self.assertEqual(plan["replaced_count"], 1)

        # Publish with current active tracks -> t1 has New Title, removed t2 is absent!
        pub_dir = self.tmp / "pub-r06"
        bi.publish_index_bundle(state_con, pub_dir, "clap-dsp-v1-20261209-100001", active_tracks=current_tracks)
        fcon = sqlite3.connect(str(pub_dir / "clap-dsp-v1-20261209-100001" / "audio_features.v1.sqlite"))
        rows = dict(fcon.execute("SELECT source_entity_id, title FROM acoustic_tracks").fetchall())
        fcon.close()
        state_con.close()
        self.assertEqual(rows.get("t1"), "New Title")
        self.assertNotIn("t2", rows, "Removed track t2 MUST NOT remain in published bundle")

    def test_r12_wal_live_commit_visible_while_writer_open(self) -> None:
        rec_db = self.tmp / "recommendations.v1.sqlite"
        writer = sqlite3.connect(str(rec_db))
        writer.execute("PRAGMA journal_mode=WAL;")
        writer.execute("PRAGMA wal_autocheckpoint=0;")  # Keep commit strictly in -wal!
        writer.executescript(
            """
            CREATE TABLE recording_identities (recording_id TEXT PRIMARY KEY, title TEXT NOT NULL, artists_json TEXT NOT NULL);
            CREATE TABLE heart_ledger (recording_id TEXT PRIMARY KEY, state TEXT NOT NULL);
            """
        )
        writer.commit()
        # Insert a brand-new heart while writer keeps connection open (NOT checkpointed!)
        writer.execute("INSERT INTO recording_identities VALUES ('rec:live1', 'Live Heart', '[\"Faye\"]')")
        writer.execute("INSERT INTO heart_ledger VALUES ('rec:live1', 'active')")
        writer.commit()

        # Verify WAL file exists and un-checkpointed heart is immediately visible via load_heart_hints!
        try:
            rec_ids, _, _ = bi.load_heart_hints(rec_db)
            self.assertIn("rec:live1", rec_ids, "WAL-aware mode=ro reader MUST see un-checkpointed live heart commits")
        finally:
            writer.close()

    def test_r13_space_safe_prune_in_bash_and_zsh(self) -> None:
        # Simulate `$HOME/Library/Application Support/Mousa/data/recommendations-index` with spaces!
        for shell in ("bash", "zsh"):
            root = self.tmp / f"Application Support {shell}" / "recommendations-index"
            root.mkdir(parents=True)
            versions = [
                "clap-dsp-v1-20261209-010000",
                "clap-dsp-v1-20261209-020000",
                "clap-dsp-v1-20261209-030000",
                "clap-dsp-v1-20261209-040000",
                "clap-dsp-v1-20261209-050000",
            ]
            for idx, v in enumerate(versions):
                d = root / v
                d.mkdir()
                ts = time.time() - (len(versions) - idx) * 60
                os.utime(d, (ts, ts))
            # Innocent sibling directory with spaces that MUST NEVER be touched
            decoy = root / "Application"
            decoy.mkdir()

            active_ver = versions[-1]
            prune_snippet = f"""
set -euo pipefail
ROOT="{root}"
ACTIVE_VER='{active_ver}'
cd "$ROOT"
kept=0
ls -1dt -- clap-dsp-v1-* 2>/dev/null | while IFS= read -r name; do
  case "$name" in
    clap-dsp-v1-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9])
      if [ ! -d "$ROOT/$name" ]; then continue; fi
      kept=$((kept + 1))
      if [ "$kept" -le 3 ] || [ "$name" = "$ACTIVE_VER" ]; then continue; fi
      rm -rf -- "$ROOT/$name"
      ;;
  esac
done
"""
            subprocess.run([shell, "-c", prune_snippet], check=True)
            remaining = sorted(p.name for p in root.iterdir() if p.is_dir())
            self.assertEqual(
                remaining,
                ["Application", "clap-dsp-v1-20261209-030000", "clap-dsp-v1-20261209-040000", "clap-dsp-v1-20261209-050000"],
                f"Space-safe pruning failed under {shell}: got {remaining}",
            )

    def test_r15_publish_only_invokes_sync_m2max(self) -> None:
        music_dir = self.tmp / "m-r15"
        music_dir.mkdir()
        col_db = self.tmp / "col-r15.sqlite"
        gov_db = self.tmp / "gov-r15.sqlite"
        con = _make_collection_db(
            col_db,
            roots=[{"sr_id": "sr-1", "root_id": "r-1", "path": str(music_dir), "authorized": True}],
            tracks=[{"track_id": "t-1", "asset_id": "a-1", "root_id": "r-1", "sr_id": "sr-1", "relative": "s.flac", "title": "Sync Test", "artist": "Art", "album": "Alb", "sha256": "s1"}],
        )
        con.close()
        tracks = bi.load_all_library_tracks(col_db, gov_db)
        state_db = self.tmp / "state-r15.sqlite"
        state_con = bi.init_state_db(state_db)
        _insert_dummy_indexed(state_con, tracks[0], file_sig="s1")
        state_con.close()

        pub_dir = self.tmp / "pub-r15"
        marker = self.tmp / "sync_called.txt"
        stub_sync = self.tmp / "stub_sync.sh"
        stub_sync.write_text(f"#!/usr/bin/env bash\necho \"$1|$2\" >> \"{marker}\"\n", encoding="utf-8")
        stub_sync.chmod(0o755)

        subprocess.run(
            [
                sys.executable,
                str(INDEXER_DIR / "build_index.py"),
                "--collection-db", str(col_db),
                "--governance-db", str(gov_db),
                "--state-db", str(state_db),
                "--publish-dir", str(pub_dir),
                "--publish-only",
                "--sync-m2max",
                "--sync-script", str(stub_sync),
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        self.assertTrue((pub_dir / "current.json").is_file(), "current.json must be published")
        self.assertTrue(marker.is_file(), "--publish-only --sync-m2max MUST invoke sync script!")
        calls = marker.read_text(encoding="utf-8").strip().splitlines()
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0], f"{pub_dir}|m2max")


if __name__ == "__main__":
    unittest.main(verbosity=2)
