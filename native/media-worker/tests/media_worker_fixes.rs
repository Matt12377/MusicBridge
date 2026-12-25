use base64::{Engine as _, engine::general_purpose::STANDARD};
use image::{DynamicImage, ImageFormat, Rgb, RgbImage};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::io::{BufRead, BufReader, Cursor, Write};
use std::process::{Command, Stdio};

fn run_worker_job(job: Value, data: Option<&[u8]>, forbidden: &[(usize, usize)]) -> Value {
    let mut child = Command::new(env!("CARGO_BIN_EXE_musicbridge-media-worker"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn media-worker");

    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    let job_id = job["jobId"].as_str().unwrap().to_owned();

    writeln!(stdin, "{job}").unwrap();
    stdin.flush().unwrap();

    loop {
        let mut line = String::new();
        let n = stdout.read_line(&mut line).expect("read stdout");
        assert!(n > 0, "worker closed stdout unexpectedly");
        let msg: Value = serde_json::from_str(&line).expect("json message");
        match msg.get("kind").and_then(Value::as_str) {
            Some("ready") => continue,
            Some("read") => {
                let bytes = data.expect("unexpected read RPC for non-reader job");
                let req_id = msg["requestId"].as_u64().unwrap();
                let offset = msg["offset"].as_u64().unwrap() as usize;
                let length = msg["length"].as_u64().unwrap() as usize;
                assert!(length <= 65536 && offset + length <= bytes.len());
                for &(start, end) in forbidden {
                    assert!(
                        offset + length <= start || offset >= end,
                        "read [{offset}..{}) touched forbidden span [{start}..{end})",
                        offset + length
                    );
                }
                let reply = json!({
                    "kind": "read-result",
                    "jobId": job_id,
                    "requestId": req_id,
                    "base64": STANDARD.encode(&bytes[offset..offset + length]),
                });
                writeln!(stdin, "{reply}").unwrap();
                stdin.flush().unwrap();
            }
            Some("result") => {
                drop(stdin);
                let _ = child.wait();
                return msg;
            }
            other => panic!("unexpected worker message kind: {other:?}"),
        }
    }
}

fn run_read_job(operation: &str, bytes: &[u8], extra: Value, forbidden: &[(usize, usize)]) -> Value {
    let lyrics = operation == "embedded-lyrics";
    let mut job = json!({
        "kind": "job",
        "protocol": 1,
        "jobId": "00000000-0000-4000-8000-000000000002",
        "operation": operation,
        "includeEmbeddedArtwork": !lyrics,
        "queueWaitMs": 0.0,
        "slowThresholdMs": 5000.0,
        "size": bytes.len(),
        "budget": {
            "textFieldBytes": 4096,
            "totalTextBytes": 65536,
            "coverBytes": 4 * 1024 * 1024,
            "totalReadBytes": if lyrics { 512 * 1024 } else { 4 * 1024 * 1024 },
            "singleReadBytes": 65536,
            "singleAllocationBytes": if lyrics { 128 * 1024 } else { 4 * 1024 * 1024 },
            "totalAllocationBytes": 8 * 1024 * 1024,
            "timeoutMs": 2000
        }
    });
    if let Some(map) = extra.as_object() {
        for (k, v) in map {
            job[k] = v.clone();
        }
    }
    run_worker_job(job, Some(bytes), forbidden)
}

fn run_process_image(bytes: &[u8]) -> Value {
    let job = json!({
        "kind": "job",
        "protocol": 1,
        "jobId": "00000000-0000-4000-8000-000000000003",
        "operation": "process-image",
        "queueWaitMs": 0.0,
        "slowThresholdMs": 5000.0,
        "base64": STANDARD.encode(bytes),
        "maxEdge": 256,
        "maxOutputBytes": 512 * 1024,
        "gridSize": 64
    });
    run_worker_job(job, None, &[])
}

fn syncsafe(n: usize) -> [u8; 4] {
    [
        ((n >> 21) & 0x7f) as u8,
        ((n >> 14) & 0x7f) as u8,
        ((n >> 7) & 0x7f) as u8,
        (n & 0x7f) as u8,
    ]
}

fn id3_unsync(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len() + 16);
    for (i, &b) in bytes.iter().enumerate() {
        out.push(b);
        if b == 0xff && bytes.get(i + 1).is_some_and(|&n| n == 0 || n >= 0xe0) {
            out.push(0);
        }
    }
    out
}

fn id3_frame(id: &[u8], body: &[u8], version: u8, flags: [u8; 2]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(id);
    if version == 2 {
        assert_eq!(id.len(), 3);
        let n = body.len();
        out.extend_from_slice(&[((n >> 16) & 0xff) as u8, ((n >> 8) & 0xff) as u8, (n & 0xff) as u8]);
    } else {
        assert_eq!(id.len(), 4);
        if version == 4 {
            out.extend_from_slice(&syncsafe(body.len()));
        } else {
            out.extend_from_slice(&(body.len() as u32).to_be_bytes());
        }
        out.extend_from_slice(&flags);
    }
    out.extend_from_slice(body);
    out
}

fn id3_tag(version: u8, flags: u8, frames: &[Vec<u8>], pad: usize) -> Vec<u8> {
    let mut body = Vec::new();
    for frame in frames {
        body.extend_from_slice(frame);
    }
    body.resize(body.len() + pad, 0);
    let mut out = vec![b'I', b'D', b'3', version, 0, flags];
    out.extend_from_slice(&syncsafe(body.len()));
    out.extend_from_slice(&body);
    out
}

fn uslt_body(encoding: u8, text: &str) -> Vec<u8> {
    let mut out = vec![encoding, b'e', b'n', b'g'];
    match encoding {
        1 => {
            out.extend_from_slice(&[0xff, 0xfe, 0, 0, 0xff, 0xfe]);
            for u in text.encode_utf16() { out.extend_from_slice(&u.to_le_bytes()); }
        }
        2 => {
            out.extend_from_slice(&[0, 0]);
            for u in text.encode_utf16() { out.extend_from_slice(&u.to_be_bytes()); }
        }
        0 => {
            out.push(0);
            out.extend(text.chars().map(|c| c as u8));
        }
        _ => {
            out.push(0);
            out.extend_from_slice(text.as_bytes());
        }
    }
    out
}

fn sylt_body(lines: &[(u32, &str)]) -> Vec<u8> {
    let mut out = vec![3, b'e', b'n', b'g', 2, 1, 0];
    for &(ms, text) in lines {
        out.extend_from_slice(text.as_bytes());
        out.push(0);
        out.extend_from_slice(&ms.to_be_bytes());
    }
    out
}

fn txxx_body(desc: &str, value: &str) -> Vec<u8> {
    let mut out = vec![3];
    out.extend_from_slice(desc.as_bytes());
    out.push(0);
    out.extend_from_slice(value.as_bytes());
    out
}

fn mpeg_frame_44100_128k() -> Vec<u8> {
    // MPEG-1 Layer 3, 128 kbps, 44100 Hz, stereo => 417 bytes
    let mut frame = vec![0u8; 417];
    frame[0] = 0xff;
    frame[1] = 0xfb;
    frame[2] = 0x90;
    frame[3] = 0x00;
    frame
}

fn encode_test_image(format: ImageFormat, w: u32, h: u32) -> Vec<u8> {
    let mut img = RgbImage::new(w, h);
    for (x, y, px) in img.enumerate_pixels_mut() {
        *px = Rgb([(x * 13) as u8, (y * 19) as u8, ((x + y) * 7) as u8]);
    }
    let mut buf = Cursor::new(Vec::new());
    DynamicImage::ImageRgb8(img).write_to(&mut buf, format).unwrap();
    buf.into_inner()
}

fn riff_chunk(id: &[u8; 4], payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(8 + payload.len() + payload.len() % 2);
    out.extend_from_slice(id);
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out.extend_from_slice(payload);
    if payload.len() % 2 == 1 { out.push(0); }
    out
}

fn build_wav(extra_chunks: &[Vec<u8>]) -> Vec<u8> {
    let mut fmt = Vec::new();
    fmt.extend_from_slice(&1u16.to_le_bytes());
    fmt.extend_from_slice(&2u16.to_le_bytes());
    fmt.extend_from_slice(&44100u32.to_le_bytes());
    fmt.extend_from_slice(&(44100u32 * 4).to_le_bytes());
    fmt.extend_from_slice(&4u16.to_le_bytes());
    fmt.extend_from_slice(&16u16.to_le_bytes());
    let mut body = b"WAVE".to_vec();
    body.extend_from_slice(&riff_chunk(b"fmt ", &fmt));
    body.extend_from_slice(&riff_chunk(b"data", &vec![0u8; 400]));
    for chunk in extra_chunks {
        body.extend_from_slice(chunk);
    }
    let mut out = b"RIFF".to_vec();
    out.extend_from_slice(&(body.len() as u32).to_le_bytes());
    out.extend_from_slice(&body);
    out
}

// =====================================================================
// FIX 1: APE version upper bound (3980..=10999) + strict validation
// =====================================================================

fn build_ape(version: u16, compression: u16, bits: u16, channels: u16, rate: u32, frames: u32) -> Vec<u8> {
    let descriptor_bytes = 52u32;
    let header_bytes = 24u32;
    let seek_bytes = frames.max(1) * 4;
    let wave_bytes = 0u32;
    let frames_bytes = (frames.max(1) * 16) as u32;
    let audio_at = descriptor_bytes + header_bytes + seek_bytes + wave_bytes;

    let mut out = Vec::new();
    out.extend_from_slice(b"MAC ");
    out.extend_from_slice(&version.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes()); // padding
    out.extend_from_slice(&descriptor_bytes.to_le_bytes());
    out.extend_from_slice(&header_bytes.to_le_bytes());
    out.extend_from_slice(&seek_bytes.to_le_bytes());
    out.extend_from_slice(&wave_bytes.to_le_bytes());
    out.extend_from_slice(&frames_bytes.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes()); // frames_bytes_high
    out.extend_from_slice(&0u32.to_le_bytes()); // terminating_data_bytes
    out.extend_from_slice(&[0u8; 16]); // MD5
    assert_eq!(out.len(), 52);

    let blocks_per_frame = 73_728u32;
    let final_frame_blocks = 22_050u32;
    out.extend_from_slice(&compression.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes()); // format flags
    out.extend_from_slice(&blocks_per_frame.to_le_bytes());
    out.extend_from_slice(&final_frame_blocks.to_le_bytes());
    out.extend_from_slice(&frames.to_le_bytes());
    out.extend_from_slice(&bits.to_le_bytes());
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&rate.to_le_bytes());
    assert_eq!(out.len(), 76);

    for i in 0..frames.max(1) {
        out.extend_from_slice(&(audio_at + i * 16).to_le_bytes());
    }
    out.resize(audio_at as usize + frames_bytes as usize, 0x55);
    out
}

