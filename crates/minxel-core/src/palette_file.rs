//! Palette files: reading the common pixel-art formats into a list of
//! colors, and writing a list of colors back out (owner, 2026-12-30: a
//! palette library, with import and export).
//!
//! Reading (`read_palette`) accepts:
//! - **`.hex`**: one color per line as hex digits, `RRGGBB` (Lospec's
//!   format), with or without `#`. Eight digits without `#` are read as
//!   `AARRGGBB` (paint.net's `.txt`), the alpha dropped; with `#` they're
//!   refused, as they'd more likely be CSS's `#RRGGBBAA`, which reading as
//!   paint.net's would quietly turn into another color. Lines starting
//!   with `;` or `//` are comments.
//! - **`.gpl`**: GIMP's palette (Aseprite, Krita and Inkscape read and write
//!   it too): a `GIMP Palette` first line, optional headers (`Name:`,
//!   `Columns:`, Aseprite's `Channels: RGBA`), then `R G B name` lines in
//!   decimal (`R G B A name` with `Channels: RGBA`: fully transparent
//!   entries are skipped, as a PNG's transparent pixels are).
//! - **`.pal`**: JASC's (Paint Shop Pro): `JASC-PAL`, a version line, a
//!   count, then `R G B` lines.
//! - **`.png`** (or any PNG): the image's distinct colors in reading order,
//!   left to right, top to bottom, so Lospec's one-pixel-per-color strips
//!   come in in their own order. Fully transparent pixels are skipped (a
//!   drawing's background isn't a color); other transparency is ignored.
//!
//! The format is told from the bytes, not the file name: a PNG by its
//! signature, a GIMP or JASC palette by its first line, anything else is
//! tried as hex.
//!
//! Writing: `.hex` (`write_hex`), `.gpl` (`write_gpl`), and `.png`
//! (`write_png`: one pixel per color, in a row, as Lospec's).
//!
//! The engine does no file I/O (see lib.rs): hosts hand in the bytes and
//! save what comes back. Palettes hold at most 255 colors (`MAX_COLORS`),
//! like a document's. A file with more has its repeated colors dropped
//! first (owner, 2026-12-31: many tools pad a palette out to 256 entries,
//! often with black, and a palette is chosen to have fewer colors anyway),
//! the first of each kept in place; if that still leaves too many, it's
//! refused with a message, not cut short (which to drop would be a guess).
//! A palette of 255 or fewer keeps its repeats: they may be meant.

use std::io::Cursor;

use crate::error::Error;
use crate::palette::{MAX_SLOTS, Rgb};

/// The most colors a palette can hold: a document's, every slot but the
/// reserved transparent one (255).
pub const MAX_COLORS: usize = MAX_SLOTS - 1;

/// The biggest file read, in bytes: a 255-color text palette is a few KB,
/// and a big PNG of a palette a few hundred. Bigger is not a palette (a
/// photo picked by mistake), and the limit keeps a huge file from tying
/// up memory.
pub const MAX_PALETTE_FILE_BYTES: usize = 4 << 20; // 4 MiB

/// The most pixels a PNG palette may have (16 megapixels: a 4096 × 4096
/// image), so decoding one can't use more than about 64 MB.
const MAX_PNG_PIXELS: u64 = 1 << 24;

/// A palette read from a file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PaletteFile {
    /// The name the file gives itself (a `.gpl`'s `Name:`), if any. Other
    /// formats have none: hosts use the file's name.
    pub name: Option<String>,
    /// The colors, in the file's order: 1 to `MAX_COLORS` of them.
    pub colors: Vec<Rgb>,
}

/// Read a palette file (see the module docs for the formats).
pub fn read_palette(bytes: &[u8]) -> Result<PaletteFile, Error> {
    if bytes.len() > MAX_PALETTE_FILE_BYTES {
        return Err(invalid(format!(
            "too big for a palette ({} KB; at most {} KB)",
            bytes.len() / 1024,
            MAX_PALETTE_FILE_BYTES / 1024
        )));
    }
    let file = if bytes.starts_with(PNG_SIGNATURE) {
        PaletteFile {
            name: None,
            colors: read_png(bytes)?,
        }
    } else {
        // Text formats. Lossy: a stray non-UTF-8 byte in a comment or a
        // color's name shouldn't stop the colors being read.
        let text = String::from_utf8_lossy(bytes);
        // A byte-order mark some editors put first isn't part of the text.
        let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
        let first = text.lines().next().unwrap_or("").trim();
        if first.eq_ignore_ascii_case("GIMP Palette") {
            read_gpl(text)?
        } else if first.eq_ignore_ascii_case("JASC-PAL") {
            PaletteFile {
                name: None,
                colors: read_jasc(text)?,
            }
        } else {
            PaletteFile {
                name: None,
                colors: read_hex(text)?,
            }
        }
    };
    if file.colors.is_empty() {
        return Err(invalid("no colors in it"));
    }
    Ok(file)
}

