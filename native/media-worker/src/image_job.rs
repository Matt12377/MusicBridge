use crate::formats;
use crate::protocol::{Failure, Job, Result, log};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use image::{DynamicImage, GenericImageView, ImageDecoder, ImageFormat, ImageReader, Limits, codecs::jpeg::JpegEncoder, imageops::FilterType};
use serde_json::{Value, json};
use std::io::{self, Cursor, Write};
use std::time::Instant;

const INPUT_BYTES: usize = 4 * 1024 * 1024;
const METADATA_BYTES: usize = 256 * 1024;
const DECODE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_EDGE: u32 = 4096;
const MAX_PIXELS: u64 = 16 * 1024 * 1024;
const GRID_BYTES: usize = 256 * 1024;

fn u32be(bytes: &[u8]) -> u32 { u32::from_be_bytes(bytes[..4].try_into().unwrap()) }
fn u24le(bytes: &[u8], at: usize) -> u32 {
    u32::from(bytes[at]) | (u32::from(bytes[at + 1]) << 8) | (u32::from(bytes[at + 2]) << 16)
}
fn check_dimensions(width: u32, height: u32) -> Result<()> {
    if width == 0 || height == 0 { return Err(Failure("PARSE_FAILED")); }
    if width > MAX_EDGE || height > MAX_EDGE || u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err(Failure("BUDGET_EXCEEDED"));
    }
    Ok(())
}

/// 校验单帧 WebP 容器与 VP8/VP8L/VP8X 尺寸；允许 RIFF 声明末尾之后仅有 0x00 填充并返回精确有效长度。
pub(crate) fn validate_webp(bytes: &[u8]) -> Result<(usize, u32, u32)> {
    if bytes.len() < 20 || !bytes.starts_with(b"RIFF") || bytes.get(8..12) != Some(&b"WEBP"[..]) {
        return Err(Failure("PARSE_FAILED"));
    }
    let riff_size = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    let riff_end = 8usize.checked_add(riff_size).filter(|&end| end >= 20 && end <= bytes.len()).ok_or(Failure("PARSE_FAILED"))?;
    if riff_end < bytes.len() && bytes[riff_end..].iter().any(|&b| b != 0) {
        return Err(Failure("PARSE_FAILED"));
    }
    let mut at = 12usize;
    let mut metadata = 0usize;
    let mut canvas: Option<(u32, u32)> = None;
    let mut frame: Option<(u32, u32)> = None;
    for count in 0..16_384 {
        if at == riff_end {
            let (fw, fh) = frame.ok_or(Failure("PARSE_FAILED"))?;
            if let Some((cw, ch)) = canvas {
                if (cw, ch) != (fw, fh) { return Err(Failure("PARSE_FAILED")); }
            }
            return Ok((riff_end, fw, fh));
        }
        if at + 8 > riff_end { return Err(Failure("PARSE_FAILED")); }
        let kind = &bytes[at..at + 4];
        let n = u32::from_le_bytes(bytes[at + 4..at + 8].try_into().unwrap()) as usize;
        let body_start = at + 8;
        let body_end = body_start.checked_add(n).filter(|&v| v <= riff_end).ok_or(Failure("PARSE_FAILED"))?;
        let next = body_end.checked_add(n % 2).filter(|&v| v <= riff_end).ok_or(Failure("PARSE_FAILED"))?;
        let body = &bytes[body_start..body_end];
        if kind == b"ANIM" || kind == b"ANMF" { return Err(Failure("UNSUPPORTED")); }
        if kind == b"VP8X" {
            if count != 0 || canvas.is_some() || n != 10 { return Err(Failure("PARSE_FAILED")); }
            if body[0] & 0x02 != 0 { return Err(Failure("UNSUPPORTED")); }
            if body[0] & 0xc1 != 0 || body[1] != 0 || body[2] != 0 || body[3] != 0 { return Err(Failure("PARSE_FAILED")); }
            let w = u24le(body, 4).checked_add(1).ok_or(Failure("PARSE_FAILED"))?;
            let h = u24le(body, 7).checked_add(1).ok_or(Failure("PARSE_FAILED"))?;
            check_dimensions(w, h)?;
            canvas = Some((w, h));
        } else if kind == b"VP8 " {
            if frame.is_some() { return Err(Failure("UNSUPPORTED")); }
            if n < 10 { return Err(Failure("PARSE_FAILED")); }
            let tag = u24le(body, 0);
            if (tag & 1) != 0 || body[3..6] != [0x9d, 0x01, 0x2a] { return Err(Failure("PARSE_FAILED")); }
            let w = u32::from(u16::from_le_bytes([body[6], body[7]]) & 0x3fff);
            let h = u32::from(u16::from_le_bytes([body[8], body[9]]) & 0x3fff);
            check_dimensions(w, h)?;
            frame = Some((w, h));
        } else if kind == b"VP8L" {
            if frame.is_some() { return Err(Failure("UNSUPPORTED")); }
            if n < 5 || body[0] != 0x2f { return Err(Failure("PARSE_FAILED")); }
            let bits = u32::from_le_bytes([body[1], body[2], body[3], body[4]]);
            if (bits >> 29) != 0 { return Err(Failure("PARSE_FAILED")); }
            let w = (bits & 0x3fff) + 1;
            let h = ((bits >> 14) & 0x3fff) + 1;
            check_dimensions(w, h)?;
            frame = Some((w, h));
        } else if kind != b"ALPH" {
            metadata = metadata.saturating_add(n);
            if metadata > METADATA_BYTES { return Err(Failure("BUDGET_EXCEEDED")); }
        }
        at = next;
    }
    Err(Failure("BUDGET_EXCEEDED"))
}

