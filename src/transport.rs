use crate::native::{read_frame, write_frame};
use rustix::{
    event::{PollFd, PollFlags, Timespec, poll},
    fs::{CWD, OFlags, RenameFlags, fcntl_getfl, fcntl_setfl, renameat_with},
    io::Errno,
    net::{AddressFamily, SocketAddrUnix, SocketFlags, SocketType, connect, socket_with},
    process::geteuid,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env, fs,
    io::{self, ErrorKind, Read, Write},
    os::{
        fd::AsFd,
        unix::{
            fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt},
            net::{UnixListener, UnixStream},
        },
    },
    path::{Path, PathBuf},
    sync::{Arc, Mutex, mpsc},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const MAX_CLIENTS: usize = 32;
const HOST_TIMEOUT: Duration = Duration::from_secs(2);
const VERSION: u32 = 1;

fn invalid() -> io::Error {
    io::Error::new(ErrorKind::InvalidData, "invalid transport message")
}

fn remaining(deadline: Instant) -> io::Result<Duration> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|d| !d.is_zero())
        .ok_or_else(|| ErrorKind::TimedOut.into())
}

fn check_directory(path: &Path) -> io::Result<()> {
    let info = fs::symlink_metadata(path)?;
    if !info.is_dir() || info.uid() != geteuid().as_raw() || info.mode() & 0o777 != 0o700 {
        return Err(io::Error::new(
            ErrorKind::PermissionDenied,
            "runtime directory must be owned by this user with mode 0700",
        ));
    }
    Ok(())
}

fn directory(create: bool) -> io::Result<PathBuf> {
    let runtime = PathBuf::from(env::var_os("XDG_RUNTIME_DIR").ok_or(ErrorKind::NotFound)?);
    if !runtime.is_absolute() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "XDG_RUNTIME_DIR must be absolute",
        ));
    }
    check_directory(&runtime)?;
    let path = runtime.join("chromectl");
    if create
        && let Err(err) = fs::DirBuilder::new().mode(0o700).create(&path)
        && err.kind() != ErrorKind::AlreadyExists
    {
        return Err(err);
    }
    check_directory(&path)?;
    Ok(path)
}

pub(crate) fn valid_profile(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
}

pub(crate) fn valid_uuid_v4(key: &str) -> bool {
    key.len() == 36
        && key.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            14 => byte == b'4',
            19 => matches!(byte, b'8' | b'9' | b'a' | b'b'),
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        })
}

fn private_socket(info: &fs::Metadata) -> bool {
    info.file_type().is_socket() && info.uid() == geteuid().as_raw() && info.mode() & 0o077 == 0
}

pub fn discover() -> io::Result<Vec<String>> {
    let path = match directory(false) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        result => result?,
    };
    let mut profiles = Vec::new();
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let name = entry.file_name();
        if let Some(id) = name.to_str().and_then(|s| s.strip_suffix(".sock"))
            && valid_profile(id)
        {
            match fs::symlink_metadata(entry.path()) {
                Ok(info) if private_socket(&info) => profiles.push(id.to_owned()),
                Ok(_) => {}
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                Err(e) => return Err(e),
            }
        }
    }
    profiles.sort_unstable();
    Ok(profiles)
}

struct Registration {
    path: PathBuf,
    info: fs::Metadata,
}

fn remove_if_same_socket(path: &Path, info: &fs::Metadata) {
    if let Ok(current) = fs::symlink_metadata(path)
        && current.file_type().is_socket()
        && current.dev() == info.dev()
        && current.ino() == info.ino()
    {
        let _ = fs::remove_file(path);
    }
}

