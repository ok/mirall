// The local socket as a stream of bytes, read with a bound. One thread: a read is only started when
// the caller is ready to wait for it, so nothing is read behind a prompt.
use std::io;
use std::time::Duration;

pub enum Received {
    Data(usize),
    Timeout,
    Closed,
}

pub trait Transport {
    fn send(&mut self, bytes: &[u8]) -> io::Result<()>;
    fn receive(&mut self, buf: &mut [u8], wait: Duration) -> io::Result<Received>;
}

pub enum Dial {
    Connected(Box<dyn Transport>),
    // Nobody listens there.
    Absent,
    // Something listens there that is not this user's to use: another user's, or on Windows one
    // started elevated, whose pipe belongs to the Administrators group.
    Foreign,
}

#[cfg(unix)]
mod imp {
    use super::{Dial, Received, Transport};
    use std::io::{self, Read, Write};
    use std::os::unix::net::UnixStream;
    use std::time::Duration;

    struct Unix(UnixStream);

    impl Transport for Unix {
        fn send(&mut self, bytes: &[u8]) -> io::Result<()> {
            self.0.write_all(bytes)
        }

        fn receive(&mut self, buf: &mut [u8], wait: Duration) -> io::Result<Received> {
            self.0.set_read_timeout(Some(wait.max(Duration::from_millis(1))))?;
            match self.0.read(buf) {
                Ok(0) => Ok(Received::Closed),
                Ok(n) => Ok(Received::Data(n)),
                Err(err) if matches!(err.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => Ok(Received::Timeout),
                Err(err) if err.kind() == io::ErrorKind::Interrupted => Ok(Received::Timeout),
                Err(err) if err.kind() == io::ErrorKind::ConnectionReset => Ok(Received::Closed),
                Err(err) => Err(err),
            }
        }
    }

    pub fn dial(socket: &str) -> io::Result<Dial> {
        match UnixStream::connect(socket) {
            Ok(stream) => Ok(Dial::Connected(Box::new(Unix(stream)))),
            Err(err) if matches!(err.kind(), io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused) => Ok(Dial::Absent),
            Err(err) if err.kind() == io::ErrorKind::PermissionDenied => Ok(Dial::Foreign),
            Err(err) => Err(err),
        }
    }

    pub fn prepare() {}
}

#[cfg(windows)]
mod imp {
    use super::{Dial, Received, Transport};
    use std::fs::{File, OpenOptions};
    use std::io::{self, Read, Write};
    use std::os::windows::io::AsRawHandle;
    use std::ptr::{null, null_mut};
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Foundation::{LocalFree, ERROR_FILE_NOT_FOUND, ERROR_PIPE_BUSY, HANDLE};
    use windows_sys::Win32::Security::Authorization::{
        GetSecurityInfo, SetEntriesInAclW, SetSecurityInfo, EXPLICIT_ACCESS_W, GRANT_ACCESS, NO_MULTIPLE_TRUSTEE, SE_KERNEL_OBJECT, TRUSTEE_IS_SID,
        TRUSTEE_IS_USER, TRUSTEE_W,
    };
    use windows_sys::Win32::Security::{
        EqualSid, GetTokenInformation, TokenUser, ACL, DACL_SECURITY_INFORMATION, NO_INHERITANCE, OWNER_SECURITY_INFORMATION, PSID, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::System::Pipes::{PeekNamedPipe, WaitNamedPipeW};
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION};

    const READ_CONTROL: u32 = 0x0002_0000;
    const WRITE_DAC: u32 = 0x0004_0000;
    const BUSY_WAIT_MS: u32 = 1000;

    // The token's answer names the user by a pointer into the answer itself, so it is kept on the
    // heap, where handing the value on does not move it.
    struct OwnUser {
        token: HANDLE,
        buf: Vec<u64>,
    }

    impl OwnUser {
        fn read() -> Option<OwnUser> {
            let mut token: HANDLE = null_mut();
            let mut user = OwnUser { token: null_mut(), buf: vec![0; 32] };
            let mut len = 0u32;
            unsafe {
                if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | READ_CONTROL | WRITE_DAC, &mut token) == 0
                    && OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0
                {
                    return None;
                }
                if GetTokenInformation(token, TokenUser, user.buf.as_mut_ptr().cast(), std::mem::size_of_val(&user.buf[..]) as u32, &mut len) == 0 {
                    return None;
                }
            }
            user.token = token;
            Some(user)
        }

        fn sid(&self) -> PSID {
            unsafe { (*(self.buf.as_ptr() as *const TOKEN_USER)).User.Sid }
        }
    }

