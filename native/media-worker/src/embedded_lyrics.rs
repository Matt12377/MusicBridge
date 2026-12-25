use crate::formats;
use crate::protocol::{Failure, Job, RemoteReader, Result, log};
use serde_json::{Value, json};
use std::time::Instant;

const MAX_TEXT: usize = 64 * 1024;
const MAX_CANDIDATES: usize = 8;
const MAX_LINES: usize = 500;
const MAX_LINE_UNITS: usize = 2048;
const MAX_TIME_MS: u32 = 24 * 60 * 60 * 1000;
const MAX_OGG_PAGES: usize = 512;
const MAX_MP4_BOXES: usize = 4096;
const MAX_MP4_DEPTH: usize = 16;

#[derive(Default)]
struct Lyrics { items: Vec<Value>, raw_bytes: usize, text_bytes: usize }
impl Lyrics {
    fn push_text(&mut self, kind: &'static str, text: String, reader: &mut RemoteReader<'_>) -> Result<()> {
        if text.contains('\0') { return Err(Failure("PARSE_FAILED")); }
        if text.is_empty() { return Ok(()); }
        if self.items.len() >= MAX_CANDIDATES { return Err(Failure("BUDGET_EXCEEDED")); }
        self.text_bytes = self.text_bytes.saturating_add(text.len());
        if self.text_bytes > reader.budget.total_text_bytes.min(MAX_TEXT) { return Err(Failure("BUDGET_EXCEEDED")); }
        self.items.push(json!({"kind":kind,"text":text}));
        Ok(())
    }
    fn frame(&mut self, id: &[u8], version: u8, bytes: &[u8], reader: &mut RemoteReader<'_>) -> Result<()> {
        reader.check()?;
        if self.raw_bytes > reader.budget.total_text_bytes.min(MAX_TEXT) || self.items.len() >= MAX_CANDIDATES { return Err(Failure("BUDGET_EXCEEDED")); }
        let lang_ok = |b: &[u8]| b.iter().all(u8::is_ascii_alphabetic) || b == b"\0\0\0" || b == b"   ";
        if bytes.len() < 5 || bytes[0] > 3 || version == 2 && bytes[0] > 1 || !lang_ok(&bytes[1..4]) { return Err(Failure("PARSE_FAILED")); }
        let encoding = bytes[0]; let mut endian = None;
        let is_sync = id == b"SYLT" || id == b"SLT";
        let begin = if is_sync {
            if bytes.len() < 7 { return Err(Failure("PARSE_FAILED")); }
            if bytes[4] != 2 || bytes[5] != 1 { return Err(Failure("UNSUPPORTED")); } // 不能把MPEG帧时间猜成毫秒。
            6
        } else { 4 };
        let (description, mut at) = terminated(bytes, begin, encoding, &mut endian)?;
        self.text_bytes = self.text_bytes.saturating_add(description.len());
        if description.len() > reader.budget.text_field_bytes { return Err(Failure("BUDGET_EXCEEDED")); }
        if is_sync {
            let mut lines = Vec::new(); let mut previous = None; let mut events = 0usize;
            while at < bytes.len() {
                reader.check()?;
                if events >= MAX_LINES { return Err(Failure("BUDGET_EXCEEDED")); }
                events += 1;
                let (text, next) = terminated(bytes, at, encoding, &mut endian)?; at = next;
                if at + 4 > bytes.len() { return Err(Failure("PARSE_FAILED")); }
                let start = formats::be32(bytes, at); at += 4;
                // SYLT 允许合法换行符 \r / \n，但仍拒绝 NUL 与其他不安全控制字符。
                if start > MAX_TIME_MS || previous.is_some_and(|before| start < before)
                    || text.bytes().any(|b| (b < 0x20 && b != b'\r' && b != b'\n') || b == 0x7f)
                {
                    return Err(Failure("PARSE_FAILED"));
                }
                previous = Some(start);
                if text.contains('\r') || text.contains('\n') {
                    for part in text.replace("\r\n", "\n").split(['\n', '\r']) {
                        let cleaned = part.trim();
                        if cleaned.is_empty() { continue; }
                        if lines.len() >= MAX_LINES { return Err(Failure("BUDGET_EXCEEDED")); }
                        if cleaned.encode_utf16().count() > MAX_LINE_UNITS { return Err(Failure("BUDGET_EXCEEDED")); }
                        self.text_bytes = self.text_bytes.saturating_add(cleaned.len());
                        lines.push(json!({"startMs":start,"text":cleaned}));
                    }
                } else {
                    if lines.len() >= MAX_LINES { return Err(Failure("BUDGET_EXCEEDED")); }
                    if text.encode_utf16().count() > MAX_LINE_UNITS { return Err(Failure("BUDGET_EXCEEDED")); }
                    self.text_bytes = self.text_bytes.saturating_add(text.len());
                    lines.push(json!({"startMs":start,"text":text}));
                }
            }
            if self.text_bytes > reader.budget.total_text_bytes.min(MAX_TEXT) { return Err(Failure("BUDGET_EXCEEDED")); }
            if !lines.is_empty() { self.items.push(json!({"kind":"sylt","lines":lines})); }
        } else {
            let text = decoded(&bytes[at..], encoding, &mut endian)?.trim_end_matches('\0').to_owned();
            if text.contains('\0') { return Err(Failure("PARSE_FAILED")); }
            self.text_bytes = self.text_bytes.saturating_add(text.len());
            if self.text_bytes > reader.budget.total_text_bytes.min(MAX_TEXT) { return Err(Failure("BUDGET_EXCEEDED")); }
            if !text.is_empty() { self.items.push(json!({"kind":"uslt","text":text})); }
        }
        Ok(())
    }
}

fn is_lyrics_key_str(name: &str) -> bool {
    name.eq_ignore_ascii_case("LYRICS")
        || name.eq_ignore_ascii_case("UNSYNCEDLYRICS")
        || name.eq_ignore_ascii_case("SYNCEDLYRICS")
}

