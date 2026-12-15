use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

fn run_metadata_job(bytes: &[u8]) -> Value {
    run_job("metadata", bytes, 0, &[])
}

// 用稀疏的零区模拟长轨，4 GiB 之后的标签仍由真实 RPC 按偏移读取。
fn run_job(operation: &str, bytes: &[u8], silence: usize, suffix: &[u8]) -> Value {
    let tail = bytes.len() + silence;
    let size = tail + suffix.len();
    let lyrics = operation == "embedded-lyrics";
    let mut child = Command::new(env!("CARGO_BIN_EXE_musicbridge-media-worker"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn media-worker");

    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));

    let job_id = "00000000-0000-4000-8000-000000000001";
    let job = json!({
        "kind": "job",
        "protocol": 1,
        "jobId": job_id,
        "operation": operation,
        "includeEmbeddedArtwork": !lyrics,
        "queueWaitMs": 0.0,
        "slowThresholdMs": 5000.0,
        "size": size,
        "budget": {
            "textFieldBytes": 4096,
            "totalTextBytes": 65536,
            "coverBytes": 1048576,
            "totalReadBytes": if lyrics { 524288 } else { 1048576 },
            "singleReadBytes": 65536,
            "singleAllocationBytes": if lyrics { 131072 } else { 1048576 },
            "totalAllocationBytes": 4194304,
            "timeoutMs": 2000
        }
    });
    writeln!(stdin, "{}", job).unwrap();
    stdin.flush().unwrap();

    loop {
        let mut line = String::new();
        let n = stdout.read_line(&mut line).expect("read stdout");
        assert!(n > 0, "worker closed stdout unexpectedly");
        let msg: Value = serde_json::from_str(&line).expect("json message");
        match msg.get("kind").and_then(Value::as_str) {
            Some("ready") => continue,
            Some("read") => {
                let req_id = msg["requestId"].as_u64().unwrap();
                let offset = msg["offset"].as_u64().unwrap() as usize;
                let length = msg["length"].as_u64().unwrap() as usize;
                assert!(length <= 65536 && offset + length <= size);
                if lyrics { assert!(offset + length <= bytes.len() || offset >= tail); }
                let slice: Vec<u8> = (offset..offset + length).map(|n| {
                    if n >= tail { suffix[n - tail] } else { bytes.get(n).copied().unwrap_or(0) }
                }).collect();
                let reply = json!({
                    "kind": "read-result",
                    "jobId": job_id,
                    "requestId": req_id,
                    "base64": STANDARD.encode(slice)
                });
                writeln!(stdin, "{}", reply).unwrap();
                stdin.flush().unwrap();
            }
            Some("result") => {
                drop(stdin);
                let _ = child.wait();
                return msg;
            }
            other => panic!("unexpected worker message kind: {:?}", other),
        }
    }
}

fn rf64_header(frames: u64, tail: usize, table: &[([u8; 4], u64)]) -> Vec<u8> {
    let data = frames * 6;
    let mut h = b"RF64\xff\xff\xff\xffWAVEds64".to_vec();
    h.extend((28 + 12 * table.len() as u32).to_le_bytes());
    h.extend((72 + 12 * table.len() as u64 + data + tail as u64).to_le_bytes());
    h.extend(data.to_le_bytes());
    h.extend(frames.to_le_bytes());
    h.extend((table.len() as u32).to_le_bytes());
    for (id, size) in table {
        h.extend(id);
        h.extend(size.to_le_bytes());
    }
    h.extend(b"fmt \x10\0\0\0\x01\0\x02\0");
    h.extend(48000u32.to_le_bytes());
    h.extend(288000u32.to_le_bytes());
    h.extend(b"\x06\0\x18\0data\xff\xff\xff\xff");
    h
}

#[test]
fn rf64_long_pcm_and_tail_tags_use_64_bit_offsets() {
    let info = b"LIST\x10\0\0\0INFOINAM\x04\0\0\0abc\0";
    let id3 = b"id3 \x18\0\0\0ID3\x04\0\0\0\0\0\x0eTIT2\0\0\0\x04\0\0\x03xyz";
    for (frames, tail, title) in [(430906645u64, info.as_slice(), "abc"), (1_000_000_000, id3.as_slice(), "xyz")] {
        let h = rf64_header(frames, tail.len(), &[]);
        let result = run_job("metadata", &h, frames as usize * 6, tail);
        assert_eq!(result["ok"], true, "{result}");
        let value = &result["value"];
        assert_eq!(value["fields"]["title"], title);
        assert_eq!(value["technical"]["container"], "WAVE");
        assert_eq!(value["technical"]["bitsPerSample"], 24);
        assert_eq!(value["technical"]["sampleRateHz"], 48000);
        assert!((value["technical"]["durationSeconds"].as_f64().unwrap() - frames as f64 / 48000.0).abs() < 1e-7);
        assert!(value["readEvidence"]["bytesRead"].as_u64().unwrap() < 70_000);
        let lyrics = run_job("embedded-lyrics", &h, frames as usize * 6, tail);
        assert_eq!(lyrics["ok"], true, "{lyrics}");
    }
}

#[test]
fn rf64_table_resolves_only_declared_sentinel_chunks() {
    let suffix = b"JUNK\xff\xff\xff\xff123\0";
    for (name, expected) in [(*b"JUNK", true), (*b"DISP", false)] {
        let h = rf64_header(2, suffix.len(), &[(name, 3)]);
        let res = run_job("metadata", &h, 12, suffix);
        assert_eq!(res["ok"], expected, "{res}");
    }
}