#[test]
fn fix1_ape_accepts_modern_v4_to_v10_and_rejects_invalid_versions_or_structure() {
    for version in [3980u16, 3990, 4110, 4330, 10000, 10920, 10999] {
        let ape = build_ape(version, 2000, 16, 2, 44100, 2);
        let res = run_read_job("metadata", &ape, json!({"cueInputMetadataEnabled": true}), &[]);
        assert_eq!(res["ok"], true, "APE version {version} should succeed: {res}");
        let tech = &res["value"]["technical"];
        assert_eq!(tech["container"], "APE");
        assert_eq!(tech["codec"], "APE");
        assert_eq!(tech["lossless"], true);
        assert_eq!(tech["sampleRateHz"], 44100);
        assert_eq!(tech["channels"], 2);
        assert_eq!(tech["bitsPerSample"], 16);
        let expected_dur = (73_728.0 + 22_050.0) / 44100.0;
        assert!((tech["durationSeconds"].as_f64().unwrap() - expected_dur).abs() < 1e-6);
    }

    // Unsupported APE versions (< 3980 or > 10999)
    for bad_ver in [3970u16, 3979, 11000, 65535] {
        let ape = build_ape(bad_ver, 2000, 16, 2, 44100, 2);
        let res = run_read_job("metadata", &ape, json!({"cueInputMetadataEnabled": true}), &[]);
        assert_eq!(res["ok"], false, "APE version {bad_ver} must fail");
        assert_eq!(res["code"], "UNSUPPORTED");
    }

    // Invalid compression / bits / channels / seektable / truncation must fail with PARSE_FAILED
    let bad_cases = vec![
        build_ape(4110, 1500, 16, 2, 44100, 2),
        build_ape(4110, 2000, 20, 2, 44100, 2),
        build_ape(4110, 2000, 16, 0, 44100, 2),
        build_ape(4110, 2000, 16, 3, 44100, 2),
        build_ape(4110, 2000, 16, 2, 0, 2),
        {
            let mut bad_seek = build_ape(10000, 2000, 16, 2, 44100, 2);
            // Make second seek entry equal to first (non-monotonic)
            let first = bad_seek[76..80].to_vec();
            bad_seek[80..84].copy_from_slice(&first);
            bad_seek
        },
        {
            let mut trunc = build_ape(10000, 2000, 16, 2, 44100, 2);
            trunc.truncate(trunc.len() - 4);
            trunc
        },
    ];
    for (idx, bad) in bad_cases.iter().enumerate() {
        let res = run_read_job("metadata", bad, json!({"cueInputMetadataEnabled": true}), &[]);
        assert_eq!(res["ok"], false, "malformed APE case {idx} must fail");
        assert_eq!(res["code"], "PARSE_FAILED", "malformed APE case {idx}: {res}");
    }
}

// =====================================================================
// FIX 2: Embedded lyrics full format coverage + SYLT newline support
// =====================================================================

