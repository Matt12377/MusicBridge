#!/usr/bin/env python3
"""
Mousa M5 Ultra Offline Acoustic Embedding & 4-Signal Genre Index Factory.

Guardrails:
- Strictly READ-ONLY (`mode=ro`, `PRAGMA query_only=ON`) on collection.v1.sqlite, library-governance.v1.sqlite,
  and recommendations.v1.sqlite (WAL-aware so live commits are immediately visible). NEVER modifies NAS files or existing Mousa databases.
- Runs solely on M5 Ultra (`nice -n 15`, max 4 concurrent NAS SMB ffmpeg workers, MPS single model,
  0 resident memory after exit). NEVER touches DGX.
- Produces an immutable versioned bundle:
    <publish_dir>/<version>/manifest.json
    <publish_dir>/<version>/embeddings_fp16.bin   (row-major float16 [N, 512], L2-normalized)
    <publish_dir>/<version>/audio_features.v1.sqlite
  and atomically switches `<publish_dir>/current.json` via tmp+rename.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import math
import os
import random
import re
import shutil
import sqlite3
import subprocess
import time
import unicodedata
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

import numpy as np
try:
    import mutagen
except ImportError:  # pragma: no cover - optional for publish-only / lightweight tests
    mutagen = None  # type: ignore[assignment]
try:
    import torch
    from transformers import ClapModel, ClapProcessor
except ImportError:  # pragma: no cover - loaded only when encoding audio
    torch = None  # type: ignore[assignment]
    ClapModel = None  # type: ignore[assignment]
    ClapProcessor = None  # type: ignore[assignment]


MODEL_ID = "laion/larger_clap_music_and_speech"
SAMPLE_RATE = 48_000
SLICE_SEC = 10.0
SLICE_RATIOS = (0.22, 0.50, 0.76)
EMBEDDING_DIM = 512

DEFAULT_COLLECTION_DB = Path.home() / "Library/Application Support/Mousa/data/collection.v1.sqlite"
DEFAULT_GOVERNANCE_DB = Path.home() / "Library/Application Support/Mousa/data/library-governance.v1.sqlite"
DEFAULT_RECOMMENDATIONS_DB = Path.home() / "Library/Application Support/Mousa/data/recommendations.v1.sqlite"
DEFAULT_STATE_DB = Path("/Volumes/LifeWeave/Developer/CommandLine/mousa-acoustic-state/factory.v1.sqlite")
DEFAULT_PUBLISH_DIR = Path.home() / "Library/Application Support/Mousa/data/recommendations-index"
DEFAULT_HF_HOME = Path("/Volumes/LifeWeave/Developer/CommandLine/models/huggingface")


# ---------------------------------------------------------------------------
# 1. Canonical Recording Identity (matches bridge-core/recording-identity.ts)
# ---------------------------------------------------------------------------

TRAD_TO_SIMP = {
    "陳": "陈", "張": "张", "學": "学", "國": "国", "榮": "荣", "譚": "谭", "詠": "咏", "劉": "刘",
    "華": "华", "鄧": "邓", "麗": "丽", "鳳": "凤", "飛": "飞", "費": "费", "羅": "罗", "齊": "齐",
    "趙": "赵", "傳": "传", "龍": "龙", "飄": "飘", "韓": "韩", "寶": "宝", "儀": "仪", "葦": "苇",
    "孫": "孙", "倫": "伦", "蕭": "萧", "亞": "亚", "軒": "轩", "靜": "静", "楊": "杨", "冪": "幂",
    "嬅": "嬅", "兒": "儿", "謝": "谢", "鋒": "锋", "許": "许", "漢": "汉", "關": "关", "蘇": "苏",
    "鄭": "郑", "呂": "吕", "黃": "黄", "凱": "凯", "鄺": "邝", "雲": "云", "偉": "伟", "傑": "杰",
    "強": "强", "嫻": "娴", "憶": "忆", "蓮": "莲", "艷": "艳", "葉": "叶", "盧": "卢", "區": "区",
    "達": "达", "鍾": "钟", "鎮": "镇", "濤": "涛", "溫": "温", "衛": "卫", "蘭": "兰", "麥": "麦",
    "吳": "吴", "藍": "蓝", "連": "连", "詩": "诗", "謙": "谦", "粵": "粤", "語": "语", "臺": "台",
    "灣": "湾", "樂": "乐", "團": "团", "隊": "队", "廣": "广", "綺": "绮", "貞": "贞", "懸": "悬",
    "嶽": "岳", "曉": "晓", "萬": "万", "瑩": "莹", "潔": "洁", "嵐": "岚", "濱": "滨", "倉": "仓",
    "聖": "圣", "澤": "泽", "讓": "让", "師": "师", "風": "风", "東": "东", "時": "时", "彈": "弹",
    "權": "权", "勳": "勋", "瓔": "璎", "鵬": "鹏", "瑪": "玛", "樹": "树", "鈞": "钧", "竇": "窦",
    "紅": "红", "歡": "欢", "鈺": "钰", "靚": "靓", "穎": "颖", "彥": "彦", "瀧": "泷", "倩": "倩",
    "蒨": "倩", "蕙": "蕙", "傷": "伤", "淚": "泪", "夢": "梦", "愛": "爱", "戀": "恋", "歲": "岁",
    "獨": "独", "聽": "听", "聲": "声", "響": "响", "雙": "双", "勁": "劲", "館": "馆", "巡": "巡",
    "迴": "回", "單": "单", "親": "亲", "緣": "缘", "離": "离", "淺": "浅", "樹": "树", "駒": "驹",
    "演": "演", "唱": "唱", "會": "会", "實": "实", "況": "况", "發": "发", "燒": "烧", "試": "试",
    "碟": "碟", "膠": "胶", "錄": "录", "專": "专", "輯": "辑", "選": "选", "經": "经", "舊": "旧",
}

def fold_trad(text: str) -> str:
    return "".join(TRAD_TO_SIMP.get(ch, ch) for ch in text)

RECORDING_VERSION_PATTERNS = [
    ("live", re.compile(r"(?:\blive\b|现场|演唱會|演唱会|实况|unplugged)", re.I)),
    ("remix", re.compile(r"(?:\bremix\b|\bmix\b|混音|\bdj\b)", re.I)),
    ("instrumental", re.compile(r"(?:\binstrumental\b|\bkaraoke\b|\bbacking\b|纯音乐|伴奏|演奏版|卡拉ok)", re.I)),
    ("cover", re.compile(r"(?:\bcover\b|翻唱)", re.I)),
    ("demo", re.compile(r"(?:\bdemo\b|演示版|小样)", re.I)),
    ("acoustic", re.compile(r"(?:\bacoustic\b|原声版|木吉他版)", re.I)),
    ("cantonese", re.compile(r"(?:粤语|粵語|\bcantonese\b|\byue\b)", re.I)),
    ("mandarin", re.compile(r"(?:国语|國語|\bmandarin\b|\bputonghua\b)", re.I)),
    ("english", re.compile(r"(?:英语版|英文版|\benglish\s+ver)", re.I)),
    ("japanese", re.compile(r"(?:日语版|日文版|\bjapanese\s+ver)", re.I)),
    ("taiwanese", re.compile(r"(?:台语|臺語|闽南语|閩南語)", re.I)),
]

EDITION_NOISE_RE = re.compile(
    r"\s*[\[(（【]\s*(?:remaster(?:ed)?(?:\s*\d{4})?|deluxe(?:\s*edition)?|hq|hi-?res|dsd\d*|sacd|flac|wav|ape|24bit|44\.1k|96k|192k|日本三洋版|香港首版|香港版|台版|港版|复刻版|典藏版|珍藏版|cd\d*|disc\s*\d+|bonus\s*track)\s*[\])）】]",
    re.I,
)
VERSION_BRACKET_RE = re.compile(r"\s*[\[(（【][^[\]()（）【】]{1,48}[\])）】]\s*")
PUNCT_RE = re.compile(r"[()[\]{}（）【】《》「」『』。、，,:：;；!！?？'\"“”‘’·•\-_/\\]+")
ARTIST_SPLIT_RE = re.compile(r"\s*(?:,|，|、|&|/|；|;|\b(?:feat\.?|featuring)\b)\s*", re.I)

def normalize_canonical(value: str | None) -> str:
    s = unicodedata.normalize("NFKC", value or "").lower()
    s = PUNCT_RE.sub(" ", s)
    return re.sub(r"\s+", " ", s).strip()

def strip_edition_noise(title: str) -> str:
    cleaned = re.sub(r"\s+", " ", EDITION_NOISE_RE.sub("", title)).strip()
    return cleaned or title.strip()

def strip_version_parens(title: str) -> str:
    base = strip_edition_noise(title)
    cleaned = re.sub(r"\s+", " ", VERSION_BRACKET_RE.sub(" ", base)).strip()
    return cleaned or base

def normalize_artists(artists: list[str]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for raw in artists:
        for part in ARTIST_SPLIT_RE.split(raw or ""):
            t = part.strip()
            if not t:
                continue
            k = normalize_canonical(t)
            if not k or k in seen:
                continue
            seen.add(k)
            out.append(t)
    return out or ["未知艺人"]

def primary_artist_key(artists: list[str]) -> str:
    norm = normalize_artists(artists)
    return normalize_canonical(norm[0]) or "unknown"

def detect_version_markers(title: str, album: str = "") -> list[str]:
    markers: set[str] = set()
    for name, pat in RECORDING_VERSION_PATTERNS:
        if pat.search(title):
            markers.add(name)
        elif name == "live" and re.search(r"(?:演唱会|演唱會|\blive\b|in concert)", album, re.I):
            markers.add("live")
    return sorted(markers)

def infer_language(title: str, album: str = "") -> str:
    markers = set(detect_version_markers(title, album))
    if "instrumental" in markers:
        return "instrumental"
    hits = []
    if "cantonese" in markers:
        hits.append("yue")
    if "mandarin" in markers or "taiwanese" in markers:
        hits.append("zh")
    if "english" in markers:
        hits.append("en")
    if "japanese" in markers:
        hits.append("ja")
    if len(hits) > 1:
        return "multi"
    return hits[0] if hits else "unknown"

def compute_identity(title: str, artists: list[str], album: str = "", duration_ms: int | None = None) -> dict[str, Any]:
    norm_artists = normalize_artists(artists)
    markers = detect_version_markers(title, album)
    lang = infer_language(title, album)
    base_title = normalize_canonical(strip_version_parens(title))
    lead = primary_artist_key(norm_artists)
    wk_payload = json.dumps(["work.v1", base_title, lead], ensure_ascii=False, separators=(",", ":"))
    work_key = "wk:" + hashlib.sha256(wk_payload.encode("utf-8")).hexdigest()[:24]

    folded_title = normalize_canonical(fold_trad(strip_version_parens(title)))
    folded_lead = normalize_canonical(fold_trad(norm_artists[0])) or "unknown"
    folded_wk_payload = json.dumps(["work.v1", folded_title, folded_lead], ensure_ascii=False, separators=(",", ":"))
    folded_work_key = "wk:" + hashlib.sha256(folded_wk_payload.encode("utf-8")).hexdigest()[:24]

    artist_keys = sorted({normalize_canonical(a) for a in norm_artists if normalize_canonical(a)})
    # Audit #R09: Match JavaScript Math.round() half-away-from-zero semantics (NOT Python banker's rounding!)
    # so boundary durations like 187,500 ms (12.5 -> 13) produce bit-identical recording_ids across Python & TS.
    dur_bucket = int(math.floor(duration_ms / 15_000.0 + 0.5)) if (duration_ms and duration_ms > 0) else 0
    lang_key = "" if lang == "unknown" else lang
    rec_payload = json.dumps(
        ["recording.v1", base_title, artist_keys, markers, lang_key, dur_bucket],
        ensure_ascii=False,
        separators=(",", ":"),
    )
    recording_id = "rec:" + hashlib.sha256(rec_payload.encode("utf-8")).hexdigest()[:28]
    return {
        "recording_id": recording_id,
        "work_key": work_key,
        "folded_work_key": folded_work_key,
        "folded_artist_key": folded_lead,
        "artists": norm_artists,
        "version_markers": markers,
        "language": lang,
    }


# ---------------------------------------------------------------------------
# 2. 4-Signal Calibrated Genre, Vocal, Mood & Audiophile Label Taxonomy
# ---------------------------------------------------------------------------

CANONICAL_GENRES = [
    "粤语流行",
    "华语抒情",
    "华语流行",
    "欧美流行",
    "日韩流行",
    "发烧人声",
    "爵士",
    "蓝调灵魂",
    "摇滚",
    "民谣乡村",
    "古典交响",
    "古典室内乐",
    "电子合成",
    "嘻哈说唱",
    "中式民乐",
    "轻音乐原声",
    "现场演唱会",
]

# Pure audio-distinguishable CLAP zero-shot ensembles (symmetric, non-overlapping)
CLAP_GENRE_ENSEMBLES: dict[str, list[str]] = {
    "流行": ["pop music", "a mainstream pop song", "modern pop vocal music"],
    "抒情流行": ["a slow romantic pop ballad song", "sentimental pop love song with singing", "emotional adult contemporary ballad"],
    "发烧人声": ["intimate audiophile acoustic vocal recording", "warm close-mic solo singing with minimal acoustic accompaniment", "hi-fi vocal showcase track"],
    "爵士": ["jazz music", "a jazz track with swing piano upright bass or saxophone", "vocal jazz or instrumental jazz performance"],
    "蓝调灵魂": ["blues music", "soul and rhythm and blues R&B song", "soulful groovy R&B music"],
    "摇滚": ["rock music", "a rock song with electric guitar and drums", "classic rock or alternative rock band"],
    "民谣乡村": ["folk music", "country music with acoustic guitar", "acoustic singer-songwriter folk ballad"],
    "古典交响": ["classical symphony orchestra music", "orchestral classical concerto with strings and brass", "symphonic classical music"],
    "古典室内乐": ["classical chamber music", "classical solo violin cello double bass or piano sonata", "acoustic classical instrumental recital"],
    "电子合成": ["electronic music", "synthpop dance music with synthesizers", "electronic beat and synth production"],
    "嘻哈说唱": ["hip hop music", "rap song with rhythmic spoken vocals", "hip hop beat and rap"],
    "中式民乐": ["traditional chinese instrumental music", "chinese guzheng erhu pipa bamboo flute music", "chinese classical folk instruments"],
    "轻音乐原声": ["ambient instrumental soundtrack music", "new age atmospheric film score", "relaxing instrumental background music"],
}

CLAP_VOCAL_ENSEMBLES: dict[str, list[str]] = {
    "female_vocal": ["a song with female singer voice", "woman singing vocals"],
    "male_vocal": ["a song with male singer voice", "man singing vocals"],
    "instrumental": ["purely instrumental music with no singing or vocals", "orchestral or solo instrument track without voice"],
}

CLAP_MOOD_ENSEMBLES: dict[str, list[str]] = {
    "温暖抒情": ["warm intimate emotional romantic music", "soft heartfelt tender song"],
    "律动低音": ["groovy rhythmic bassline upbeat music", "tight rhythm section bass groove"],
    "恢弘动态": ["grand dramatic dynamic sweeping orchestral music", "epic wide dynamic range recording"],
    "深夜静谧": ["late night mellow calm atmospheric music", "nocturnal peaceful quiet song"],
    "激情现场": ["energetic passionate live concert music", "powerful intense driving music"],
}

EMBEDDED_TAG_MAP: list[tuple[re.Pattern[str], str, float]] = [
    (re.compile(r"cantopop|粤语|粵語|港台", re.I), "粤语流行", 0.72),
    (re.compile(r"mandopop|华语|華語|国语|國語|c-?pop|chinese\s*pop", re.I), "华语流行", 0.55),
    (re.compile(r"j-?pop|k-?pop|日韩|日本|韩国|anime", re.I), "日韩流行", 0.65),
    (re.compile(r"\bjazz\b|爵士|bossa|swing|bebop", re.I), "爵士", 0.78),
    (re.compile(r"\bblues\b|\bsoul\b|r&b|rnb|funk|蓝调|灵魂|节奏蓝调", re.I), "蓝调灵魂", 0.72),
    (re.compile(r"\brock\b|metal|punk|grunge|britpop|alternative|indie\s*rock|摇滚|金屬|金属", re.I), "摇滚", 0.74),
    (re.compile(r"\bfolk\b|\bcountry\b|bluegrass|singer.?songwriter|民谣|民謠|乡村|鄉村", re.I), "民谣乡村", 0.75),
    (re.compile(r"symphon|orchestr|交响|交響|管弦", re.I), "古典交响", 0.80),
    (re.compile(r"chamber|sonata|concerto|classical|baroque|opera|室内乐|古典|钢琴独奏|小提琴|大提琴", re.I), "古典室内乐", 0.72),
    (re.compile(r"electronic|synth|techno|house|ambient\s*elec|edm|dance|disco|电子|電子|舞曲", re.I), "电子合成", 0.72),
    (re.compile(r"hip.?hop|\brap\b|trap|嘻哈|说唱|說唱", re.I), "嘻哈说唱", 0.76),
    (re.compile(r"民乐|民樂|古筝|古箏|二胡|古琴|琵琶|国乐|國樂|chinese\s*trad", re.I), "中式民乐", 0.82),
    (re.compile(r"soundtrack|ost|score|new\s*age|ambient|easy\s*listening|instrumental|原声|轻音乐|輕音樂|纯音乐|新世纪", re.I), "轻音乐原声", 0.70),
    (re.compile(r"发烧|發燒|试音|試音|audiophile|hifi|hi-fi", re.I), "发烧人声", 0.75),
    (re.compile(r"\bpop\b|流行", re.I), "__POP_GENERIC__", 0.34),
]

CANTOPOP_ARTISTS = {
    normalize_canonical(fold_trad(a))
    for a in [
        "beyond", "黄家驹", "张国荣", "谭咏麟", "徐小凤", "陈百强", "陈慧娴", "林子祥", "李克勤",
        "张敬轩", "彭羚", "草蜢", "区瑞强", "梅艳芳", "罗文", "甄妮", "许冠杰", "关正杰",
        "叶倩文", "叶丽仪", "陈慧琳", "杨千嬅", "容祖儿", "古巨基", "许志安", "谢霆锋", "梁汉文",
        "卢冠廷", "达明一派", "黄耀明", "太极", "林峯", "侧田", "卫兰", "谢安琪", "麦浚龙",
        "苏永康", "郑中基", "吕方", "关淑怡", "周慧敏", "汤宝如", "黎瑞恩", "刘小慧", "王馨平",
        "钟镇涛", "温拿", "邝美云", "陈松伶", "郑伊健", "陈小春", "黄凯芹", "杜德伟", "林忆莲",
        "张学友", "刘德华", "黎明", "郭富城", "王菲", "郑秀文", "陈奕迅", "莫文蔚", "梁咏琪", "邓紫棋",
    ]
}

AUDIOPHILE_VOCAL_ARTISTS = {
    normalize_canonical(fold_trad(a))
    for a in [
        "赵鹏", "童丽", "孙露", "姚璎格", "陈洁丽", "降央卓玛", "蔡琴", "王晰", "谭艳", "雷婷",
        "龚玥", "黑鸭子", "小娟", "周虹", "王闻", "张玮伽", "陈瑞", "司徒兰芳", "侃侃",
    ]
}

JAZZ_ARTISTS = {
    normalize_canonical(fold_trad(a))
    for a in [
        "diana krall", "keith jarrett", "bill evans", "miles davis", "john coltrane", "chet baker",
        "norah jones", "ella fitzgerald", "louis armstrong", "stan getz", "oscar peterson",
        "dave brubeck", "patricia barber", "jacintha", "lisa ono", "小野丽莎", "手嶌葵", "sade",
    ]
}

CLASSICAL_ARTISTS = {
    normalize_canonical(fold_trad(a))
    for a in [
        "mozart", "beethoven", "bach", "chopin", "tchaikovsky", "brahms", "vivaldi", "schubert",
        "mahler", "debussy", "ravel", "rachmaninoff", "paganini", "gary karr", "yo yo ma", "马友友",
        "heifetz", "karajan", "anne sophie mutter", "lang lang", "郎朗", "glenn gould", "perlman",
    ]
}

ROCK_ARTISTS = {
    normalize_canonical(fold_trad(a))
    for a in [
        "queen", "pink floyd", "u2", "the beatles", "beatles", "david bowie", "eagles", "coldplay",
        "nirvana", "led zeppelin", "rolling stones", "guns n roses", "metallica", "dire straits",
        "radiohead", "oasis", "linkin park", "bon jovi", "scorpions", "deep purple", "ac dc",
        "窦唯", "崔健", "黑豹", "唐朝", "许巍", "汪峰", "郑钧", "伍佰", "万能青年旅店", "痛仰",
    ]
}

LABEL_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"宝丽金|寶麗金|polygram|philips", re.I), "宝丽金"),
    (re.compile(r"新艺宝|新藝寶|cinepoly", re.I), "新艺宝"),
    (re.compile(r"滚石|滾石|rock\s*records", re.I), "滚石"),
    (re.compile(r"飞碟|飛碟|ufo\s*record", re.I), "飞碟"),
    (re.compile(r"瑞鸣|瑞鳴|rhymoi", re.I), "瑞鸣"),
    (re.compile(r"雨林", re.I), "雨林"),
    (re.compile(r"柏菲|妙音|风林|天艺|天藝|龙源|龍源", re.I), "发烧厂牌"),
    (re.compile(r"\becm\b", re.I), "ECM"),
    (re.compile(r"blue\s*note", re.I), "Blue Note"),
    (re.compile(r"\bverve\b", re.I), "Verve"),
    (re.compile(r"\btelarc\b", re.I), "Telarc"),
    (re.compile(r"deutsche\s*grammophon|\bdg\b", re.I), "DG"),
    (re.compile(r"\bdecca\b", re.I), "Decca"),
    (re.compile(r"sony|cbs|columbia", re.I), "Sony/CBS"),
    (re.compile(r"emi|百代", re.I), "EMI百代"),
    (re.compile(r"warner|华纳|華納", re.I), "华纳"),
    (re.compile(r"universal|环球|環球", re.I), "环球"),
]

EDITION_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"\bxrcd\d*\b", re.I), "XRCD"),
    (re.compile(r"\bk2hd\b", re.I), "K2HD"),
    (re.compile(r"\bsacd\b", re.I), "SACD"),
    (re.compile(r"\bmqa\b", re.I), "MQA-CD"),
    (re.compile(r"\bshm-?cd\b", re.I), "SHM-CD"),
    (re.compile(r"t113|日本三洋|三洋版|西德版|天龙首版|日版首版|港版首版|首版", re.I), "珍藏首版"),
    (re.compile(r"24-?(?:96|192|88|176)|24bit|hi-?res|qobuz", re.I), "Hi-Res"),
]


def detect_label_and_edition(rel_path: str, album: str) -> tuple[str | None, str | None]:
    hay = f"{rel_path} {album}"
    label_hit = None
    for pat, lbl in LABEL_PATTERNS:
        if pat.search(hay):
            label_hit = lbl
            break
    ed_hit = None
    for pat, ed in EDITION_PATTERNS:
        if pat.search(hay):
            ed_hit = ed
            break
    return label_hit, ed_hit


def read_embedded_genre_tags(path: str) -> list[str]:
    ext = os.path.splitext(path)[1].lower()
    if ext in (".wav", ".dsf", ".dff"):
        return []
    try:
        audio = mutagen.File(path, easy=True)
        if not audio:
            return []
        raw = audio.get("genre", [])
        if isinstance(raw, str):
            raw = [raw]
        out: list[str] = []
        for entry in raw or []:
            for part in re.split(r"[,;/|]+", str(entry)):
                t = part.strip()
                if t and t.lower() not in ("other", "unknown", "none", "english", "chinese", "255", "misc"):
                    out.append(t)
        return out[:6]
    except Exception:
        return []


# ---------------------------------------------------------------------------
# 3. Audio Decoding (Single File & Whole-Disc CUE Segment) + DSP Extraction
# ---------------------------------------------------------------------------

def probe_duration_sec(path: str, timeout: float = 10.0) -> float | None:
    try:
        out = subprocess.check_output(
            [
                "ffprobe", "-v", "error",
                "-show_entries", "format=duration",
                "-of", "default=noprint_wrappers=1:nokey=1",
                path,
            ],
            stderr=subprocess.DEVNULL,
            timeout=timeout,
        )
        val = float(out.decode("utf-8", errors="ignore").strip())
        return val if math.isfinite(val) and val > 0 else None
    except Exception:
        return None


def decode_slice_stereo(path: str, start_sec: float, duration_sec: float, timeout: float = 20.0) -> np.ndarray | None:
    cmd = [
        "ffmpeg", "-v", "error",
        "-ss", f"{max(0.0, start_sec):.3f}",
        "-t", f"{max(1.0, duration_sec):.3f}",
        "-i", path,
        "-vn", "-sn", "-ac", "2", "-ar", str(SAMPLE_RATE),
        "-f", "f32le", "pipe:1",
    ]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout, check=False)
    if proc.returncode != 0 or len(proc.stdout) < 8 * SAMPLE_RATE * 2:
        return None
    n_floats = (len(proc.stdout) // 8) * 2
    return np.frombuffer(proc.stdout[: n_floats * 4], dtype="<f4").reshape(-1, 2).copy()


def decode_track_worker(item: dict[str, Any]) -> dict[str, Any]:
    t0 = time.perf_counter()
    path = item["path"]
    if not os.path.isfile(path):
        return {"item": item, "ok": False, "error": "file_not_found"}

    seg_start = float(item["start_sec"]) if item.get("start_sec") is not None else 0.0
    seg_end = float(item["end_sec"]) if item.get("end_sec") is not None else None
    if seg_end is not None and seg_end > seg_start + 5.0:
        seg_dur = seg_end - seg_start
    else:
        total_dur = (item["duration_ms"] / 1000.0) if (item.get("duration_ms") and item["duration_ms"] > 5000) else probe_duration_sec(path)
        seg_dur = max(0.0, (total_dur - seg_start) if total_dur else 210.0)

    if seg_dur < 6.0:
        return {"item": item, "ok": False, "error": "too_short"}

    embedded_genres = read_embedded_genre_tags(path)
    slices_mono: list[np.ndarray] = []
    stereo_mid: np.ndarray | None = None

    try:
        ratios = (0.50,) if seg_dur <= 28.0 else SLICE_RATIOS
        for idx, r in enumerate(ratios):
            ss = seg_start + max(0.0, min(max(0.0, seg_dur - SLICE_SEC - 1.0), seg_dur * r - SLICE_SEC * 0.5))
            dur = min(SLICE_SEC, max(3.0, seg_start + seg_dur - ss))
            st = decode_slice_stereo(path, ss, dur)
            if st is None or st.shape[0] < SAMPLE_RATE * 2:
                continue
            mono = 0.5 * (st[:, 0] + st[:, 1])
            slices_mono.append(mono.astype(np.float32, copy=False))
            if stereo_mid is None or idx == 1:
                stereo_mid = st
        if not slices_mono:
            # fallback near start of segment
            st = decode_slice_stereo(path, seg_start + min(3.0, seg_dur * 0.1), min(SLICE_SEC, seg_dur))
            if st is not None and st.shape[0] >= SAMPLE_RATE * 2:
                slices_mono.append((0.5 * (st[:, 0] + st[:, 1])).astype(np.float32, copy=False))
                stereo_mid = st
        if not slices_mono:
            return {"item": item, "ok": False, "error": "decode_empty"}

        # Compute fast audiophile stereo width on middle slice
        stereo_width = 0.0
        if stereo_mid is not None and stereo_mid.shape[0] > 1024:
            L = stereo_mid[:, 0]
            R = stereo_mid[:, 1]
            mid_e = float(np.mean((0.5 * (L + R)) ** 2)) + 1e-12
            side_e = float(np.mean((0.5 * (L - R)) ** 2))
            stereo_width = round(min(1.0, math.sqrt(side_e / mid_e)), 4)

        return {
            "item": item,
            "ok": True,
            "slices_mono": slices_mono,
            "stereo_width": stereo_width,
            "embedded_genres": embedded_genres,
            "measured_dur_ms": int(round(seg_dur * 1000.0)),
            "decode_sec": time.perf_counter() - t0,
        }
    except Exception as exc:
        return {"item": item, "ok": False, "error": str(exc)[:160]}


# ---------------------------------------------------------------------------
# 4. CLAP Neural Encoder + GPU Audiophile DSP Analyzer
# ---------------------------------------------------------------------------

class ClapAcousticEngine:
    def __init__(self, hf_home: Path) -> None:
        os.environ["HF_HOME"] = str(hf_home)
        os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
        self.device = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
        self.processor = ClapProcessor.from_pretrained(MODEL_ID, local_files_only=True)
        self.model = ClapModel.from_pretrained(MODEL_ID, local_files_only=True).to(self.device).eval()

        # Verify loaded weights are genuine trained CLAP weights (not random init)
        if float(self.model.logit_scale_a.exp().item()) < 5.0:
            raise RuntimeError(f"Invalid CLAP checkpoint: logit_scale_a too low ({self.model.logit_scale_a.item()})")

        # Precompute text prompt ensemble embeddings on GPU
        self.genre_keys = list(CLAP_GENRE_ENSEMBLES.keys())
        self.vocal_keys = list(CLAP_VOCAL_ENSEMBLES.keys())
        self.mood_keys = list(CLAP_MOOD_ENSEMBLES.keys())

        with torch.inference_mode():
            self.genre_text_embs = self._encode_ensembles(CLAP_GENRE_ENSEMBLES)
            self.vocal_text_embs = self._encode_ensembles(CLAP_VOCAL_ENSEMBLES)
            self.mood_text_embs = self._encode_ensembles(CLAP_MOOD_ENSEMBLES)

        # DSP STFT constants on device
        self.n_fft = 4096
        self.hop = 1024
        self.window = torch.hann_window(self.n_fft, device=self.device)
        freqs = torch.linspace(0.0, SAMPLE_RATE / 2.0, self.n_fft // 2 + 1, device=self.device)
        self.freqs = freqs
        self.m_30_60 = (freqs >= 30.0) & (freqs < 60.0)
        self.m_60_120 = (freqs >= 60.0) & (freqs < 120.0)
        self.m_120_250 = (freqs >= 120.0) & (freqs < 250.0)
        self.m_vocal = (freqs >= 300.0) & (freqs <= 3400.0)
        self.m_full = (freqs >= 20.0) & (freqs <= 20_000.0)

    def _encode_ensembles(self, ensembles: dict[str, list[str]]) -> torch.Tensor:
        vecs = []
        for key in ensembles:
            ti = self.processor(text=ensembles[key], return_tensors="pt", padding=True).to(self.device)
            out = self.model.text_model(**ti)
            emb = torch.nn.functional.normalize(self.model.text_projection(out.pooler_output).float(), p=2, dim=-1)
            vecs.append(torch.nn.functional.normalize(emb.mean(dim=0, keepdim=True), p=2, dim=-1))
        return torch.cat(vecs, dim=0)

    def encode_and_analyze(self, slices_mono: list[np.ndarray], stereo_width: float) -> tuple[np.ndarray, dict[str, float], dict[str, float], dict[str, float], dict[str, float]]:
        with torch.inference_mode():
            return self._encode_and_analyze_impl(slices_mono, stereo_width)

    def _encode_and_analyze_impl(self, slices_mono: list[np.ndarray], stereo_width: float) -> tuple[np.ndarray, dict[str, float], dict[str, float], dict[str, float], dict[str, float]]:
        # 1. CLAP 512-dim embedding averaged across slices
        ai = self.processor(audio=slices_mono, sampling_rate=SAMPLE_RATE, return_tensors="pt").to(self.device)
        a_out = self.model.audio_model(**ai)
        a_embs = torch.nn.functional.normalize(self.model.audio_projection(a_out.pooler_output).float(), p=2, dim=-1)
        emb = torch.nn.functional.normalize(a_embs.mean(dim=0, keepdim=True), p=2, dim=-1)  # [1, 512]

        g_sims = (emb @ self.genre_text_embs.T).squeeze(0).cpu().numpy()
        v_sims = (emb @ self.vocal_text_embs.T).squeeze(0).cpu().numpy()
        m_sims = (emb @ self.mood_text_embs.T).squeeze(0).cpu().numpy()

        clap_genre_raw = {k: float(g_sims[i]) for i, k in enumerate(self.genre_keys)}
        clap_vocal_raw = {k: float(v_sims[i]) for i, k in enumerate(self.vocal_keys)}
        clap_mood_raw = {k: float(m_sims[i]) for i, k in enumerate(self.mood_keys)}

        # 2. Audiophile 11-dim physical DSP analysis on concatenated slices
        pcm_all = np.concatenate(slices_mono, axis=0)
        wav = torch.from_numpy(pcm_all).to(self.device, dtype=torch.float32)
        if wav.numel() < self.n_fft:
            wav = torch.nn.functional.pad(wav, (0, self.n_fft - wav.numel()))

        spec = torch.stft(wav, n_fft=self.n_fft, hop_length=self.hop, win_length=self.n_fft, window=self.window, return_complex=True)
        power = (spec.real.square() + spec.imag.square()).clamp_min(1e-12)
        full_e = power[self.m_full].sum(dim=0).clamp_min(1e-12)

        sub_bass = float(torch.quantile(power[self.m_30_60].sum(dim=0) / full_e, 0.50).item())
        bass = float(torch.quantile(power[self.m_60_120].sum(dim=0) / full_e, 0.50).item())
        low_mid = float(torch.quantile(power[self.m_120_250].sum(dim=0) / full_e, 0.50).item())
        vocal_ratio = float(torch.quantile(power[self.m_vocal].sum(dim=0) / full_e, 0.50).item())

        low_total = power[self.m_30_60 | self.m_60_120].sum(dim=0)
        sustained_vs_kick = float(torch.quantile(low_total, 0.50).item()) / max(float(torch.quantile(low_total, 0.95).item()), 1e-12)

        frame_rms = torch.sqrt(power.mean(dim=0).clamp_min(1e-12))
        frame_db = 20.0 * torch.log10(frame_rms.clamp_min(1e-6))
        loudness_lufs = float(10.0 * math.log10(max(float(wav.square().mean().item()), 1e-12)) - 0.691)
        dynamic_range_db = float((torch.quantile(frame_db, 0.95) - torch.quantile(frame_db, 0.10)).item())

        mag = torch.sqrt(power)
        centroid_hz = float(((self.freqs[:, None] * mag).sum(dim=0) / mag.sum(dim=0).clamp_min(1e-9)).mean().item())

        # Spectral flux (onset/rhythm density) & tonal-vs-percussive harmonic ratio
        if mag.shape[1] > 2:
            flux = torch.relu(mag[:, 1:] - mag[:, :-1]).mean(dim=0)
            flux_norm = flux / (flux.mean().clamp_min(1e-8))
            onset_density = float((flux_norm > 1.8).float().mean().item())
            # Harmonic continuity across time vs sharp transient ratio
            temporal_smooth = torch.median(torch.abs(mag[:, 1:] - mag[:, :-1]) / (mag[:, :-1].clamp_min(1e-6)))
            harmonic_ratio = float(max(0.0, min(1.0, 1.0 - float(temporal_smooth.item()) * 0.5)))
        else:
            onset_density = 0.0
            harmonic_ratio = 0.5

        dsp = {
            "sub_bass_30_60": round(sub_bass, 6),
            "bass_60_120": round(bass, 6),
            "low_mid_120_250": round(low_mid, 6),
            "sustained_bass_vs_kick": round(min(1.0, sustained_vs_kick), 4),
            "dynamic_range_db": round(max(0.0, min(40.0, dynamic_range_db)), 2),
            "loudness_lufs": round(max(-60.0, min(0.0, loudness_lufs)), 2),
            "spectral_centroid_hz": round(max(0.0, min(20_000.0, centroid_hz)), 1),
            "vocal_ratio": round(vocal_ratio, 4),
            "harmonic_ratio": round(harmonic_ratio, 4),
            "onset_density": round(onset_density, 4),
            "stereo_width": round(stereo_width, 4),
        }
        emb_fp16 = emb.squeeze(0).cpu().numpy().astype(np.float16)
        return emb_fp16, dsp, clap_genre_raw, clap_vocal_raw, clap_mood_raw


# ---------------------------------------------------------------------------
# 5. Catalog Loading & Priority Tier Selection (Read-Only, WAL-Aware)
# ---------------------------------------------------------------------------

def open_readonly_sqlite(db_path: Path) -> sqlite3.Connection:
    """Audit #R12: Standard WAL-aware read-only SQLite connection (never immutable=1)."""
    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=5.0)
    con.execute("PRAGMA query_only = ON;")
    con.execute("PRAGMA busy_timeout = 5000;")
    return con