/// 校验 PNG 头/块结构/CRC32 及 IEND，允许 IEND 后存在尾随零/填充字节并返回精确 IEND 终点。
pub(crate) fn validate_png(bytes: &[u8]) -> Result<usize> {
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") { return Err(Failure("PARSE_FAILED")); }
    let mut at = 8usize;
    let mut metadata = 0usize;
    let mut seen_header = false;
    let mut seen_data = false;
    for count in 0..16_384 {
        if at + 12 > bytes.len() { return Err(Failure("PARSE_FAILED")); }
        let n = u32be(&bytes[at..]) as usize;
        let kind = &bytes[at + 4..at + 8];
        if !kind.iter().all(u8::is_ascii_alphabetic) { return Err(Failure("PARSE_FAILED")); }
        let end = at.checked_add(12).and_then(|v| v.checked_add(n)).filter(|&v| v <= bytes.len()).ok_or(Failure("PARSE_FAILED"))?;
        if formats::crc32(&bytes[at + 4..end - 4]) != u32be(&bytes[end - 4..]) { return Err(Failure("PARSE_FAILED")); }
        if kind == b"acTL" || kind == b"fcTL" || kind == b"fdAT" { return Err(Failure("UNSUPPORTED")); }
        if kind == b"IHDR" {
            if count != 0 || seen_header || n != 13 { return Err(Failure("PARSE_FAILED")); }
            let w = u32be(&bytes[at + 8..]);
            let h = u32be(&bytes[at + 12..]);
            check_dimensions(w, h)?;
            seen_header = true;
        } else if kind == b"IDAT" {
            if !seen_header { return Err(Failure("PARSE_FAILED")); }
            seen_data = true;
        } else if kind == b"IEND" {
            return if n == 0 && seen_header && seen_data { Ok(end) } else { Err(Failure("PARSE_FAILED")) };
        } else {
            metadata = metadata.saturating_add(n);
            if metadata > METADATA_BYTES { return Err(Failure("BUDGET_EXCEEDED")); }
        }
        at = end;
    }
    Err(Failure("BUDGET_EXCEEDED"))
}