// ID3显式编码，不猜本地代码页。UTF16正文可继承同frame描述的BOM，错误代理项整体拒绝。
fn decoded(bytes: &[u8], encoding: u8, endian: &mut Option<bool>) -> Result<String> {
    match encoding {
        0 => Ok(bytes.iter().map(|byte| char::from(*byte)).collect()),
        3 => std::str::from_utf8(bytes).map(str::to_owned).map_err(|_| Failure("PARSE_FAILED")),
        1 | 2 => {
            if bytes.is_empty() { return Ok(String::new()); }
            let (little, data) = if encoding == 2 { (false, bytes) }
                else if bytes.starts_with(&[255, 254]) { *endian = Some(true); (true, &bytes[2..]) }
                else if bytes.starts_with(&[254, 255]) { *endian = Some(false); (false, &bytes[2..]) }
                else { ((*endian).ok_or(Failure("PARSE_FAILED"))?, bytes) };
            if data.len() % 2 != 0 { return Err(Failure("PARSE_FAILED")); }
            let words: Vec<u16> = data.chunks_exact(2).map(|pair| if little { u16::from_le_bytes([pair[0], pair[1]]) } else { u16::from_be_bytes([pair[0], pair[1]]) }).collect();
            String::from_utf16(&words).map_err(|_| Failure("PARSE_FAILED"))
        }
        _ => Err(Failure("UNSUPPORTED")),
    }
}
fn terminated(bytes: &[u8], start: usize, encoding: u8, endian: &mut Option<bool>) -> Result<(String, usize)> {
    let width = if encoding == 1 || encoding == 2 { 2 } else { 1 };
    let mut at = start;
    while at + width <= bytes.len() {
        if bytes[at] == 0 && (width == 1 || bytes[at + 1] == 0) { return Ok((decoded(&bytes[start..at], encoding, endian)?, at + width)); }
        at += width;
    }
    Err(Failure("PARSE_FAILED"))
}
fn unsync(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len()); let mut at = 0;
    while at < bytes.len() { out.push(bytes[at]); if bytes[at] == 255 && bytes.get(at + 1) == Some(&0) { at += 1; } at += 1; }
    out
}
fn decode_id3_frame_payload<'a>(raw: &'a [u8], version: u8, tag_flags: u8, format: u8, buf: &'a mut Vec<u8>) -> Result<&'a [u8]> {
    let data: &[u8] = if version == 4 && (format & 2 != 0 || tag_flags & 128 != 0) {
        *buf = unsync(raw);
        buf.as_slice()
    } else {
        raw
    };
    if version == 4 && format & 1 != 0 {
        if data.len() < 4 || formats::syncsafe(&data[..4])? != data.len() - 4 { return Err(Failure("PARSE_FAILED")); }
        Ok(&data[4..])
    } else {
        Ok(data)
    }
}
fn zeros(reader: &mut RemoteReader<'_>, mut at: u64, end: u64) -> Result<()> {
    while at < end {
        let count = (end - at).min(64 * 1024) as usize;
        if reader.range(at, count)?.iter().any(|byte| *byte != 0) { return Err(Failure("PARSE_FAILED")); }
        at += count as u64;
    }
    Ok(())
}
fn tag(reader: &mut RemoteReader<'_>, at: u64, count: u64, lyrics: &mut Lyrics) -> Result<()> {
    if count < 10 { return Err(Failure("PARSE_FAILED")); }
    let header = reader.range(at, 10)?;
    if !header.starts_with(b"ID3") || ![2, 3, 4].contains(&header[3]) || header[4] == 255 { return Err(Failure("PARSE_FAILED")); }
    let version = header[3]; let flags = header[5];
    if version == 2 && flags & 0x3f != 0 || version == 3 && flags & 0x1f != 0 || version == 4 && flags & 0x0f != 0 { return Err(Failure("PARSE_FAILED")); }
    // v2.2压缩和v2.2/3整tag unsync需读取整块，不能借歌词任务读取大APIC；明确不支持，不猜raw帧边界。
    if version < 4 && flags & 0x80 != 0 || version == 2 && flags & 0x40 != 0 { return Err(Failure("UNSUPPORTED")); }
    let length = formats::syncsafe(&header[6..10])? as u64;
    let end = formats::end(at + 10, length, at + count)?;
    let footer = if version == 4 && flags & 16 != 0 { 10 } else { 0 };
    let tag_end = formats::end(end, footer, at + count)?;
    if footer != 0 {
        let value = reader.range(end, 10)?;
        if &value[..3] != b"3DI" || value[3..] != header[3..] { return Err(Failure("PARSE_FAILED")); }
    }
    let mut position = at + 10;
    if flags & 64 != 0 {
        let bytes = reader.range(position, 4)?;
        let n = if version == 4 { formats::syncsafe(&bytes)? as u64 } else { u64::from(formats::be32(&bytes, 0)) + 4 };
        if n < if version == 4 { 6 } else { 10 } { return Err(Failure("PARSE_FAILED")); }
        position = formats::end(position, n, end)?;
    }
    for _ in 0..16_384 {
        reader.check()?;
        if position == end { zeros(reader, tag_end, at + count)?; return Ok(()); }
        let prefix = reader.range(position, 1)?;
        if prefix[0] == 0 { zeros(reader, position, end)?; zeros(reader, tag_end, at + count)?; return Ok(()); }
        let (id_bytes, header_bytes) = if version == 2 { (3, 6) } else { (4, 10) };
        formats::end(position, header_bytes, end)?;
        let h = reader.range(position, header_bytes as usize)?;
        let id = &h[..id_bytes];
        if !id.iter().all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit()) { return Err(Failure("PARSE_FAILED")); }
        let n = if version == 2 { usize::from(h[3]) * 65536 + usize::from(h[4]) * 256 + usize::from(h[5]) }
            else if version == 4 { formats::syncsafe(&h[4..8])? } else { formats::be32(&h, 4) as usize };
        let status = if version == 2 { 0 } else { h[8] }; let format = if version == 2 { 0 } else { h[9] };
        if version == 3 && (status & 0x1f != 0 || format & 0x1f != 0) || version == 4 && (status & 0x8f != 0 || format & 0xb0 != 0) { return Err(Failure("PARSE_FAILED")); }
        position += header_bytes; let next = formats::end(position, n as u64, end)?;
        if id == b"USLT" || id == b"ULT" || id == b"SYLT" || id == b"SLT" {
            if version == 3 && format != 0 || version == 4 && format & !3 != 0 { return Err(Failure("UNSUPPORTED")); }
            if n > reader.budget.total_text_bytes.min(MAX_TEXT) || lyrics.raw_bytes.saturating_add(n) > reader.budget.total_text_bytes.min(MAX_TEXT) { return Err(Failure("BUDGET_EXCEEDED")); }
            lyrics.raw_bytes += n;
            let raw = reader.range(position, n)?;
            let mut unsync_buf = Vec::new();
            let payload = decode_id3_frame_payload(&raw, version, flags, format, &mut unsync_buf)?;
            lyrics.frame(id, version, payload, reader)?;
        } else if (id == b"TXXX" || id == b"TXX") && n > 0 && !(version == 3 && format != 0 || version == 4 && format & !3 != 0) {
            // 先窥探前缀，仅描述命中 LYRICS/UNSYNCEDLYRICS/SYNCEDLYRICS 时才消耗歌词预算读取正文。
            let peek = reader.range(position, n.min(256))?;
            let peek_unsynced = if version == 4 && (format & 2 != 0 || flags & 128 != 0) { unsync(&peek) } else { peek.clone() };
            let peek_payload = if version == 4 && format & 1 != 0 {
                if peek_unsynced.len() >= 4 && formats::syncsafe(&peek_unsynced[..4]).is_ok() { Some(&peek_unsynced[4..]) } else { None }
            } else { Some(peek_unsynced.as_slice()) };
            let is_lyrics_txxx = peek_payload.is_some_and(|p| {
                if p.len() < 2 || p[0] > 3 || (version == 2 && p[0] > 1) { return false; }
                let mut endian = None;
                terminated(p, 1, p[0], &mut endian).is_ok_and(|(desc, _)| is_lyrics_key_str(&desc))
            });
            if is_lyrics_txxx {
                if n > reader.budget.total_text_bytes.min(MAX_TEXT) || lyrics.raw_bytes.saturating_add(n) > reader.budget.total_text_bytes.min(MAX_TEXT) { return Err(Failure("BUDGET_EXCEEDED")); }
                lyrics.raw_bytes += n;
                let raw = if n <= 256 { peek } else { reader.range(position, n)? };
                let mut unsync_buf = Vec::new();
                let payload = decode_id3_frame_payload(&raw, version, flags, format, &mut unsync_buf)?;
                if payload.is_empty() || payload[0] > 3 || (version == 2 && payload[0] > 1) { return Err(Failure("PARSE_FAILED")); }
                let encoding = payload[0]; let mut endian = None;
                let (desc, body_at) = terminated(payload, 1, encoding, &mut endian)?;
                lyrics.text_bytes = lyrics.text_bytes.saturating_add(desc.len());
                let text = decoded(&payload[body_at..], encoding, &mut endian)?.trim_end_matches('\0').to_owned();
                lyrics.push_text("uslt", text, reader)?;
            }
        }
        position = next;
    }
    Err(Failure("BUDGET_EXCEEDED"))
}