/// The colors a text file lists, as they're read, kept to what can become
/// a palette (see the module docs): every color while there are at most
/// `MAX_COLORS`; past that, only the first of each. Refused the moment a
/// color would make more than `MAX_COLORS` different ones, so a big file
/// isn't all read into memory just to be refused (the engine's memory
/// never shrinks back, in a browser).
#[derive(Default)]
struct Colors {
    list: Vec<Rgb>,
    /// Set once there have been too many to keep repeats: then `seen`
    /// holds every color in `list` (at most `MAX_COLORS` of them).
    seen: Option<std::collections::HashSet<u32>>,
}

impl Colors {
    fn push(&mut self, color: Rgb) -> Result<(), Error> {
        let seen = match &mut self.seen {
            Some(seen) => seen,
            None if self.list.len() < MAX_COLORS => {
                self.list.push(color); // repeats kept: there's room
                return Ok(());
            }
            None => {
                // One too many: from here on, the first of each color only
                // (the ones already in the list too).
                let mut seen = std::collections::HashSet::new();
                self.list.retain(|c| seen.insert(c.to_hex()));
                self.seen.insert(seen)
            }
        };
        if seen.contains(&color.to_hex()) {
            return Ok(()); // a repeat: dropped
        }
        if self.list.len() == MAX_COLORS {
            return Err(invalid(format!(
                "more than {MAX_COLORS} different colors; a palette holds at most {MAX_COLORS}"
            )));
        }
        seen.insert(color.to_hex());
        self.list.push(color);
        Ok(())
    }
}

/// `.hex`: one `rrggbb` per line (lowercase, as Lospec writes them).
pub fn write_hex(colors: &[Rgb]) -> String {
    colors
        .iter()
        .map(|c| format!("{:06x}\n", c.to_hex()))
        .collect()
}

/// `.gpl`: GIMP's palette, named `name` (line breaks in it become spaces:
/// the name is one line of the file). Each color's own name is its hex
/// code, as GIMP shows unnamed colors.
pub fn write_gpl(name: &str, colors: &[Rgb]) -> String {
    let name: String = name
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let mut out = format!("GIMP Palette\nName: {}\nColumns: 0\n#\n", name.trim());
    for c in colors {
        // GIMP lines its numbers up in columns three wide.
        out.push_str(&format!(
            "{:>3} {:>3} {:>3}\t#{:06x}\n",
            c.r,
            c.g,
            c.b,
            c.to_hex()
        ));
    }
    out
}

/// `.png`: one pixel per color, in a row (Lospec's "1×" palette image).
/// Fails only if `colors` is empty (a PNG can't be 0 pixels wide).
pub fn write_png(colors: &[Rgb]) -> Result<Vec<u8>, Error> {
    if colors.is_empty() {
        return Err(Error::SaveFailed("a palette image needs a color".into()));
    }
    let failed = |e: png::EncodingError| Error::SaveFailed(e.to_string());
    let mut out = Vec::new();
    {
        // In a block: the encoder borrows `out` until it's done.
        let mut encoder = png::Encoder::new(&mut out, colors.len() as u32, 1);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().map_err(failed)?;
        let row: Vec<u8> = colors.iter().flat_map(|c| [c.r, c.g, c.b]).collect();
        writer.write_image_data(&row).map_err(failed)?;
        writer.finish().map_err(failed)?;
    }
    Ok(out)
}

// ----- reading ---------------------------------------------------------------

const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";

fn invalid(why: impl Into<String>) -> Error {
    Error::InvalidPaletteFile(why.into())
}

/// The lines worth reading: trimmed, without blank ones, each with its
/// line number (from 1) for messages.
fn content_lines(text: &str) -> impl Iterator<Item = (usize, &str)> {
    text.lines()
        .enumerate()
        .map(|(i, line)| (i + 1, line.trim()))
        .filter(|(_, line)| !line.is_empty())
}