/// 校验单张 JPEG 结构、SOF 尺寸、扫描与 EOI(FF D9)，允许 EOI 后存在尾随零/填充字节并返回精确 EOI 终点。
pub(crate) fn validate_jpeg(bytes: &[u8]) -> Result<usize> {
    if !bytes.starts_with(&[0xff, 0xd8, 0xff]) { return Err(Failure("UNSUPPORTED")); }
    let mut at = 2usize;
    let mut metadata = 0usize;
    let mut scans = 0usize;
    let mut seen_sof = false;
    for _ in 0..65_536 {
        if at >= bytes.len() || bytes[at] != 0xff { return Err(Failure("PARSE_FAILED")); }
        while at < bytes.len() && bytes[at] == 0xff { at += 1; }
        let marker = *bytes.get(at).ok_or(Failure("PARSE_FAILED"))?;
        at += 1;
        if marker == 0xd9 {
            return if seen_sof && scans > 0 { Ok(at) } else { Err(Failure("PARSE_FAILED")) };
        }
        if marker == 0xd8 || marker == 0 || marker == 0x01 || (0xd0..=0xd7).contains(&marker) {
            return Err(Failure("PARSE_FAILED"));
        }
        let length = bytes.get(at..at + 2).ok_or(Failure("PARSE_FAILED"))?;
        let n = u16::from_be_bytes(length.try_into().unwrap()) as usize;
        if n < 2 || at + n > bytes.len() { return Err(Failure("PARSE_FAILED")); }
        if matches!(marker, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf) {
            if n < 8 { return Err(Failure("PARSE_FAILED")); }
            let h = u32::from(u16::from_be_bytes([bytes[at + 3], bytes[at + 4]]));
            let w = u32::from(u16::from_be_bytes([bytes[at + 5], bytes[at + 6]]));
            check_dimensions(w, h)?;
            seen_sof = true;
        } else if (0xe0..=0xef).contains(&marker) || marker == 0xfe {
            metadata = metadata.saturating_add(n - 2);
            if metadata > METADATA_BYTES { return Err(Failure("BUDGET_EXCEEDED")); }
            if marker == 0xe2 && bytes[at + 2..at + n].starts_with(b"MPF\0") { return Err(Failure("UNSUPPORTED")); }
        }
        at += n;
        if marker == 0xda {
            scans += 1;
            // 跳过熵编码，仅检查 marker 边界，不在结构准入中重复解码像素。
            loop {
                if at + 1 >= bytes.len() { return Err(Failure("PARSE_FAILED")); }
                if bytes[at] != 0xff { at += 1; continue; }
                let mut next = at + 1;
                while next < bytes.len() && bytes[next] == 0xff { next += 1; }
                let code = *bytes.get(next).ok_or(Failure("PARSE_FAILED"))?;
                if code == 0 || (0xd0..=0xd7).contains(&code) { at = next + 1; continue; }
                break;
            }
        }
    }
    Err(Failure("BUDGET_EXCEEDED"))
}