def compute_track_meta_fingerprint(track: dict[str, Any]) -> str:
    payload = json.dumps(
        [
            track.get("recording_id") or "",
            track.get("work_key") or "",
            track.get("folded_work_key") or "",
            track.get("folded_artist_key") or "",
            track.get("title") or "",
            track.get("artists") or [],
            track.get("album") or "",
            track.get("year"),
            track.get("duration_ms"),
            track.get("edition_label") or "",
            track.get("label_hint") or "",
            track.get("relative_path") or "",
        ],
        ensure_ascii=False,
        separators=(",", ":"),
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:32]


def is_retryable_decode_error(err: str) -> bool:
    """Audit #R06: Classify transient NAS/SMB/IO failures as retryable vs permanent corrupt files."""
    low = (err or "").strip().lower()
    if not low:
        return True
    permanent_tokens = (
        "empty_audio",
        "invalid data found",
        "corrupt",
        "unsupported",
        "no audio stream",
    )
    if any(tok in low for tok in permanent_tokens):
        return False
    retryable_tokens = (
        "file_missing",
        "no such file",
        "timeout",
        "timed out",
        "permission",
        "input/output",
        "i/o error",
        "resource temporarily unavailable",
        "stale file handle",
        "smb",
        "network",
        "busy",
        "oserror",
        "connection",
    )
    if any(tok in low for tok in retryable_tokens):
        return True
    return True


