//! Keep a single packet in a private socket queue across service restarts (WVE-298).
//! systemd holds the receiving descriptor. Only the Argon2 output travels in the
//! packet. It must authenticate the sealed data key of this store before use.
//! Peeking leaves it for the next restart. Consuming it on lock invalidates even
//! a duplicate descriptor before we ask systemd to forget it.

use std::io;
use std::os::unix::net::UnixDatagram;

use super::Key;

/// Passed only to the Dispatcher running as a systemd service.
pub struct RestartStore {
    notify: UnixDatagram,
    saved: Option<UnixDatagram>,
}

impl RestartStore {
    /// Take systemd's named activation descriptor, if any.
    ///
    /// # Safety
    /// Call once at process entry before opening other descriptors or starting threads.
    pub unsafe fn take() -> Option<Self> {
        #[cfg(target_os = "linux")]
        // SAFETY: the caller owns the process's activation descriptors.
        unsafe {
            linux::take()
        }
        #[cfg(not(target_os = "linux"))]
        None
    }

    pub(super) fn present(&self) -> bool {
        self.saved.is_some()
    }

    pub(super) fn read(&self) -> Option<Key> {
        #[cfg(target_os = "linux")]
        {
            use rustix::net::RecvFlags;
            let mut key = Key::default();
            let flags = RecvFlags::DONTWAIT | RecvFlags::PEEK | RecvFlags::TRUNC;
            let (_, n) = rustix::net::recv(self.saved.as_ref()?, key.as_mut_slice(), flags).ok()?;
            (n == key.len()).then_some(key)
        }
        #[cfg(not(target_os = "linux"))]
        None
    }

    pub(super) fn save(&mut self, key: &Key) -> io::Result<()> {
        if self.present() {
            return Ok(());
        }
        #[cfg(target_os = "linux")]
        {
            let (reader, writer) = UnixDatagram::pair()?;
            // Submit an empty socket first. An interrupted or failed handoff
            // cannot leave a usable key in the manager.
            // Also release any empty descriptor left by an interrupted handoff.
            self.forget()?;
            linux::store(&self.notify, &reader)?;
            writer.send(key.as_slice())?;
            self.saved = Some(reader);
            Ok(())
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = key;
            Err(io::ErrorKind::Unsupported.into())
        }
    }

    fn forget(&self) -> io::Result<()> {
        self.notify
            .send(b"FDSTOREREMOVE=1\nFDNAME=weave-credentials-v1")?;
        Ok(())
    }