/** 在解码器之前排除 APNG、MPO、拼接图及无界元数据；对合法 PNG IEND / JPEG EOI 后的尾随填充字节做精确裁剪。 */
fn image_structure(bytes: &[u8]) -> Result<(ImageFormat, usize)> {
    if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(&b"WEBP"[..]) {
        let (trimmed, _, _) = validate_webp(bytes)?;
        return Ok((ImageFormat::WebP, trimmed));
    }
    if bytes.starts_with(b"II*\0") || bytes.starts_with(b"MM\0*") {
        if bytes.len() < 8 { return Err(Failure("PARSE_FAILED")); }
        let little = bytes[0] == b'I';
        let u16at = |at: usize| -> Result<u16> { let b: [u8; 2] = bytes.get(at..at + 2).ok_or(Failure("PARSE_FAILED"))?.try_into().unwrap(); Ok(if little { u16::from_le_bytes(b) } else { u16::from_be_bytes(b) }) };
        let u32at = |at: usize| -> Result<u32> { let b: [u8; 4] = bytes.get(at..at + 4).ok_or(Failure("PARSE_FAILED"))?.try_into().unwrap(); Ok(if little { u32::from_le_bytes(b) } else { u32::from_be_bytes(b) }) };
        let ifd = u32at(4)? as usize; if ifd < 8 { return Err(Failure("PARSE_FAILED")); }
        let count = usize::from(u16at(ifd)?); if count == 0 || count > 4096 { return Err(Failure("BUDGET_EXCEEDED")); }
        let next_ifd = ifd.checked_add(2 + count * 12).filter(|n| *n <= bytes.len().saturating_sub(4)).ok_or(Failure("PARSE_FAILED"))?;
        if u32at(next_ifd)? != 0 { return Err(Failure("UNSUPPORTED")); }
        let mut metadata = count * 12 + 6;
        for index in 0..count {
            let at = ifd + 2 + index * 12; let tag = u16at(at)?; let kind = u16at(at + 2)?; let entries = u32at(at + 4)? as usize;
            if tag == 330 { return Err(Failure("UNSUPPORTED")); }
            let unit = match kind { 1 | 2 | 6 | 7 => 1, 3 | 8 => 2, 4 | 9 | 11 => 4, 5 | 10 | 12 => 8, _ => return Err(Failure("UNSUPPORTED")) };
            let n = entries.checked_mul(unit).ok_or(Failure("BUDGET_EXCEEDED"))?;
            if n > 4 { let offset = u32at(at + 8)? as usize; if offset > bytes.len() || n > bytes.len() - offset { return Err(Failure("PARSE_FAILED")); } metadata = metadata.saturating_add(n); }
            if metadata > METADATA_BYTES { return Err(Failure("BUDGET_EXCEEDED")); }
        }
        return Ok((ImageFormat::Tiff, bytes.len()));
    }
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        let trimmed = validate_png(bytes)?;
        return Ok((ImageFormat::Png, trimmed));
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        let trimmed = validate_jpeg(bytes)?;
        return Ok((ImageFormat::Jpeg, trimmed));
    }
    Err(Failure("UNSUPPORTED"))
}

struct BoundedOutput { bytes: Vec<u8>, limit: usize }
impl Write for BoundedOutput {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.bytes.len().saturating_add(bytes.len()) > self.limit { return Err(io::Error::other("JPEG 输出超过预算")); }
        self.bytes.extend_from_slice(bytes); Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> { Ok(()) }
}

fn variant(image: &DynamicImage, edge: u32, maximum: usize, start: Instant, fixed_dimensions: bool) -> Result<Value> {
    let (width, height) = image.dimensions();
    let mut edge = edge.min(width.max(height));
    for _ in 0..12 {
        let resized = image.resize(edge, edge, FilterType::Triangle);
        let mut rgba = resized.to_rgba8();
        for pixel in rgba.pixels_mut() {
            let alpha = u32::from(pixel.0[3]);
            for channel in 0..3 { pixel.0[channel] = ((u32::from(pixel.0[channel]) * alpha + 255 * (255 - alpha) + 127) / 255) as u8; }
            pixel.0[3] = 255;
        }
        let rgb = DynamicImage::ImageRgba8(rgba).to_rgb8();
        for quality in [88, 78, 66, 54, 40, 28] {
            if start.elapsed().as_millis() >= 3000 { return Err(Failure("TIMEOUT")); }
            let mut output = BoundedOutput { bytes: Vec::with_capacity(maximum.min(64 * 1024)), limit: maximum };
            if JpegEncoder::new_with_quality(&mut output, quality).encode_image(&rgb).is_ok() {
                return Ok(json!({"base64":STANDARD.encode(output.bytes),"mime":"image/jpeg","width":rgb.width(),"height":rgb.height()}));
            }
        }
        if fixed_dimensions || edge <= 16 { break; }
        edge = (edge * 3 / 4).max(1);
    }
    Err(Failure("BUDGET_EXCEEDED"))
}