    unsafe fn grant(object: HANDLE, sid: PSID, rights: u32) {
        let mut old: *mut ACL = null_mut();
        let mut descriptor = null_mut();
        if GetSecurityInfo(object, SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION, null_mut(), null_mut(), &mut old, null_mut(), &mut descriptor) != 0 {
            return;
        }
        let entry = EXPLICIT_ACCESS_W {
            grfAccessPermissions: rights,
            grfAccessMode: GRANT_ACCESS,
            grfInheritance: NO_INHERITANCE,
            Trustee: TRUSTEE_W {
                pMultipleTrustee: null_mut(),
                MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
                TrusteeForm: TRUSTEE_IS_SID,
                TrusteeType: TRUSTEE_IS_USER,
                ptstrName: sid.cast(),
            },
        };
        let mut dacl: *mut ACL = null_mut();
        if SetEntriesInAclW(1, &entry, old, &mut dacl) == 0 {
            SetSecurityInfo(object, SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION, null_mut(), null_mut(), dacl, null());
            LocalFree(dacl.cast());
        }
        LocalFree(descriptor);
    }

    // The back end admits a client only after reading which user its process runs as. A process of a
    // remote session grants that to its own logon and not to the user, so the command grants its own
    // user query access to its process and its token before it connects.
    pub fn prepare() {
        if let Some(user) = OwnUser::read() {
            unsafe {
                grant(GetCurrentProcess(), user.sid(), PROCESS_QUERY_LIMITED_INFORMATION);
                grant(user.token, user.sid(), TOKEN_QUERY);
            }
        }
    }

    fn owned_by_this_user(pipe: &File) -> bool {
        let Some(user) = OwnUser::read() else { return false };
        let mut owner: PSID = null_mut();
        let mut descriptor = null_mut();
        unsafe {
            if GetSecurityInfo(pipe.as_raw_handle() as HANDLE, SE_KERNEL_OBJECT, OWNER_SECURITY_INFORMATION, &mut owner, null_mut(), null_mut(), null_mut(), &mut descriptor) != 0 {
                return false;
            }
            let same = !owner.is_null() && EqualSid(owner, user.sid()) != 0;
            LocalFree(descriptor);
            same
        }
    }

    struct Pipe(File);

    impl Transport for Pipe {
        fn send(&mut self, bytes: &[u8]) -> io::Result<()> {
            self.0.write_all(bytes)
        }

        // A read on a pipe has no bound of its own, so it starts only once bytes are there.
        fn receive(&mut self, buf: &mut [u8], wait: Duration) -> io::Result<Received> {
            let started = Instant::now();
            loop {
                let mut available = 0u32;
                let ok = unsafe { PeekNamedPipe(self.0.as_raw_handle() as HANDLE, null_mut(), 0, null_mut(), &mut available, null_mut()) };
                if ok == 0 {
                    return Ok(Received::Closed);
                }
                if available > 0 {
                    return match self.0.read(buf) {
                        Ok(0) => Ok(Received::Closed),
                        Ok(n) => Ok(Received::Data(n)),
                        Err(err) if err.kind() == io::ErrorKind::BrokenPipe => Ok(Received::Closed),
                        Err(err) => Err(err),
                    };
                }
                let waited = started.elapsed();
                if waited >= wait {
                    return Ok(Received::Timeout);
                }
                std::thread::sleep(if waited < Duration::from_millis(50) { Duration::from_micros(500) } else { Duration::from_millis(5) });
            }
        }
    }

    pub fn dial(socket: &str) -> io::Result<Dial> {
        let wide: Vec<u16> = socket.encode_utf16().chain(std::iter::once(0)).collect();
        for _ in 0..3 {
            match OpenOptions::new().read(true).write(true).open(socket) {
                Ok(file) => {
                    return Ok(if owned_by_this_user(&file) { Dial::Connected(Box::new(Pipe(file))) } else { Dial::Foreign });
                }
                Err(err) if err.raw_os_error() == Some(ERROR_FILE_NOT_FOUND as i32) => return Ok(Dial::Absent),
                Err(err) if err.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => unsafe {
                    WaitNamedPipeW(wide.as_ptr(), BUSY_WAIT_MS);
                },
                Err(err) if err.kind() == io::ErrorKind::PermissionDenied => return Ok(Dial::Foreign),
                Err(err) => return Err(err),
            }
        }
        Ok(Dial::Absent)
    }

    #[cfg(test)]
    mod tests {
        use super::OwnUser;
        use windows_sys::Win32::Security::IsValidSid;

        // REGRESSION (FIX-CLI-WINDOWS-USER: every command on Windows said "not running"): the user's
        // identifier lives in what the value itself holds, so it is still there once the value has
        // been handed on.
        #[test]
        fn the_own_user_survives_being_handed_on() {
            let user = Box::new(OwnUser::read().expect("the token's user"));
            let held = &user.buf[..];
            let start = held.as_ptr() as usize;
            let sid = user.sid() as usize;
            assert!(sid >= start && sid < start + std::mem::size_of_val(held), "the identifier points outside the value");
            assert!(unsafe { IsValidSid(user.sid()) } != 0);
        }
    }
}

pub use imp::{dial, prepare};