#[test]
fn fix2_mp3_embedded_lyrics_uslt_sylt_newlines_txxx_dli_unsync_and_v22() {
    let lrc = "[00:01.00]第一行\n[00:03.00]第二行";

    // 1. ID3v2.4 with:
    //    - USLT with Data Length Indicator (0x01) + Unsynchronisation (0x02) + UTF-16LE BOM (0xFF 0xFE -> 0xFF 0x00 0xFE!)
    //    - SYLT with \n and \r\n newlines inside synchronized frames
    //    - TXXX with LYRICS + huge non-lyrics TXXX (skipped!) + huge APIC (skipped!)
    let uslt_utf16 = uslt_body(1, lrc);
    let mut dli_uslt_raw = syncsafe(uslt_utf16.len()).to_vec();
    dli_uslt_raw.extend_from_slice(&id3_unsync(&uslt_utf16));
    let f_uslt = id3_frame(b"USLT", &dli_uslt_raw, 4, [0, 0x03]); // DLI + unsync

    let f_sylt = id3_frame(
        b"SYLT",
        &sylt_body(&[(1000, "\n第一句"), (2500, "第二句\r\n"), (4000, "主句\r\n翻译句")]),
        4,
        [0, 0],
    );
    let f_txxx_lyrics = id3_frame(b"TXXX", &txxx_body("UNSYNCEDLYRICS", "[00:05.00]TXXX歌词"), 4, [0, 0]);
    let f_txxx_other = id3_frame(b"TXXX", &txxx_body("REPLAYGAIN_TRACK_GAIN", &"-6.5 dB ".repeat(4000)), 4, [0, 0]);
    let f_apic = id3_frame(b"APIC", &vec![0x61u8; 200_000], 4, [0, 0]);

    let tag = id3_tag(4, 0, &[f_apic, f_txxx_other, f_uslt, f_sylt, f_txxx_lyrics], 16);
    let apic_payload_start = 10 + 10;
    let apic_payload_end = apic_payload_start + 200_000;
    let mpeg_start = tag.len() + 64; // 64 bytes of zero padding before MPEG sync
    let mut mp3 = tag;
    mp3.resize(mpeg_start, 0);
    mp3.extend_from_slice(&mpeg_frame_44100_128k());

    let res = run_read_job(
        "embedded-lyrics",
        &mp3,
        json!({}),
        &[(apic_payload_start, apic_payload_end)],
    );
    assert_eq!(res["ok"], true, "MP3 lyrics failed: {res}");
    let items = res["value"]["items"].as_array().unwrap();
    assert_eq!(items.len(), 3, "expected USLT + SYLT + TXXX: {items:?}");
    assert_eq!(items[0], json!({"kind": "uslt", "text": lrc}));
    assert_eq!(
        items[1],
        json!({
            "kind": "sylt",
            "lines": [
                {"startMs": 1000, "text": "第一句"},
                {"startMs": 2500, "text": "第二句"},
                {"startMs": 4000, "text": "主句"},
                {"startMs": 4000, "text": "翻译句"}
            ]
        })
    );
    assert_eq!(items[2], json!({"kind": "uslt", "text": "[00:05.00]TXXX歌词"}));
    assert!(res["value"]["readEvidence"]["bytesRead"].as_u64().unwrap() < 16 * 1024);

    // 2. ID3v2.2 ULT
    let mut mp3_v22 = id3_tag(2, 0, &[id3_frame(b"ULT", &uslt_body(1, lrc), 2, [0, 0])], 0);
    mp3_v22.extend_from_slice(&mpeg_frame_44100_128k());
    let res_v22 = run_read_job("embedded-lyrics", &mp3_v22, json!({}), &[]);
    assert_eq!(res_v22["ok"], true, "{res_v22}");
    assert_eq!(res_v22["value"]["items"], json!([{"kind": "uslt", "text": lrc}]));

    // 3. SYLT with unsafe control char (e.g. BEL 0x07 or TAB 0x09 or DEL 0x7f) must still reject!
    for bad in ["abc\x07def", "abc\tdef", "abc\x7fdef"] {
        let mut bad_mp3 = id3_tag(4, 0, &[id3_frame(b"SYLT", &sylt_body(&[(1000, bad)]), 4, [0, 0])], 0);
        bad_mp3.extend_from_slice(&mpeg_frame_44100_128k());
        let res = run_read_job("embedded-lyrics", &bad_mp3, json!({}), &[]);
        assert_eq!(res["ok"], false, "unsafe SYLT control char {bad:?} must fail");
        assert_eq!(res["code"], "PARSE_FAILED");
    }

    // 4. Raw MP3 without ID3 returns empty items cleanly
    let raw_mp3 = mpeg_frame_44100_128k();
    let res_raw = run_read_job("embedded-lyrics", &raw_mp3, json!({}), &[]);
    assert_eq!(res_raw["ok"], true, "{res_raw}");
    assert_eq!(res_raw["value"]["items"], json!([]));
}

fn mp4_atom(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
    let mut out = ((8 + body.len()) as u32).to_be_bytes().to_vec();
    out.extend_from_slice(kind);
    out.extend_from_slice(body);
    out
}

fn mp4_data(data_type: u32, payload: &[u8]) -> Vec<u8> {
    let mut body = data_type.to_be_bytes().to_vec();
    body.extend_from_slice(&0u32.to_be_bytes());
    body.extend_from_slice(payload);
    mp4_atom(b"data", &body)
}

#[test]
fn fix2_m4a_embedded_lyrics_cyr_utf8_utf16_freeform_and_malformed_rejection() {
    let lrc_utf8 = "[00:01.00]M4A中文歌词";
    let lrc_utf16 = "[00:02.00]UTF16歌词";
    let mut utf16_be = Vec::new();
    for u in lrc_utf16.encode_utf16() { utf16_be.extend_from_slice(&u.to_be_bytes()); }

    let lyr_atom = mp4_atom(b"\xa9lyr", &[mp4_data(1, lrc_utf8.as_bytes()), mp4_data(2, &utf16_be)].concat());
    let mut freeform_lyrics_body = Vec::new();
    freeform_lyrics_body.extend_from_slice(&mp4_atom(b"mean", b"\0\0\0\0com.apple.iTunes"));
    freeform_lyrics_body.extend_from_slice(&mp4_atom(b"name", b"\0\0\0\0LYRICS"));
    freeform_lyrics_body.extend_from_slice(&mp4_data(1, b"[00:03.00]Freeform"));
    let freeform_lyrics = mp4_atom(b"----", &freeform_lyrics_body);

    let mut freeform_ignored_body = Vec::new();
    freeform_ignored_body.extend_from_slice(&mp4_atom(b"mean", b"\0\0\0\0com.apple.iTunes"));
    freeform_ignored_body.extend_from_slice(&mp4_atom(b"name", b"\0\0\0\0iTunSMPB"));
    freeform_ignored_body.extend_from_slice(&mp4_data(1, &vec![b'0'; 100_000]));
    let freeform_ignored = mp4_atom(b"----", &freeform_ignored_body);

    let covr = mp4_atom(b"covr", &mp4_data(13, &vec![0xaa; 150_000]));
    let ilst = mp4_atom(b"ilst", &[covr, freeform_ignored, lyr_atom, freeform_lyrics].concat());
    let mut meta_body = vec![0u8; 4]; // FullBox version + flags
    meta_body.extend_from_slice(&mp4_atom(b"hdlr", &[0u8; 24]));
    meta_body.extend_from_slice(&ilst);
    let udta = mp4_atom(b"udta", &mp4_atom(b"meta", &meta_body));
    let moov = mp4_atom(b"moov", &udta);
    let ftyp = mp4_atom(b"ftyp", b"M4A \0\0\0\0M4A isom");
    let mdat_payload = vec![0xbb; 200_000];
    let mdat = mp4_atom(b"mdat", &mdat_payload);

    let mdat_start = ftyp.len() + moov.len() + 8;
    let mdat_end = mdat_start + mdat_payload.len();
    let m4a = [ftyp.as_slice(), moov.as_slice(), mdat.as_slice()].concat();

    let res = run_read_job("embedded-lyrics", &m4a, json!({}), &[(mdat_start, mdat_end)]);
    assert_eq!(res["ok"], true, "M4A lyrics failed: {res}");
    assert_eq!(
        res["value"]["items"],
        json!([
            {"kind": "uslt", "text": lrc_utf8},
            {"kind": "uslt", "text": lrc_utf16},
            {"kind": "uslt", "text": "[00:03.00]Freeform"}
        ])
    );
    assert!(res["value"]["readEvidence"]["bytesRead"].as_u64().unwrap() < 16 * 1024);

    // Oversized ©lyr (> 64 KiB) must fail with BUDGET_EXCEEDED
    let huge_lyr = mp4_atom(b"\xa9lyr", &mp4_data(1, &vec![b'a'; 70_000]));
    let huge_meta = [vec![0u8; 4], mp4_atom(b"ilst", &huge_lyr)].concat();
    let huge_m4a = [ftyp.clone(), mp4_atom(b"moov", &mp4_atom(b"udta", &mp4_atom(b"meta", &huge_meta)))].concat();
    let res_huge = run_read_job("embedded-lyrics", &huge_m4a, json!({}), &[]);
    assert_eq!(res_huge["code"], "BUDGET_EXCEEDED");

    // Truncated box must fail with PARSE_FAILED
    let mut bad_m4a = ftyp;
    bad_m4a.extend_from_slice(&9999u32.to_be_bytes());
    bad_m4a.extend_from_slice(b"moov");
    let res_bad = run_read_job("embedded-lyrics", &bad_m4a, json!({}), &[]);
    assert_eq!(res_bad["code"], "PARSE_FAILED");
}

