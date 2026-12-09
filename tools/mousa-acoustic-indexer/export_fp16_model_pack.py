#!/usr/bin/env python3
"""
Mousa 7.1 FP16 Dual-Tower (Audio + Text) CoreML Model Pack Exporter.

Exports HuggingFace `laion/larger_clap_music_and_speech` (776 MB FP32 PyTorch) into a
portable, zero-Python-runtime ~388 MB FP16 CoreML model pack:
  - clap_audio_fp16.mlpackage   (~138 MB, HTSAT audio encoder + projection + L2 norm)
  - clap_text_fp16.mlpackage    (~251 MB, RoBERTa text encoder + projection + L2 norm)
  - mel_filterbank_513x64.f32   (131 KB, exact ClapFeatureExtractor.mel_filters_slaney)
  - tokenizer/vocab.json & tokenizer/merges.txt (exact RoBERTa BPE for Swift native runtime)
  - dual_axis_prototypes.json & .f32 (~160 KB, 9 primary x 55 sub-genres + vocal + mood embeddings)
  - manifest.json (SHA-256 checksums + verified numerical equivalence cosines vs FP32)

Usage:
  python3 export_fp16_model_pack.py \
    --hf-snapshot /path/to/hf/snapshot \
    --out-dir /path/to/clap-music-speech-fp16-v1 \
    [--zip-out /path/to/clap-music-speech-fp16-v1.mousa-model]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Dict, List, Tuple

import coremltools as ct
import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F
from transformers import ClapModel, ClapProcessor


DEFAULT_HF_SNAPSHOT = (
    "/Volumes/LifeWeave/Developer/CommandLine/models/huggingface/hub/"
    "models--laion--larger_clap_music_and_speech/snapshots/"
    "195c3a3e68faebb3e2088b9a79e79b43ddbda76b"
)

# 9 Primary Genres x 55 Sub-Genres + Vocal & Mood CLAP English prototype prompts
PRIMARY_GENRE_PROMPTS: List[Tuple[str, str]] = [
    ("pop", "pop music vocal song melodic mainstream chorus"),
    ("classical", "classical orchestral symphony chamber piano violin acoustic art music"),
    ("jazz", "jazz music saxophone upright bass swing improvisation quartet"),
    ("rock", "rock music electric guitar drums bass band energetic"),
    ("rnb_soul_blues", "rhythm and blues soul blues warm emotional groove vocal"),
    ("folk_country_world", "acoustic folk guitar country world traditional ethnic music"),
    ("instrumental_newage_electronic", "instrumental ambient new age electronic synthesizer atmospheric"),
    ("soundtrack_stage", "cinematic film score movie soundtrack orchestral drama musical stage"),
    ("hiphop_rap", "hip hop rap rhythmic beat drums spoken rhyming vocal"),
]

SUB_GENRE_PROMPTS: List[Tuple[str, str, str]] = [
    # pop (8)
    ("pop", "mainstream_pop", "mainstream contemporary pop ballad song"),
    ("pop", "classic_oldies", "classic vintage retro golden oldies pop song"),
    ("pop", "audiophile_vocal", "audiophile hi-fi reference intimate clear vocal recording"),
    ("pop", "city_pop_retro", "1980s japanese city pop retro funky synth pop"),
    ("pop", "dance_synth_pop", "upbeat dance synth pop electronic club rhythm"),
    ("pop", "indie_pop", "indie pop dreamy lo-fi alternative melodic band"),
    ("pop", "acg_idol", "japanese anime theme song bright energetic j-pop"),
    ("pop", "pop_ballad", "slow emotional piano strings romantic pop ballad"),
    # classical (9)
    ("classical", "symphony_orchestral", "full symphony orchestra classical symphonic movement"),
    ("classical", "concerto", "classical solo concerto with orchestra accompaniment"),
    ("classical", "chamber", "classical chamber music string quartet trio intimate"),
    ("classical", "solo_piano", "classical solo grand piano sonata nocturne recital"),
    ("classical", "solo_strings", "classical solo violin cello strings acoustic recital"),
    ("classical", "baroque_early", "baroque early classical harpsichord chamber strings"),
    ("classical", "opera_choral", "classical opera soprano tenor vocal choir chorus"),
    ("classical", "modern_classical", "contemporary minimalist modern classical piano strings"),
    ("classical", "classical_guitar_harp", "solo classical nylon guitar or concert harp music"),
    # jazz (7)
    ("jazz", "vocal_jazz", "intimate female or male vocal jazz standard piano trio"),
    ("jazz", "cool_hard_bop", "cool jazz bebop hard bop trumpet saxophone quartet"),
    ("jazz", "smooth_contemporary_jazz", "smooth contemporary mellow lounge saxophone jazz"),
    ("jazz", "big_band_swing", "big band swing jazz brass horn section upbeat"),
    ("jazz", "jazz_fusion", "electric jazz fusion funk bass drums virtuoso"),
    ("jazz", "bossa_latin_jazz", "bossa nova latin jazz nylon guitar gentle percussion"),
    ("jazz", "piano_trio_instrumental", "acoustic jazz piano trio upright bass brushed drums"),
    # rock (7)
    ("rock", "classic_rock", "classic 70s 80s rock electric guitar anthem"),
    ("rock", "hard_rock", "hard rock distorted overdrive electric guitar powerful drums"),
    ("rock", "heavy_metal", "heavy metal aggressive fast guitar riffs double bass drums"),
    ("rock", "progressive_art_rock", "progressive art rock complex arrangement atmospheric guitar synth"),
    ("rock", "alternative_indie_rock", "alternative indie rock raw guitar band vocals"),
    ("rock", "punk_post_punk", "fast raw punk post punk driving bass guitar"),
    ("rock", "soft_folk_rock", "soft rock acoustic electric melodic folk rock band"),
    # rnb_soul_blues (6)
    ("rnb_soul_blues", "rnb", "contemporary r&b smooth groove soulful vocals"),
    ("rnb_soul_blues", "soul", "classic soul motown warm expressive vocals horn section"),
    ("rnb_soul_blues", "neo_soul", "neo soul laid back warm rhodes electric piano groove"),
    ("rnb_soul_blues", "blues", "electric or acoustic blues guitar soulful gritty vocal"),
    ("rnb_soul_blues", "funk", "funk slap bass rhythmic guitar groovy upbeat"),
    ("rnb_soul_blues", "gospel", "gospel uplifting vocal harmony organ choir"),
    # folk_country_world (6)
    ("folk_country_world", "chinese_traditional", "chinese traditional guzheng erhu pipa bamboo flute folk music"),
    ("folk_country_world", "contemporary_folk", "singer songwriter acoustic guitar intimate folk song"),
    ("folk_country_world", "country", "country acoustic guitar steel guitar warm vocal"),
    ("folk_country_world", "celtic_european_folk", "celtic irish european traditional fiddle harp folk"),
    ("folk_country_world", "latin_flamenco", "spanish flamenco acoustic guitar latin percussion"),
    ("folk_country_world", "world_ethnic", "world music traditional ethnic percussion flute instruments"),
    # instrumental_newage_electronic (5)
    ("instrumental_newage_electronic", "new_age", "peaceful new age healing meditative piano synth"),
    ("instrumental_newage_electronic", "ambient_chillout", "ambient chillout atmospheric slow electronic pads"),
    ("instrumental_newage_electronic", "downtempo_trip_hop", "downtempo trip hop deep bass moody electronic beat"),
    ("instrumental_newage_electronic", "house_techno_trance", "electronic house techno trance club four-on-the-floor beat"),
    ("instrumental_newage_electronic", "synthwave_edm", "retro synthwave analog synthesizer electronic dance"),
    # soundtrack_stage (4)
    ("soundtrack_stage", "film_score", "epic cinematic movie score film soundtrack orchestral"),
    ("soundtrack_stage", "tv_anime_ost", "television drama or anime original soundtrack theme"),
    ("soundtrack_stage", "game_soundtrack", "video game background orchestral electronic soundtrack"),
    ("soundtrack_stage", "musical_theatre", "broadway musical theatre dramatic stage singing"),
    # hiphop_rap (3)
    ("hiphop_rap", "boom_bap_old_school", "old school boom bap classic hip hop rap beat"),
    ("hiphop_rap", "trap_modern_rap", "modern trap hip hop 808 sub bass hi-hats rap"),
    ("hiphop_rap", "jazz_hop_lofi", "lo-fi jazz hip hop chill dusty vinyl beats"),
]

VOCAL_PROMPTS: List[Tuple[str, str]] = [
    ("female_vocal", "clear expressive solo female singing voice lead vocal"),
    ("male_vocal", "rich warm solo male singing voice lead vocal"),
    ("instrumental", "purely instrumental music with no singing and no human vocals"),
    ("choir_duet", "vocal duet chorus choir harmony multiple singers"),
]

MOOD_PROMPTS: List[Tuple[str, str]] = [
    ("深夜微醺", "late night intimate warm mellow lounge relaxed quiet"),
    ("温暖治愈", "warm tender gentle healing comforting acoustic ballad"),
    ("发烧试音", "audiophile reference studio hi-fi crystal clear dynamic recording"),
    ("恢弘壮阔", "epic grand majestic sweeping cinematic wide orchestral"),
    ("忧郁抒情", "melancholic emotional sad bittersweet nostalgic slow melody"),
    ("律动欢快", "upbeat groovy joyful energetic rhythmic danceable"),
]


class ClapAudioTowerWrapper(nn.Module):
    def __init__(self, model: ClapModel):
        super().__init__()
        self.audio_model = model.audio_model
        self.audio_projection = model.audio_projection
        # Exact linear operator for 1D bicubic resize (1001 -> 1024, align_corners=True),
        # avoiding CoreML's missing upsample_bicubic2d converter with <1e-6 precision!
        eye = torch.eye(1001, dtype=torch.float32).unsqueeze(0).unsqueeze(-1)  # (1, 1001, 1001, 1) -> run column-wise
        eye = torch.eye(1001, dtype=torch.float32).reshape(1, 1001, 1001, 1)
        bicubic_w = F.interpolate(eye, size=(1024, 1), mode="bicubic", align_corners=True)
        # bicubic_w[0, j, i, 0] is response at output row i to impulse at input row j -> shape (1024, 1001)
        self.register_buffer("bicubic_time_w", bicubic_w[0, :, :, 0].transpose(0, 1).contiguous())

    def forward(self, input_features: torch.Tensor) -> torch.Tensor:
        enc = self.audio_model.audio_encoder
        orig_reshape = enc.reshape_mel2img

        def coreml_reshape_mel2img(normalized_input_features: torch.Tensor) -> torch.Tensor:
            # normalized_input_features: (B, 1, 1001, 64)
            x = torch.matmul(self.bicubic_time_w, normalized_input_features)  # (B, 1, 1024, 64)
            batch, channels, time_len, freq = x.shape
            fr = enc.freq_ratio
            x = x.reshape(batch, channels * fr, time_len // fr, freq)
            x = x.permute(0, 1, 3, 2).contiguous()
            x = x.reshape(batch, channels, freq * fr, time_len // fr)
            return x

        enc.reshape_mel2img = coreml_reshape_mel2img
        try:
            out = self.audio_model(input_features=input_features, is_longer=None)
        finally:
            enc.reshape_mel2img = orig_reshape
        pooled = out.pooler_output
        proj = self.audio_projection(pooled)
        return F.normalize(proj, p=2, dim=-1)


class ClapTextTowerWrapper(nn.Module):
    def __init__(self, model: ClapModel):
        super().__init__()
        self.text_model = model.text_model
        self.text_projection = model.text_projection
        self.pad_id = int(model.config.text_config.pad_token_id)

    def forward(self, input_ids: torch.Tensor, attention_mask: torch.Tensor) -> torch.Tensor:
        # Compute explicit RoBERTa position_ids & token_type_ids without calling aten.new_ones
        mask_int = (input_ids != self.pad_id).to(torch.int64)
        position_ids = (torch.cumsum(mask_int, dim=1) * mask_int) + self.pad_id
        token_type_ids = torch.zeros_like(input_ids, dtype=torch.int64)
        out = self.text_model(
            input_ids=input_ids.to(torch.int64),
            attention_mask=attention_mask.to(torch.int64),
            token_type_ids=token_type_ids,
            position_ids=position_ids,
        )
        pooled = out.pooler_output
        proj = self.text_projection(pooled)
        return F.normalize(proj, p=2, dim=-1)


def dir_size_bytes(path: Path) -> int:
    if path.is_file():
        return path.stat().st_size
    total = 0
    for p in path.rglob("*"):
        if p.is_file():
            total += p.stat().st_size
    return total


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def sha256_tree(root: Path) -> str:
    if root.is_file():
        return sha256_file(root)
    h = hashlib.sha256()
    for p in sorted(root.rglob("*")):
        if p.is_file():
            rel = p.relative_to(root).as_posix()
            h.update(rel.encode("utf-8"))
            h.update(b"\0")
            h.update(sha256_file(p).encode("ascii"))
            h.update(b"\n")
    return h.hexdigest()


def cosine_sim(a: np.ndarray, b: np.ndarray) -> float:
    a = a.reshape(-1).astype(np.float64)
    b = b.reshape(-1).astype(np.float64)
    denom = float(np.linalg.norm(a) * np.linalg.norm(b))
    return float(np.dot(a, b) / max(denom, 1e-12))


def main() -> int:
    parser = argparse.ArgumentParser(description="Export CLAP FP16 Dual-Tower CoreML Model Pack")
    parser.add_argument("--hf-snapshot", default=DEFAULT_HF_SNAPSHOT)
    parser.add_argument("--out-dir", required=True)
    parser.add_argument("--zip-out", default="")
    args = parser.parse_args()

    t0 = time.time()
    snap = Path(args.hf_snapshot)
    out_dir = Path(args.out_dir)
    if out_dir.exists():
        shutil.rmtree(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    print(f"[1/6] Loading HuggingFace CLAP snapshot from {snap} ...", flush=True)
    processor = ClapProcessor.from_pretrained(str(snap), local_files_only=True)
    model = ClapModel.from_pretrained(str(snap), local_files_only=True)
    model.eval()
    for p in model.parameters():
        p.requires_grad_(False)

    # 2. Export exact Slaney Mel filterbank (513 x 64 float32) & RoBERTa tokenizer files
    print("[2/6] Exporting exact Mel filterbank (513x64 float32) and RoBERTa BPE tokenizer ...", flush=True)
    mel_slaney = np.asarray(processor.feature_extractor.mel_filters_slaney, dtype=np.float32)
    assert mel_slaney.shape == (513, 64), f"Unexpected mel_filters_slaney shape: {mel_slaney.shape}"
    mel_path = out_dir / "mel_filterbank_513x64.f32"
    mel_slaney.tofile(mel_path)

    tok_dir = out_dir / "tokenizer"
    tok_dir.mkdir(parents=True, exist_ok=True)
    for fname in ("vocab.json", "merges.txt"):
        src = snap / fname
        if src.exists():
            shutil.copy2(src, tok_dir / fname)
        else:
            processor.tokenizer.save_vocabulary(str(tok_dir))
            break

    # 3. Export precomputed Dual-Axis 9x55 + Vocal + Mood prototypes using FP32 Text Tower
    print("[3/6] Computing Dual-Axis 9x55 Genre / Vocal / Mood text prototypes (FP32) ...", flush=True)
    text_wrapper = ClapTextTowerWrapper(model).eval()
    proto_meta: List[Dict[str, str]] = []
    proto_texts: List[str] = []

    for code, prompt in PRIMARY_GENRE_PROMPTS:
        proto_meta.append({"kind": "primary_genre", "code": code, "parent": code, "prompt": prompt})
        proto_texts.append(prompt)
    for parent, code, prompt in SUB_GENRE_PROMPTS:
        proto_meta.append({"kind": "sub_genre", "code": code, "parent": parent, "prompt": prompt})
        proto_texts.append(prompt)
    for code, prompt in VOCAL_PROMPTS:
        proto_meta.append({"kind": "vocal", "code": code, "parent": "vocal", "prompt": prompt})
        proto_texts.append(prompt)
    for code, prompt in MOOD_PROMPTS:
        proto_meta.append({"kind": "mood", "code": code, "parent": "mood", "prompt": prompt})
        proto_texts.append(prompt)

    with torch.no_grad():
        tok_batch = processor.tokenizer(
            proto_texts, padding="max_length", truncation=True, max_length=77, return_tensors="pt"
        )
        proto_embs = text_wrapper(tok_batch["input_ids"], tok_batch["attention_mask"]).cpu().numpy().astype(np.float32)

    assert proto_embs.shape == (len(proto_meta), 512)
    proto_bin_path = out_dir / "dual_axis_prototypes.f32"
    proto_embs.tofile(proto_bin_path)
    proto_json_path = out_dir / "dual_axis_prototypes.json"
    proto_json_path.write_text(
        json.dumps({"count": len(proto_meta), "dim": 512, "items": proto_meta}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )

    # 4. Trace & Convert Audio Tower -> CoreML FP16 .mlpackage
    print("[4/6] Tracing & converting Audio Tower -> CoreML FP16 (clap_audio_fp16.mlpackage) ...", flush=True)
    audio_wrapper = ClapAudioTowerWrapper(model).eval()
    rng = np.random.default_rng(42)
    # Build realistic synthetic 10s 48kHz waveform (chord + sub-bass) -> exact ClapFeatureExtractor spectrogram
    t_sec = np.linspace(0.0, 10.0, 480000, endpoint=False, dtype=np.float32)
    synth_wav = (
        0.35 * np.sin(2 * np.pi * 55.0 * t_sec)
        + 0.25 * np.sin(2 * np.pi * 220.0 * t_sec)
        + 0.15 * np.sin(2 * np.pi * 660.0 * t_sec)
        + 0.03 * rng.standard_normal(480000).astype(np.float32)
    )
    sample_audio_inputs = processor(audio=[synth_wav], sampling_rate=48000, return_tensors="pt")
    sample_mel = sample_audio_inputs["input_features"].float()
    assert tuple(sample_mel.shape) == (1, 1, 1001, 64), f"Unexpected audio input shape: {sample_mel.shape}"

    with torch.no_grad():
        # Reference from UNPATCHED original PyTorch FP32 Audio Tower (with true bicubic2d)
        ref_out = model.audio_model(input_features=sample_mel, is_longer=None)
        ref_audio_emb = F.normalize(model.audio_projection(ref_out.pooler_output), p=2, dim=-1).cpu().numpy()
        exported_audio = torch.export.export(audio_wrapper, (sample_mel,)).run_decompositions({})

    audio_mlmodel = ct.convert(
        exported_audio,
        convert_to="mlprogram",
        inputs=[ct.TensorType(name="input_features", shape=(1, 1, 1001, 64), dtype=np.float32)],
        outputs=[ct.TensorType(name="audio_embedding", dtype=np.float32)],
        compute_precision=ct.precision.FLOAT16,
        minimum_deployment_target=ct.target.macOS13,
    )
    audio_pkg = out_dir / "clap_audio_fp16.mlpackage"
    audio_mlmodel.save(str(audio_pkg))

    # Numerical check: CoreML FP16 vs unpatched PyTorch FP32 Audio Tower
    audio_pred = audio_mlmodel.predict({"input_features": sample_mel.numpy()})["audio_embedding"]
    audio_cos = cosine_sim(ref_audio_emb, audio_pred)
    audio_max_err = float(np.max(np.abs(ref_audio_emb - audio_pred)))
    print(f"    Audio Tower FP16 vs FP32: cosine={audio_cos:.7f}, max_abs_diff={audio_max_err:.6f}", flush=True)
    assert audio_cos >= 0.999, f"Audio Tower numerical drift too large: {audio_cos}"

    # 5. Export & Convert Text Tower -> CoreML FP16 .mlpackage
    print("[5/6] Exporting & converting Text Tower -> CoreML FP16 (clap_text_fp16.mlpackage) ...", flush=True)
    sample_text_enc = processor.tokenizer(
        ["late night intimate warm female vocal jazz"],
        padding="max_length",
        truncation=True,
        max_length=77,
        return_tensors="pt",
    )
    sample_ids = sample_text_enc["input_ids"].to(torch.int32)
    sample_mask = sample_text_enc["attention_mask"].to(torch.int32)

    with torch.no_grad():
        ref_out_text = model.text_model(input_ids=sample_ids.long(), attention_mask=sample_mask.long())
        ref_text_emb = F.normalize(model.text_projection(ref_out_text.pooler_output), p=2, dim=-1).cpu().numpy()
        exported_text = torch.export.export(text_wrapper, (sample_ids, sample_mask)).run_decompositions(
            torch._decomp.core_aten_decompositions()
        )

    text_mlmodel = ct.convert(
        exported_text,
        convert_to="mlprogram",
        inputs=[
            ct.TensorType(name="input_ids", shape=(1, 77), dtype=np.int32),
            ct.TensorType(name="attention_mask", shape=(1, 77), dtype=np.int32),
        ],
        outputs=[ct.TensorType(name="text_embedding", dtype=np.float32)],
        compute_precision=ct.precision.FLOAT16,
        minimum_deployment_target=ct.target.macOS13,
    )
    text_pkg = out_dir / "clap_text_fp16.mlpackage"
    text_mlmodel.save(str(text_pkg))

    # Numerical check: CoreML FP16 vs PyTorch FP32 Text Tower
    text_pred = text_mlmodel.predict(
        {"input_ids": sample_ids.numpy(), "attention_mask": sample_mask.numpy()}
    )["text_embedding"]
    text_cos = cosine_sim(ref_text_emb, text_pred)
    text_max_err = float(np.max(np.abs(ref_text_emb - text_pred)))
    print(f"    Text Tower  FP16 vs FP32: cosine={text_cos:.7f}, max_abs_diff={text_max_err:.6f}", flush=True)
    assert text_cos >= 0.999, f"Text Tower numerical drift too large: {text_cos}"

    # 6. Write manifest.json with SHA-256 digests and exact sizes
    print("[6/6] Computing SHA-256 digests and writing manifest.json ...", flush=True)
    audio_bytes = dir_size_bytes(audio_pkg)
    text_bytes = dir_size_bytes(text_pkg)
    total_bytes = dir_size_bytes(out_dir)

    sha_map = {
        "mel_filterbank_513x64.f32": sha256_file(mel_path),
        "dual_axis_prototypes.f32": sha256_file(proto_bin_path),
        "dual_axis_prototypes.json": sha256_file(proto_json_path),
        "tokenizer/vocab.json": sha256_file(tok_dir / "vocab.json"),
        "tokenizer/merges.txt": sha256_file(tok_dir / "merges.txt"),
    }
    tree_sha_map = {
        "clap_audio_fp16.mlpackage": sha256_tree(audio_pkg),
        "clap_text_fp16.mlpackage": sha256_tree(text_pkg),
    }

    manifest = {
        "schemaVersion": 1,
        "modelId": "clap-music-speech-fp16-v1",
        "displayName": "CLAP Music+Speech 完整双塔 (FP16 CoreML)",
        "sourceModel": "laion/larger_clap_music_and_speech",
        "precision": "fp16",
        "format": "coreml-fp16",
        "hasAudioTower": True,
        "hasTextTower": True,
        "audioTowerFile": "clap_audio_fp16.mlpackage",
        "textTowerFile": "clap_text_fp16.mlpackage",
        "prototypesFile": "dual_axis_prototypes.f32",
        "prototypesMetaFile": "dual_axis_prototypes.json",
        "melFilterbankFile": "mel_filterbank_513x64.f32",
        "tokenizerDir": "tokenizer",
        "audioTowerBytes": audio_bytes,
        "textTowerBytes": text_bytes,
        "totalSizeBytes": total_bytes,
        "sha256": sha_map,
        "treeSha256": tree_sha_map,
        "verification": {
            "audioCosineVsFp32": round(audio_cos, 7),
            "audioMaxAbsDiff": round(audio_max_err, 6),
            "textCosineVsFp32": round(text_cos, 7),
            "textMaxAbsDiff": round(text_max_err, 6),
            "prototypeCount": len(proto_meta),
            "verifiedAt": int(time.time() * 1000),
        },
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")

    if args.zip_out:
        zip_path = Path(args.zip_out)
        zip_path.parent.mkdir(parents=True, exist_ok=True)
        if zip_path.exists():
            zip_path.unlink()
        print(f"    Packaging portable .mousa-model archive -> {zip_path} ...", flush=True)
        subprocess.run(
            ["/usr/bin/ditto", "-c", "-k", "--sequesterRsrc", str(out_dir), str(zip_path)],
            check=True,
        )

    elapsed = time.time() - t0
    print(
        f"DONE in {elapsed:.1f}s | Audio={audio_bytes/1e6:.1f} MB | Text={text_bytes/1e6:.1f} MB | "
        f"Total={total_bytes/1e6:.1f} MB | AudioCos={audio_cos:.6f} | TextCos={text_cos:.6f}",
        flush=True,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