pub fn process(job: &Job, start: Instant) -> Result<Value> {
    let encoded = job.base64.as_deref().ok_or(Failure("PARSE_FAILED"))?;
    if encoded.len() > ((INPUT_BYTES + 2) / 3) * 4 { return Err(Failure("BUDGET_EXCEEDED")); }
    let bytes = STANDARD.decode(encoded).map_err(|_| Failure("PARSE_FAILED"))?;
    if bytes.is_empty() || bytes.len() > INPUT_BYTES { return Err(Failure("BUDGET_EXCEEDED")); }
    let max_edge = job.max_edge.ok_or(Failure("PARSE_FAILED"))?;
    let max_output = job.max_output_bytes.ok_or(Failure("PARSE_FAILED"))?;
    let grid_edge = job.grid_size.unwrap_or(336);
    if max_edge == 0 || max_edge > MAX_EDGE || max_output == 0 || max_output > INPUT_BYTES || grid_edge > MAX_EDGE { return Err(Failure("BUDGET_EXCEEDED")); }
    let (format, trimmed_len) = image_structure(&bytes)?;
    let mut reader = ImageReader::with_format(Cursor::new(&bytes[..trimmed_len]), format);
    let mut limits = Limits::default(); limits.max_image_width = Some(MAX_EDGE); limits.max_image_height = Some(MAX_EDGE); limits.max_alloc = Some(DECODE_BYTES);
    reader.limits(limits);
    log(job, start, "decode", "正在解码封面");
    let mut decoder = reader.into_decoder().map_err(|_| Failure("PARSE_FAILED"))?;
    let (width, height) = decoder.dimensions();
    if width == 0 || height == 0 || width > MAX_EDGE || height > MAX_EDGE || u64::from(width) * u64::from(height) > MAX_PIXELS || decoder.total_bytes() > DECODE_BYTES { return Err(Failure("BUDGET_EXCEEDED")); }
    let orientation = decoder.orientation().map_err(|_| Failure("PARSE_FAILED"))?;
    let mut image = DynamicImage::from_decoder(decoder).map_err(|_| Failure("PARSE_FAILED"))?;
    image.apply_orientation(orientation);
    log(job, start, "encode", "正在生成封面缓存");
    let mut display = variant(&image, max_edge, max_output, start, false)?;
    let mime = match format { ImageFormat::Png => "image/png", ImageFormat::Jpeg => "image/jpeg", ImageFormat::Tiff => "image/tiff", ImageFormat::WebP => "image/webp", _ => return Err(Failure("UNSUPPORTED")) };
    display["original"] = json!({"width":width,"height":height,"mime":mime});
    if grid_edge != 0 { display["grid"] = variant(&image, grid_edge, GRID_BYTES.min(max_output), start, false)?; }
    if format == ImageFormat::Tiff || format == ImageFormat::WebP { display["compatible"] = variant(&image, image.width().max(image.height()), INPUT_BYTES, start, true)?; }
    Ok(display)
}

#[cfg(test)]
mod tests {
    use super::{image_structure, validate_jpeg, validate_png, validate_webp};
    use image::{DynamicImage, ImageFormat, Rgb, RgbImage};
    use std::io::Cursor;

    fn encode_rgb(format: ImageFormat, w: u32, h: u32) -> Vec<u8> {
        let mut img = RgbImage::new(w, h);
        for (x, y, px) in img.enumerate_pixels_mut() {
            *px = Rgb([(x * 17) as u8, (y * 29) as u8, ((x + y) * 13) as u8]);
        }
        let mut buf = Cursor::new(Vec::new());
        DynamicImage::ImageRgb8(img).write_to(&mut buf, format).unwrap();
        buf.into_inner()
    }

    #[test]
    fn png_and_jpeg_trim_trailing_padding_but_reject_corrupt_crc_or_truncation() {
        let png = encode_rgb(ImageFormat::Png, 16, 12);
        let mut padded_png = png.clone();
        padded_png.extend_from_slice(&[0, 0, 0, 0, 0x20, 0x00]);
        assert_eq!(validate_png(&padded_png).unwrap(), png.len());
        assert_eq!(image_structure(&padded_png).unwrap(), (ImageFormat::Png, png.len()));

        // Flip a CRC bit inside IHDR -> must still reject!
        let mut bad_crc_png = png.clone();
        bad_crc_png[29] ^= 1;
        assert!(validate_png(&bad_crc_png).is_err());

        // Truncated PNG (missing IEND) -> must reject!
        assert!(validate_png(&png[..png.len() - 4]).is_err());

        let jpg = encode_rgb(ImageFormat::Jpeg, 16, 12);
        let mut padded_jpg = jpg.clone();
        padded_jpg.extend_from_slice(&[0, 0, 0, 0, 0xff, 0x00]);
        assert_eq!(validate_jpeg(&padded_jpg).unwrap(), jpg.len());
        assert_eq!(image_structure(&padded_jpg).unwrap(), (ImageFormat::Jpeg, jpg.len()));

        // Truncated JPEG (missing FF D9 EOI) -> must reject!
        assert!(validate_jpeg(&jpg[..jpg.len() - 2]).is_err());
    }