fn comment_length(reader: &mut RemoteReader<'_>, at: &mut u64, limit: u64) -> Result<usize> {
    let next = formats::end(*at, 4, limit)?;
    let value = reader.range(*at, 4)?; *at = next;
    Ok(formats::le32(&value, 0) as usize)
}

// Vorbis键不区分ASCII大小写；只探测歌词键，不读取普通注释/内嵌封面的正文。
fn vorbis_comment(reader: &mut RemoteReader<'_>, at: u64, length: usize, lyrics: &mut Lyrics) -> Result<()> {
    let prefix = reader.range(at, length.min(7))?;
    let keys: [&[u8]; 3] = [b"LYRICS=", b"UNSYNCEDLYRICS=", b"SYNCEDLYRICS="];
    for key in keys {
        if length < key.len() || !prefix.eq_ignore_ascii_case(&key[..prefix.len()]) { continue; }
        if prefix.len() < key.len() {
            let rest = reader.range(at + prefix.len() as u64, key.len() - prefix.len())?;
            if !rest.eq_ignore_ascii_case(&key[prefix.len()..]) { continue; }
        }
        let size = length - key.len(); if size == 0 { return Ok(()); }
        if lyrics.items.len() >= MAX_CANDIDATES || size > MAX_TEXT
            || lyrics.text_bytes.saturating_add(size) > reader.budget.total_text_bytes.min(MAX_TEXT) {
            return Err(Failure("BUDGET_EXCEEDED"));
        }
        let bytes = reader.range(at + key.len() as u64, size)?;
        let text = std::str::from_utf8(&bytes).map_err(|_| Failure("PARSE_FAILED"))?;
        if text.contains('\0') { return Err(Failure("PARSE_FAILED")); }
        lyrics.text_bytes += size;
        lyrics.items.push(json!({"kind":"vorbis-comment","text":text}));
        break;
    }
    Ok(())
}

fn vorbis(reader: &mut RemoteReader<'_>, begin: u64, limit: u64, lyrics: &mut Lyrics) -> Result<()> {
    let mut at = begin;
    let vendor = comment_length(reader, &mut at, limit)?;
    at = formats::end(at, vendor as u64, limit)?;
    let count = comment_length(reader, &mut at, limit)?;
    if count > 4096 { return Err(Failure("BUDGET_EXCEEDED")); }
    for _ in 0..count {
        reader.check()?;
        let length = comment_length(reader, &mut at, limit)?;
        let next = formats::end(at, length as u64, limit)?;
        if length > 0 { vorbis_comment(reader, at, length, lyrics)?; }
        at = next;
    }
    if at != limit { return Err(Failure("PARSE_FAILED")); }
    Ok(())
}

fn flac(reader: &mut RemoteReader<'_>, start_at: u64, lyrics: &mut Lyrics) -> Result<()> {
    let mut at = start_at + 4; let mut comments_seen = false;
    for count in 0..2048 {
        reader.check()?;
        formats::end(at, 4, reader.size)?;
        let header = reader.range(at, 4)?; let kind = header[0] & 127;
        let size = u64::from(header[1]) * 65536 + u64::from(header[2]) * 256 + u64::from(header[3]);
        let begin = at + 4; let next = formats::end(begin, size, reader.size)?;
        if kind > 6 || count == 0 && (kind != 0 || size != 34) || count > 0 && kind == 0 {
            return Err(Failure("PARSE_FAILED"));
        }
        if kind == 4 {
            if comments_seen { return Err(Failure("PARSE_FAILED")); }
            comments_seen = true; vorbis(reader, begin, next, lyrics)?;
        }
        // PICTURE/PADDING等只越过块边界；最后一个metadata后立即返回，不触碰FLAC帧。
        if header[0] & 128 != 0 { return Ok(()); }
        at = next;
    }
    Err(Failure("BUDGET_EXCEEDED"))
}