def load_heart_hints(rec_db: Path) -> tuple[set[str], set[str], set[str]]:
    """Return (recording_ids, folded_work_keys, folded_artist_keys) from active hearts."""
    rec_ids: set[str] = set()
    work_keys: set[str] = set()
    artist_keys: set[str] = set()
    if not rec_db.is_file():
        return rec_ids, work_keys, artist_keys
    con = open_readonly_sqlite(rec_db)
    try:
        rows = con.execute(
            """
            SELECT DISTINCT r.recording_id, r.title, r.artists_json
            FROM heart_ledger h
            JOIN recording_identities r ON r.recording_id = h.recording_id
            WHERE h.state = 'active'
            """
        ).fetchall()
        for rid, title, artists_json in rows:
            rec_ids.add(rid)
            try:
                artists = json.loads(artists_json)
            except Exception:
                artists = []
            ident = compute_identity(title or "", artists if isinstance(artists, list) else [])
            work_keys.add(ident["folded_work_key"])
            if ident["folded_artist_key"] != "unknown":
                artist_keys.add(ident["folded_artist_key"])
    finally:
        con.close()
    return rec_ids, work_keys, artist_keys


def load_governance_overlays(gov_db: Path) -> tuple[dict[str, dict[str, Any]], dict[str, int]]:
    overlays: dict[str, dict[str, Any]] = {}
    durations: dict[str, int] = {}
    if not gov_db.is_file():
        return overlays, durations
    con = open_readonly_sqlite(gov_db)
    try:
        for row in con.execute(
            "SELECT track_id, role, title, artist, canonical_artist, album, year, edition_label FROM track_governance_overlay"
        ):
            overlays[row[0]] = {
                "role": row[1],
                "title": row[2],
                "artist": row[3],
                "canonical_artist": row[4],
                "album": row[5],
                "year": row[6],
                "edition_label": row[7],
            }
        for asset_id, dur_ms in con.execute("SELECT asset_id, duration_ms FROM duration_cache WHERE duration_ms > 0"):
            durations[asset_id] = int(dur_ms)
    except Exception:
        pass
    finally:
        con.close()
    return overlays, durations