#[test]
fn fix2_aiff_and_aifc_embedded_lyrics() {
    fn aiff_chunk(id: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut out = id.to_vec();
        out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        out.extend_from_slice(payload);
        if payload.len() % 2 == 1 { out.push(0); }
        out
    }
    let comm_aiff = vec![0u8; 18];
    let ssnd_payload = vec![0x33u8; 100_000];
    let ssnd = aiff_chunk(b"SSND", &ssnd_payload);
    let id3 = id3_tag(
        4,
        0,
        &[
            id3_frame(b"USLT", &uslt_body(3, "[00:01.00]AIFF歌词"), 4, [0, 0]),
            id3_frame(b"SYLT", &sylt_body(&[(2000, "\nAIFF同步")]), 4, [0, 0]),
        ],
        0,
    );
    let id3_chunk = aiff_chunk(b"ID3 ", &id3);
    for form_kind in [b"AIFF", b"AIFC"] {
        let comm = if form_kind == b"AIFC" { [comm_aiff.as_slice(), b"NONE"].concat() } else { comm_aiff.clone() };
        let comm_chunk = aiff_chunk(b"COMM", &comm);
        let body = [form_kind.as_slice(), &comm_chunk, &ssnd, &id3_chunk].concat();
        let mut file = b"FORM".to_vec();
        file.extend_from_slice(&(body.len() as u32).to_be_bytes());
        file.extend_from_slice(&body);
        let ssnd_start = 12 + comm_chunk.len() + 8;
        let ssnd_end = ssnd_start + ssnd_payload.len();
        let res = run_read_job("embedded-lyrics", &file, json!({}), &[(ssnd_start, ssnd_end)]);
        assert_eq!(res["ok"], true, "AIFF/AIFC lyrics failed: {res}");
        assert_eq!(
            res["value"]["items"],
            json!([
                {"kind": "uslt", "text": "[00:01.00]AIFF歌词"},
                {"kind": "sylt", "lines": [{"startMs": 2000, "text": "AIFF同步"}]}
            ])
        );
    }
}

fn ogg_page(flags: u8, serial: u32, seq: u32, laces: &[u8], payload: &[u8]) -> Vec<u8> {
    let mut page = b"OggS".to_vec();
    page.push(0); // version
    page.push(flags);
    page.extend_from_slice(&0u64.to_le_bytes()); // granule
    page.extend_from_slice(&serial.to_le_bytes());
    page.extend_from_slice(&seq.to_le_bytes());
    page.extend_from_slice(&0u32.to_le_bytes()); // crc placeholder
    page.push(laces.len() as u8);
    page.extend_from_slice(laces);
    page.extend_from_slice(payload);
    // Compute Ogg CRC32
    let mut crc = 0u32;
    for (i, &byte) in page.iter().enumerate() {
        let b = if (22..26).contains(&i) { 0 } else { byte };
        crc ^= u32::from(b) << 24;
        for _ in 0..8 {
            crc = (crc << 1) ^ if crc & 0x8000_0000 != 0 { 0x04c1_1db7 } else { 0 };
        }
    }
    page[22..26].copy_from_slice(&crc.to_le_bytes());
    page
}

fn ogg_packet_pages(packet: &[u8], serial: u32, start_seq: &mut u32, first_flags: u8) -> Vec<u8> {
    let mut out = Vec::new();
    let mut all_laces = Vec::new();
    let mut rem = packet.len();
    while rem >= 255 {
        all_laces.push(255u8);
        rem -= 255;
    }
    all_laces.push(rem as u8);

    let mut lace_pos = 0;
    let mut data_pos = 0;
    let mut continued = false;
    while lace_pos < all_laces.len() {
        let take_laces = (all_laces.len() - lace_pos).min(255);
        let slice_laces = &all_laces[lace_pos..lace_pos + take_laces];
        let take_bytes: usize = slice_laces.iter().map(|&l| usize::from(l)).sum();
        let flags = if !continued { first_flags } else { 1 };
        out.extend_from_slice(&ogg_page(flags, serial, *start_seq, slice_laces, &packet[data_pos..data_pos + take_bytes]));
        *start_seq += 1;
        lace_pos += take_laces;
        data_pos += take_bytes;
        continued = true;
    }
    out
}

fn vorbis_comment_block(comments: &[&[u8]]) -> Vec<u8> {
    let mut out = Vec::new();
    let vendor = b"mousa-test";
    out.extend_from_slice(&(vendor.len() as u32).to_le_bytes());
    out.extend_from_slice(vendor);
    out.extend_from_slice(&(comments.len() as u32).to_le_bytes());
    for c in comments {
        out.extend_from_slice(&(c.len() as u32).to_le_bytes());
        out.extend_from_slice(c);
    }
    out
}

#[test]
fn fix2_ogg_vorbis_and_ogg_opus_embedded_lyrics_skip_large_picture_comment() {
    let huge_pic = [b"METADATA_BLOCK_PICTURE=".as_slice(), &vec![b'A'; 300_000]].concat();

    // 1. OGG Vorbis with huge METADATA_BLOCK_PICTURE spanning multiple pages + LYRICS
    let mut vorbis_id = b"\x01vorbis".to_vec();
    vorbis_id.extend_from_slice(&0u32.to_le_bytes());
    vorbis_id.push(2); // channels
    vorbis_id.extend_from_slice(&44100u32.to_le_bytes());
    vorbis_id.extend_from_slice(&[0u8; 12]);
    vorbis_id.push(0x88);
    vorbis_id.push(1);
    assert_eq!(vorbis_id.len(), 30);

    let mut vorbis_comments = b"\x03vorbis".to_vec();
    vorbis_comments.extend_from_slice(&vorbis_comment_block(&[
        b"TITLE=Test",
        &huge_pic,
        "LYRICS=[00:01.00]Vorbis歌词".as_bytes(),
    ]));
    vorbis_comments.push(1); // framing bit

    let mut seq = 0u32;
    let mut ogg_vorbis = ogg_packet_pages(&vorbis_id, 7, &mut seq, 2);
    ogg_vorbis.extend_from_slice(&ogg_packet_pages(&vorbis_comments, 7, &mut seq, 0));

    let res_v = run_read_job("embedded-lyrics", &ogg_vorbis, json!({}), &[]);
    assert_eq!(res_v["ok"], true, "OGG Vorbis lyrics failed: {res_v}");
    assert_eq!(res_v["value"]["items"], json!([{"kind": "vorbis-comment", "text": "[00:01.00]Vorbis歌词"}]));
    // 300 KB picture skipped without reading its payload!
    assert!(res_v["value"]["readEvidence"]["bytesRead"].as_u64().unwrap() < 8 * 1024);

    // 2. OGG Opus with OpusHead + OpusTags (multi-page) + SYNCEDLYRICS
    let mut opus_head = b"OpusHead".to_vec();
    opus_head.push(1); // version
    opus_head.push(2); // channels
    opus_head.extend_from_slice(&312u16.to_le_bytes()); // preskip
    opus_head.extend_from_slice(&48000u32.to_le_bytes());
    opus_head.extend_from_slice(&0i16.to_le_bytes());
    opus_head.push(0); // mapping family
    assert_eq!(opus_head.len(), 19);

    let mut opus_tags = b"OpusTags".to_vec();
    opus_tags.extend_from_slice(&vorbis_comment_block(&[
        &huge_pic,
        "SYNCEDLYRICS=[00:02.00]Opus歌词".as_bytes(),
    ]));
    let mut seq = 0u32;
    let mut ogg_opus = ogg_packet_pages(&opus_head, 9, &mut seq, 2);
    ogg_opus.extend_from_slice(&ogg_packet_pages(&opus_tags, 9, &mut seq, 0));

    let res_o = run_read_job("embedded-lyrics", &ogg_opus, json!({}), &[]);
    assert_eq!(res_o["ok"], true, "OGG Opus lyrics failed: {res_o}");
    assert_eq!(res_o["value"]["items"], json!([{"kind": "vorbis-comment", "text": "[00:02.00]Opus歌词"}]));
    assert!(res_o["value"]["readEvidence"]["bytesRead"].as_u64().unwrap() < 8 * 1024);

    // 3. Unsupported Ogg codec (e.g. fishead) -> UNSUPPORTED
    let mut seq = 0u32;
    let bad_ogg = ogg_packet_pages(b"fishead\0\0\0\0\0", 1, &mut seq, 2);
    assert_eq!(run_read_job("embedded-lyrics", &bad_ogg, json!({}), &[])["code"], "UNSUPPORTED");
}