// --- MP4 / M4A (ALAC / AAC): moov -> [udta ->] meta -> ilst -> ©lyr / ----(LYRICS) ---

fn mp4_box_header(reader: &mut RemoteReader<'_>, at: u64, limit: u64, count: &mut usize) -> Result<([u8; 4], u64, u64)> {
    *count += 1;
    if *count > MAX_MP4_BOXES { return Err(Failure("BUDGET_EXCEEDED")); }
    if limit.saturating_sub(at) < 8 { return Err(Failure("PARSE_FAILED")); }
    let h = reader.range(at, 8)?;
    let mut n = u64::from(formats::be32(&h, 0));
    let mut header = 8u64;
    if n == 1 {
        formats::end(at, 16, limit)?;
        n = formats::be64(&reader.range(at + 8, 8)?, 0);
        header = 16;
    } else if n == 0 {
        n = limit - at;
    }
    if n < header { return Err(Failure("PARSE_FAILED")); }
    let next = formats::end(at, n, limit)?;
    let kind: [u8; 4] = h[4..8].try_into().unwrap();
    Ok((kind, at + header, next))
}

fn mp4_decode_data_atom(reader: &mut RemoteReader<'_>, payload_start: u64, payload_end: u64, lyrics: &mut Lyrics) -> Result<()> {
    if payload_end.saturating_sub(payload_start) < 8 { return Err(Failure("PARSE_FAILED")); }
    let meta = reader.range(payload_start, 8)?;
    let data_type = formats::be32(&meta, 0);
    // 1 = UTF-8, 2 = UTF-16BE (可带 BOM), 0 = 隐式文本按 UTF-8 解析；其他二进制类型忽略。
    if !matches!(data_type, 0 | 1 | 2) { return Ok(()); }
    let text_start = payload_start + 8;
    let text_len = payload_end - text_start;
    if text_len == 0 { return Ok(()); }
    let limit = reader.budget.total_text_bytes.min(MAX_TEXT);
    if lyrics.items.len() >= MAX_CANDIDATES || text_len > limit as u64 || lyrics.raw_bytes.saturating_add(text_len as usize) > limit {
        return Err(Failure("BUDGET_EXCEEDED"));
    }
    lyrics.raw_bytes += text_len as usize;
    let raw = reader.range(text_start, text_len as usize)?;
    let text = if data_type == 2 {
        let mut endian = Some(false);
        let enc = if raw.starts_with(&[0xff, 0xfe]) || raw.starts_with(&[0xfe, 0xff]) { 1 } else { 2 };
        decoded(&raw, enc, &mut endian)?
    } else {
        std::str::from_utf8(&raw).map_err(|_| Failure("PARSE_FAILED"))?.to_owned()
    };
    let text = text.trim_end_matches('\0').to_owned();
    lyrics.push_text("uslt", text, reader)
}

fn mp4_freeform_lyrics(reader: &mut RemoteReader<'_>, start: u64, limit: u64, depth: usize, count: &mut usize, lyrics: &mut Lyrics) -> Result<()> {
    if depth > MAX_MP4_DEPTH { return Err(Failure("BUDGET_EXCEEDED")); }
    let mut at = start;
    let mut matched = false;
    let mut data_ranges: Vec<(u64, u64)> = Vec::new();
    while at < limit {
        reader.check()?;
        let (kind, payload_start, next) = mp4_box_header(reader, at, limit, count)?;
        if &kind == b"name" {
            let len = next.saturating_sub(payload_start);
            if len >= 4 && len <= 128 {
                let raw = reader.range(payload_start + 4, (len - 4) as usize)?;
                if let Ok(name) = std::str::from_utf8(&raw) {
                    if is_lyrics_key_str(name.trim_matches('\0')) { matched = true; }
                }
            }
        } else if &kind == b"data" && data_ranges.len() < MAX_CANDIDATES {
            data_ranges.push((payload_start, next));
        }
        at = next;
    }
    if matched {
        for (d_start, d_end) in data_ranges {
            reader.check()?;
            mp4_decode_data_atom(reader, d_start, d_end, lyrics)?;
        }
    }
    Ok(())
}

fn mp4_ilst_lyrics(reader: &mut RemoteReader<'_>, start: u64, limit: u64, depth: usize, count: &mut usize, lyrics: &mut Lyrics) -> Result<()> {
    if depth > MAX_MP4_DEPTH { return Err(Failure("BUDGET_EXCEEDED")); }
    let mut at = start;
    while at < limit {
        reader.check()?;
        let (kind, payload_start, next) = mp4_box_header(reader, at, limit, count)?;
        if &kind == b"\xa9lyr" {
            let mut inner = payload_start;
            while inner < next {
                reader.check()?;
                let (ckind, cstart, cnext) = mp4_box_header(reader, inner, next, count)?;
                if &ckind == b"data" {
                    mp4_decode_data_atom(reader, cstart, cnext, lyrics)?;
                }
                inner = cnext;
            }
        } else if &kind == b"----" {
            mp4_freeform_lyrics(reader, payload_start, next, depth + 1, count, lyrics)?;
        }
        at = next;
    }
    Ok(())
}

