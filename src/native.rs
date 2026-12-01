use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::io::{self, ErrorKind, Read, Write};

const PROTOCOL_VERSION: u32 = 1;
const MAX_FRAME_BYTES: usize = 1024 * 1024;

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(ErrorKind::InvalidData, message)
}

pub(crate) fn read_frame<T: DeserializeOwned>(input: &mut impl Read) -> io::Result<Option<T>> {
    let mut header = [0; 4];
    match input.read_exact(&mut header[..1]) {
        Err(e) if e.kind() == ErrorKind::UnexpectedEof => return Ok(None),
        result => result?,
    }
    input.read_exact(&mut header[1..])?;
    let len = u32::from_ne_bytes(header) as usize;
    if !(1..=MAX_FRAME_BYTES).contains(&len) {
        return Err(invalid("invalid native frame length"));
    }
    let mut bytes = vec![0; len];
    input.read_exact(&mut bytes)?;
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| invalid("invalid native message"))
}

pub(crate) fn write_frame(output: &mut impl Write, message: &impl Serialize) -> io::Result<()> {
    let bytes = serde_json::to_vec(message).map_err(|_| invalid("cannot encode native message"))?;
    if bytes.len() > MAX_FRAME_BYTES {
        return Err(invalid("native message exceeds frame limit"));
    }
    output.write_all(&(bytes.len() as u32).to_ne_bytes())?;
    output.write_all(&bytes)?;
    output.flush()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Hello {
    protocol_version: u32,
    id: u32,
    method: String,
    params: HelloParams,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HelloParams {
    version_name: String,
}

fn read_hello(input: &mut impl Read) -> io::Result<Option<u32>> {
    let Some(hello) = read_frame::<Hello>(input)? else {
        return Ok(None);
    };
    if hello.protocol_version != PROTOCOL_VERSION
        || hello.method != "hello"
        || hello.params.version_name != env!("CARGO_PKG_VERSION")
    {
        return Err(invalid("unsupported native handshake"));
    }
    Ok(Some(hello.id))
}

pub fn run() -> io::Result<()> {
    use std::os::fd::AsFd;
    let mut input = std::fs::File::from(io::stdin().as_fd().try_clone_to_owned()?);
    if let Some(hello_id) = read_hello(&mut input)? {
        crate::transport::serve(&mut input, hello_id)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn frame(payload: &[u8]) -> Vec<u8> {
        let mut bytes = (payload.len() as u32).to_ne_bytes().to_vec();
        bytes.extend_from_slice(payload);
        bytes
    }

    fn hello(protocol_version: u32, version_name: &str) -> Vec<u8> {
        frame(json!({"protocol_version":protocol_version,"id":73,"method":"hello","params":{"version_name":version_name}}).to_string().as_bytes())
    }

    #[test]
    fn validates_the_request_id_and_exits_on_eof() {
        assert_eq!(
            read_hello(&mut hello(1, env!("CARGO_PKG_VERSION")).as_slice()).unwrap(),
            Some(73)
        );
        assert_eq!(read_hello(&mut &[][..]).unwrap(), None);
    }

    #[test]
    fn rejects_truncation_invalid_json_and_bad_lengths() {
        for bytes in [vec![0, 1, 2], 12u32.to_ne_bytes().to_vec()] {
            assert_eq!(
                read_frame::<Value>(&mut bytes.as_slice())
                    .unwrap_err()
                    .kind(),
                ErrorKind::UnexpectedEof
            );
        }
        for bytes in [
            0u32.to_ne_bytes().to_vec(),
            (MAX_FRAME_BYTES as u32 + 1).to_ne_bytes().to_vec(),
            frame(b"bad"),
            frame(&[0xff]),
        ] {
            assert_eq!(
                read_frame::<Value>(&mut bytes.as_slice())
                    .unwrap_err()
                    .kind(),
                ErrorKind::InvalidData
            );
        }
        let mut output = Vec::new();
        assert!(write_frame(&mut output, &"x".repeat(MAX_FRAME_BYTES)).is_err());
        assert!(output.is_empty());
    }

    #[test]
    fn rejects_wrong_versions() {
        for bytes in [hello(2, env!("CARGO_PKG_VERSION")), hello(1, "unmatched")] {
            assert!(read_hello(&mut bytes.as_slice()).is_err());
        }
    }
}