fn build_dsf(id3: Option<&[u8]>) -> (Vec<u8>, (usize, usize)) {
    let data_payload = vec![0x69u8; 8192]; // 2ch * 4096 block
    let data_chunk_size = 12u64 + data_payload.len() as u64;
    let metadata_offset = if id3.is_some() { 92u64 + data_payload.len() as u64 } else { 0u64 };
    let total_size = 92u64 + data_payload.len() as u64 + id3.map_or(0, |b| b.len() as u64);

    let mut out = Vec::new();
    out.extend_from_slice(b"DSD ");
    out.extend_from_slice(&28u64.to_le_bytes());
    out.extend_from_slice(&total_size.to_le_bytes());
    out.extend_from_slice(&metadata_offset.to_le_bytes());
    // fmt chunk (52 bytes)
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&52u64.to_le_bytes());
    out.extend_from_slice(&1u32.to_le_bytes()); // format version
    out.extend_from_slice(&0u32.to_le_bytes()); // format id = DSD raw
    out.extend_from_slice(&2u32.to_le_bytes()); // stereo
    out.extend_from_slice(&2u32.to_le_bytes()); // 2 channels
    out.extend_from_slice(&2_822_400u32.to_le_bytes());
    out.extend_from_slice(&1u32.to_le_bytes()); // bits per sample
    out.extend_from_slice(&32_768u64.to_le_bytes()); // sample count
    out.extend_from_slice(&4096u32.to_le_bytes()); // block size per channel
    out.extend_from_slice(&0u32.to_le_bytes()); // reserved
    // data chunk header
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_chunk_size.to_le_bytes());
    assert_eq!(out.len(), 92);
    out.extend_from_slice(&data_payload);
    if let Some(tag) = id3 {
        out.extend_from_slice(tag);
    }
    (out, (92, 92 + data_payload.len()))
}

fn dff_chunk(id: &[u8; 4], body: &[u8]) -> Vec<u8> {
    let mut out = id.to_vec();
    out.extend_from_slice(&(body.len() as u64).to_be_bytes());
    out.extend_from_slice(body);
    if body.len() % 2 == 1 { out.push(0); }
    out
}

fn build_dff(audio_id: &[u8; 4], inner_id3: Option<&[u8]>, trailing_bytes: Option<&[u8]>) -> (Vec<u8>, (usize, usize)) {
    let fver = dff_chunk(b"FVER", &[1, 5, 0, 0]);
    let fs = dff_chunk(b"FS  ", &2_822_400u32.to_be_bytes());
    let mut chnl_body = 2u16.to_be_bytes().to_vec();
    chnl_body.extend_from_slice(b"SLFTSRGT");
    let chnl = dff_chunk(b"CHNL", &chnl_body);
    let cmpr_tag = if audio_id == b"DST " { b"DST " } else { b"DSD " };
    let mut cmpr_body = cmpr_tag.to_vec();
    cmpr_body.push(14);
    cmpr_body.extend_from_slice(b"not compressed");
    let cmpr = dff_chunk(b"CMPR", &cmpr_body);
    let prop = dff_chunk(b"PROP", &[b"SND ".as_slice(), &fs, &chnl, &cmpr].concat());
    let audio_payload = vec![0x69u8; 200_000];
    let audio = dff_chunk(audio_id, &audio_payload);

    let mut inner = b"DSD ".to_vec();
    inner.extend_from_slice(&fver);
    inner.extend_from_slice(&prop);
    let audio_start = 12 + inner.len() + 12;
    let audio_end = audio_start + audio_payload.len();
    inner.extend_from_slice(&audio);
    if let Some(tag) = inner_id3 {
        inner.extend_from_slice(&dff_chunk(b"ID3 ", tag));
    }

    let mut out = b"FRM8".to_vec();
    out.extend_from_slice(&(inner.len() as u64).to_be_bytes());
    out.extend_from_slice(&inner);
    if let Some(tail) = trailing_bytes {
        out.extend_from_slice(tail);
    }
    (out, (audio_start, audio_end))
}

#[test]
fn fix2_dsf_and_dff_embedded_lyrics_including_dst_and_trailing_id3() {
    let id3 = id3_tag(
        4,
        0,
        &[
            id3_frame(b"USLT", &uslt_body(3, "[00:01.00]DSD歌词"), 4, [0, 0]),
            id3_frame(b"SYLT", &sylt_body(&[(3000, "\nDSD同步")]), 4, [0, 0]),
        ],
        0,
    );

    // 1. DSF with trailing ID3v2
    let (dsf, dsf_audio) = build_dsf(Some(&id3));
    let res_dsf = run_read_job("embedded-lyrics", &dsf, json!({}), &[dsf_audio]);
    assert_eq!(res_dsf["ok"], true, "DSF lyrics failed: {res_dsf}");
    assert_eq!(
        res_dsf["value"]["items"],
        json!([
            {"kind": "uslt", "text": "[00:01.00]DSD歌词"},
            {"kind": "sylt", "lines": [{"startMs": 3000, "text": "DSD同步"}]}
        ])
    );

    // 2. DSF without metadata -> empty items
    let (dsf_empty, dsf_empty_audio) = build_dsf(None);
    let res_dsf_empty = run_read_job("embedded-lyrics", &dsf_empty, json!({}), &[dsf_empty_audio]);
    assert_eq!(res_dsf_empty["ok"], true, "{res_dsf_empty}");
    assert_eq!(res_dsf_empty["value"]["items"], json!([]));

    // 3. DFF with inner ID3 chunk after DSD and after DST
    for audio_id in [b"DSD ", b"DST "] {
        let (dff, audio_span) = build_dff(audio_id, Some(&id3), None);
        let res = run_read_job("embedded-lyrics", &dff, json!({}), &[audio_span]);
        assert_eq!(res["ok"], true, "DFF({audio_id:?}) inner ID3 lyrics failed: {res}");
        assert_eq!(res["value"]["items"][0]["text"], "[00:01.00]DSD歌词");
    }

    // 4. DFF with trailing raw ID3v2 after FRM8 AND trailing 12-byte ID3 chunk after FRM8
    let (dff_raw_tail, span1) = build_dff(b"DSD ", None, Some(&id3));
    let res1 = run_read_job("embedded-lyrics", &dff_raw_tail, json!({}), &[span1]);
    assert_eq!(res1["ok"], true, "DFF trailing raw ID3 lyrics failed: {res1}");
    assert_eq!(res1["value"]["items"][0]["text"], "[00:01.00]DSD歌词");

    let trailing_chunk = dff_chunk(b"ID3 ", &id3);
    let (dff_chunk_tail, span2) = build_dff(b"DSD ", None, Some(&trailing_chunk));
    let res2 = run_read_job("embedded-lyrics", &dff_chunk_tail, json!({}), &[span2]);
    assert_eq!(res2["ok"], true, "DFF trailing ID3 chunk lyrics failed: {res2}");
    assert_eq!(res2["value"]["items"][0]["text"], "[00:01.00]DSD歌词");
}