fn mp4_walk(reader: &mut RemoteReader<'_>, start: u64, limit: u64, depth: usize, count: &mut usize, moov: &mut bool, lyrics: &mut Lyrics) -> Result<()> {
    if depth > MAX_MP4_DEPTH { return Err(Failure("BUDGET_EXCEEDED")); }
    let mut at = start;
    while at < limit {
        reader.check()?;
        let (kind, payload_start, next) = mp4_box_header(reader, at, limit, count)?;
        match &kind {
            b"moov" => {
                *moov = true;
                mp4_walk(reader, payload_start, next, depth + 1, count, moov, lyrics)?;
            }
            b"udta" => {
                mp4_walk(reader, payload_start, next, depth + 1, count, moov, lyrics)?;
            }
            b"meta" => {
                let payload_len = next.saturating_sub(payload_start);
                if payload_len >= 8 {
                    let probe = reader.range(payload_start, payload_len.min(12) as usize)?;
                    let direct_child = probe.len() >= 8
                        && matches!(&probe[4..8], b"hdlr" | b"ilst")
                        && {
                            let sz = u64::from(formats::be32(&probe, 0));
                            sz >= 8 && sz <= payload_len
                        };
                    let children_start = if direct_child {
                        payload_start
                    } else if probe[..4] == [0, 0, 0, 0] {
                        payload_start + 4
                    } else {
                        return Err(Failure("PARSE_FAILED"));
                    };
                    mp4_walk(reader, children_start, next, depth + 1, count, moov, lyrics)?;
                }
            }
            b"ilst" => {
                mp4_ilst_lyrics(reader, payload_start, next, depth + 1, count, lyrics)?;
            }
            _ => {}
        }
        at = next;
    }
    Ok(())
}

fn mp4_lyrics(reader: &mut RemoteReader<'_>, lyrics: &mut Lyrics) -> Result<()> {
    let mut count = 0usize;
    let mut moov = false;
    let size = reader.size;
    mp4_walk(reader, 0, size, 0, &mut count, &mut moov, lyrics)?;
    if !moov { return Err(Failure("UNSUPPORTED")); }
    Ok(())
}

// --- AIFF / AIFC: FORM container ID3 chunk ---

fn aiff_lyrics(reader: &mut RemoteReader<'_>, at: u64, lyrics: &mut Lyrics) -> Result<()> {
    let h = reader.range(at, 12)?;
    if &h[..4] != b"FORM" || !matches!(&h[8..12], b"AIFF" | b"AIFC") { return Err(Failure("UNSUPPORTED")); }
    let limit = formats::end(at + 8, u64::from(formats::be32(&h, 4)), reader.size)?;
    let mut pos = at + 12;
    let mut has_comm = false;
    let mut has_ssnd = false;
    let mut id3_ranges: Vec<(u64, u64)> = Vec::new();
    for _ in 0..4096 {
        reader.check()?;
        if pos == limit { break; }
        if limit.saturating_sub(pos) < 8 { return Err(Failure("PARSE_FAILED")); }
        let ch = reader.range(pos, 8)?;
        let n = u64::from(formats::be32(&ch, 4));
        let start = pos + 8;
        let next = formats::end(start, n, limit)?;
        match &ch[..4] {
            b"COMM" => { if n < 18 { return Err(Failure("PARSE_FAILED")); } has_comm = true; }
            b"SSND" => { if n <= 8 { return Err(Failure("PARSE_FAILED")); } has_ssnd = true; }
            b"ID3 " | b"id3 " => { id3_ranges.push((start, n)); }
            _ => {}
        }
        if n % 2 == 1 && next == limit { pos = limit; break; }
        pos = formats::end(next, n % 2, limit)?;
    }
    if pos != limit || !has_comm || !has_ssnd { return Err(Failure("PARSE_FAILED")); }
    for (id3_at, id3_len) in id3_ranges {
        reader.check()?;
        tag(reader, id3_at, id3_len, lyrics)?;
    }
    Ok(())
}

// --- OGG Vorbis & OGG Opus: 有界分页流式读取注释包，跳过大 METADATA_BLOCK_PICTURE 载荷 ---

struct OggPacketStream {
    next_page_at: u64,
    serial: Option<u32>,
    expected_seq: u32,
    pages_read: usize,
    laces: Vec<u8>,
    lace_idx: usize,
    seg_file_pos: u64,
    seg_rem: usize,
    packet_ended: bool,
    eos: bool,
}

impl OggPacketStream {
    fn new() -> Self {
        Self {
            next_page_at: 0,
            serial: None,
            expected_seq: 0,
            pages_read: 0,
            laces: Vec::new(),
            lace_idx: 0,
            seg_file_pos: 0,
            seg_rem: 0,
            packet_ended: true,
            eos: false,
        }
    }

    fn load_next_page(&mut self, reader: &mut RemoteReader<'_>, expect_continued: bool) -> Result<()> {
        reader.check()?;
        if self.eos { return Err(Failure("PARSE_FAILED")); }
        if self.pages_read >= MAX_OGG_PAGES { return Err(Failure("BUDGET_EXCEEDED")); }
        formats::end(self.next_page_at, 27, reader.size)?;
        let h = reader.range(self.next_page_at, 27)?;
        let flags = h[5];
        if &h[..4] != b"OggS" || h[4] != 0 || flags > 7 { return Err(Failure("PARSE_FAILED")); }
        if self.pages_read == 0 {
            if flags & 3 != 2 { return Err(Failure("PARSE_FAILED")); }
        } else if (flags & 1 != 0) != expect_continued || flags & 2 != 0 {
            return Err(Failure("PARSE_FAILED"));
        }
        let page_serial = formats::le32(&h, 14);
        if self.serial.is_some_and(|s| s != page_serial) { return Err(Failure("UNSUPPORTED")); }
        if formats::le32(&h, 18) != self.expected_seq { return Err(Failure("PARSE_FAILED")); }
        self.serial = Some(page_serial);
        self.expected_seq += 1;
        self.pages_read += 1;
        let seg_count = usize::from(h[26]);
        let laces_at = self.next_page_at + 27;
        formats::end(laces_at, seg_count as u64, reader.size)?;
        let laces = if seg_count == 0 { Vec::new() } else { reader.range(laces_at, seg_count)? };
        let payload_len: usize = laces.iter().map(|&n| usize::from(n)).sum();
        let data_start = laces_at + seg_count as u64;
        self.next_page_at = formats::end(data_start, payload_len as u64, reader.size)?;
        self.laces = laces;
        self.lace_idx = 0;
        self.seg_file_pos = data_start;
        self.seg_rem = 0;
        self.eos = flags & 4 != 0;
        Ok(())
    }

    fn start_packet(&mut self, reader: &mut RemoteReader<'_>) -> Result<()> {
        self.packet_ended = false;
        if self.lace_idx >= self.laces.len() {
            self.load_next_page(reader, false)?;
            if self.laces.is_empty() { return Err(Failure("PARSE_FAILED")); }
        }
        Ok(())
    }