    pub(super) fn clear(&mut self) -> io::Result<()> {
        if let Some(reader) = self.saved.take() {
            reader.set_nonblocking(true)?;
            // A datagram read with an empty buffer discards the entire packet.
            match reader.recv(&mut []) {
                Ok(_) => {}
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                Err(e) => return Err(e),
            }
            self.forget()?;
        }
        Ok(())
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use std::env;
    use std::io;
    use std::io::IoSlice;
    use std::io::Read as _;
    use std::mem::MaybeUninit;
    use std::os::fd::AsFd;
    use std::os::fd::FromRawFd as _;
    use std::os::unix::net::UnixDatagram;
    use std::os::unix::net::UnixStream;
    use std::time::Duration;

    use rustix::net::SendAncillaryBuffer;
    use rustix::net::SendAncillaryMessage;
    use rustix::net::SendFlags;
    use rustix::net::sendmsg;

    use super::RestartStore;

    pub(super) unsafe fn take() -> Option<RestartStore> {
        let pid = std::process::id().to_string();
        if env::var("SYSTEMD_EXEC_PID").ok()? != pid || env::var("FDSTORE").ok()? != "1" {
            return None;
        }
        let saved = if env::var("LISTEN_PID").as_deref() == Ok(&pid) {
            if env::var("LISTEN_FDS").as_deref() != Ok("1")
                || env::var("LISTEN_FDNAMES").as_deref() != Ok("weave-credentials-v1")
            {
                return None;
            }
            // SAFETY: systemd passed fd 3 to this process. Check it is open
            // and prevent inheritance by the login shell and vendor programs.
            if unsafe { libc::fcntl(3, libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
                return None;
            }
            // SAFETY: verified above, and the caller gave us sole ownership.
            Some(unsafe { UnixDatagram::from_raw_fd(3) })
        } else {
            None
        };
        let notify = UnixDatagram::unbound().ok()?;
        notify.connect(env::var_os("NOTIFY_SOCKET")?).ok()?;
        notify
            .set_write_timeout(Some(Duration::from_secs(1)))
            .ok()?;
        Some(RestartStore { notify, saved })
    }

    fn pass(socket: &UnixDatagram, message: &[u8], fd: &impl AsFd) -> io::Result<()> {
        let fds = [fd.as_fd()];
        let mut buf = [MaybeUninit::uninit(); rustix::cmsg_space!(ScmRights(1))];
        let mut control = SendAncillaryBuffer::new(&mut buf);
        if !control.push(SendAncillaryMessage::ScmRights(&fds)) {
            return Err(io::Error::other("no space for a file descriptor"));
        }
        sendmsg(
            socket,
            &[IoSlice::new(message)],
            &mut control,
            SendFlags::empty(),
        )?;
        Ok(())
    }

    pub(super) fn store(notify: &UnixDatagram, reader: &UnixDatagram) -> io::Result<()> {
        pass(
            notify,
            b"FDSTORE=1\nFDNAME=weave-credentials-v1\nFDPOLL=0",
            reader,
        )?;
        // Wait until systemd has processed the notification before reporting success.
        let (mut wait, barrier) = UnixStream::pair()?;
        wait.set_read_timeout(Some(Duration::from_secs(2)))?;
        pass(notify, b"BARRIER=1", &barrier)?;
        drop(barrier);
        if wait.read(&mut [0])? != 0 {
            return Err(io::Error::other("unexpected response to systemd barrier"));
        }
        Ok(())
    }
}

#[cfg(all(test, target_os = "linux"))]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::credentials::Credentials;
    use crate::credentials::KdfCost;
    use crate::credentials::derived;
    use crate::store::Store;

    fn cache(packet: &[u8]) -> RestartStore {
        let (reader, writer) = UnixDatagram::pair().unwrap();
        writer.send(packet).unwrap();
        RestartStore {
            notify: UnixDatagram::unbound().unwrap(),
            saved: Some(reader),
        }
    }

    #[test]
    fn recovery_authenticates_this_store_and_lock_invalidates_all_copies() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("db")).unwrap();
        let cost = KdfCost {
            memory_kib: 32,
            passes: 1,
            lanes: 1,
        };
        let ordinary = Credentials::open(&store, None);
        let pass = "a disposable test passphrase";
        ordinary.unlock(&store, pass, true, cost, false, 0).unwrap();
        let sealed = store.sealed_key().unwrap().unwrap();
        let wrapping = derived(pass, &sealed.salt, cost).unwrap();
        for invalid in [
            vec![0; 32],
            vec![0; 31],
            [wrapping.to_vec(), vec![1]].concat(),
        ] {
            let credentials = Credentials::open(&store, Some(cache(&invalid)));
            assert!(!credentials.is_unlocked());
            assert_eq!(
                credentials.status(&store).unwrap().remembered_until_reboot,
                Some(false)
            );
        }
        let saved = cache(wrapping.as_slice());
        let copy = RestartStore {
            notify: UnixDatagram::unbound().unwrap(),
            saved: Some(saved.saved.as_ref().unwrap().try_clone().unwrap()),
        };
        let credentials = Credentials::open(&store, Some(saved));
        assert!(credentials.is_unlocked());
        assert!(copy.read().is_some());
        // Even when systemd is unreachable, locking consumes the packet.
        assert!(credentials.lock(&store).is_err());
        assert!(!credentials.is_unlocked());
        assert!(copy.read().is_none());
        assert!(!Credentials::open(&store, Some(copy)).is_unlocked());
    }

    #[test]
    fn opt_in_is_explicit_and_a_lock_wins_over_a_pending_unlock() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("db")).unwrap();
        let cost = KdfCost {
            memory_kib: 32,
            passes: 1,
            lanes: 1,
        };
        let credentials = Credentials::open(&store, None);
        let pass = "a disposable test passphrase";
        assert!(
            credentials
                .unlock(&store, pass, true, cost, true, 0)
                .is_err()
        );
        assert!(store.sealed_key().unwrap().is_none());
        credentials
            .unlock(&store, pass, true, cost, false, 0)
            .unwrap();
        let generation = credentials.generation();
        credentials.lock(&store).unwrap();
        assert!(
            credentials
                .unlock(&store, pass, false, cost, false, generation)
                .is_err()
        );
        assert!(!credentials.is_unlocked());
    }
}