#[test]
fn fix2_rf64_wav_embedded_lyrics() {
    let id3 = id3_tag(
        4,
        0,
        &[
            id3_frame(b"USLT", &uslt_body(3, "[00:01.00]RF64歌词"), 4, [0, 0]),
            id3_frame(b"SYLT", &sylt_body(&[(1500, "\r\nRF64同步")]), 4, [0, 0]),
        ],
        0,
    );
    let id3_chunk = riff_chunk(b"ID3 ", &id3);
    let data_bytes = 240u64;
    let frames = 40u64;
    let mut rf64 = b"RF64\xff\xff\xff\xffWAVEds64".to_vec();
    rf64.extend_from_slice(&28u32.to_le_bytes());
    rf64.extend_from_slice(&(72u64 + data_bytes + id3_chunk.len() as u64).to_le_bytes());
    rf64.extend_from_slice(&data_bytes.to_le_bytes());
    rf64.extend_from_slice(&frames.to_le_bytes());
    rf64.extend_from_slice(&0u32.to_le_bytes());
    rf64.extend_from_slice(b"fmt \x10\0\0\0\x01\0\x02\0");
    rf64.extend_from_slice(&48000u32.to_le_bytes());
    rf64.extend_from_slice(&288000u32.to_le_bytes());
    rf64.extend_from_slice(b"\x06\0\x18\0data\xff\xff\xff\xff");
    let pcm_start = rf64.len();
    rf64.resize(pcm_start + data_bytes as usize, 0);
    let pcm_end = rf64.len();
    rf64.extend_from_slice(&id3_chunk);

    let res = run_read_job("embedded-lyrics", &rf64, json!({}), &[(pcm_start, pcm_end)]);
    assert_eq!(res["ok"], true, "RF64 lyrics failed: {res}");
    assert_eq!(
        res["value"]["items"],
        json!([
            {"kind": "uslt", "text": "[00:01.00]RF64歌词"},
            {"kind": "sylt", "lines": [{"startMs": 1500, "text": "RF64同步"}]}
        ])
    );
}

// =====================================================================
// FIX 3: Embedded WebP artwork + trailing-zero-padded JPEG & PNG covers
// =====================================================================

fn apic_frame(mime: &str, image_bytes: &[u8]) -> Vec<u8> {
    let mut body = vec![0u8]; // ISO-8859-1
    body.extend_from_slice(mime.as_bytes());
    body.push(0);
    body.push(3); // front cover
    body.push(0); // empty description
    body.extend_from_slice(image_bytes);
    id3_frame(b"APIC", &body, 4, [0, 0])
}

