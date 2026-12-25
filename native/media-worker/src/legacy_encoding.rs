//! 有界 WAV LIST/INFO 旧编码解码（纯 Rust、零额外依赖、静态常量表无堆分配）。
//! 优先严格 UTF-8 与带 BOM 的 UTF-16；非 UTF-8 字段在 GB18030/GBK、Shift_JIS(CP932) 与 Windows-1252 之间评分择优。

const GB18030_2B: &[u8; 126 * 190 * 2] = include_bytes!("gb18030_2b.bin");
const SJIS_2B: &[u8; 60 * 188 * 2] = include_bytes!("sjis_2b.bin");

// GB18030 四字节 BMP 线性映射区间：(pointer_start, unicode_start)
const GB18030_4B_RANGES: &[(u32, u32)] = &[
    (0, 0x0080), (36, 0x00A5), (38, 0x00A9), (45, 0x00B2), (50, 0x00B8), (81, 0x00D8), (89, 0x00E2), (95, 0x00EB),
    (96, 0x00EE), (100, 0x00F4), (103, 0x00F8), (104, 0x00FB), (105, 0x00FD), (109, 0x0102), (126, 0x0114), (133, 0x011C),
    (148, 0x012C), (172, 0x0145), (175, 0x0149), (179, 0x014E), (208, 0x016C), (306, 0x01CF), (307, 0x01D1), (308, 0x01D3),
    (309, 0x01D5), (310, 0x01D7), (311, 0x01D9), (312, 0x01DB), (313, 0x01DD), (341, 0x01FA), (428, 0x0252), (443, 0x0262),
    (544, 0x02C8), (545, 0x02CC), (558, 0x02DA), (741, 0x03A2), (742, 0x03AA), (749, 0x03C2), (750, 0x03CA), (805, 0x0402),
    (819, 0x0450), (820, 0x0452), (7922, 0x2011), (7924, 0x2017), (7925, 0x201A), (7927, 0x201E), (7934, 0x2027), (7943, 0x2031),
    (7944, 0x2034), (7945, 0x2036), (7950, 0x203C), (8062, 0x20AD), (8148, 0x2104), (8149, 0x2106), (8152, 0x210A), (8164, 0x2117),
    (8174, 0x2122), (8236, 0x216C), (8240, 0x217A), (8262, 0x2194), (8264, 0x219A), (8374, 0x2209), (8380, 0x2210), (8381, 0x2212),
    (8384, 0x2216), (8388, 0x221B), (8390, 0x2221), (8392, 0x2224), (8393, 0x2226), (8394, 0x222C), (8396, 0x222F), (8401, 0x2238),
    (8406, 0x223E), (8416, 0x2249), (8419, 0x224D), (8424, 0x2253), (8437, 0x2262), (8439, 0x2268), (8445, 0x2270), (8482, 0x2296),
    (8485, 0x229A), (8496, 0x22A6), (8521, 0x22C0), (8603, 0x2313), (8936, 0x246A), (8946, 0x249C), (9046, 0x254C), (9050, 0x2574),
    (9063, 0x2590), (9066, 0x2596), (9076, 0x25A2), (9092, 0x25B4), (9100, 0x25BE), (9108, 0x25C8), (9111, 0x25CC), (9113, 0x25D0),
    (9131, 0x25E6), (9162, 0x2607), (9164, 0x260A), (9218, 0x2641), (9219, 0x2643), (11329, 0x2E82), (11331, 0x2E85), (11334, 0x2E89),
    (11336, 0x2E8D), (11346, 0x2E98), (11361, 0x2EA8), (11363, 0x2EAB), (11366, 0x2EAF), (11370, 0x2EB4), (11372, 0x2EB8), (11375, 0x2EBC),
    (11389, 0x2ECB), (11682, 0x2FFC), (11686, 0x3004), (11687, 0x3018), (11692, 0x301F), (11694, 0x302A), (11714, 0x303F), (11716, 0x3094),
    (11723, 0x309F), (11725, 0x30F7), (11730, 0x30FF), (11736, 0x312A), (11982, 0x322A), (11989, 0x3232), (12102, 0x32A4), (12336, 0x3390),
    (12348, 0x339F), (12350, 0x33A2), (12384, 0x33C5), (12393, 0x33CF), (12395, 0x33D3), (12397, 0x33D6), (12510, 0x3448), (12553, 0x3474),
    (12851, 0x359F), (12962, 0x360F), (12973, 0x361B), (13738, 0x3919), (13823, 0x396F), (13919, 0x39D1), (13933, 0x39E0), (14080, 0x3A74),
    (14298, 0x3B4F), (14585, 0x3C6F), (14698, 0x3CE1), (15583, 0x4057), (15847, 0x4160), (16318, 0x4338), (16434, 0x43AD), (16438, 0x43B2),
    (16481, 0x43DE), (16729, 0x44D7), (17102, 0x464D), (17122, 0x4662), (17315, 0x4724), (17320, 0x472A), (17402, 0x477D), (17418, 0x478E),
    (17859, 0x4948), (17909, 0x497B), (17911, 0x497E), (17915, 0x4984), (17916, 0x4987), (17936, 0x499C), (17939, 0x49A0), (17961, 0x49B8),
    (18664, 0x4C78), (18703, 0x4CA4), (18814, 0x4D1A), (18962, 0x4DAF), (19043, 0x9FA6), (33469, 0xE76C), (33470, 0xE7C8), (33471, 0xE7E7),
    (33484, 0xE815), (33485, 0xE819), (33490, 0xE81F), (33497, 0xE827), (33501, 0xE82D), (33505, 0xE833), (33513, 0xE83C), (33520, 0xE844),
    (33536, 0xE856), (33550, 0xE865), (37845, 0xF92D), (37921, 0xF97A), (37948, 0xF996), (38029, 0xF9E8), (38038, 0xF9F2), (38064, 0xFA10),
    (38065, 0xFA12), (38066, 0xFA15), (38069, 0xFA19), (38075, 0xFA22), (38076, 0xFA25), (38078, 0xFA2A), (39108, 0xFE32), (39109, 0xFE45),
    (39113, 0xFE53), (39114, 0xFE58), (39115, 0xFE67), (39116, 0xFE6C), (39265, 0xFF5F), (39394, 0xFFE6),
];