impl Registration {
    fn bind() -> io::Result<(Self, UnixListener)> {
        let dir = directory(true)?;
        let mut random = [0; 16];
        fs::File::open("/dev/urandom")?.read_exact(&mut random)?;
        let id = format!("{:032x}", u128::from_be_bytes(random));
        let path = dir.join(format!("{id}.new"));
        // Publish only after listen(2) succeeds. A refused connection to the
        // final name then identifies a dead socket, even during startup.
        let listener = UnixListener::bind(&path)?;
        let info = fs::symlink_metadata(&path)?;
        let mut registration = Self { path, info };
        fs::set_permissions(&registration.path, fs::Permissions::from_mode(0o600))?;
        let final_name = dir.join(format!("{id}.sock"));
        renameat_with(
            CWD,
            &registration.path,
            CWD,
            &final_name,
            RenameFlags::NOREPLACE,
        )?;
        registration.path = final_name;
        Ok((registration, listener))
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        remove_if_same_socket(&self.path, &self.info);
    }
}

// Each read or write gets only the remaining budget, including when a peer
// delivers a header or body in many small pieces.
struct TimedSocket {
    stream: UnixStream,
    deadline: Instant,
}

fn timeout_error(error: io::Error) -> io::Error {
    if error.kind() == ErrorKind::WouldBlock {
        ErrorKind::TimedOut.into()
    } else {
        error
    }
}

impl Read for TimedSocket {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.stream
            .set_read_timeout(Some(remaining(self.deadline)?))?;
        self.stream.read(buf).map_err(timeout_error)
    }
}

impl Write for TimedSocket {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.stream
            .set_write_timeout(Some(remaining(self.deadline)?))?;
        self.stream.write(buf).map_err(timeout_error)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn connect_until(path: &Path, deadline: Instant) -> io::Result<TimedSocket> {
    let address = SocketAddrUnix::new(path)?;
    loop {
        let left = remaining(deadline)?;
        let fd = socket_with(
            AddressFamily::UNIX,
            SocketType::STREAM,
            SocketFlags::NONBLOCK | SocketFlags::CLOEXEC,
            None,
        )?;
        match connect(&fd, &address) {
            Ok(()) => {
                let stream = UnixStream::from(fd);
                stream.set_nonblocking(false)?;
                return Ok(TimedSocket { stream, deadline });
            }
            // Linux AF_UNIX reports EAGAIN when the listen queue is full.
            Err(Errno::AGAIN) => thread::sleep(left.min(Duration::from_millis(5))),
            Err(Errno::INTR) => continue,
            Err(e) => return Err(e.into()),
        }
    }
}

fn reply_id(reply: &Value) -> io::Result<u64> {
    if reply.get("protocol_version") != Some(&json!(VERSION))
        || reply.get("result").is_some() == reply.get("error").is_some()
    {
        return Err(invalid());
    }
    reply["id"].as_u64().ok_or_else(invalid)
}

// All three processes run on this machine. Forward one absolute deadline so
// socket transit and host scheduling cannot grant a second budget.
fn unix_deadline_ms(deadline: Instant) -> io::Result<u64> {
    let wall = SystemTime::now()
        + deadline
            .saturating_duration_since(Instant::now())
            .min(HOST_TIMEOUT);
    wall.duration_since(UNIX_EPOCH)
        .map_err(|_| invalid())?
        .as_millis()
        .try_into()
        .map_err(|_| invalid())
}

pub fn call(profile: &str, method: &str, params: Value, deadline: Instant) -> io::Result<Value> {
    if !valid_profile(profile) {
        return Err(ErrorKind::InvalidInput.into());
    }
    let path = directory(false)?.join(format!("{profile}.sock"));
    let info = fs::symlink_metadata(&path)?;
    if !private_socket(&info) {
        return Err(ErrorKind::PermissionDenied.into());
    }
    let mut socket = match connect_until(&path, deadline) {
        Err(e) if e.kind() == ErrorKind::ConnectionRefused => {
            // Each host publishes a fresh generation. Never follow or remove
            // a replacement entry while cleaning an interrupted host's socket.
            remove_if_same_socket(&path, &info);
            return Err(e);
        }
        result => result?,
    };
    let deadline_ms = unix_deadline_ms(deadline)?;
    write_frame(
        &mut socket,
        &json!({"protocol_version":VERSION,"id":1,"method":method,"params":params,"deadline_ms":deadline_ms}),
    )?;
    let reply: Value = read_frame(&mut socket)?.ok_or(ErrorKind::UnexpectedEof)?;
    if reply_id(&reply)? != 1 {
        return Err(invalid());
    }
    Ok(reply)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    protocol_version: u32,
    id: u64,
    method: String,
    params: Value,
    deadline_ms: u64,
}

impl Request {
    fn valid(&self) -> bool {
        if self.protocol_version != VERSION || self.id != 1 {
            return false;
        }
        let Some(params) = self.params.as_object() else {
            return false;
        };
        match self.method.as_str() {
            "status" | "recent" | "windows" | "synced_tabs" => params.is_empty(),
            "tabs" => {
                params.len() == 1
                    && params
                        .get("cursor")
                        .is_some_and(|c| c.is_null() || c.as_str().is_some_and(|s| s.len() <= 256))
            }
            "focus" | "focus_window" => {
                params.len() == 1
                    && params
                        .get("tab_id")
                        .and_then(Value::as_i64)
                        .is_some_and(|id| (1..=i64::from(i32::MAX)).contains(&id))
            }
            "restore" | "open_synced" => {
                params.len() == 1
                    && params
                        .get("key")
                        .and_then(Value::as_str)
                        .is_some_and(valid_uuid_v4)
            }
            _ => false,
        }
    }

