use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

fn run_metadata_job(bytes: &[u8]) -> Value {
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
        "operation": "metadata",
        "queueWaitMs": 0.0,
        "slowThresholdMs": 5000.0,
        "size": bytes.len(),
        "budget": {
            "textFieldBytes": 4096,
            "totalTextBytes": 65536,
            "coverBytes": 1048576,
            "totalReadBytes": 1048576,
            "singleReadBytes": 65536,
            "singleAllocationBytes": 1048576,
            "totalAllocationBytes": 4194304,
            "timeoutMs": 5000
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
                let slice = if offset >= bytes.len() {
                    &[][..]
                } else {
                    let end = (offset + length).min(bytes.len());
                    &bytes[offset..end]
                };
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