def load_all_library_tracks(
    collection_db: Path,
    gov_db: Path,
    include_cue: bool = True,
) -> list[dict[str, Any]]:
    overlays, gov_durations = load_governance_overlays(gov_db)
    con = open_readonly_sqlite(collection_db)
    cur = con.cursor()

    # Audit #R03: Strictly require `authorized is True` on source_roots (revoked roots MUST NOT enter indexing!)
    roots: dict[str, str] = {}
    for root_id, raw in cur.execute("SELECT id, data FROM source_roots"):
        try:
            sr_obj = json.loads(raw)
            if sr_obj.get("authorized") is not True:
                continue
            p = sr_obj.get("path")
            if isinstance(p, str) and p.strip():
                roots[root_id] = p.strip().rstrip("/")
        except Exception:
            continue

    # Deduplicate overlapping child library roots
    cat_root_to_path: dict[str, str] = {}
    for cat_root_id, raw in cur.execute("SELECT id, data FROM local_catalog_roots"):
        try:
            sr_id = json.loads(raw).get("sourceRootId")
            if sr_id in roots:
                cat_root_to_path[cat_root_id] = roots[sr_id]
        except Exception:
            continue
    overlapped_cat_roots: set[str] = set()
    for cid, cpath in cat_root_to_path.items():
        for pid, ppath in cat_root_to_path.items():
            if cid != pid and cpath.startswith(ppath + "/"):
                overlapped_cat_roots.add(cid)
                break

    asset_cols = {row[1] for row in cur.execute("PRAGMA table_info(local_catalog_assets)").fetchall()}
    has_sha256 = "sha256" in asset_cols
    has_asset_data = "data" in asset_cols
    asset_select = (
        f"SELECT id, root_id, source_root_id, relative, "
        f"{'sha256' if has_sha256 else 'NULL'}, "
        f"{'data' if has_asset_data else 'NULL'} "
        f"FROM local_catalog_assets"
    )
    assets: dict[str, tuple[str, str, str, str | None, str | None]] = {}
    for asset_id, cat_root_id, sr_id, rel, asset_sha, asset_data in cur.execute(asset_select):
        if cat_root_id in overlapped_cat_roots:
            continue
        rpath = roots.get(sr_id)
        if not rpath or not rel:
            continue
        file_sig: str | None = None
        if isinstance(asset_sha, str) and asset_sha.strip():
            file_sig = asset_sha.strip()
        elif isinstance(asset_data, str) and asset_data.strip():
            try:
                ad = json.loads(asset_data)
                if isinstance(ad.get("size"), (int, float)) and isinstance(ad.get("mtimeMs"), (int, float)):
                    file_sig = f"{int(ad['size'])}:{int(ad['mtimeMs'])}"
            except Exception:
                pass
        assets[asset_id] = (os.path.join(rpath, rel), rel, os.path.splitext(rel)[1].lower(), cat_root_id, file_sig)

    observations: dict[str, dict[str, Any]] = {}
    for tid, raw in cur.execute("SELECT track_id, data FROM local_catalog_observations"):
        if tid in observations:
            continue
        try:
            fields = json.loads(raw).get("fields", {})
            if isinstance(fields, dict):
                observations[tid] = fields
        except Exception:
            continue

    # Map asset_id -> parent local_catalog_tracks.id
    asset_to_parent_track: dict[str, str] = {}
    all_tracks: list[dict[str, Any]] = []

    # Find assets that have multi-track CUE entries (so we skip indexing the unsplit whole-disc parent as 1 song)
    cue_groups: dict[tuple[str, str], list[tuple[int, dict[str, Any]]]] = defaultdict(list)
    if include_cue:
        for snap_id, ordinal, asset_id, raw in cur.execute(
            "SELECT snapshot_id, ordinal, asset_id, data FROM local_cue_tracks ORDER BY snapshot_id, ordinal"
        ):
            if asset_id not in assets:
                continue
            try:
                parsed = json.loads(raw)
            except Exception:
                continue
            cue_groups[(snap_id, asset_id)].append((int(ordinal), parsed))

    multi_track_cue_assets: set[str] = set()
    for (_snap_id, asset_id), entries in cue_groups.items():
        if len(entries) >= 2:
            multi_track_cue_assets.add(asset_id)

    # 1. Single-file tracks
    for tid, asset_id, _raw in cur.execute("SELECT id, asset_id, data FROM local_catalog_tracks"):
        if asset_id not in assets:
            continue
        asset_to_parent_track.setdefault(asset_id, tid)
        if asset_id in multi_track_cue_assets:
            # Whole-disc parent file is represented by its individual CUE segments below
            continue
        ov = overlays.get(tid)
        if ov and ov.get("role") == "whole_disc_image":
            continue
        full_path, rel, ext, _cat_root_id, file_sig = assets[asset_id]
        fields = observations.get(tid, {})
        title = (ov.get("title") if ov and ov.get("title") else None) or fields.get("title") or Path(full_path).stem
        artist_raw = (ov.get("canonical_artist") or ov.get("artist") if ov else None) or fields.get("artist") or fields.get("albumArtist") or ""
        artists = fields.get("artists") if isinstance(fields.get("artists"), list) and not (ov and (ov.get("canonical_artist") or ov.get("artist"))) else ([artist_raw] if artist_raw else [])
        album = (ov.get("album") if ov and ov.get("album") else None) or fields.get("album") or Path(rel).parent.name
        year_raw = (ov.get("year") if ov and ov.get("year") else None) or fields.get("year")
        year = None
        if year_raw is not None:
            m = re.search(r"(19\d{2}|20\d{2})", str(year_raw))
            if m:
                year = int(m.group(1))
        dur_ms = gov_durations.get(asset_id)
        if dur_ms is None:
            raw_dur = fields.get("durationMs") or fields.get("duration_ms")
            if isinstance(raw_dur, (int, float)) and raw_dur > 0:
                dur_ms = int(round(raw_dur))
        label_hint, ed_from_path = detect_label_and_edition(rel, album)
        edition_label = (ov.get("edition_label") if ov and ov.get("edition_label") else None) or ed_from_path
        audio_format = ext.lstrip(".").upper() if ext else None
        ident = compute_identity(title, artists, album, dur_ms)
        item = {
            "source_entity_id": tid,
            "local_track_id": tid,
            "asset_id": asset_id,
            "path": full_path,
            "relative_path": rel,
            "ext": ext,
            "is_cue_segment": False,
            "cue_start_frame": None,
            "cue_end_frame": None,
            "cue_timebase_hz": None,
            "start_sec": None,
            "end_sec": None,
            "title": title,
            "artists": ident["artists"],
            "album": album,
            "year": year,
            "duration_ms": dur_ms,
            "audio_format": audio_format,
            "edition_label": edition_label,
            "label_hint": label_hint,
            "recording_id": ident["recording_id"],
            "work_key": ident["work_key"],
            "folded_work_key": ident["folded_work_key"],
            "folded_artist_key": ident["folded_artist_key"],
            "file_signature": file_sig,
        }
        item["meta_fingerprint"] = compute_track_meta_fingerprint(item)
        all_tracks.append(item)

    # 2. Whole-disc multi-track CUE segments (all 42k+ songs!)
    if include_cue:
        seen_cue_keys: set[tuple[str, int]] = set()
        for (snap_id, asset_id), entries in cue_groups.items():
            if len(entries) < 2:
                continue
            parent_tid = asset_to_parent_track.get(asset_id)
            if not parent_tid:
                continue
            full_path, rel, ext, _cat_root_id, file_sig = assets[asset_id]
            entries.sort(key=lambda x: x[0])
            album_dir = Path(rel).parent.name
            parent_obs = observations.get(parent_tid, {})
            album_name = parent_obs.get("album") or album_dir
            parent_artist = parent_obs.get("artist") or parent_obs.get("albumArtist") or Path(rel).parent.parent.name
            year = None
            m_yr = re.search(r"(19\d{2}|20\d{2})", f"{rel} {album_name}")
            if m_yr:
                year = int(m_yr.group(1))
            label_hint, ed_from_path = detect_label_and_edition(rel, album_name)
            audio_format = ext.lstrip(".").upper() if ext else None

            for idx, (ordinal, parsed) in enumerate(entries):
                fps = int(parsed.get("framesPerSecond") or 75)
                start_frame = int(parsed.get("index01Frames") or 0)
                if (asset_id, start_frame) in seen_cue_keys:
                    continue
                seen_cue_keys.add((asset_id, start_frame))
                explicit_end = parsed.get("endFrames")
                if isinstance(explicit_end, (int, float)) and int(explicit_end) > start_frame:
                    end_frame: int | None = int(explicit_end)
                elif idx + 1 < len(entries):
                    nxt_start = int(entries[idx + 1][1].get("index01Frames") or 0)
                    end_frame = nxt_start if nxt_start > start_frame else None
                else:
                    # Last track on disc: derive from gov duration cache if available
                    disc_dur = gov_durations.get(asset_id)
                    if disc_dur and disc_dur > (start_frame * 1000 // fps) + 5000:
                        end_frame = int(round(disc_dur * fps / 1000.0))
                    else:
                        end_frame = None

                start_sec = round(start_frame / float(fps), 3)
                end_sec = round(end_frame / float(fps), 3) if end_frame is not None else None
                if end_sec is not None and end_sec <= start_sec + 6.0:
                    continue
                dur_ms = int(round((end_sec - start_sec) * 1000.0)) if end_sec is not None else None
                title = str(parsed.get("title") or "").strip() or f"{album_name} Track {ordinal + 1}"
                raw_perf = str(parsed.get("performer") or "").strip()
                if not raw_perf or re.fullmatch(r"\d+", raw_perf):
                    raw_perf = parent_artist
                perf = raw_perf if (raw_perf and not re.fullmatch(r"\d+", raw_perf)) else ""
                ident = compute_identity(title, [perf] if perf else [], album_name, dur_ms)
                seg_sig = f"{file_sig}@{start_frame}-{end_frame or 0}" if file_sig else None
                cue_item = {
                    "source_entity_id": f"cue:{snap_id}:{ordinal}",
                    "local_track_id": parent_tid,
                    "asset_id": asset_id,
                    "path": full_path,
                    "relative_path": rel,
                    "ext": ext,
                    "is_cue_segment": True,
                    "cue_start_frame": start_frame,
                    "cue_end_frame": end_frame,
                    "cue_timebase_hz": fps,
                    "start_sec": start_sec,
                    "end_sec": end_sec,
                    "title": title,
                    "artists": ident["artists"],
                    "album": album_name,
                    "year": year,
                    "duration_ms": dur_ms,
                    "audio_format": audio_format,
                    "edition_label": ed_from_path,
                    "label_hint": label_hint,
                    "recording_id": ident["recording_id"],
                    "work_key": ident["work_key"],
                    "folded_work_key": ident["folded_work_key"],
                    "folded_artist_key": ident["folded_artist_key"],
                    "file_signature": seg_sig,
                }
                cue_item["meta_fingerprint"] = compute_track_meta_fingerprint(cue_item)
                all_tracks.append(cue_item)

    con.close()
    return all_tracks


def select_priority_queue(
    all_tracks: list[dict[str, Any]],
    heart_rec_ids: set[str],
    heart_work_keys: set[str],
    heart_artist_keys: set[str],
    limit: int | None,
    seed: int = 42,
) -> list[dict[str, Any]]:
    """
    Order tracks by highest recommendation impact:
      P0: Exact / folded-work local matches of user's active hearts (anchors acoustic seed space!)
      P1: Same-artist tracks for user's hearted artists (capped per artist so one artist doesn't dominate)
      P2: Stratified library-wide sweep across ALL distinct artists & albums (single + whole-disc CUE!)
      P3: Remaining library tracks
    """
    rng = random.Random(seed)
    p0: list[dict[str, Any]] = []
    p1: list[dict[str, Any]] = []
    rest: list[dict[str, Any]] = []

    p1_artist_count: Counter[str] = Counter()
    seen_work_in_p0: set[str] = set()

    # Prefer higher quality / direct files first when deduplicating same work in P0
    for tr in all_tracks:
        is_exact_heart = tr["recording_id"] in heart_rec_ids or tr["folded_work_key"] in heart_work_keys
        if is_exact_heart and tr["folded_work_key"] not in seen_work_in_p0:
            seen_work_in_p0.add(tr["folded_work_key"])
            p0.append(tr)
        elif tr["folded_artist_key"] in heart_artist_keys and p1_artist_count[tr["folded_artist_key"]] < 12:
            p1_artist_count[tr["folded_artist_key"]] += 1
            p1.append(tr)
        else:
            rest.append(tr)

    # Round-robin across all artists in `rest` (mixing single files AND whole-disc CUE!)
    by_artist: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for tr in rest:
        by_artist[tr["folded_artist_key"]].append(tr)
    artist_lists = list(by_artist.values())
    for lst in artist_lists:
        rng.shuffle(lst)
    rng.shuffle(artist_lists)

    p2: list[dict[str, Any]] = []
    round_idx = 0
    while True:
        added = False
        for lst in artist_lists:
            if round_idx < len(lst):
                p2.append(lst[round_idx])
                added = True
        if not added:
            break
        round_idx += 1

    ordered = p0 + p1 + p2
    if limit is not None and limit > 0:
        return ordered[:limit]
    return ordered


# ---------------------------------------------------------------------------
# 6. Resumable Factory State DB & 4-Signal Calibrated Genre Fusion + Publishing
# ---------------------------------------------------------------------------

def init_state_db(state_db: Path) -> sqlite3.Connection:
    state_db.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(state_db))
    con.execute("PRAGMA journal_mode=WAL;")
    con.execute(
        """
        CREATE TABLE IF NOT EXISTS indexed_tracks (
          source_entity_id TEXT PRIMARY KEY,
          recording_id TEXT NOT NULL,
          work_key TEXT NOT NULL,
          folded_work_key TEXT NOT NULL,
          folded_artist_key TEXT NOT NULL,
          local_track_id TEXT NOT NULL,
          asset_id TEXT NOT NULL,
          is_cue_segment INTEGER NOT NULL,
          cue_start_frame INTEGER,
          cue_end_frame INTEGER,
          cue_timebase_hz INTEGER,
          title TEXT NOT NULL,
          artists_json TEXT NOT NULL,
          album TEXT,
          year INTEGER,
          duration_ms INTEGER,
          audio_format TEXT,
          edition_label TEXT,
          label_hint TEXT,
          relative_path TEXT NOT NULL,
          embedded_genres_json TEXT NOT NULL,
          clap_genre_raw_json TEXT NOT NULL,
          clap_vocal_raw_json TEXT NOT NULL,
          clap_mood_raw_json TEXT NOT NULL,
          dsp_json TEXT NOT NULL,
          embedding_fp16 BLOB NOT NULL,
          indexed_at INTEGER NOT NULL
        );
        """
    )
    con.execute(
        """
        CREATE TABLE IF NOT EXISTS failed_tracks (
          source_entity_id TEXT PRIMARY KEY,
          error TEXT NOT NULL,
          attempted_at INTEGER NOT NULL,
          retryable INTEGER NOT NULL DEFAULT 1,
          attempt_count INTEGER NOT NULL DEFAULT 1,
          file_signature TEXT
        );
        """
    )
    # Safe additive schema migration for existing indexer_state.sqlite (Audit #R06)
    idx_cols = {row[1] for row in con.execute("PRAGMA table_info(indexed_tracks)").fetchall()}
    if "file_signature" not in idx_cols:
        con.execute("ALTER TABLE indexed_tracks ADD COLUMN file_signature TEXT;")
    if "meta_fingerprint" not in idx_cols:
        con.execute("ALTER TABLE indexed_tracks ADD COLUMN meta_fingerprint TEXT;")
    fail_cols = {row[1] for row in con.execute("PRAGMA table_info(failed_tracks)").fetchall()}
    if "retryable" not in fail_cols:
        con.execute("ALTER TABLE failed_tracks ADD COLUMN retryable INTEGER NOT NULL DEFAULT 1;")
    if "attempt_count" not in fail_cols:
        con.execute("ALTER TABLE failed_tracks ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 1;")
    if "file_signature" not in fail_cols:
        con.execute("ALTER TABLE failed_tracks ADD COLUMN file_signature TEXT;")
    con.commit()
    return con