    fn ensure_segment(&mut self, reader: &mut RemoteReader<'_>) -> Result<bool> {
        loop {
            if self.seg_rem > 0 { return Ok(true); }
            if self.packet_ended { return Ok(false); }
            while self.lace_idx >= self.laces.len() {
                self.load_next_page(reader, true)?;
            }
            let mut run = 0usize;
            while self.lace_idx < self.laces.len() {
                let lace = usize::from(self.laces[self.lace_idx]);
                self.lace_idx += 1;
                run += lace;
                if lace < 255 {
                    self.packet_ended = true;
                    break;
                }
            }
            self.seg_rem = run;
            if self.seg_rem > 0 { return Ok(true); }
            if self.packet_ended { return Ok(false); }
        }
    }

    fn read_exact(&mut self, reader: &mut RemoteReader<'_>, count: usize) -> Result<Vec<u8>> {
        reader.reserve(count)?;
        let mut out = Vec::with_capacity(count);
        while out.len() < count {
            reader.check()?;
            if !self.ensure_segment(reader)? { return Err(Failure("PARSE_FAILED")); }
            let take = (count - out.len()).min(self.seg_rem);
            let chunk = reader.range(self.seg_file_pos, take)?;
            out.extend_from_slice(&chunk);
            self.seg_file_pos += take as u64;
            self.seg_rem -= take;
        }
        Ok(out)
    }

    fn skip(&mut self, reader: &mut RemoteReader<'_>, mut count: usize) -> Result<()> {
        while count > 0 {
            reader.check()?;
            if !self.ensure_segment(reader)? { return Err(Failure("PARSE_FAILED")); }
            let take = count.min(self.seg_rem);
            self.seg_file_pos += take as u64;
            self.seg_rem -= take;
            count -= take;
        }
        Ok(())
    }

    fn read_all_small(&mut self, reader: &mut RemoteReader<'_>, max_bytes: usize) -> Result<Vec<u8>> {
        let mut out = Vec::new();
        while self.ensure_segment(reader)? {
            reader.check()?;
            if out.len().saturating_add(self.seg_rem) > max_bytes { return Err(Failure("PARSE_FAILED")); }
            let chunk = reader.range(self.seg_file_pos, self.seg_rem)?;
            out.extend_from_slice(&chunk);
            self.seg_file_pos += self.seg_rem as u64;
            self.seg_rem = 0;
        }
        Ok(out)
    }
}

fn ogg_lyrics(reader: &mut RemoteReader<'_>, lyrics: &mut Lyrics) -> Result<()> {
    let mut stream = OggPacketStream::new();
    stream.start_packet(reader)?;
    let id_packet = stream.read_all_small(reader, 256)?;
    let is_opus = if id_packet.starts_with(b"OpusHead") {
        if id_packet.len() < 19 || id_packet[8] > 15 || id_packet[9] == 0 || id_packet[9] > 64 {
            return Err(Failure("PARSE_FAILED"));
        }
        true
    } else if id_packet.starts_with(b"\x01vorbis") {
        if id_packet.len() != 30 || formats::le32(&id_packet, 7) != 0 || id_packet[11] == 0 || formats::le32(&id_packet, 12) == 0 || id_packet[29] & 1 == 0 {
            return Err(Failure("PARSE_FAILED"));
        }
        false
    } else {
        return Err(Failure("UNSUPPORTED"));
    };

    stream.start_packet(reader)?;
    if is_opus {
        let magic = stream.read_exact(reader, 8)?;
        if magic != b"OpusTags" { return Err(Failure("PARSE_FAILED")); }
    } else {
        let magic = stream.read_exact(reader, 7)?;
        if magic != b"\x03vorbis" { return Err(Failure("PARSE_FAILED")); }
    }

    let vendor_len = formats::le32(&stream.read_exact(reader, 4)?, 0) as usize;
    stream.skip(reader, vendor_len)?;
    let count = formats::le32(&stream.read_exact(reader, 4)?, 0) as usize;
    if count > 4096 { return Err(Failure("BUDGET_EXCEEDED")); }

    let keys: [&[u8]; 3] = [b"LYRICS=", b"UNSYNCEDLYRICS=", b"SYNCEDLYRICS="];
    for _ in 0..count {
        reader.check()?;
        let length = formats::le32(&stream.read_exact(reader, 4)?, 0) as usize;
        if length == 0 { continue; }
        let peek_len = length.min(15);
        let peek = stream.read_exact(reader, peek_len)?;
        let mut matched_key_len = None;
        for key in keys {
            if length >= key.len() && peek.len() >= key.len() && peek[..key.len()].eq_ignore_ascii_case(key) {
                matched_key_len = Some(key.len());
                break;
            }
        }
        let remaining = length - peek_len;
        if let Some(key_len) = matched_key_len {
            let value_len = length - key_len;
            if value_len == 0 { continue; }
            let limit = reader.budget.total_text_bytes.min(MAX_TEXT);
            if lyrics.items.len() >= MAX_CANDIDATES || value_len > limit || lyrics.text_bytes.saturating_add(value_len) > limit {
                return Err(Failure("BUDGET_EXCEEDED"));
            }
            let mut value_bytes = Vec::with_capacity(value_len);
            value_bytes.extend_from_slice(&peek[key_len..]);
            if remaining > 0 {
                let tail = stream.read_exact(reader, remaining)?;
                value_bytes.extend_from_slice(&tail);
            }
            let text = std::str::from_utf8(&value_bytes).map_err(|_| Failure("PARSE_FAILED"))?;
            if text.contains('\0') { return Err(Failure("PARSE_FAILED")); }
            lyrics.text_bytes += value_len;
            lyrics.items.push(json!({"kind":"vorbis-comment","text":text}));
        } else if remaining > 0 {
            stream.skip(reader, remaining)?;
        }
    }

    if !is_opus {
        let framing = stream.read_exact(reader, 1)?;
        if framing[0] & 1 == 0 { return Err(Failure("PARSE_FAILED")); }
    }
    Ok(())
}

// --- DSD (DSF & DFF): 按偏移直跳尾部或顶层 ID3，不读任何 1-bit DSD/DST 音频载荷 ---