    #[test]
    fn webp_parses_vp8_vp8l_vp8x_and_rejects_animated_or_mismatched() {
        // Real lossless WebP generated by image crate (VP8L)
        let webp = encode_rgb(ImageFormat::WebP, 20, 14);
        let (end, w, h) = validate_webp(&webp).unwrap();
        assert_eq!((end, w, h), (webp.len(), 20, 14));

        // Trailing zero padding after RIFF end is tolerated and trimmed
        let mut padded_webp = webp.clone();
        padded_webp.extend_from_slice(&[0, 0, 0, 0]);
        assert_eq!(validate_webp(&padded_webp).unwrap(), (webp.len(), 20, 14));

        // Synthetic VP8 lossy header (32x24)
        let mut vp8_chunk = Vec::new();
        vp8_chunk.extend_from_slice(&[0x30, 0x01, 0x00, 0x9d, 0x01, 0x2a]);
        vp8_chunk.extend_from_slice(&32u16.to_le_bytes());
        vp8_chunk.extend_from_slice(&24u16.to_le_bytes());
        vp8_chunk.push(0); // body len 11 -> odd -> padded to 12
        let mut vp8_file = b"RIFF".to_vec();
        vp8_file.extend_from_slice(&(4u32 + 8 + 12).to_le_bytes());
        vp8_file.extend_from_slice(b"WEBP");
        vp8_file.extend_from_slice(b"VP8 ");
        vp8_file.extend_from_slice(&(vp8_chunk.len() as u32).to_le_bytes());
        vp8_file.extend_from_slice(&vp8_chunk);
        vp8_file.push(0);
        assert_eq!(validate_webp(&vp8_file).unwrap(), (vp8_file.len(), 32, 24));

        // Synthetic VP8X + VP8L (20x14)
        let vp8l_payload = &webp[20..]; // after RIFF(12) + "VP8L"(4) + len(4)
        let mut vp8x_body = [0u8; 10];
        let w_m1 = 19u32;
        let h_m1 = 13u32;
        vp8x_body[4..7].copy_from_slice(&w_m1.to_le_bytes()[..3]);
        vp8x_body[7..10].copy_from_slice(&h_m1.to_le_bytes()[..3]);
        let mut vp8x_file = b"RIFF".to_vec();
        let riff_payload_len = 4 + (8 + 10) + (8 + vp8l_payload.len());
        vp8x_file.extend_from_slice(&(riff_payload_len as u32).to_le_bytes());
        vp8x_file.extend_from_slice(b"WEBP");
        vp8x_file.extend_from_slice(b"VP8X");
        vp8x_file.extend_from_slice(&10u32.to_le_bytes());
        vp8x_file.extend_from_slice(&vp8x_body);
        vp8x_file.extend_from_slice(&webp[12..]);
        assert_eq!(validate_webp(&vp8x_file).unwrap(), (vp8x_file.len(), 20, 14));

        // Animated VP8X flag (bit 1) must be rejected as UNSUPPORTED
        let mut anim = vp8x_file.clone();
        anim[20] |= 0x02;
        assert_eq!(validate_webp(&anim).unwrap_err().0, "UNSUPPORTED");

        // Canvas dimension mismatch in VP8X must be rejected as PARSE_FAILED
        let mut bad_dim = vp8x_file;
        bad_dim[24] = 99;
        assert_eq!(validate_webp(&bad_dim).unwrap_err().0, "PARSE_FAILED");
    }
}