/// `.hex`: see the module docs.
fn read_hex(text: &str) -> Result<Vec<Rgb>, Error> {
    let mut colors = Colors::default();
    for (number, line) in content_lines(text) {
        if line.starts_with(';') || line.starts_with("//") {
            continue;
        }
        let hashed = line.starts_with('#');
        let digits = line.strip_prefix('#').unwrap_or(line);
        // Check the digits ourselves: `from_str_radix` alone would also
        // take a leading "+". Eight only without `#` (see the module docs).
        let hex = (digits.len() == 6 || (digits.len() == 8 && !hashed))
            && digits.bytes().all(|b| b.is_ascii_hexdigit());
        let value = u32::from_str_radix(digits, 16).ok().filter(|_| hex);
        let Some(value) = value else {
            return Err(invalid(format!(
                "line {number} isn't a color: {}",
                clip(line)
            )));
        };
        // Eight digits: AARRGGBB, the low 24 bits are the color.
        colors.push(Rgb::from_hex(value & 0xff_ffff))?;
    }
    Ok(colors.list)
}

/// `.gpl`: see the module docs. Header lines and comments (`#`) may come
/// anywhere after the first line. A header is a word and a colon
/// (`Name:`, `Columns:`, `Channels:`, ones still to come): a color line
/// starts with a number, so the two can't be confused.
fn read_gpl(text: &str) -> Result<PaletteFile, Error> {
    let mut name = None;
    // Aseprite's `Channels: RGBA`: each color has an alpha after its blue.
    let mut rgba = false;
    let mut colors = Colors::default();
    for (number, line) in content_lines(text).skip(1) {
        if line.starts_with('#') {
            continue;
        }
        if let Some((key, value)) = header(line) {
            match key {
                "Name" if !value.is_empty() => name = Some(value.to_string()),
                "Channels" => rgba = value.eq_ignore_ascii_case("RGBA"),
                _ => {} // (Columns: how GIMP lays the swatches out)
            }
            continue;
        }
        let (color, alpha) = decimal_rgb(line, number, rgba)?;
        if alpha == Some(0) {
            continue; // fully transparent: not a color
        }
        colors.push(color)?;
    }
    Ok(PaletteFile {
        name,
        colors: colors.list,
    })
}

/// JASC `.pal`: `JASC-PAL`, a version (`0100`), the count, then the
/// colors. The count must match: a mismatch means a damaged file. (It may
/// be over 255: often 256, padded; the repeats are dropped, `Colors`.)
fn read_jasc(text: &str) -> Result<Vec<Rgb>, Error> {
    let mut lines = content_lines(text).skip(2); // the header and version
    let (number, count) = lines
        .next()
        .ok_or_else(|| invalid("JASC palette: no color count"))?;
    let count: usize = count
        .parse()
        .map_err(|_| invalid(format!("line {number}: not a color count")))?;
    if count == 0 {
        return Err(invalid("no colors in it"));
    }
    let mut colors = Colors::default();
    let mut read = 0;
    for (number, line) in lines.take(count) {
        colors.push(decimal_rgb(line, number, false)?.0)?;
        read += 1;
    }
    if read != count {
        return Err(invalid(format!(
            "JASC palette: says {count} colors, has {read}"
        )));
    }
    Ok(colors.list)
}

/// A `.gpl` header line, `Key: value` (the key a word, no spaces), as
/// the key and the trimmed value; `None` for anything else.
fn header(line: &str) -> Option<(&str, &str)> {
    let (key, value) = line.split_once(':')?;
    let word = !key.is_empty() && key.chars().all(|c| c.is_ascii_alphabetic());
    word.then(|| (key, value.trim()))
}

/// A line starting with three decimal numbers 0–255 (red, green, blue),
/// and with `alpha`, a fourth (handed back too). Anything after them (a
/// name; a JASC file's alpha) is ignored.
fn decimal_rgb(line: &str, number: usize, alpha: bool) -> Result<(Rgb, Option<u8>), Error> {
    let mut parts = line.split_whitespace().map(|p| p.parse::<u8>());
    let rgb = match (parts.next(), parts.next(), parts.next()) {
        (Some(Ok(r)), Some(Ok(g)), Some(Ok(b))) => Some(Rgb::new(r, g, b)),
        _ => None,
    };
    let a = if alpha {
        parts.next().and_then(Result::ok).map(Some)
    } else {
        Some(None) // (not asked for: fine)
    };
    match (rgb, a) {
        (Some(rgb), Some(a)) => Ok((rgb, a)),
        _ => Err(invalid(format!(
            "line {number} isn't a color ({} numbers, 0 to 255): {}",
            if alpha { "four" } else { "three" },
            clip(line)
        ))),
    }
}