const CP1252_HIGH: [u16; 32] = [
    0x20AC, 0x0000, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021,
    0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x0000, 0x017D, 0x0000,
    0x0000, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014,
    0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x0000, 0x017E, 0x0178,
];

#[derive(Clone, Copy, PartialEq, Eq)]
enum LegacyEncoding {
    Gb18030,
    ShiftJis,
    Windows1252,
}

fn decode_utf16_bom(bytes: &[u8]) -> Option<String> {
    if bytes.len() < 2 {
        return None;
    }
    let little = if bytes.starts_with(&[0xFF, 0xFE]) {
        true
    } else if bytes.starts_with(&[0xFE, 0xFF]) {
        false
    } else {
        return None;
    };
    let mut data = &bytes[2..];
    // 允许尾随单个 NUL 填充字节（如奇数 chunk 对齐或 C 字符串终止符）
    if data.len() % 2 == 1 && data.last() == Some(&0) {
        data = &data[..data.len() - 1];
    }
    if data.len() % 2 != 0 {
        return None;
    }
    let units: Vec<u16> = data
        .chunks_exact(2)
        .map(|p| if little { u16::from_le_bytes([p[0], p[1]]) } else { u16::from_be_bytes([p[0], p[1]]) })
        .collect();
    String::from_utf16(&units).ok().map(|s| s.trim_matches('\0').to_owned())
}

fn decode_gb18030_4b(pointer: u32) -> Option<char> {
    if (189_000..=1_237_575).contains(&pointer) {
        return char::from_u32(0x10000 + pointer - 189_000);
    }
    if pointer > 39_419 {
        return None;
    }
    let idx = GB18030_4B_RANGES.partition_point(|&(p, _)| p <= pointer).checked_sub(1)?;
    let (p_start, cp_start) = GB18030_4B_RANGES[idx];
    char::from_u32(cp_start + (pointer - p_start))
}