fn dsf_lyrics(reader: &mut RemoteReader<'_>, lyrics: &mut Lyrics) -> Result<()> {
    if reader.size < 92 { return Err(Failure("PARSE_FAILED")); }
    let h = reader.range(0, 92)?;
    if !h.starts_with(b"DSD ") || formats::le64(&h, 4) != 28 || formats::le64(&h, 12) != reader.size
        || &h[28..32] != b"fmt " || formats::le64(&h, 32) != 52 || &h[80..84] != b"data"
    {
        return Err(Failure("PARSE_FAILED"));
    }
    let data_bytes = formats::le64(&h, 84).checked_sub(12).ok_or(Failure("PARSE_FAILED"))?;
    let data_end = formats::end(92, data_bytes, reader.size)?;
    let metadata = formats::le64(&h, 20);
    if metadata == 0 {
        if data_end != reader.size { return Err(Failure("PARSE_FAILED")); }
        return Ok(());
    }
    if metadata < data_end || metadata >= reader.size { return Err(Failure("PARSE_FAILED")); }
    tag(reader, metadata, reader.size - metadata, lyrics)
}

fn dff_lyrics(reader: &mut RemoteReader<'_>, lyrics: &mut Lyrics) -> Result<()> {
    if reader.size < 16 { return Err(Failure("PARSE_FAILED")); }
    let first = reader.range(0, 16)?;
    if &first[..4] != b"FRM8" || &first[12..16] != b"DSD " { return Err(Failure("UNSUPPORTED")); }
    let frm8_size = formats::be64(&first, 4);
    if frm8_size < 4 || frm8_size > reader.size.saturating_sub(12) { return Err(Failure("PARSE_FAILED")); }
    let frm8_end = 12 + frm8_size;
    let mut at = 16u64;
    let mut has_fver = false;
    let mut has_audio = false;
    let mut id3_ranges: Vec<(u64, u64)> = Vec::new();
    for _ in 0..2048 {
        reader.check()?;
        if at >= frm8_end { break; }
        if frm8_end - at < 12 {
            let tail = reader.range(at, (frm8_end - at) as usize)?;
            if tail.iter().all(|&b| b == 0) { break; }
            return Err(Failure("PARSE_FAILED"));
        }
        let h = reader.range(at, 12)?;
        let id = &h[..4];
        let n = formats::be64(&h, 4);
        let start = at + 12;
        let payload_end = formats::end(start, n, frm8_end)?;
        let next = if n % 2 == 1 && payload_end < frm8_end {
            if reader.range(payload_end, 1)?[0] == 0 { payload_end + 1 } else { payload_end }
        } else { payload_end };
        if !has_fver && (at != 16 || id != b"FVER") { return Err(Failure("PARSE_FAILED")); }
        match id {
            b"FVER" => { if has_fver || n != 4 { return Err(Failure("PARSE_FAILED")); } has_fver = true; }
            b"DSD " | b"DST " => { if n == 0 { return Err(Failure("PARSE_FAILED")); } has_audio = true; }
            b"ID3 " | b"id3 " => { if n >= 10 { id3_ranges.push((start, n)); } }
            _ => {}
        }
        at = next;
    }
    if !has_fver || !has_audio { return Err(Failure("PARSE_FAILED")); }
    // 检查 FRM8 之后追加的裸 ID3v2 标签或 12 字节 ID3 块（支持 DSD/DST 之后的尾部 ID3）。
    if frm8_end < reader.size {
        let mut tail_at = frm8_end;
        if frm8_end % 2 == 1 && reader.size - frm8_end >= 1 && reader.range(frm8_end, 1)?[0] == 0 {
            tail_at = frm8_end + 1;
        }
        if tail_at < reader.size {
            let remaining = reader.size - tail_at;
            if remaining < 10 { return Err(Failure("PARSE_FAILED")); }
            let probe = reader.range(tail_at, remaining.min(12) as usize)?;
            if probe.starts_with(b"ID3") && [2, 3, 4].contains(&probe[3]) && probe[4] != 255 {
                let sync_n = formats::syncsafe(&probe[6..10])? as u64;
                let footer = if probe[3] == 4 && probe[5] & 16 != 0 { 10u64 } else { 0 };
                let total = 10u64.checked_add(sync_n).and_then(|v| v.checked_add(footer)).ok_or(Failure("PARSE_FAILED"))?;
                let id3_end = formats::end(tail_at, total, reader.size)?;
                if id3_end != reader.size && !(id3_end + 1 == reader.size && total % 2 == 1 && reader.range(id3_end, 1)?[0] == 0) {
                    return Err(Failure("PARSE_FAILED"));
                }
                id3_ranges.push((tail_at, total));
            } else if probe.len() == 12 && matches!(&probe[..4], b"ID3 " | b"id3 ") {
                let n = formats::be64(&probe, 4);
                let start = tail_at + 12;
                let payload_end = formats::end(start, n, reader.size)?;
                if n < 10 { return Err(Failure("PARSE_FAILED")); }
                if payload_end != reader.size && !(payload_end + 1 == reader.size && n % 2 == 1 && reader.range(payload_end, 1)?[0] == 0) {
                    return Err(Failure("PARSE_FAILED"));
                }
                id3_ranges.push((start, n));
            } else {
                return Err(Failure("PARSE_FAILED"));
            }
        }
    }
    for (id3_at, id3_len) in id3_ranges {
        reader.check()?;
        tag(reader, id3_at, id3_len, lyrics)?;
    }
    Ok(())
}

// --- MPEG 帧头最小验证（不解码音频） ---

fn valid_mpeg_frame(reader: &mut RemoteReader<'_>, at: u64, header: &[u8]) -> Result<bool> {
    if header.len() < 4 || header[0] != 0xff || header[1] & 0xe0 != 0xe0 { return Ok(false); }
    let version = (header[1] >> 3) & 3;
    let layer = (header[1] >> 1) & 3;
    let rate_idx = (header[2] >> 2) & 3;
    let bitrate_idx = header[2] >> 4;
    if version == 1 || layer == 0 || rate_idx == 3 || bitrate_idx == 0 || bitrate_idx == 15 { return Ok(false); }
    let base_rates = [44100u32, 48000, 32000];
    let rate = base_rates[rate_idx as usize] / if version == 3 { 1 } else if version == 2 { 2 } else { 4 };
    let bitrate = match (version == 3, layer) {
        (true, 3) => [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448][bitrate_idx as usize],
        (true, 2) => [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384][bitrate_idx as usize],
        (true, 1) => [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320][bitrate_idx as usize],
        (false, 3) => [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256][bitrate_idx as usize],
        _ => [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160][bitrate_idx as usize],
    };
    let padding = u32::from((header[2] >> 1) & 1);
    let size = if layer == 3 {
        (12 * bitrate * 1000 / rate + padding) * 4
    } else if version == 3 || layer == 2 {
        144 * bitrate * 1000 / rate + padding
    } else {
        72 * bitrate * 1000 / rate + padding
    };
    formats::end(at, u64::from(size), reader.size)?;
    Ok(true)
}