def plan_incremental_work(
    ordered: list[dict[str, Any]],
    state_con: sqlite3.Connection,
    now_ms: int | None = None,
    retry_cooldown_ms: int = 0,
) -> dict[str, Any]:
    """
    Audit #R06: Incremental freshness planner for offline acoustic indexing.
    - Re-queues tracks whose audio file signature changed (replaced master).
    - Updates metadata in-place in `indexed_tracks` when only title/artists/album/year/edition changed.
    - Retries transient failures (e.g. `file_missing` / SMB timeout) once file is back or cooldown passed,
      and retries permanent failures if the underlying file signature changed.
    """
    now = now_ms if now_ms is not None else int(time.time() * 1000)
    existing_indexed: dict[str, tuple[str | None, str | None, str, str, str | None, int | None, int | None, str | None, str | None, str, str]] = {}
    for row in state_con.execute(
        """
        SELECT source_entity_id, file_signature, meta_fingerprint,
               title, artists_json, album, year, duration_ms, edition_label, label_hint, relative_path, recording_id
        FROM indexed_tracks
        """
    ).fetchall():
        existing_indexed[row[0]] = row[1:]

    existing_failed: dict[str, tuple[str, int, int, int, str | None]] = {}
    for row in state_con.execute(
        "SELECT source_entity_id, error, attempted_at, retryable, attempt_count, file_signature FROM failed_tracks"
    ).fetchall():
        existing_failed[row[0]] = row[1:]

    todo: list[dict[str, Any]] = []
    meta_updates: list[tuple[Any, ...]] = []
    retried_count = 0
    replaced_count = 0

    for tr in ordered:
        sid = tr["source_entity_id"]
        cur_sig = tr.get("file_signature")
        cur_meta = tr.get("meta_fingerprint") or compute_track_meta_fingerprint(tr)
        tr["meta_fingerprint"] = cur_meta

        if sid in existing_indexed:
            old_sig, old_meta, old_title, old_artists_json, old_album, old_year, old_dur, old_ed, old_label, old_rel, old_rec = existing_indexed[sid]
            # 1. File replaced on disk -> full re-extraction needed
            if cur_sig and old_sig and cur_sig != old_sig:
                replaced_count += 1
                todo.append(tr)
                continue
            # 2. Metadata changed -> fast in-place update without re-decoding audio!
            meta_changed = False
            if old_meta:
                meta_changed = (old_meta != cur_meta)
            else:
                cur_artists_json = json.dumps(tr["artists"], ensure_ascii=False)
                meta_changed = (
                    old_title != tr["title"]
                    or old_artists_json != cur_artists_json
                    or old_album != tr.get("album")
                    or old_year != tr.get("year")
                    or (tr.get("duration_ms") is not None and old_dur != tr.get("duration_ms"))
                    or old_ed != tr.get("edition_label")
                    or old_label != tr.get("label_hint")
                    or old_rel != tr["relative_path"]
                    or old_rec != tr["recording_id"]
                )
            if meta_changed or (cur_sig and not old_sig) or not old_meta:
                meta_updates.append((
                    tr["recording_id"],
                    tr["work_key"],
                    tr["folded_work_key"],
                    tr["folded_artist_key"],
                    tr["title"],
                    json.dumps(tr["artists"], ensure_ascii=False),
                    tr.get("album"),
                    tr.get("year"),
                    tr.get("duration_ms") if tr.get("duration_ms") is not None else old_dur,
                    tr.get("edition_label"),
                    tr.get("label_hint"),
                    tr["relative_path"],
                    cur_sig or old_sig,
                    cur_meta,
                    sid,
                ))
            continue

        if sid in existing_failed:
            f_err, f_ts, f_retryable, _f_attempts, f_sig = existing_failed[sid]
            sig_changed = bool(cur_sig and f_sig and cur_sig != f_sig)
            file_recovered = ("file_missing" in (f_err or "").lower() or "no such file" in (f_err or "").lower()) and os.path.isfile(tr.get("path", ""))
            can_retry = sig_changed or file_recovered or (
                (bool(f_retryable) or is_retryable_decode_error(f_err))
                and (now - int(f_ts) >= retry_cooldown_ms)
            )
            if can_retry:
                retried_count += 1
                todo.append(tr)
            continue

        todo.append(tr)

    if meta_updates:
        state_con.executemany(
            """
            UPDATE indexed_tracks
            SET recording_id = ?,
                work_key = ?,
                folded_work_key = ?,
                folded_artist_key = ?,
                title = ?,
                artists_json = ?,
                album = ?,
                year = ?,
                duration_ms = ?,
                edition_label = ?,
                label_hint = ?,
                relative_path = ?,
                file_signature = ?,
                meta_fingerprint = ?
            WHERE source_entity_id = ?
            """,
            meta_updates,
        )
        state_con.commit()

    return {
        "todo": todo,
        "meta_updated_count": len(meta_updates),
        "retried_count": retried_count,
        "replaced_count": replaced_count,
        "already_indexed_count": len(existing_indexed),
    }