/// A line quoted in a message: at most 40 characters of it.
fn clip(line: &str) -> String {
    let mut chars = line.chars();
    let start: String = chars.by_ref().take(40).collect();
    if chars.next().is_some() {
        format!("{start}…")
    } else {
        start
    }
}

/// A PNG's distinct colors in reading order (see the module docs).
fn read_png(bytes: &[u8]) -> Result<Vec<Rgb>, Error> {
    let bad = |e: png::DecodingError| invalid(format!("not a readable PNG ({e})"));
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    // Whatever the PNG's own layout (indexed, grey, 16-bit…), hand back 8
    // bits a channel, as grey, grey + alpha, RGB or RGBA.
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().map_err(bad)?;
    let (width, height) = (reader.info().width, reader.info().height);
    if u64::from(width) * u64::from(height) > MAX_PNG_PIXELS {
        return Err(invalid(format!(
            "a {width} × {height} image is too big for a palette"
        )));
    }
    let size = reader
        .output_buffer_size()
        .ok_or_else(|| invalid("image too big"))?;
    let mut buffer = vec![0; size];
    let frame = reader.next_frame(&mut buffer).map_err(bad)?;
    buffer.truncate(frame.buffer_size());

    // Each pixel as (color, transparent?), by the layout decoded.
    let channels = match frame.color_type {
        png::ColorType::Grayscale => 1,
        png::ColorType::GrayscaleAlpha => 2,
        png::ColorType::Rgb => 3,
        png::ColorType::Rgba => 4,
        // (Indexed is expanded by the transformation above.)
        png::ColorType::Indexed => return Err(invalid("unexpected indexed PNG")),
    };
    let mut colors: Vec<Rgb> = Vec::new();
    // A set too, so checking "seen already?" doesn't scan the list: a big
    // image has millions of pixels.
    let mut seen = std::collections::HashSet::new();
    for pixel in buffer.chunks_exact(channels) {
        let (color, alpha) = match *pixel {
            [v] => (Rgb::new(v, v, v), 255),
            [v, a] => (Rgb::new(v, v, v), a),
            [r, g, b] => (Rgb::new(r, g, b), 255),
            [r, g, b, a] => (Rgb::new(r, g, b), a),
            _ => unreachable!("chunks of 1 to 4 bytes"),
        };
        if alpha == 0 || !seen.insert(color.to_hex()) {
            continue;
        }
        colors.push(color);
        if colors.len() > MAX_COLORS {
            return Err(invalid(format!(
                "this image has more than {MAX_COLORS} colors: a palette holds at most {MAX_COLORS}"
            )));
        }
    }
    Ok(colors)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hexes(file: &PaletteFile) -> Vec<u32> {
        file.colors.iter().map(|c| c.to_hex()).collect()
    }

    #[test]
    fn reads_hex_lists() {
        // Lospec's form, with and without #, a comment, blank lines, CRLF,
        // a BOM, and paint.net's eight digits (alpha first).
        let text = "\u{feff}; paint.net palette\r\nff0000\r\n\r\n#00FF00\r\nFF0000ff\r\n";
        let file = read_palette(text.as_bytes()).unwrap();
        assert_eq!(file.name, None);
        assert_eq!(hexes(&file), [0xff0000, 0x00ff00, 0x0000ff]);
    }

    #[test]
    fn reads_gimp_palettes() {
        let text =
            "GIMP Palette\nName: Sunset 4\nColumns: 4\n#\n255   0  64\tRed\n  0 128 255 Blue sky\n";
        let file = read_palette(text.as_bytes()).unwrap();
        assert_eq!(file.name.as_deref(), Some("Sunset 4"));
        assert_eq!(hexes(&file), [0xff0040, 0x0080ff]);
        // Aseprite's, with alpha: a fully transparent entry is skipped,
        // others come in as their color.
        let rgba = "GIMP Palette\nChannels: RGBA\n#\n  0   0   0   0\tUntitled\n255 0 0 128\n0 0 255 255 Blue\n";
        let file = read_palette(rgba.as_bytes()).unwrap();
        assert_eq!(hexes(&file), [0xff0000, 0x0000ff]);
        assert!(read_palette(b"GIMP Palette\nChannels: RGBA\n1 2 3\n").is_err());
    }

    #[test]
    fn reads_jasc_palettes() {
        let text = "JASC-PAL\r\n0100\r\n2\r\n0 0 0\r\n255 255 255\r\n";
        assert_eq!(
            hexes(&read_palette(text.as_bytes()).unwrap()),
            [0, 0xffffff]
        );
        // A count that doesn't match the colors: damaged.
        let short = "JASC-PAL\n0100\n3\n0 0 0\n";
        assert!(read_palette(short.as_bytes()).is_err());
    }

    #[test]
    fn refuses_what_isnt_a_palette() {
        let err = |bytes: &[u8]| read_palette(bytes).unwrap_err().to_string();
        assert!(err(b"").contains("no colors"));
        assert!(err(b"hello there").contains("line 1 isn't a color"));
        assert!(err(b"+fffff").contains("isn't a color")); // not hex digits
        // CSS's #RRGGBBAA isn't quietly read as paint.net's AARRGGBB.
        assert!(err(b"#ff000080").contains("isn't a color"));
        assert!(err(b"GIMP Palette\n300 0 0\n").contains("line 2"));
        // Too many different colors: refused, not cut short.
        let many: String = (0..300).map(|i| format!("{i:06x}\n")).collect();
        assert!(err(many.as_bytes()).contains("more than 255 different colors"));
        let huge = vec![b'0'; MAX_PALETTE_FILE_BYTES + 1];
        assert!(err(&huge).contains("too big"));
    }

    #[test]
    fn drops_repeats_only_when_there_are_too_many() {
        // A JASC file padded to 256 with black: 3 colors, the first black
        // kept where it was.
        let mut jasc = String::from("JASC-PAL\n0100\n256\n255 0 0\n0 0 0\n0 255 0\n");
        jasc.push_str(&"0 0 0\n".repeat(253));
        let file = read_palette(jasc.as_bytes()).unwrap();
        assert_eq!(hexes(&file), [0xff0000, 0x000000, 0x00ff00]);
        // 255 or fewer keep their repeats.
        let small = "ff0000\nff0000\n00ff00\n";
        assert_eq!(
            hexes(&read_palette(small.as_bytes()).unwrap()),
            [0xff0000, 0xff0000, 0x00ff00]
        );
    }

    #[test]
    fn writes_what_it_reads() {
        let colors = [
            Rgb::from_hex(0x102030),
            Rgb::from_hex(0xffeedd),
            Rgb::from_hex(0),
        ];
        assert_eq!(write_hex(&colors), "102030\nffeedd\n000000\n");
        let gpl = write_gpl("Mine\nall mine", &colors);
        assert!(gpl.starts_with("GIMP Palette\nName: Mine all mine\n"));
        for bytes in [
            write_hex(&colors).into_bytes(),
            gpl.into_bytes(),
            write_png(&colors).unwrap(),
        ] {
            assert_eq!(read_palette(&bytes).unwrap().colors, colors);
        }
        assert!(write_png(&[]).is_err());
    }

    /// A PNG of `width` × `height` RGBA pixels.
    fn rgba_png(width: u32, height: u32, pixels: &[[u8; 4]]) -> Vec<u8> {
        let mut out = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut out, width, height);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header().unwrap();
            writer.write_image_data(pixels.as_flattened()).unwrap();
        }
        out
    }

    #[test]
    fn reads_an_images_distinct_colors_in_order() {
        // 3 × 2: repeats come in once, transparent pixels not at all, half
        // transparent ones as their color.
        let red = [255, 0, 0, 255];
        let clear = [9, 9, 9, 0];
        let blue_half = [0, 0, 255, 128];
        let green = [0, 255, 0, 255];
        let png = rgba_png(3, 2, &[red, clear, red, blue_half, green, red]);
        let file = read_palette(&png).unwrap();
        assert_eq!(hexes(&file), [0xff0000, 0x0000ff, 0x00ff00]);
        // Nothing but transparency: no colors.
        assert!(read_palette(&rgba_png(1, 1, &[clear])).is_err());
        // More than 255 distinct colors: refused.
        let many: Vec<[u8; 4]> = (0..256).map(|i| [i as u8, 1, 2, 255]).collect();
        let err = read_palette(&rgba_png(256, 1, &many)).unwrap_err();
        assert!(err.to_string().contains("more than 255"));
        // A damaged PNG.
        assert!(read_palette(&png[..png.len() / 2]).is_err());
    }
}