fn decode_gb18030(bytes: &[u8]) -> Option<(String, i32)> {
    let mut out = String::with_capacity(bytes.len());
    let mut score = 0i32;
    let mut has_high_high = false;
    let mut latin_word_suspects = 0i32;
    let mut i = 0;
    while i < bytes.len() {
        let b1 = bytes[i];
        if b1 < 0x80 {
            out.push(char::from(b1));
            i += 1;
            continue;
        }
        if b1 == 0x80 {
            out.push('\u{20AC}');
            score += 1;
            i += 1;
            continue;
        }
        if b1 == 0xFF || i + 1 >= bytes.len() {
            return None;
        }
        let b2 = bytes[i + 1];
        if (0x30..=0x39).contains(&b2) {
            if i + 3 >= bytes.len() {
                return None;
            }
            let b3 = bytes[i + 2];
            let b4 = bytes[i + 3];
            if !(0x81..=0xFE).contains(&b3) || !(0x30..=0x39).contains(&b4) {
                return None;
            }
            let pointer = ((((u32::from(b1 - 0x81) * 10) + u32::from(b2 - 0x30)) * 126) + u32::from(b3 - 0x81)) * 10
                + u32::from(b4 - 0x30);
            let ch = decode_gb18030_4b(pointer)?;
            out.push(ch);
            has_high_high = true;
            score += 6;
            i += 4;
            continue;
        }
        if !((0x40..=0x7E).contains(&b2) || (0x80..=0xFE).contains(&b2)) {
            return None;
        }
        let col = if b2 < 0x7F { usize::from(b2 - 0x40) } else { usize::from(b2 - 0x80) + 63 };
        let idx = (usize::from(b1 - 0x81) * 190 + col) * 2;
        let cp = u16::from_le_bytes([GB18030_2B[idx], GB18030_2B[idx + 1]]);
        let ch = char::from_u32(u32::from(cp))?;
        out.push(ch);
        if (0xA1..=0xF7).contains(&b1) && (0xA1..=0xFE).contains(&b2) {
            has_high_high = true;
            score += 6;
        } else if b2 >= 0x80 {
            has_high_high = true;
            score += 4;
        } else if b1 >= 0xC0 && b1 != 0xD7 && b1 != 0xF7 && b2.is_ascii_alphabetic() {
            latin_word_suspects += 1;
            score += 1;
        } else {
            score += 2;
        }
        i += 2;
    }
    if !has_high_high && latin_word_suspects > 0 {
        score -= latin_word_suspects * 4;
    }
    Some((out, score))
}

fn decode_shift_jis(bytes: &[u8]) -> Option<(String, i32)> {
    let mut out = String::with_capacity(bytes.len());
    let mut score = 0i32;
    let mut i = 0;
    while i < bytes.len() {
        let b1 = bytes[i];
        if b1 < 0x80 {
            out.push(char::from(b1));
            i += 1;
            continue;
        }
        if (0xA1..=0xDF).contains(&b1) {
            // 半角片假名；单字节 0xA1..0xDF 与 GB2312 高字节高度重叠，略降权避免误判中文。
            let ch = char::from_u32(0xFF61 + u32::from(b1 - 0xA1))?;
            out.push(ch);
            score -= 1;
            i += 1;
            continue;
        }
        let row = if (0x81..=0x9F).contains(&b1) {
            usize::from(b1 - 0x81)
        } else if (0xE0..=0xFC).contains(&b1) {
            usize::from(b1 - 0xE0) + 31
        } else {
            return None;
        };
        if i + 1 >= bytes.len() {
            return None;
        }
        let b2 = bytes[i + 1];
        let col = if (0x40..=0x7E).contains(&b2) {
            usize::from(b2 - 0x40)
        } else if (0x80..=0xFC).contains(&b2) {
            usize::from(b2 - 0x80) + 63
        } else {
            return None;
        };
        let idx = (row * 188 + col) * 2;
        let cp = u16::from_le_bytes([SJIS_2B[idx], SJIS_2B[idx + 1]]);
        if cp == 0 {
            return None;
        }
        let ch = char::from_u32(u32::from(cp))?;
        out.push(ch);
        if ('\u{3040}'..='\u{30FF}').contains(&ch) {
            // 平假名与全角片假名是极强的日文 Shift_JIS 特征。
            score += 10;
        } else if ('\u{3000}'..='\u{303F}').contains(&ch) || (0x88..=0x9F).contains(&b1) {
            // JIS 第 1 水准常用汉字及日文标点。
            score += 5;
        } else if (0xE0..=0xEA).contains(&b1) {
            score += 3;
        } else if b1 >= 0xF0 {
            // CP932 IBM 扩展/外字区，权重低于常见拉丁或 GB2312。
            score -= 1;
        } else {
            score += 2;
        }
        i += 2;
    }
    Some((out, score))
}