#[test]
fn fix3_embedded_webp_and_trailing_padded_jpeg_png_covers() {
    let webp = encode_test_image(ImageFormat::WebP, 24, 16);
    let jpg = encode_test_image(ImageFormat::Jpeg, 24, 16);
    let png = encode_test_image(ImageFormat::Png, 24, 16);

    let mut padded_jpg = jpg.clone();
    padded_jpg.extend_from_slice(&[0u8; 32]);
    let mut padded_png = png.clone();
    padded_png.extend_from_slice(&[0u8; 24]);

    // 1. Embedded WebP cover inside WAV ID3 APIC -> metadata + embedded-artwork + process-image!
    let wav_webp = build_wav(&[riff_chunk(b"id3 ", &id3_tag(4, 0, &[apic_frame("image/webp", &webp)], 0))]);
    let meta_webp = run_read_job("metadata", &wav_webp, json!({}), &[]);
    assert_eq!(meta_webp["ok"], true, "WAV with WebP cover failed: {meta_webp}");
    assert_eq!(meta_webp["value"]["coverEvidence"][0]["mime"], "image/webp");
    assert_eq!(meta_webp["value"]["coverEvidence"][0]["bytes"], webp.len());
    assert_eq!(
        meta_webp["value"]["coverEvidence"][0]["sha256"],
        format!("{:x}", Sha256::digest(&webp))
    );

    let art_webp = run_read_job("embedded-artwork", &wav_webp, json!({}), &[]);
    assert_eq!(art_webp["ok"], true, "{art_webp}");
    assert_eq!(art_webp["value"]["items"][0]["mime"], "image/webp");
    let extracted_webp = STANDARD.decode(art_webp["value"]["items"][0]["base64"].as_str().unwrap()).unwrap();
    assert_eq!(extracted_webp, webp);

    let proc_webp = run_process_image(&extracted_webp);
    assert_eq!(proc_webp["ok"], true, "process-image on WebP failed: {proc_webp}");
    assert_eq!(proc_webp["value"]["original"], json!({"width": 24, "height": 16, "mime": "image/webp"}));
    assert_eq!(proc_webp["value"]["compatible"]["mime"], "image/jpeg");

    // 2. Trailing-zero-padded JPEG & PNG embedded in WAV -> trimmed cleanly to exact FF D9 / IEND!
    let wav_padded = build_wav(&[riff_chunk(
        b"id3 ",
        &id3_tag(4, 0, &[apic_frame("image/jpeg", &padded_jpg), apic_frame("image/png", &padded_png)], 0),
    )]);
    let art_padded = run_read_job("embedded-artwork", &wav_padded, json!({}), &[]);
    assert_eq!(art_padded["ok"], true, "{art_padded}");
    let items = art_padded["value"]["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(STANDARD.decode(items[0]["base64"].as_str().unwrap()).unwrap(), jpg);
    assert_eq!(STANDARD.decode(items[1]["base64"].as_str().unwrap()).unwrap(), png);

    // 3. Direct process-image on trailing-zero-padded JPEG & PNG succeeds cleanly!
    let proc_jpg = run_process_image(&padded_jpg);
    assert_eq!(proc_jpg["ok"], true, "process-image on padded JPEG failed: {proc_jpg}");
    assert_eq!(proc_jpg["value"]["original"], json!({"width": 24, "height": 16, "mime": "image/jpeg"}));

    let proc_png = run_process_image(&padded_png);
    assert_eq!(proc_png["ok"], true, "process-image on padded PNG failed: {proc_png}");
    assert_eq!(proc_png["value"]["original"], json!({"width": 24, "height": 16, "mime": "image/png"}));

    // 4. Corrupt PNG CRC & truncated JPEG still fail with PARSE_FAILED
    let mut bad_crc = png.clone();
    bad_crc[29] ^= 1;
    assert_eq!(run_process_image(&bad_crc)["code"], "PARSE_FAILED");
    assert_eq!(run_process_image(&jpg[..jpg.len() - 2])["code"], "PARSE_FAILED");
}

// =====================================================================
// FIX 4: Non-UTF-8 WAV LIST/INFO chunk decoding (GBK, Shift_JIS, CP1252)
// =====================================================================

#[test]
fn fix4_non_utf8_wav_info_decoding_gbk_shift_jis_and_cp1252() {
    // 1. GBK Chinese WAV INFO
    let info_gbk = [
        b"INFO".as_slice(),
        &riff_chunk(b"INAM", &[0xC6, 0xDF, 0xC0, 0xEF, 0xCF, 0xE3, 0x00]), // 七里香
        &riff_chunk(b"IART", &[0xD6, 0xDC, 0xBD, 0xDC, 0xC2, 0xD7, 0x00]), // 周杰伦
        &riff_chunk(b"IPRD", &[0xD2, 0xB9, 0xC7, 0xFA, 0x00]),             // 夜曲
        &riff_chunk(b"ICRD", b"2004\0"),
        &riff_chunk(b"IGNR", &[0xC1, 0xF7, 0xD0, 0xD0, 0x00]),             // 流行
    ]
    .concat();
    let wav_gbk = build_wav(&[riff_chunk(b"LIST", &info_gbk)]);
    let res_gbk = run_read_job("metadata", &wav_gbk, json!({"includeGenre": true}), &[]);
    assert_eq!(res_gbk["ok"], true, "GBK WAV failed: {res_gbk}");
    assert_eq!(res_gbk["value"]["fields"]["title"], "七里香");
    assert_eq!(res_gbk["value"]["fields"]["artist"], "周杰伦");
    assert_eq!(res_gbk["value"]["fields"]["album"], "夜曲");
    assert_eq!(res_gbk["value"]["fields"]["year"], "2004");
    assert_eq!(res_gbk["value"]["fields"]["genre"], "流行");

    // 2. Shift_JIS Japanese WAV INFO
    let info_sjis = [
        b"INFO".as_slice(),
        &riff_chunk(b"INAM", &[0x96, 0xE9, 0x82, 0xC9, 0x8B, 0xEC, 0x82, 0xAF, 0x82, 0xE9, 0x00]), // 夜に駆ける
        &riff_chunk(b"IART", &[0x89, 0x46, 0x91, 0xBD, 0x93, 0x63, 0x83, 0x71, 0x83, 0x4A, 0x83, 0x8B, 0x00]), // 宇多田ヒカル
    ]
    .concat();
    let wav_sjis = build_wav(&[riff_chunk(b"LIST", &info_sjis)]);
    let res_sjis = run_read_job("metadata", &wav_sjis, json!({}), &[]);
    assert_eq!(res_sjis["ok"], true, "Shift_JIS WAV failed: {res_sjis}");
    assert_eq!(res_sjis["value"]["fields"]["title"], "夜に駆ける");
    assert_eq!(res_sjis["value"]["fields"]["artist"], "宇多田ヒカル");

    // 3. Windows-1252 Western WAV INFO
    let info_cp1252 = [
        b"INFO".as_slice(),
        &riff_chunk(b"INAM", b"Caf\xE9 \x96 Live\0"),
        &riff_chunk(b"IART", b"Bj\xF6rk\0"),
        &riff_chunk(b"IPRD", b"\xDCber\0"),
    ]
    .concat();
    let wav_cp1252 = build_wav(&[riff_chunk(b"LIST", &info_cp1252)]);
    let res_cp1252 = run_read_job("metadata", &wav_cp1252, json!({}), &[]);
    assert_eq!(res_cp1252["ok"], true, "CP1252 WAV failed: {res_cp1252}");
    assert_eq!(res_cp1252["value"]["fields"]["title"], "Café – Live");
    assert_eq!(res_cp1252["value"]["fields"]["artist"], "Björk");
    assert_eq!(res_cp1252["value"]["fields"]["album"], "Über");
}

// =====================================================================
// FIX 5: DFF trailing ID3v2 tolerance + garbage rejection in formats.rs
// =====================================================================

#[test]
fn fix5_dff_trailing_id3_tolerance_and_garbage_rejection() {
    let tit2 = id3_frame(b"TIT2", &[&[3u8][..], "蔡琴-机遇".as_bytes()].concat(), 4, [0, 0]);
    let tpe1 = id3_frame(b"TPE1", &[&[3u8][..], "蔡琴".as_bytes()].concat(), 4, [0, 0]);
    let id3 = id3_tag(4, 0, &[tit2, tpe1], 0);

    // 1. Trailing raw ID3v2 appended immediately after FRM8 (64 KiB read-ahead must still skip middle of 200 KB audio!)
    let (dff_raw, (a_start, a_end)) = build_dff(b"DSD ", None, Some(&id3));
    let mid_audio = (a_start.max(65_536), a_end);
    let res_raw = run_read_job("metadata", &dff_raw, json!({"dsdMetadataEnabled": true}), &[mid_audio]);
    assert_eq!(res_raw["ok"], true, "DFF trailing raw ID3 metadata failed: {res_raw}");
    assert_eq!(res_raw["value"]["technical"]["container"], "DFF");
    assert_eq!(res_raw["value"]["technical"]["sampleRateHz"], 2_822_400);
    assert_eq!(res_raw["value"]["fields"]["title"], "蔡琴-机遇");
    assert_eq!(res_raw["value"]["fields"]["artist"], "蔡琴");

    // 2. Trailing 12-byte DSDIFF ID3 chunk appended after FRM8
    let trailing_id3_chunk = dff_chunk(b"ID3 ", &id3);
    let (dff_chunk_tail, (c_start, c_end)) = build_dff(b"DSD ", None, Some(&trailing_id3_chunk));
    let res_chunk = run_read_job("metadata", &dff_chunk_tail, json!({"dsdMetadataEnabled": true}), &[(c_start.max(65_536), c_end)]);
    assert_eq!(res_chunk["ok"], true, "DFF trailing ID3 chunk metadata failed: {res_chunk}");
    assert_eq!(res_chunk["value"]["fields"]["title"], "蔡琴-机遇");

    // 3. Inner ID3 chunk inside FRM8
    let (dff_inner, (i_start, i_end)) = build_dff(b"DSD ", Some(&id3), None);
    let res_inner = run_read_job("metadata", &dff_inner, json!({"dsdMetadataEnabled": true}), &[(i_start.max(65_536), i_end)]);
    assert_eq!(res_inner["ok"], true, "DFF inner ID3 chunk metadata failed: {res_inner}");
    assert_eq!(res_inner["value"]["fields"]["title"], "蔡琴-机遇");

    // 4. Trailing non-ID3 garbage after FRM8 must fail closed with PARSE_FAILED
    let (dff_garbage, _) = build_dff(b"DSD ", None, Some(b"GARBAGE_BYTES_NOT_ID3"));
    let res_bad = run_read_job("metadata", &dff_garbage, json!({"dsdMetadataEnabled": true}), &[]);
    assert_eq!(res_bad["ok"], false, "DFF trailing garbage must fail");
    assert_eq!(res_bad["code"], "PARSE_FAILED");
}

fn flac_picture_block(mime: &str, data: &[u8]) -> Vec<u8> {
    let mut body = Vec::new();
    body.extend_from_slice(&3u32.to_be_bytes()); // front cover
    body.extend_from_slice(&(mime.len() as u32).to_be_bytes());
    body.extend_from_slice(mime.as_bytes());
    body.extend_from_slice(&0u32.to_be_bytes()); // desc len
    body.extend_from_slice(&24u32.to_be_bytes());
    body.extend_from_slice(&16u32.to_be_bytes());
    body.extend_from_slice(&24u32.to_be_bytes());
    body.extend_from_slice(&0u32.to_be_bytes());
    body.extend_from_slice(&(data.len() as u32).to_be_bytes());
    body.extend_from_slice(data);
    body
}

fn build_flac(pictures: &[(&str, &[u8])]) -> Vec<u8> {
    // 10ms stereo synthetic FLAC STREAMINFO + frame (same real codec bytes as embedded-lyrics fixture)
    let streaminfo = STANDARD.decode("EgASAAAAEAAAEAu4AvAAAAHgPaFYLaIu9UkHpPTNbV0aYA==").unwrap();
    let audio = STANDARD.decode("//h6GAAB36YAAAAAAAAZBw==").unwrap();
    let mut blocks: Vec<(u8, Vec<u8>)> = vec![(0, streaminfo)];
    for &(mime, data) in pictures {
        blocks.push((6, flac_picture_block(mime, data)));
    }
    let mut out = b"fLaC".to_vec();
    for (i, (kind, body)) in blocks.iter().enumerate() {
        let last = if i + 1 == blocks.len() { 0x80 } else { 0 };
        let len = body.len();
        out.push(kind | last);
        out.push(((len >> 16) & 0xff) as u8);
        out.push(((len >> 8) & 0xff) as u8);
        out.push((len & 0xff) as u8);
        out.extend_from_slice(body);
    }
    out.extend_from_slice(&audio);
    out
}

#[test]
fn fix3_flac_and_mp3_and_dff_embedded_webp_and_padded_covers_via_lofty_and_id3() {
    let webp = encode_test_image(ImageFormat::WebP, 24, 16);
    let jpg = encode_test_image(ImageFormat::Jpeg, 24, 16);
    let mut padded_jpg = jpg.clone();
    padded_jpg.extend_from_slice(&[0u8; 16]);

    // 1. FLAC with embedded WebP + trailing-zero-padded JPEG via Lofty PICTURE blocks
    let flac = build_flac(&[("image/webp", &webp), ("image/jpeg", &padded_jpg)]);
    let meta = run_read_job("metadata", &flac, json!({}), &[]);
    assert_eq!(meta["ok"], true, "FLAC with WebP + padded JPEG failed: {meta}");
    assert_eq!(meta["value"]["coverEvidence"][0]["mime"], "image/webp");
    assert_eq!(meta["value"]["coverEvidence"][0]["bytes"], webp.len());
    assert_eq!(meta["value"]["coverEvidence"][1]["mime"], "image/jpeg");
    assert_eq!(meta["value"]["coverEvidence"][1]["bytes"], jpg.len());

    let art = run_read_job("embedded-artwork", &flac, json!({}), &[]);
    assert_eq!(art["ok"], true, "{art}");
    assert_eq!(art["value"]["items"][0]["mime"], "image/webp");
    assert_eq!(STANDARD.decode(art["value"]["items"][0]["base64"].as_str().unwrap()).unwrap(), webp);
    assert_eq!(STANDARD.decode(art["value"]["items"][1]["base64"].as_str().unwrap()).unwrap(), jpg);

    // 2. MP3 with embedded WebP + padded JPEG via Lofty ID3v2 APIC
    let mut mp3 = id3_tag(4, 0, &[apic_frame("image/webp", &webp), apic_frame("image/jpeg", &padded_jpg)], 0);
    mp3.extend_from_slice(&mpeg_frame_44100_128k());
    let mp3_art = run_read_job("embedded-artwork", &mp3, json!({}), &[]);
    assert_eq!(mp3_art["ok"], true, "MP3 WebP artwork failed: {mp3_art}");
    assert_eq!(mp3_art["value"]["items"][0]["mime"], "image/webp");
    assert_eq!(STANDARD.decode(mp3_art["value"]["items"][1]["base64"].as_str().unwrap()).unwrap(), jpg);

    // 3. DFF with trailing ID3 containing embedded WebP via metadata.rs::read_id3
    let id3_webp = id3_tag(4, 0, &[apic_frame("image/webp", &webp)], 0);
    let (dff, _) = build_dff(b"DSD ", None, Some(&id3_webp));
    let dff_art = run_read_job("embedded-artwork", &dff, json!({"dsdMetadataEnabled": true}), &[]);
    assert_eq!(dff_art["ok"], true, "DFF WebP artwork failed: {dff_art}");
    assert_eq!(dff_art["value"]["items"][0]["mime"], "image/webp");
    assert_eq!(STANDARD.decode(dff_art["value"]["items"][0]["base64"].as_str().unwrap()).unwrap(), webp);
}

#[test]
fn fix2_additional_mp3_v23_quicktime_m4a_and_single_page_ogg_edge_cases() {
    // 1. MP3 ID3v2.3 USLT + TXXX(LYRICS)
    let mut mp3_v23 = id3_tag(
        3,
        0,
        &[
            id3_frame(b"USLT", &uslt_body(3, "[00:01.00]v23正文"), 3, [0, 0]),
            id3_frame(b"TXXX", &txxx_body("LYRICS", "[00:02.00]v23TXXX"), 3, [0, 0]),
        ],
        0,
    );
    mp3_v23.extend_from_slice(&mpeg_frame_44100_128k());
    let res_v23 = run_read_job("embedded-lyrics", &mp3_v23, json!({}), &[]);
    assert_eq!(res_v23["ok"], true, "{res_v23}");
    assert_eq!(
        res_v23["value"]["items"],
        json!([
            {"kind": "uslt", "text": "[00:01.00]v23正文"},
            {"kind": "uslt", "text": "[00:02.00]v23TXXX"}
        ])
    );

    // 2. QuickTime-style M4A meta atom (without 4-byte FullBox prefix, directly under moov)
    let ilst = mp4_atom(b"ilst", &mp4_atom(b"\xa9lyr", &mp4_data(1, b"[00:01.00]QT-meta")));
    let qt_m4a = [
        mp4_atom(b"ftyp", b"M4A \0\0\0\0M4A "),
        mp4_atom(b"moov", &mp4_atom(b"meta", &ilst)),
    ]
    .concat();
    let res_qt = run_read_job("embedded-lyrics", &qt_m4a, json!({}), &[]);
    assert_eq!(res_qt["ok"], true, "QuickTime M4A failed: {res_qt}");
    assert_eq!(res_qt["value"]["items"], json!([{"kind": "uslt", "text": "[00:01.00]QT-meta"}]));

    // 3. Single-page Ogg Opus packing OpusHead + OpusTags + audio on page 0 (must not read audio!)
    let mut opus_head = b"OpusHead".to_vec();
    opus_head.extend_from_slice(&[1, 2, 0x38, 0x01, 0x80, 0xbb, 0, 0, 0, 0, 0]);
    let mut opus_tags = b"OpusTags".to_vec();
    opus_tags.extend_from_slice(&vorbis_comment_block(&[b"LYRICS=[00:01.00]SinglePage"]));
    let audio = vec![0xffu8; 40];
    let payload = [opus_head.as_slice(), opus_tags.as_slice(), audio.as_slice()].concat();
    let page0 = ogg_page(2, 42, 0, &[opus_head.len() as u8, opus_tags.len() as u8, audio.len() as u8], &payload);
    let audio_start = page0.len() - audio.len();
    let res_sp = run_read_job("embedded-lyrics", &page0, json!({}), &[(audio_start, page0.len())]);
    assert_eq!(res_sp["ok"], true, "Single-page Ogg Opus failed: {res_sp}");
    assert_eq!(res_sp["value"]["items"], json!([{"kind": "vorbis-comment", "text": "[00:01.00]SinglePage"}]));
}