#[test]
fn rf64_rejects_invalid_sizes_tables_and_pcm() {
    for (at, bytes) in [
        (4, &0u32.to_le_bytes()[..]), (12, b"JUNK"), (16, &27u32.to_le_bytes()),
        (20, &u64::MAX.to_le_bytes()), (28, &13u64.to_le_bytes()), (28, &11u64.to_le_bytes()),
        (36, &3u64.to_le_bytes()), (44, &u32::MAX.to_le_bytes()),
        (64, &8u32.to_le_bytes()), (68, &4u16.to_le_bytes()),
    ] {
        let mut h = rf64_header(2, 0, &[]);
        h[at..at + bytes.len()].copy_from_slice(bytes);
        let res = run_job("metadata", &h, 12, &[]);
        assert_eq!(res["code"], "PARSE_FAILED", "offset={at}, {res}");
    }
}

fn build_pcm_wav(byte_rate: u32, block_align: u16, data_declared_len: u32, data_actual_bytes: &[u8], extra_chunk: Option<(&[u8; 4], &[u8])>) -> Vec<u8> {
    let mut body = Vec::new();
    body.extend_from_slice(b"WAVE");

    // fmt chunk (16 bytes PCM 44100Hz 2ch 16-bit)
    body.extend_from_slice(b"fmt ");
    body.extend_from_slice(&16u32.to_le_bytes());
    body.extend_from_slice(&1u16.to_le_bytes()); // PCM
    body.extend_from_slice(&2u16.to_le_bytes()); // stereo
    body.extend_from_slice(&44100u32.to_le_bytes());
    body.extend_from_slice(&byte_rate.to_le_bytes());
    body.extend_from_slice(&block_align.to_le_bytes());
    body.extend_from_slice(&16u16.to_le_bytes());

    if let Some((tag, payload)) = extra_chunk {
        body.extend_from_slice(tag);
        body.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        body.extend_from_slice(payload);
        if payload.len() % 2 == 1 {
            body.push(0);
        }
    }

    body.extend_from_slice(b"data");
    body.extend_from_slice(&data_declared_len.to_le_bytes());
    body.extend_from_slice(data_actual_bytes);

    let mut out = Vec::with_capacity(8 + body.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(body.len() as u32).to_le_bytes());
    out.extend_from_slice(&body);
    out
}

#[test]
fn valid_pcm_wav_and_empty_list_succeed() {
    let samples = vec![0u8; 16]; // 4 stereo 16-bit frames
    let valid = build_pcm_wav(44100 * 4, 4, 16, &samples, Some((b"LIST", &[])));
    let res = run_metadata_job(&valid);
    assert_eq!(res["ok"], true, "valid WAV with empty LIST should succeed: {res}");
    assert_eq!(res["value"]["status"], "ok");
}

#[test]
fn rejects_wav_with_overrun_data_chunk() {
    let samples = vec![0u8; 16];
    let bad = build_pcm_wav(44100 * 4, 4, 4096, &samples, None);
    let res = run_metadata_job(&bad);
    assert_eq!(res["ok"], false, "expected failure: {res}");
    assert_eq!(res["code"], "PARSE_FAILED");
}

#[test]
fn rejects_wav_with_wrong_pcm_byte_rate() {
    let samples = vec![0u8; 16];
    let bad = build_pcm_wav(44100 * 2, 4, 16, &samples, None); // wrong byteRate
    let res = run_metadata_job(&bad);
    assert_eq!(res["ok"], false, "expected failure: {res}");
    assert_eq!(res["code"], "PARSE_FAILED");
}

#[test]
fn rejects_wav_with_short_nonzero_list_chunk() {
    let samples = vec![0u8; 16];
    for len in 1usize..=3 {
        let payload = vec![b'I'; len];
        let bad = build_pcm_wav(44100 * 4, 4, 16, &samples, Some((b"LIST", &payload)));
        let res = run_metadata_job(&bad);
        assert_eq!(res["ok"], false, "LIST len={len} must fail: {res}");
        assert_eq!(res["code"], "PARSE_FAILED", "LIST len={len} must return PARSE_FAILED");
    }
}

#[test]
fn rejects_wav_with_non_whole_frame_pcm_data() {
    let samples = vec![0u8; 14]; // 14 % 4 != 0
    let bad = build_pcm_wav(44100 * 4, 4, 14, &samples, None);
    let res = run_metadata_job(&bad);
    assert_eq!(res["ok"], false, "expected failure: {res}");
    assert_eq!(res["code"], "PARSE_FAILED");
}

#[test]
fn validates_apev2_inside_wave_without_changing_audio_extent() {
    let mut wav = build_pcm_wav(44100 * 4, 4, 16, &[0; 16], None);
    let start = wav.len();
    let mut item = Vec::from(1u32.to_le_bytes());
    item.extend(0u32.to_le_bytes());
    item.extend(b"Title\0A");
    let size = (32 + item.len()) as u32;
    for flags in [0xa0000000u32, 0x80000000u32] {
        wav.extend(b"APETAGEX");
        for n in [2000, size, 1, flags, 0, 0] { wav.extend(n.to_le_bytes()); }
        if flags == 0xa0000000 { wav.extend(&item); }
    }
    if size % 2 != 0 { wav.push(0); }
    wav.extend(b"LIST\x04\x00\x00\x00INFO");
    let riff_size = (wav.len() as u32 - 8).to_le_bytes();
    wav[4..8].copy_from_slice(&riff_size);
    let result = run_metadata_job(&wav);
    assert_eq!(result["ok"], true, "应能跳过已核验的 APEv2 标签 {result}");
    assert_eq!(result["value"]["technical"]["sampleRateHz"], 44100);
    for at in [start+8, start+12, start+20, start+size as usize, start+size as usize+16] {
        let mut bad = wav.clone();
        bad[at] ^= 1;
        assert_eq!(run_metadata_job(&bad)["ok"], false, "损坏标签被错误接受，偏移 {at}");
    }
}