    fn native_message(&self, id: u64, deadline_ms: u64) -> Value {
        let mut message =
            json!({"protocol_version":VERSION,"id":id,"method":self.method,"params":self.params});
        if matches!(
            self.method.as_str(),
            "focus"
                | "focus_window"
                | "recent"
                | "restore"
                | "windows"
                | "synced_tabs"
                | "open_synced"
        ) {
            message["deadline_ms"] = json!(deadline_ms);
        }
        message
    }
}

type Pending = Mutex<HashMap<u64, mpsc::Sender<Value>>>;

// Linux guarantees atomic pipe writes up to PIPE_BUF (4096 bytes). Send the
// prefix and JSON together so concurrent local clients cannot interleave them.
fn send_to_chrome(message: &Value, deadline: Instant) -> io::Result<()> {
    let mut bytes = Vec::new();
    write_frame(&mut bytes, message)?;
    if bytes.len() > 4096 {
        return Err(invalid());
    }
    let stdout = io::stdout();
    loop {
        let time = Timespec::try_from(remaining(deadline)?).map_err(|_| invalid())?;
        match rustix::io::write(&stdout, &bytes) {
            Ok(n) if n == bytes.len() => return Ok(()),
            Ok(_) => return Err(ErrorKind::WriteZero.into()),
            Err(Errno::AGAIN) => {
                let mut fd = [PollFd::new(&stdout, PollFlags::OUT)];
                match poll(&mut fd, Some(&time)) {
                    Ok(0) => return Err(ErrorKind::TimedOut.into()),
                    Ok(_) | Err(Errno::INTR) => {}
                    Err(e) => return Err(e.into()),
                }
            }
            Err(Errno::INTR) => {}
            Err(e) => return Err(e.into()),
        }
    }
}

fn serve_client(stream: UnixStream, id: u64, pending: &Pending) -> io::Result<()> {
    let mut socket = TimedSocket {
        stream,
        deadline: Instant::now() + HOST_TIMEOUT,
    };
    let request = read_frame::<Request>(&mut socket)?.ok_or(ErrorKind::UnexpectedEof)?;
    if !request.valid() {
        return Err(invalid());
    }
    let deadline_ms = request.deadline_ms.min(unix_deadline_ms(socket.deadline)?);
    let now = Instant::now();
    let left = (UNIX_EPOCH + Duration::from_millis(deadline_ms))
        .duration_since(SystemTime::now())
        .unwrap_or_default();
    let action_deadline = socket.deadline.min(now + left.min(HOST_TIMEOUT));
    let mut reply = if request.method == "status" {
        // The native hello must match this host version before it publishes this socket.
        json!({"protocol_version":VERSION,"result":{
            "profile_label":null, "connection_version":env!("CARGO_PKG_VERSION")
        }})
    } else {
        let (tx, rx) = mpsc::channel();
        pending.lock().unwrap().insert(id, tx);
        let message = request.native_message(id, deadline_ms);
        let reply = send_to_chrome(&message, action_deadline).and_then(|()| {
            rx.recv_timeout(remaining(action_deadline)?)
                .map_err(|e| match e {
                    mpsc::RecvTimeoutError::Timeout => ErrorKind::TimedOut.into(),
                    mpsc::RecvTimeoutError::Disconnected => ErrorKind::BrokenPipe.into(),
                })
        });
        pending.lock().unwrap().remove(&id);
        match reply {
            Err(e) if e.kind() == ErrorKind::TimedOut => {
                // A client near its own deadline must see timeout or a timed-out
                // socket read, even when the host deadline expires first.
                socket.deadline = Instant::now() + Duration::from_millis(50);
                json!({"protocol_version":VERSION,"error":{"code":"timeout","message":"Profile request timed out."}})
            }
            result => result?,
        }
    };
    reply["id"] = json!(request.id);
    write_frame(&mut socket, &reply)
}

pub fn serve(input: &mut (impl Read + AsFd), hello_id: u32) -> io::Result<()> {
    let stdout = io::stdout();
    fcntl_setfl(&stdout, fcntl_getfl(&stdout)? | OFlags::NONBLOCK)?;
    let (_registration, listener) = Registration::bind()?;
    send_to_chrome(
        &json!({"protocol_version":VERSION,"id":hello_id,"result":{"connected":true}}),
        Instant::now() + HOST_TIMEOUT,
    )?;
    let pending = Arc::new(Pending::default());
    // Each active client holds one strong reference. Only this loop admits clients.
    let clients = Arc::new(());
    let mut next_id = 2_u64;
    loop {
        let mut fds = [
            PollFd::new(&*input, PollFlags::IN),
            PollFd::new(&listener, PollFlags::IN),
        ];
        match poll(&mut fds, None) {
            Err(Errno::INTR) => continue,
            result => {
                result?;
            }
        }
        let input_ready = !fds[0].revents().is_empty();
        let client_ready = !fds[1].revents().is_empty();
        if input_ready {
            let Some(reply) = read_frame::<Value>(input)? else {
                return Ok(());
            };
            let id = reply_id(&reply)?;
            if let Some(tx) = pending.lock().unwrap().remove(&id) {
                let _ = tx.send(reply);
            }
        }
        if client_ready {
            let (stream, _) = listener.accept()?;
            if Arc::strong_count(&clients) > MAX_CLIENTS {
                continue;
            }
            let permit = Arc::clone(&clients);
            let pending = Arc::clone(&pending);
            let id = next_id;
            next_id = next_id
                .checked_add(1)
                .filter(|n| *n < (1 << 53))
                .ok_or_else(invalid)?;
            thread::Builder::new().spawn(move || {
                let _ = serve_client(stream, id, &pending);
                drop(permit);
            })?;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn recent_and_restore_validate_the_native_parameters() {
        let key = "3889be6a-3d05-4000-9567-9ee1555d9d64";
        let accepts = |method: &str, params: Value| {
            Request {
                protocol_version: VERSION,
                id: 1,
                method: method.to_owned(),
                params,
                deadline_ms: 0,
            }
            .valid()
        };
        assert!(accepts("synced_tabs", json!({})));
        assert!(!accepts(
            "synced_tabs",
            json!({"url":"https://example.org"})
        ));
        assert!(accepts("open_synced", json!({"key":key})));
        assert!(!accepts(
            "open_synced",
            json!({"key":key,"url":"https://example.org"})
        ));
        assert!(accepts("recent", json!({})));
        assert!(!accepts("recent", json!({"cursor":null})));
        assert!(accepts("restore", json!({"key":key})));
        for params in [
            json!({}),
            json!({"key":null}),
            json!({"session_id":key}),
            json!({"key":key,"other":1}),
            json!({"key":key.to_uppercase()}),
            json!({"key":key.replace('-', "")}),
            json!({"key":key.replace("-4000-", "-5000-")}),
            json!({"key":key.replace("-9567-", "-7567-")}),
        ] {
            assert!(!accepts("restore", params));
        }
    }

    #[test]
    fn native_messages_forward_the_host_deadline_for_sessions_and_focus() {
        for (method, params) in [
            ("tabs", json!({"cursor":null})),
            ("focus", json!({"tab_id":42})),
            ("focus_window", json!({"tab_id":42})),
            ("windows", json!({})),
            ("recent", json!({})),
            ("synced_tabs", json!({})),
            (
                "open_synced",
                json!({"key":"3889be6a-3d05-4000-9567-9ee1555d9d64"}),
            ),
            (
                "restore",
                json!({"key":"3889be6a-3d05-4000-9567-9ee1555d9d64"}),
            ),
        ] {
            let request = Request {
                protocol_version: VERSION,
                id: 1,
                method: method.to_owned(),
                params: params.clone(),
                deadline_ms: 10_000,
            };
            let mut expected =
                json!({"protocol_version":VERSION,"id":77,"method":method,"params":params});
            if method != "tabs" {
                expected["deadline_ms"] = json!(9_000);
            }
            assert_eq!(request.native_message(77, 9_000), expected);
        }
    }

    #[test]
    fn whole_frame_has_one_deadline() {
        let (reader, mut writer) = UnixStream::pair().unwrap();
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &7).unwrap();
        let sender = thread::spawn(move || {
            for byte in bytes {
                if writer.write_all(&[byte]).is_err() {
                    break;
                }
                thread::sleep(Duration::from_millis(50));
            }
        });
        let mut socket = TimedSocket {
            stream: reader,
            deadline: Instant::now() + Duration::from_millis(120),
        };
        assert_eq!(
            read_frame::<Value>(&mut socket).unwrap_err().kind(),
            ErrorKind::TimedOut
        );
        drop(socket);
        sender.join().unwrap();
    }

    #[test]
    fn host_reports_an_expired_request_to_the_client() {
        let (mut client, host) = UnixStream::pair().unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(1)))
            .unwrap();
        let worker = thread::spawn(move || serve_client(host, 2, &Pending::default()));
        // An expired action never writes to Chrome. The client still receives
        // a structured result, even if its own socket timeout has not elapsed.
        write_frame(&mut client, &json!({"protocol_version":1,"id":1,"method":"tabs","params":{"cursor":null},"deadline_ms":0})).unwrap();
        let reply: Value = read_frame(&mut client).unwrap().unwrap();
        assert_eq!(reply_id(&reply).unwrap(), 1);
        assert_eq!(reply["error"]["code"], "timeout");
        worker.join().unwrap().unwrap();
    }

    #[test]
    fn socket_cleanup_preserves_replacement_and_rejects_shared_directory() {
        let dir = env::temp_dir().join(format!("chromectl-transport-{}", std::process::id()));
        fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
        check_directory(&dir).unwrap();
        let path = dir.join("endpoint");
        let listener = UnixListener::bind(&path).unwrap();
        let info = fs::symlink_metadata(&path).unwrap();
        fs::rename(&path, dir.join("original")).unwrap();
        symlink("original", &path).unwrap();
        remove_if_same_socket(&path, &info);
        assert!(path.is_symlink());
        assert!(!private_socket(&fs::symlink_metadata(&path).unwrap()));
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            check_directory(&dir).unwrap_err().kind(),
            ErrorKind::PermissionDenied
        );
        drop(listener);
        fs::remove_dir_all(dir).unwrap();
    }
}