/** 覆盖 FLAC / WAV / RF64 / MP3 / M4A(MP4) / AIFF(AIFC) / OGG(Vorbis/Opus) / DSD(DSF/DFF) 内嵌歌词提取；不解码音频，不读封面正文。 */
pub fn process(job: &Job, reader: &mut RemoteReader<'_>, start: Instant) -> Result<Value> {
    log(job, start, "container-check", "正在检查歌词音频容器");
    if reader.size < 12 { return Err(Failure("PARSE_FAILED")); }
    let first = reader.range(0, 12)?;
    let mut lyrics = Lyrics::default();

    if first.starts_with(b"ID3") {
        if ![2, 3, 4].contains(&first[3]) || first[4] == 255 { return Err(Failure("PARSE_FAILED")); }
        let length = formats::syncsafe(&first[6..10])? as u64;
        let footer = if first[3] == 4 && first[5] & 16 != 0 { 10u64 } else { 0 };
        let tag_total = formats::end(10, length.checked_add(footer).ok_or(Failure("PARSE_FAILED"))?, reader.size)?;
        let mut after_at = tag_total;
        let rem = reader.size - after_at;
        if rem < 4 { return Err(Failure("PARSE_FAILED")); }
        let mut after = reader.range(after_at, rem.min(12) as usize)?;
        // 部分 MP3 在 ID3v2 与首个 MPEG 帧之间有合法 0x00 填充；有界跳过最多 4 KiB。
        if after.first() == Some(&0) {
            let probe_len = rem.min(4096) as usize;
            let probe = reader.range(after_at, probe_len)?;
            if let Some(offset) = probe.iter().position(|&b| b != 0) {
                if probe.get(offset) == Some(&0xff) && probe.get(offset + 1).is_some_and(|&b| b & 0xe0 == 0xe0) {
                    after_at += offset as u64;
                    after = reader.range(after_at, (reader.size - after_at).min(12) as usize)?;
                }
            }
        }
        log(job, start, "parse", "正在读取内嵌歌词");
        if valid_mpeg_frame(reader, after_at, &after)? {
            tag(reader, 0, tag_total, &mut lyrics)?;
            return Ok(json!({"items":lyrics.items,"readEvidence":reader.evidence()}));
        }
        if after.starts_with(b"fLaC") {
            tag(reader, 0, tag_total, &mut lyrics)?;
            flac(reader, after_at, &mut lyrics)?;
            return Ok(json!({"items":lyrics.items,"readEvidence":reader.evidence()}));
        }
        if after.len() >= 12 && matches!(&after[..4], b"RIFF" | b"RF64") && &after[8..12] == b"WAVE" {
            tag(reader, 0, tag_total, &mut lyrics)?;
            let container = formats::wave(reader, after_at, true)?;
            for (at, n) in container.id3_ranges { reader.check()?; tag(reader, at, n as u64, &mut lyrics)?; }
            return Ok(json!({"items":lyrics.items,"readEvidence":reader.evidence()}));
        }
        if after.len() >= 12 && &after[..4] == b"FORM" && matches!(&after[8..12], b"AIFF" | b"AIFC") {
            tag(reader, 0, tag_total, &mut lyrics)?;
            aiff_lyrics(reader, after_at, &mut lyrics)?;
            return Ok(json!({"items":lyrics.items,"readEvidence":reader.evidence()}));
        }
        return Err(Failure("UNSUPPORTED"));
    }

    if first.starts_with(b"fLaC") {
        log(job, start, "parse", "正在读取FLAC内嵌同步歌词");
        flac(reader, 0, &mut lyrics)?;
        return Ok(json!({"items":lyrics.items,"readEvidence":reader.evidence()}));
    }
    if matches!(&first[..4], b"RIFF" | b"RF64") && &first[8..12] == b"WAVE" {
        let container = formats::wave(reader, 0, true)?;
        log(job, start, "parse", "正在读取内嵌同步歌词");
        for (at, n) in container.id3_ranges {
            reader.check()?;
            tag(reader, at, n as u64, &mut lyrics)?;
        }
        return Ok(json!({"items":lyrics.items,"readEvidence":reader.evidence()}));
    }
    if &first[4..8] == b"ftyp" {
        log(job, start, "parse", "正在读取MP4内嵌歌词");
        mp4_lyrics(reader, &mut lyrics)?;
        return Ok(json!({"items":lyrics.items,"readEvidence":reader.evidence()}));
    }
    if first.starts_with(b"FORM") && matches!(&first[8..12], b"AIFF" | b"AIFC") {
        log(job, start, "parse", "正在读取AIFF内嵌歌词");
        aiff_lyrics(reader, 0, &mut lyrics)?;
        return Ok(json!({"items":lyrics.items,"readEvidence":reader.evidence()}));
    }
    if first.starts_with(b"OggS") {
        log(job, start, "parse", "正在读取OGG内嵌歌词");
        ogg_lyrics(reader, &mut lyrics)?;
        return Ok(json!({"items":lyrics.items,"readEvidence":reader.evidence()}));
    }
    if first.starts_with(b"DSD ") {
        log(job, start, "parse", "正在读取DSF内嵌歌词");
        dsf_lyrics(reader, &mut lyrics)?;
        return Ok(json!({"items":lyrics.items,"readEvidence":reader.evidence()}));
    }
    if first.starts_with(b"FRM8") {
        log(job, start, "parse", "正在读取DFF内嵌歌词");
        dff_lyrics(reader, &mut lyrics)?;
        return Ok(json!({"items":lyrics.items,"readEvidence":reader.evidence()}));
    }
    if valid_mpeg_frame(reader, 0, &first)? {
        return Ok(json!({"items":[],"readEvidence":reader.evidence()}));
    }
    Err(Failure("UNSUPPORTED"))
}
