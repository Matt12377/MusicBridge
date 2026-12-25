use super::{apply_id3_text, id3_text, normalize_embedded_picture, picture_mime, EncodedPicture, Tags};
use crate::formats::{be32, syncsafe};
use crate::protocol::{Failure, RemoteReader, Result};

// RIFF 已核实整块边界。先读帧头；不支持的图片或超限图片只占配额，不读取其主体。
fn read_picture(reader: &mut RemoteReader<'_>, at: u64, size: usize, tags: &mut Tags, artwork: bool, old: bool) -> Result<()> {
    if size == 0 { return Ok(()); }
    let prefix = reader.range(at, size.min(2 * reader.budget.text_field_bytes + 272))?;
    let encoding = prefix[0];
    let desc = if old { 5 } else {
        let Some(end) = prefix.iter().skip(1).take(256).position(|b| *b == 0) else { return Ok(()); };
        end + 3
    };
    if encoding > 3 || desc > prefix.len() { return Ok(()); }
    let step = if encoding == 1 || encoding == 2 { 2 } else { 1 };
    let Some(end) = prefix[desc..].chunks_exact(step).position(|part| part.iter().all(|b| *b == 0)) else {
        return if prefix.len() < size { Err(Failure("BUDGET_EXCEEDED")) } else { Ok(()) };
    };
    let end = desc + end * step;
    let mut description = Vec::with_capacity(1 + end - desc);
    description.push(encoding); description.extend_from_slice(&prefix[desc..end]);
    if description.len() > 1 { tags.text(&id3_text(&description)?, reader)?; }
    let start = end + step;
    if !tags.admit_picture(size - start, reader, artwork)? { return Ok(()); }
    let magic = reader.range(at + start as u64, (size - start).min(12))?;
    if picture_mime(&magic).is_some() {
        let bytes = reader.range(at + start as u64, size - start)?;
        if let Some((mime, trimmed)) = normalize_embedded_picture(&bytes) {
            let bytes = if trimmed.len() == bytes.len() { bytes } else { trimmed.to_vec() };
            tags.pictures.push(EncodedPicture { bytes, mime });
        }
    }
    Ok(())
}

pub(super) fn read(reader: &mut RemoteReader<'_>, at: u64, size: usize, tags: &mut Tags, artwork: bool, include_pictures: bool) -> Result<()> {
    if size < 10 { return Ok(()); }
    let header = reader.range(at, 10)?;
    if !header.starts_with(b"ID3") || !(2..=4).contains(&header[3]) { return Ok(()); }
    let version = header[3];
    // 全标签反同步及压缩的偏移不对应原文件。仅对已验证的 PCM 和独立 INFO 继续入库。
    if header[5] & 0x80 != 0 || (version == 2 && header[5] != 0) { return Ok(()); }
    let Some(body) = syncsafe(&header[6..10]).ok().filter(|n| *n <= size - 10) else { return Ok(()); };
    let end = at + 10 + body as u64;
    let mut pos = at + 10;
    if header[5] & 0x40 != 0 {
        if end - pos < 4 { return Ok(()); }
        let ext = reader.range(pos, 4)?;
        let ext_size = if version == 3 { u64::from(be32(&ext, 0)) + 4 } else {
            let Ok(n) = syncsafe(&ext) else { return Ok(()); }; n as u64
        };
        if ext_size < 4 || ext_size > end - pos { return Ok(()); }
        pos += ext_size;
    }
    let old = version == 2;
    let header_size = if old { 6 } else { 10 };
    for _ in 0..16_384 {
        if end - pos < header_size { return Ok(()); }
        let frame = reader.range(pos, header_size as usize)?;
        let id = &frame[..if old { 3 } else { 4 }];
        if !id.iter().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit()) { return Ok(()); }
        let len = match version {
            2 => usize::from(frame[3]) << 16 | usize::from(frame[4]) << 8 | usize::from(frame[5]),
            3 => be32(&frame, 4) as usize,
            _ => { let Ok(n) = syncsafe(&frame[4..8]) else { return Ok(()); }; n }
        };
        pos += header_size;
        if len as u64 > end - pos { return Ok(()); }
        // 每帧的压缩、加密等扩展只影响本帧；继续读其后的普通字段。
        if old || frame[9] == 0 {
            if include_pictures && matches!(id, b"APIC" | b"PIC") {
                read_picture(reader, pos, len, tags, artwork, old)?;
            } else if matches!(id, b"TIT2" | b"TT2" | b"TALB" | b"TAL" | b"TPE1" | b"TP1" | b"TPE2" | b"TP2" | b"TDRC" | b"TYER" | b"TYE" | b"TRCK" | b"TRK" | b"TPOS" | b"TPA" | b"TCON" | b"TCO") {
                if len > 2 * reader.budget.text_field_bytes + 3 { return Err(Failure("BUDGET_EXCEEDED")); }
                let value = reader.range(pos, len)?;
                apply_id3_text(id, &value, tags, reader)?;
            }
        }
        pos += len as u64;
    }
    Err(Failure("BUDGET_EXCEEDED"))
}
