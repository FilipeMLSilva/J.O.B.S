//! `Content-Length`-prefixed framing (LSP-style) — the wire shape that sits
//! under every JSON-RPC message this crate sends or receives. A frame is a
//! small header block, a blank line, then exactly `Content-Length` bytes of
//! UTF-8 body. `Content-Length` counts bytes, not characters, which is why
//! this module measures with `str::len` / `[u8]` lengths throughout rather
//! than character counts.

use std::io::{self, BufRead, Write};

/// Encode a message body into a single `Content-Length: N\r\n\r\n<body>` frame.
pub fn encode(body: &str) -> String {
    format!("Content-Length: {}\r\n\r\n{}", body.len(), body)
}

/// Decode one frame from the front of `input`. Returns the frame's body and
/// the number of bytes consumed, or `None` if `input` does not yet hold a
/// complete frame. Used by tests and by callers that already have the whole
/// buffer in memory; `read_frame` below is what the bridge itself uses
/// against a live pipe.
pub fn decode(input: &str) -> Option<(String, usize)> {
    let header_end = input.find("\r\n\r\n")?;
    let header = &input[..header_end];
    let len_str = header.strip_prefix("Content-Length: ")?;
    let len: usize = len_str.trim().parse().ok()?;

    let body_start = header_end + 4;
    let body_end = body_start + len;
    if input.len() < body_end {
        return None;
    }

    Some((input[body_start..body_end].to_string(), body_end))
}

/// Read exactly one framed message from a buffered byte stream, blocking
/// until a full frame is available. Returns `Ok(None)` on a clean EOF that
/// arrives before any header bytes — the far end closed the pipe between
/// messages, which is a normal shutdown rather than an error. Any other
/// truncation (EOF mid-header or mid-body) is reported as an error.
pub fn read_frame<R: BufRead>(reader: &mut R) -> io::Result<Option<String>> {
    let mut content_length: Option<usize> = None;
    let mut saw_header_byte = false;

    loop {
        let mut line = String::new();
        let read = reader.read_line(&mut line)?;
        if read == 0 {
            if saw_header_byte {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "stream ended in the middle of a frame header",
                ));
            }
            return Ok(None);
        }
        saw_header_byte = true;

        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break; // blank line ends the header block
        }
        if let Some(value) = trimmed.strip_prefix("Content-Length:") {
            let parsed: usize = value.trim().parse().map_err(|_| {
                io::Error::new(io::ErrorKind::InvalidData, "invalid Content-Length header")
            })?;
            content_length = Some(parsed);
        }
        // Any other header line (e.g. Content-Type) is accepted and ignored;
        // this crate only ever emits Content-Length.
    }

    let len = content_length.ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "frame is missing its Content-Length header",
        )
    })?;

    let mut body = vec![0u8; len];
    reader.read_exact(&mut body)?;
    String::from_utf8(body).map(Some).map_err(|err| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("frame body was not valid UTF-8: {err}"),
        )
    })
}

/// Write one framed message and flush it — flushing matters here because the
/// far end is reading a live pipe, not a buffered file.
pub fn write_frame<W: Write>(writer: &mut W, body: &str) -> io::Result<()> {
    write!(writer, "Content-Length: {}\r\n\r\n", body.len())?;
    writer.write_all(body.as_bytes())?;
    writer.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufReader, Cursor};

    #[test]
    fn round_trips_a_frame() {
        let framed = encode("{\"method\":\"ping\"}");
        let (body, consumed) = decode(&framed).expect("frame should decode");
        assert_eq!(body, "{\"method\":\"ping\"}");
        assert_eq!(consumed, framed.len());
    }

    #[test]
    fn returns_none_on_incomplete_frame() {
        let framed = encode("{\"method\":\"ping\"}");
        let truncated = &framed[..framed.len() - 5];
        assert!(decode(truncated).is_none());
    }

    #[test]
    fn read_frame_reads_one_message_from_a_stream() {
        let framed = encode("{\"a\":1}");
        let mut reader = BufReader::new(Cursor::new(framed.into_bytes()));
        let body = read_frame(&mut reader).unwrap().unwrap();
        assert_eq!(body, "{\"a\":1}");
    }

    #[test]
    fn read_frame_reads_two_back_to_back_messages() {
        let mut bytes = encode("{\"a\":1}").into_bytes();
        bytes.extend(encode("{\"a\":2}").into_bytes());
        let mut reader = BufReader::new(Cursor::new(bytes));
        assert_eq!(read_frame(&mut reader).unwrap().unwrap(), "{\"a\":1}");
        assert_eq!(read_frame(&mut reader).unwrap().unwrap(), "{\"a\":2}");
    }

    #[test]
    fn read_frame_returns_none_on_clean_eof_between_messages() {
        let mut reader = BufReader::new(Cursor::new(Vec::<u8>::new()));
        assert!(read_frame(&mut reader).unwrap().is_none());
    }

    #[test]
    fn read_frame_errors_on_eof_mid_header() {
        let mut reader = BufReader::new(Cursor::new(b"Content-Length: 5".to_vec()));
        assert!(read_frame(&mut reader).is_err());
    }

    #[test]
    fn read_frame_errors_on_eof_mid_body() {
        let mut reader = BufReader::new(Cursor::new(b"Content-Length: 5\r\n\r\nab".to_vec()));
        assert!(read_frame(&mut reader).is_err());
    }

    #[test]
    fn write_frame_writes_the_same_bytes_encode_would() {
        let mut out = Vec::new();
        write_frame(&mut out, "{\"a\":1}").unwrap();
        assert_eq!(out, encode("{\"a\":1}").into_bytes());
    }
}