def classify_4signal_genres(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """
    Dataset-wide debiased 4-signal calibrated genre + vocal + mood fusion:
      1. Embedded file tags (mutagen)
      2. Debiased 3-slice LAION-CLAP audio-text zero-shot (z-scored across library)
      3. NAS directory region + curated Chinese/HK/TW/Jazz/Classical/Rock/Audiophile lexicon
      4. Album-level majority consensus stabilization (blends 25% album prior for >=3 track albums)
    """
    if not rows:
        return rows

    clap_keys = list(CLAP_GENRE_ENSEMBLES.keys())
    raw_mat = np.array(
        [[r["clap_genre_raw"].get(k, 0.0) for k in clap_keys] for r in rows],
        dtype=np.float32,
    )
    mu = raw_mat.mean(axis=0)
    sd = np.maximum(raw_mat.std(axis=0), 0.045)

    # Debiased vocal z-scores eliminate CLAP's raw prompt bias on male vocals & duets
    v_keys = ["female_vocal", "male_vocal", "instrumental"]
    v_mat = np.array(
        [[r["clap_vocal_raw"].get(k, 0.0) for k in v_keys] for r in rows],
        dtype=np.float32,
    )
    v_mu = v_mat.mean(axis=0)
    v_sd = np.maximum(v_mat.std(axis=0), 0.04)

    # Pass 1: per-track 3-signal fused scores
    track_scores: list[dict[str, float]] = []
    track_sources: list[set[str]] = []

    for idx, r in enumerate(rows):
        rel = r["relative_path"]
        album = r.get("album") or ""
        title = r.get("title") or ""
        artist_key = r["folded_artist_key"]
        dsp = r["dsp"]

        # Region inference from NAS top folder + artist lexicon
        top_folder = rel.split("/", 1)[0] if "/" in rel else ""
        is_canto_artist = artist_key in CANTOPOP_ARTISTS or bool(re.search(r"粤语|粵語|cantopop", f"{rel} {album} {title}", re.I))
        is_chinese = top_folder in ("华语", "華語") or is_canto_artist or bool(re.search(r"[\u4e00-\u9fff]", f"{title} {' '.join(r['artists'])}"))
        is_jpkr = top_folder in ("日韩", "日韓") or bool(re.search(r"[\u3040-\u30ff\uac00-\ud7af]", f"{title} {' '.join(r['artists'])}"))
        is_western = top_folder in ("欧美", "欧美cache") and not is_chinese and not is_jpkr
        is_live = top_folder == "演唱会" or bool(re.search(r"(?:演唱会|演唱會|\blive\b|in concert|实况|现场)", f"{rel} {album} {title}", re.I))

        scores: dict[str, float] = {g: 0.0 for g in CANONICAL_GENRES}
        sources: set[str] = set()

        # Signal 2: Debiased LAION-CLAP audio zero-shot
        z = (raw_mat[idx] - mu) / sd
        clap_debiased = {clap_keys[i]: float(raw_mat[idx, i] + 0.14 * z[i]) for i in range(len(clap_keys))}
        sources.add("clap_audio")

        # Map CLAP acoustic categories into canonical genres with regional awareness
        pop_val = max(0.0, clap_debiased["流行"])
        ballad_val = max(0.0, clap_debiased["抒情流行"])
        if is_canto_artist:
            scores["粤语流行"] += 0.55 * pop_val + 0.55 * ballad_val
            scores["华语抒情"] += 0.40 * ballad_val
        elif is_jpkr:
            scores["日韩流行"] += 0.65 * pop_val + 0.50 * ballad_val
        elif is_chinese:
            scores["华语流行"] += 0.60 * pop_val + 0.35 * ballad_val
            scores["华语抒情"] += 0.65 * ballad_val + 0.25 * pop_val
        else:
            scores["欧美流行"] += 0.68 * pop_val + 0.52 * ballad_val

        scores["发烧人声"] += 0.65 * max(0.0, clap_debiased["发烧人声"])
        scores["爵士"] += 0.78 * max(0.0, clap_debiased["爵士"])
        scores["蓝调灵魂"] += 0.72 * max(0.0, clap_debiased["蓝调灵魂"])
        scores["摇滚"] += 0.80 * max(0.0, clap_debiased["摇滚"])
        scores["民谣乡村"] += 0.78 * max(0.0, clap_debiased["民谣乡村"])
        scores["古典交响"] += 0.82 * max(0.0, clap_debiased["古典交响"])
        scores["古典室内乐"] += 0.82 * max(0.0, clap_debiased["古典室内乐"])
        scores["电子合成"] += 0.76 * max(0.0, clap_debiased["电子合成"])
        scores["嘻哈说唱"] += 0.78 * max(0.0, clap_debiased["嘻哈说唱"])
        scores["中式民乐"] += 0.82 * max(0.0, clap_debiased["中式民乐"])
        scores["轻音乐原声"] += 0.72 * max(0.0, clap_debiased["轻音乐原声"])

        # Vocal vs instrumental via dataset-debiased CLAP z-scores + explicit title cues
        vz = (v_mat[idx] - v_mu) / v_sd
        vz_fem, vz_male, vz_inst = float(vz[0]), float(vz[1]), float(vz[2])
        explicit_inst = bool(re.search(r"纯音乐|伴奏|演奏版|instrumental|karaoke|交响|协奏|奏鸣|piano\s+concerto|symphony|sonata|overture|double\s+bass", f"{title} {album}", re.I))
        is_inst = explicit_inst or (vz_inst > 0.85 and vz_inst > max(vz_fem, vz_male) + 0.55)
        if is_inst:
            vocal_type = "instrumental"
            scores["华语抒情"] *= 0.45
            scores["粤语流行"] *= 0.50
            scores["发烧人声"] *= 0.35
        else:
            vocal_type = "female_vocal" if vz_fem >= vz_male else "male_vocal"
            scores["古典交响"] *= 0.65
            scores["古典室内乐"] *= 0.65

        # Signal 1: Embedded file genre tags (authoritative when valid!)
        for tag in r["embedded_genres"]:
            for pat, target_g, weight in EMBEDDED_TAG_MAP:
                if pat.search(tag):
                    sources.add("embedded_tag")
                    if target_g == "__POP_GENERIC__":
                        if is_canto_artist:
                            scores["粤语流行"] += weight
                        elif is_jpkr:
                            scores["日韩流行"] += weight
                        elif is_chinese:
                            scores["华语流行"] += weight * 0.85
                            scores["华语抒情"] += weight * 0.65
                        else:
                            scores["欧美流行"] += weight
                    else:
                        scores[target_g] += weight
                    break

        # Signal 3: NAS directory + curated audiophile/artist/label lexicon
        if artist_key in AUDIOPHILE_VOCAL_ARTISTS or re.search(r"发烧|试音|人声测试|瑞鸣|雨林|柏菲|妙音|龙源", f"{rel} {album}", re.I):
            scores["发烧人声"] += 0.52 if not is_inst else 0.15
            sources.add("path_lexicon")
        if artist_key in JAZZ_ARTISTS or r.get("label_hint") in ("Blue Note", "Verve", "ECM"):
            scores["爵士"] += 0.55
            sources.add("path_lexicon")
        if artist_key in CLASSICAL_ARTISTS or r.get("label_hint") in ("DG", "Decca", "Telarc"):
            if re.search(r"symphon|concerto|交响|协奏|管弦", f"{rel} {album} {title}", re.I):
                scores["古典交响"] += 0.60
            else:
                scores["古典室内乐"] += 0.55
            sources.add("path_lexicon")
        if artist_key in ROCK_ARTISTS:
            scores["摇滚"] += 0.42
            sources.add("path_lexicon")
        if is_canto_artist and not is_inst:
            scores["粤语流行"] += 0.32
            sources.add("path_lexicon")
        if is_live:
            scores["现场演唱会"] += 0.42
            sources.add("path_lexicon")
        if dsp.get("dynamic_range_db", 0.0) >= 14.0 and not is_inst and scores["发烧人声"] > 0.25:
            scores["发烧人声"] += 0.14

        r["vocal_type"] = vocal_type
        track_scores.append(scores)
        track_sources.append(sources)

    # Pass 2: Signal 4 — Album majority consensus (stabilizes tracks within >=3-track albums)
    album_buckets: dict[str, list[int]] = defaultdict(list)
    for idx, r in enumerate(rows):
        album_dir = os.path.dirname(r["relative_path"])
        if album_dir:
            album_buckets[album_dir].append(idx)

    for _album_dir, indices in album_buckets.items():
        if len(indices) < 3:
            continue
        avg_scores: dict[str, float] = {g: 0.0 for g in CANONICAL_GENRES}
        for i in indices:
            for g, v in track_scores[i].items():
                avg_scores[g] += v / len(indices)
        for i in indices:
            for g in CANONICAL_GENRES:
                track_scores[i][g] = 0.76 * track_scores[i][g] + 0.24 * avg_scores[g]
            track_sources[i].add("album_consensus")

    # Pass 3: Select primary_genre, sub_genres, mood_tags, and calibrated confidence
    mood_keys = list(CLAP_MOOD_ENSEMBLES.keys())
    mood_mat = np.array(
        [[r["clap_mood_raw"].get(k, 0.0) for k in mood_keys] for r in rows],
        dtype=np.float32,
    )
    m_mu = mood_mat.mean(axis=0)
    m_sd = np.maximum(mood_mat.std(axis=0), 0.04)

    for idx, r in enumerate(rows):
        ranked = sorted(track_scores[idx].items(), key=lambda x: -x[1])
        primary_g, top_val = ranked[0]
        second_g, second_val = ranked[1]
        third_g, third_val = ranked[2]

        sub_genres = []
        for g, val in ranked[1:4]:
            if val >= max(0.28, top_val * 0.62) and g != primary_g:
                sub_genres.append(g)

        margin = max(0.0, top_val - second_val)
        n_sources = len(track_sources[idx])
        conf = min(0.98, max(0.40, 0.48 + 0.10 * min(n_sources, 4) + 0.45 * min(margin, 0.45)))

        # Mood tags combining CLAP z-score + physical audiophile DSP descriptors
        mz = (mood_mat[idx] - m_mu) / m_sd
        mood_ranked = sorted(zip(mood_keys, mz.tolist()), key=lambda x: -x[1])
        moods = [mood_ranked[0][0]]
        if mood_ranked[1][1] > 0.45:
            moods.append(mood_ranked[1][0])
        dsp = r["dsp"]
        if dsp.get("dynamic_range_db", 0.0) >= 13.5 and "高动态发烧" not in moods:
            moods.append("高动态发烧")
        if dsp.get("sustained_bass_vs_kick", 0.0) >= 0.42 and dsp.get("bass_60_120", 0.0) >= 0.14 and "旋律低音" not in moods:
            moods.append("旋律低音")

        r["primary_genre"] = primary_g
        r["sub_genres"] = sub_genres[:3]
        r["mood_tags"] = moods[:3]
        r["genre_confidence"] = round(conf, 3)
        r["genre_sources"] = sorted(track_sources[idx])

    return rows


def publish_index_bundle(
    state_con: sqlite3.Connection,
    publish_dir: Path,
    version_tag: str,
    active_tracks: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    cur = state_con.cursor()
    raw_rows = cur.execute(
        """
        SELECT source_entity_id, recording_id, work_key, folded_work_key, folded_artist_key,
               local_track_id, asset_id, is_cue_segment, cue_start_frame, cue_end_frame, cue_timebase_hz,
               title, artists_json, album, year, duration_ms, audio_format, edition_label, label_hint,
               relative_path, embedded_genres_json, clap_genre_raw_json, clap_vocal_raw_json,
               clap_mood_raw_json, dsp_json, embedding_fp16
        FROM indexed_tracks
        ORDER BY indexed_at ASC, source_entity_id ASC
        """
    ).fetchall()

    if not raw_rows:
        raise RuntimeError("No indexed tracks available to publish.")

    # Audit #R03 & #R06: When active authorized catalog tracks are supplied, publish ONLY tracks
    # currently present in authorized roots and overlay their latest metadata (dropping removed/revoked tracks).
    active_by_id: dict[str, dict[str, Any]] | None = (
        {tr["source_entity_id"]: tr for tr in active_tracks} if active_tracks is not None else None
    )

    rows: list[dict[str, Any]] = []
    embeddings: list[np.ndarray] = []
    dropped_inactive = 0
    for row in raw_rows:
        sid = row[0]
        fresh = active_by_id.get(sid) if active_by_id is not None else None
        if active_by_id is not None and fresh is None:
            dropped_inactive += 1
            continue
        vec = np.frombuffer(row[25], dtype=np.float16)
        if vec.shape != (EMBEDDING_DIM,):
            continue
        embeddings.append(vec)
        rows.append({
            "source_entity_id": sid,
            "recording_id": fresh["recording_id"] if fresh else row[1],
            "work_key": fresh["work_key"] if fresh else row[2],
            "folded_work_key": fresh["folded_work_key"] if fresh else row[3],
            "folded_artist_key": fresh["folded_artist_key"] if fresh else row[4],
            "local_track_id": fresh["local_track_id"] if fresh else row[5],
            "asset_id": fresh["asset_id"] if fresh else row[6],
            "is_cue_segment": bool(row[7]),
            "cue_start_frame": row[8],
            "cue_end_frame": row[9],
            "cue_timebase_hz": row[10],
            "title": fresh["title"] if fresh else row[11],
            "artists": fresh["artists"] if fresh else json.loads(row[12]),
            "album": fresh.get("album") if fresh else row[13],
            "year": fresh.get("year") if fresh else row[14],
            "duration_ms": (fresh.get("duration_ms") or row[15]) if fresh else row[15],
            "audio_format": fresh.get("audio_format") if fresh else row[16],
            "edition_label": fresh.get("edition_label") if fresh else row[17],
            "label_hint": fresh.get("label_hint") if fresh else row[18],
            "relative_path": fresh["relative_path"] if fresh else row[19],
            "embedded_genres": json.loads(row[20]),
            "clap_genre_raw": json.loads(row[21]),
            "clap_vocal_raw": json.loads(row[22]),
            "clap_mood_raw": json.loads(row[23]),
            "dsp": json.loads(row[24]),
        })

    if not rows:
        raise RuntimeError("No active authorized indexed tracks available to publish.")

    classify_4signal_genres(rows)

    publish_dir.mkdir(parents=True, exist_ok=True)
    bundle_dir = publish_dir / version_tag
    tmp_bundle = publish_dir / f".tmp-{version_tag}-{os.getpid()}"
    if tmp_bundle.exists():
        shutil.rmtree(tmp_bundle)
    tmp_bundle.mkdir(parents=True, exist_ok=True)

    # 1. Write flat row-major Float16 matrix
    mat = np.stack(embeddings, axis=0).astype("<f2", copy=False)
    (tmp_bundle / "embeddings_fp16.bin").write_bytes(mat.tobytes(order="C"))

    # 2. Write compact read-only audio_features.v1.sqlite
    feat_db = tmp_bundle / "audio_features.v1.sqlite"
    fcon = sqlite3.connect(str(feat_db))
    fcon.execute("PRAGMA journal_mode=OFF;")
    fcon.execute("PRAGMA synchronous=OFF;")
    fcon.execute(
        """
        CREATE TABLE acoustic_tracks (
          row_index INTEGER PRIMARY KEY,
          source_entity_id TEXT NOT NULL,
          recording_id TEXT NOT NULL,
          work_key TEXT NOT NULL,
          folded_work_key TEXT NOT NULL,
          folded_artist_key TEXT NOT NULL,
          local_track_id TEXT NOT NULL,
          asset_id TEXT NOT NULL,
          is_cue_segment INTEGER NOT NULL,
          cue_start_frame INTEGER,
          cue_end_frame INTEGER,
          cue_timebase_hz INTEGER,
          title TEXT NOT NULL,
          artists_json TEXT NOT NULL,
          album TEXT,
          year INTEGER,
          duration_ms INTEGER,
          audio_format TEXT,
          edition_label TEXT,
          label_hint TEXT,
          relative_path TEXT NOT NULL,
          primary_genre TEXT NOT NULL,
          sub_genres_json TEXT NOT NULL,
          vocal_type TEXT NOT NULL,
          mood_tags_json TEXT NOT NULL,
          genre_confidence REAL NOT NULL,
          genre_sources_json TEXT NOT NULL,
          sub_bass_30_60 REAL NOT NULL,
          bass_60_120 REAL NOT NULL,
          low_mid_120_250 REAL NOT NULL,
          sustained_bass_vs_kick REAL NOT NULL,
          dynamic_range_db REAL NOT NULL,
          loudness_lufs REAL NOT NULL,
          spectral_centroid_hz REAL NOT NULL,
          vocal_ratio REAL NOT NULL,
          harmonic_ratio REAL NOT NULL,
          onset_density REAL NOT NULL,
          stereo_width REAL NOT NULL
        );
        """
    )
    fcon.executemany(
        """
        INSERT INTO acoustic_tracks VALUES (
          ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?
        )
        """,
        [
            (
                i,
                r["source_entity_id"],
                r["recording_id"],
                r["work_key"],
                r["folded_work_key"],
                r["folded_artist_key"],
                r["local_track_id"],
                r["asset_id"],
                1 if r["is_cue_segment"] else 0,
                r["cue_start_frame"],
                r["cue_end_frame"],
                r["cue_timebase_hz"],
                r["title"],
                json.dumps(r["artists"], ensure_ascii=False),
                r["album"],
                r["year"],
                r["duration_ms"],
                r["audio_format"],
                r["edition_label"],
                r["label_hint"],
                r["relative_path"],
                r["primary_genre"],
                json.dumps(r["sub_genres"], ensure_ascii=False),
                r["vocal_type"],
                json.dumps(r["mood_tags"], ensure_ascii=False),
                r["genre_confidence"],
                json.dumps(r["genre_sources"], ensure_ascii=False),
                r["dsp"]["sub_bass_30_60"],
                r["dsp"]["bass_60_120"],
                r["dsp"]["low_mid_120_250"],
                r["dsp"]["sustained_bass_vs_kick"],
                r["dsp"]["dynamic_range_db"],
                r["dsp"]["loudness_lufs"],
                r["dsp"]["spectral_centroid_hz"],
                r["dsp"]["vocal_ratio"],
                r["dsp"]["harmonic_ratio"],
                r["dsp"]["onset_density"],
                r["dsp"]["stereo_width"],
            )
            for i, r in enumerate(rows)
        ],
    )
    fcon.execute("CREATE INDEX idx_ac_rec ON acoustic_tracks(recording_id);")
    fcon.execute("CREATE INDEX idx_ac_fwk ON acoustic_tracks(folded_work_key);")
    fcon.execute("CREATE INDEX idx_ac_art ON acoustic_tracks(folded_artist_key);")
    fcon.execute("CREATE INDEX idx_ac_genre ON acoustic_tracks(primary_genre, genre_confidence DESC);")
    fcon.execute("CREATE INDEX idx_ac_album ON acoustic_tracks(album);")
    fcon.execute("CREATE INDEX idx_ac_label ON acoustic_tracks(label_hint);")
    fcon.execute("CREATE INDEX idx_ac_cue ON acoustic_tracks(is_cue_segment);")
    fcon.commit()
    fcon.close()

    genre_dist = Counter(r["primary_genre"] for r in rows)
    cue_count = sum(1 for r in rows if r["is_cue_segment"])
    embedded_count = sum(1 for r in rows if r["embedded_genres"])

    manifest = {
        "schemaVersion": 1,
        "indexVersion": version_tag,
        "modelId": MODEL_ID,
        "embeddingDim": EMBEDDING_DIM,
        "trackCount": len(rows),
        "cueTrackCount": cue_count,
        "embeddedGenreTagCount": embedded_count,
        "genreCoveragePct": 100.0,
        "genreDistribution": dict(genre_dist.most_common()),
        "createdAt": int(time.time() * 1000),
    }
    (tmp_bundle / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    if bundle_dir.exists():
        shutil.rmtree(bundle_dir)
    tmp_bundle.rename(bundle_dir)

    # Atomic pointer switch via tmp + rename
    pointer = {"version": version_tag, "dir": version_tag, "updatedAt": manifest["createdAt"]}
    tmp_ptr = publish_dir / f".current.{os.getpid()}.json"
    tmp_ptr.write_text(json.dumps(pointer, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp_ptr.replace(publish_dir / "current.json")

    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description="Mousa M5 Ultra CLAP + 4-Signal Genre Acoustic Indexer")
    parser.add_argument("--collection-db", type=Path, default=DEFAULT_COLLECTION_DB)
    parser.add_argument("--governance-db", type=Path, default=DEFAULT_GOVERNANCE_DB)
    parser.add_argument("--recommendations-db", type=Path, default=DEFAULT_RECOMMENDATIONS_DB)
    parser.add_argument("--state-db", type=Path, default=DEFAULT_STATE_DB)
    parser.add_argument("--publish-dir", type=Path, default=DEFAULT_PUBLISH_DIR)
    parser.add_argument("--hf-home", type=Path, default=DEFAULT_HF_HOME)
    parser.add_argument("--limit", type=int, default=2500, help="Target total indexed tracks (0 = full library)")
    parser.add_argument("--workers", type=int, default=4, help="Max concurrent NAS SMB decode workers (<=4)")
    parser.add_argument("--publish-every", type=int, default=2500, help="Publish atomic snapshot every N new tracks")
    parser.add_argument("--publish-only", action="store_true", help="Skip indexing and republish from state DB")
    parser.add_argument("--sync-m2max", action="store_true", help="Atomically sync each published snapshot to m2max")
    parser.add_argument("--sync-script", type=Path, default=None, help="Optional override path for sync script")
    args = parser.parse_args()

    def maybe_sync_m2max() -> None:
        if not args.sync_m2max:
            return
        sync_script = args.sync_script if args.sync_script else (Path(__file__).resolve().parent / "sync_to_m2max.sh")
        if not sync_script.is_file():
            return
        try:
            r = subprocess.run(["bash", str(sync_script), str(args.publish_dir), "m2max"], timeout=300, check=False)
            if r.returncode == 0:
                # Prune older versioned dirs locally (keep 3 newest for hot-reload margin)
                dirs = sorted(
                    [p for p in args.publish_dir.glob("clap-dsp-v1-*") if p.is_dir()],
                    key=lambda p: p.name,
                )
                for old in dirs[:-3]:
                    shutil.rmtree(old, ignore_errors=True)
            else:
                print(f"      [warn] sync_to_m2max exited {r.returncode} (will retry next checkpoint)", flush=True)
        except Exception as exc:
            print(f"      [warn] sync_to_m2max error: {exc}", flush=True)

    try:
        os.nice(15)
    except OSError:
        pass
    workers = max(1, min(4, args.workers))

    state_con = init_state_db(args.state_db)
    if args.publish_only:
        # Audit #R03, #R06, #R15: Filter against current authorized catalog when available AND honor --sync-m2max!
        active_tracks: list[dict[str, Any]] | None = None
        if args.collection_db.is_file():
            active_tracks = load_all_library_tracks(args.collection_db, args.governance_db, include_cue=True)
        tag = f"clap-dsp-v1-{time.strftime('%Y%m%d-%H%M%S')}"
        manifest = publish_index_bundle(state_con, args.publish_dir, tag, active_tracks=active_tracks)
        print(json.dumps(manifest, ensure_ascii=False, indent=2))
        maybe_sync_m2max()
        state_con.close()
        return

    print(f"[1/4] Reading hearts & catalog metadata (read-only)...", flush=True)
    t0 = time.perf_counter()
    heart_rec_ids, heart_work_keys, heart_artist_keys = load_heart_hints(args.recommendations_db)
    all_tracks = load_all_library_tracks(args.collection_db, args.governance_db, include_cue=True)
    print(
        f"      Loaded {len(all_tracks)} tracks ({sum(1 for t in all_tracks if t['is_cue_segment'])} whole-disc CUE) "
        f"& {len(heart_rec_ids)} hearts ({len(heart_artist_keys)} artists) in {time.perf_counter()-t0:.1f}s",
        flush=True,
    )

    ordered = select_priority_queue(
        all_tracks,
        heart_rec_ids,
        heart_work_keys,
        heart_artist_keys,
        limit=None if args.limit <= 0 else args.limit,
    )
    plan = plan_incremental_work(ordered, state_con)
    todo = plan["todo"]
    print(
        f"[2/4] Priority target={len(ordered)}, already_indexed={plan['already_indexed_count']}, "
        f"meta_refreshed={plan['meta_updated_count']}, retried={plan['retried_count']}, "
        f"replaced={plan['replaced_count']}, remaining_todo={len(todo)}",
        flush=True,
    )

    if todo:
        print(f"[3/4] Loading {MODEL_ID} on MPS (single model, workers={workers})...", flush=True)
        engine = ClapAcousticEngine(args.hf_home)
        print(f"      Model ready on {engine.device}. Starting extraction...", flush=True)

        t_run = time.perf_counter()
        ok_new = 0
        fail_new = 0
        last_published_ok = 0
        batch_size = 32
        insert_sql = """
            INSERT OR REPLACE INTO indexed_tracks (
              source_entity_id, recording_id, work_key, folded_work_key, folded_artist_key,
              local_track_id, asset_id, is_cue_segment, cue_start_frame, cue_end_frame, cue_timebase_hz,
              title, artists_json, album, year, duration_ms, audio_format, edition_label, label_hint,
              relative_path, embedded_genres_json, clap_genre_raw_json, clap_vocal_raw_json,
              clap_mood_raw_json, dsp_json, embedding_fp16, indexed_at, file_signature, meta_fingerprint
            ) VALUES (
              ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?
            )
        """
        fail_sql = """
            INSERT INTO failed_tracks (source_entity_id, error, attempted_at, retryable, attempt_count, file_signature)
            VALUES (?,?,?,?,1,?)
            ON CONFLICT(source_entity_id) DO UPDATE SET
              error = excluded.error,
              attempted_at = excluded.attempted_at,
              retryable = excluded.retryable,
              attempt_count = failed_tracks.attempt_count + 1,
              file_signature = excluded.file_signature
        """

        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            for start in range(0, len(todo), batch_size):
                chunk = todo[start : start + batch_size]
                decoded_results = list(pool.map(decode_track_worker, chunk))
                now_ms = int(time.time() * 1000)
                ok_rows = []
                ok_ids = []
                fail_rows = []
                for res in decoded_results:
                    item = res["item"]
                    if not res["ok"]:
                        fail_new += 1
                        err_text = str(res["error"])[:160]
                        fail_rows.append((
                            item["source_entity_id"],
                            err_text,
                            now_ms,
                            1 if is_retryable_decode_error(err_text) else 0,
                            item.get("file_signature"),
                        ))
                        continue
                    try:
                        emb_fp16, dsp, g_raw, v_raw, m_raw = engine.encode_and_analyze(
                            res["slices_mono"], res["stereo_width"]
                        )
                        dur_ms = item["duration_ms"] or res["measured_dur_ms"]
                        ok_rows.append((
                            item["source_entity_id"],
                            item["recording_id"],
                            item["work_key"],
                            item["folded_work_key"],
                            item["folded_artist_key"],
                            item["local_track_id"],
                            item["asset_id"],
                            1 if item["is_cue_segment"] else 0,
                            item["cue_start_frame"],
                            item["cue_end_frame"],
                            item["cue_timebase_hz"],
                            item["title"],
                            json.dumps(item["artists"], ensure_ascii=False),
                            item["album"],
                            item["year"],
                            dur_ms,
                            item["audio_format"],
                            item["edition_label"],
                            item["label_hint"],
                            item["relative_path"],
                            json.dumps(res["embedded_genres"], ensure_ascii=False),
                            json.dumps(g_raw, ensure_ascii=False),
                            json.dumps(v_raw, ensure_ascii=False),
                            json.dumps(m_raw, ensure_ascii=False),
                            json.dumps(dsp, ensure_ascii=False),
                            emb_fp16.tobytes(),
                            now_ms,
                            item.get("file_signature"),
                            item.get("meta_fingerprint") or compute_track_meta_fingerprint(item),
                        ))
                        ok_ids.append((item["source_entity_id"],))
                        ok_new += 1
                    except Exception as exc:
                        fail_new += 1
                        err_text = str(exc)[:160]
                        fail_rows.append((
                            item["source_entity_id"],
                            err_text,
                            now_ms,
                            1 if is_retryable_decode_error(err_text) else 0,
                            item.get("file_signature"),
                        ))

                if ok_rows:
                    state_con.executemany(insert_sql, ok_rows)
                    state_con.executemany("DELETE FROM failed_tracks WHERE source_entity_id = ?", ok_ids)
                if fail_rows:
                    state_con.executemany(fail_sql, fail_rows)
                state_con.commit()

                elapsed = max(0.001, time.perf_counter() - t_run)
                done_so_far = ok_new + fail_new
                rate = ok_new / elapsed * 3600.0
                if done_so_far % 128 < batch_size or start + batch_size >= len(todo):
                    print(
                        f"      Progress {done_so_far}/{len(todo)} (ok={ok_new}, fail={fail_new}, "
                        f"rate={rate:.0f} tracks/hr, elapsed={elapsed:.1f}s)",
                        flush=True,
                    )
                if args.publish_every > 0 and (ok_new - last_published_ok) >= args.publish_every and (start + batch_size) < len(todo):
                    last_published_ok = ok_new
                    tag = f"clap-dsp-v1-{time.strftime('%Y%m%d-%H%M%S')}"
                    # Re-read authorized catalog at checkpoint so mid-run root revocation is respected (#R03)
                    fresh_active = load_all_library_tracks(args.collection_db, args.governance_db, include_cue=True)
                    manifest = publish_index_bundle(state_con, args.publish_dir, tag, active_tracks=fresh_active)
                    print(f"      [checkpoint publish] {tag} ({manifest['trackCount']} tracks)", flush=True)
                    maybe_sync_m2max()

        if engine.device.type == "mps":
            torch.mps.empty_cache()

    print("[4/4] Running 4-signal calibrated genre fusion & atomic bundle publish...", flush=True)
    # Re-read authorized catalog before final publish so mid-run revocations/removals are excluded (#R03, #R06)
    final_active = load_all_library_tracks(args.collection_db, args.governance_db, include_cue=True)
    tag = f"clap-dsp-v1-{time.strftime('%Y%m%d-%H%M%S')}"
    manifest = publish_index_bundle(state_con, args.publish_dir, tag, active_tracks=final_active)
    print(json.dumps(manifest, ensure_ascii=False, indent=2), flush=True)
    maybe_sync_m2max()
    state_con.close()


if __name__ == "__main__":
    main()