fn decode_windows_1252(bytes: &[u8]) -> Option<(String, i32)> {
    let mut out = String::with_capacity(bytes.len() + 8);
    let mut score = 0i32;
    for (i, &b) in bytes.iter().enumerate() {
        if b < 0x80 {
            out.push(char::from(b));
            continue;
        }
        let ch = if b < 0xA0 {
            let cp = CP1252_HIGH[usize::from(b - 0x80)];
            if cp == 0 {
                return None;
            }
            char::from_u32(u32::from(cp))?
        } else {
            char::from(b)
        };
        out.push(ch);
        let prev_high = i > 0 && bytes[i - 1] >= 0x80;
        let next_high = i + 1 < bytes.len() && bytes[i + 1] >= 0x80;
        let common_cp1252 = (b >= 0xC0 && b != 0xD7 && b != 0xF7)
            || matches!(b, 0x80 | 0x85 | 0x91..=0x94 | 0x96 | 0x97 | 0xA9 | 0xAE | 0xB0 | 0xB7 | 0xBA);
        if prev_high || next_high {
            score -= 3;
        } else if common_cp1252 {
            score += 3;
        }
    }
    Some((out, score))
}

fn decode_latin1(bytes: &[u8]) -> String {
    bytes.iter().map(|&b| char::from(b)).collect()
}

fn strip_nul_padding(bytes: &[u8]) -> &[u8] {
    let mut start = 0;
    let mut end = bytes.len();
    while start < end && bytes[start] == 0 {
        start += 1;
    }
    while end > start && bytes[end - 1] == 0 {
        end -= 1;
    }
    &bytes[start..end]
}

fn decode_with(bytes: &[u8], encoding: LegacyEncoding) -> Option<String> {
    let trimmed = strip_nul_padding(bytes);
    match encoding {
        LegacyEncoding::Gb18030 => decode_gb18030(trimmed).map(|(s, _)| s),
        LegacyEncoding::ShiftJis => decode_shift_jis(trimmed).map(|(s, _)| s),
        LegacyEncoding::Windows1252 => decode_windows_1252(trimmed).map(|(s, _)| s),
    }
}

fn decode_single_legacy(bytes: &[u8]) -> String {
    let trimmed = strip_nul_padding(bytes);
    let mut best: Option<(String, i32)> = None;
    for candidate in [decode_gb18030(trimmed), decode_shift_jis(trimmed), decode_windows_1252(trimmed)] {
        if let Some((text, score)) = candidate {
            if best.as_ref().is_none_or(|(_, best_score)| score > *best_score) {
                best = Some((text, score));
            }
        }
    }
    best.map(|(text, _)| text).unwrap_or_else(|| decode_latin1(trimmed))
}

/// 解码同一 `LIST/INFO` 块中的多个字段：UTF-8/UTF-16 直接解码，其余旧编码先在块级投票，失败再按单字段兜底。
pub fn decode_wave_info_fields(raw_fields: &[&[u8]]) -> Vec<String> {
    let mut decoded: Vec<Option<String>> = Vec::with_capacity(raw_fields.len());
    let mut legacy_indices = Vec::new();
    for (idx, &raw) in raw_fields.iter().enumerate() {
        if let Some(text) = decode_utf16_bom(raw) {
            decoded.push(Some(text));
            continue;
        }
        if let Ok(utf8) = std::str::from_utf8(raw) {
            let text = utf8.trim_matches('\0');
            let text = text.strip_prefix('\u{FEFF}').unwrap_or(text);
            decoded.push(Some(text.to_owned()));
            continue;
        }
        decoded.push(None);
        legacy_indices.push(idx);
    }

    if !legacy_indices.is_empty() {
        let mut winner: Option<(LegacyEncoding, i32)> = None;
        for encoding in [LegacyEncoding::Gb18030, LegacyEncoding::ShiftJis, LegacyEncoding::Windows1252] {
            let mut total_score = 0i32;
            let mut all_valid = true;
            for &idx in &legacy_indices {
                let trimmed = strip_nul_padding(raw_fields[idx]);
                let scored = match encoding {
                    LegacyEncoding::Gb18030 => decode_gb18030(trimmed),
                    LegacyEncoding::ShiftJis => decode_shift_jis(trimmed),
                    LegacyEncoding::Windows1252 => decode_windows_1252(trimmed),
                };
                if let Some((_, score)) = scored {
                    total_score = total_score.saturating_add(score);
                } else {
                    all_valid = false;
                    break;
                }
            }
            if all_valid && winner.is_none_or(|(_, best)| total_score > best) {
                winner = Some((encoding, total_score));
            }
        }
        for &idx in &legacy_indices {
            let text = winner
                .and_then(|(enc, _)| decode_with(raw_fields[idx], enc))
                .unwrap_or_else(|| decode_single_legacy(raw_fields[idx]));
            decoded[idx] = Some(text);
        }
    }

    decoded.into_iter().map(|item| item.unwrap_or_default()).collect()
}

#[cfg(test)]
mod tests {
    use super::decode_wave_info_fields;

    #[test]
    fn decodes_utf8_and_utf16_bom_wave_info_fields() {
        let utf8 = "七里香\0".as_bytes();
        let utf8_bom = "\u{FEFF}夜曲\0".as_bytes();
        let mut utf16le = vec![0xFF, 0xFE];
        for unit in "晴天".encode_utf16() {
            utf16le.extend_from_slice(&unit.to_le_bytes());
        }
        utf16le.extend_from_slice(&[0, 0]);
        let mut utf16be = vec![0xFE, 0xFF];
        for unit in "稻香".encode_utf16() {
            utf16be.extend_from_slice(&unit.to_be_bytes());
        }
        let out = decode_wave_info_fields(&[utf8, utf8_bom, &utf16le, &utf16be]);
        assert_eq!(out, vec!["七里香", "夜曲", "晴天", "稻香"]);
    }

    #[test]
    fn decodes_gbk_and_gb18030_chinese_wave_info_fields() {
        // 周杰伦 (GBK), 七里香 (GBK), 鄧麗君 (GBK 扩展繁体), 音乐🎵 (GB18030 四字节 U+1F3B5)
        let artist: &[u8] = &[0xD6, 0xDC, 0xBD, 0xDC, 0xC2, 0xD7, 0x00];
        let album: &[u8] = &[0xC6, 0xDF, 0xC0, 0xEF, 0xCF, 0xE3, 0x00];
        let trad: &[u8] = &[0xE0, 0x87, 0xFB, 0x90, 0xBE, 0xFD, 0x00];
        let emoji_gb18030: &[u8] = &[0xD2, 0xF4, 0xC0, 0xD6, 0x94, 0x39, 0xC1, 0x39, 0x00];
        let out = decode_wave_info_fields(&[artist, album, trad, emoji_gb18030]);
        assert_eq!(out, vec!["周杰伦", "七里香", "鄧麗君", "音乐🎵"]);
    }

    #[test]
    fn decodes_shift_jis_japanese_wave_info_fields() {
        // 宇多田ヒカル, 夜に駆ける, 東京事変
        let artist: &[u8] = &[0x89, 0x46, 0x91, 0xBD, 0x93, 0x63, 0x83, 0x71, 0x83, 0x4A, 0x83, 0x8B, 0x00];
        let title: &[u8] = &[0x96, 0xE9, 0x82, 0xC9, 0x8B, 0xEC, 0x82, 0xAF, 0x82, 0xE9, 0x00];
        let band: &[u8] = &[0x93, 0x8C, 0x8B, 0x9E, 0x8E, 0x96, 0x95, 0xCF, 0x00];
        let out = decode_wave_info_fields(&[artist, title, band]);
        assert_eq!(out, vec!["宇多田ヒカル", "夜に駆ける", "東京事変"]);
    }

    #[test]
    fn decodes_windows_1252_western_wave_info_fields() {
        // Café, Björk, Über, © 1999 – Track 1
        let cafe: &[u8] = b"Caf\xE9\x00";
        let bjork: &[u8] = b"Bj\xF6rk\x00";
        let uber: &[u8] = b"\xDCber\x00";
        let dash: &[u8] = b"\xA9 1999 \x96 Track 1\x00";
        let out = decode_wave_info_fields(&[cafe, bjork, uber, dash]);
        assert_eq!(out, vec!["Café", "Björk", "Über", "© 1999 – Track 1"]);
    }
}
