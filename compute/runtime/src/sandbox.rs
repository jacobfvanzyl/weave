// Establish restrictions before parsing project content or launching tools.
// The executable starts with a private environment and no inherited handles.
use anyhow::Result;
use anyhow::ensure;
use std::ffi::CString;

#[cfg(target_os = "macos")]
pub fn restrict(media: Option<&[String]>) -> Result<()> {
    use std::ffi::c_char;
    use std::os::unix::ffi::OsStrExt;
    #[link(name = "System")]
    unsafe extern "C" {
        fn sandbox_init_with_parameters(
            profile: *const c_char,
            flags: u64,
            params: *const *const c_char,
            error: *mut *mut c_char,
        ) -> i32;
    }
    ensure!(
        media.is_none() && std::env::var("WEAVE_SANDBOX_FILES").as_deref() == Ok("1"),
        "file sandbox required"
    );
    let profile = cr#"(version 1)(deny default)
        (allow file-read-metadata)
        (allow file-read* file-write* (subpath (param "ROOT")))
        (allow file-read* (subpath "/System/Library") (subpath "/usr/lib")
            (subpath "/Library/Developer/CommandLineTools"))"#;
    let root = CString::new(std::env::current_dir()?.as_os_str().as_bytes())?;
    let args = [c"ROOT".as_ptr(), root.as_ptr(), std::ptr::null()];
    let mut error = std::ptr::null_mut();
    // SAFETY: both C strings and the null-terminated parameter array live through the call.
    ensure!(
        unsafe { sandbox_init_with_parameters(profile.as_ptr(), 0, args.as_ptr(), &mut error) }
            == 0,
        "file sandbox unavailable"
    );
    Ok(())
}

#[cfg(target_os = "linux")]
pub fn media(args: &[String]) -> Result<()> {
    use std::os::unix::process::CommandExt;
    ensure!(args.len() == 7, "invalid media request");
    restrict(Some(args))?;
    Err(std::process::Command::new(&args[0])
        .arg(&args[1])
        .args(&args[3..])
        .exec()
        .into())
}

#[cfg(target_os = "linux")]
fn checked(value: libc::c_long) -> Result<libc::c_long> {
    if value < 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(value)
}

#[cfg(target_os = "linux")]
pub fn restrict(media: Option<&[String]>) -> Result<()> {
    use rustix::fs::Mode;
    use rustix::fs::OFlags;
    use std::os::fd::AsRawFd;
    use std::os::fd::FromRawFd;
    use std::os::fd::OwnedFd;
    use std::path::Path;
    const ALL: u64 = (1 << 15) - 1;
    const WORK: u64 = ALL & !((1 << 6) | (1 << 9) | (1 << 11));
    const READ: u64 = 4;
    const BIN: u64 = READ | 1 | 8;
    #[repr(C, packed)]
    struct PathRule {
        rights: u64,
        fd: i32,
    }
    // SAFETY: use the kernel ABI v3 prefix only. Every fd remains open
    // through add_rule and the kernel copies the pointed-to data.
    unsafe {
        let abi = checked(libc::syscall(
            libc::SYS_landlock_create_ruleset,
            0usize,
            0usize,
            1u32,
        ))?;
        ensure!(abi >= 3, "Landlock ABI 3 required");
        let rules = OwnedFd::from_raw_fd(checked(libc::syscall(
            libc::SYS_landlock_create_ruleset,
            &ALL,
            8usize,
            0u32,
        ))? as i32);
        let grant = |path: &Path, rights: u64| -> Result<()> {
            let file = rustix::fs::open(path, OFlags::PATH | OFlags::CLOEXEC, Mode::empty())?;
            let rule = PathRule {
                rights,
                fd: file.as_raw_fd(),
            };
            checked(libc::syscall(
                libc::SYS_landlock_add_rule,
                rules.as_raw_fd(),
                1u32,
                &rule,
                0u32,
            ))?;
            Ok(())
        };
        for p in [
            "/usr/bin",
            "/usr/lib",
            "/usr/lib64",
            "/usr/share",
            "/usr/include",
        ] {
            if Path::new(p).is_dir() {
                grant(Path::new(p), BIN)?
            }
        }
        for p in [
            "/etc/ld.so.cache",
            "/etc/localtime",
            "/etc/ssl/openssl.cnf",
            "/dev/urandom",
            "/dev/random",
        ] {
            if Path::new(p).exists() {
                grant(Path::new(p), READ)?
            }
        }
        grant(Path::new("/dev/null"), READ | 2 | (1 << 14))?;
        if let Some(a) = media {
            grant(Path::new(&a[1]), READ)?;
            let modules = Path::new(&a[2]);
            grant(&modules.with_file_name("package.json"), READ)?;
            grant(modules, BIN)?;
            grant(Path::new(&a[3]), READ)?;
        } else {
            grant(Path::new("."), WORK)?;
            grant(Path::new(&std::env::var("TMPDIR")?), WORK)?;
        }
        checked(libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0).into())?;
        checked(libc::syscall(
            libc::SYS_landlock_restrict_self,
            rules.as_raw_fd(),
            0u32,
        ))?;
    }
    filter()
}

#[cfg(target_os = "linux")]
fn filter() -> Result<()> {
    use std::ffi::c_void;
    #[repr(C)]
    struct Compare {
        arg: u32,
        op: i32,
        a: u64,
        b: u64,
    }
    type Ctx = *mut c_void;
    const DENY: u32 = 0x00050000 | libc::EPERM as u32;
    // Load only on Agent paths. Replica and Docker helpers do not require
    // libseccomp. The process exits on any missing operation or filter error.
    // SAFETY: signatures follow the libseccomp.so.2 ABI, including the
    // argument array for prlimit64. The library outlives all symbols.
    unsafe {
        let lib = libloading::Library::new("libseccomp.so.2")?;
        let init = lib.get::<unsafe extern "C" fn(u32) -> Ctx>(b"seccomp_init")?;
        let resolve = lib.get::<unsafe extern "C" fn(*const libc::c_char) -> i32>(
            b"seccomp_syscall_resolve_name",
        )?;
        let add = lib.get::<unsafe extern "C" fn(Ctx, u32, i32, u32, *const Compare) -> i32>(
            b"seccomp_rule_add_array",
        )?;
        let load = lib.get::<unsafe extern "C" fn(Ctx) -> i32>(b"seccomp_load")?;
        let release = lib.get::<unsafe extern "C" fn(Ctx)>(b"seccomp_release")?;
        let ctx = init(0x7fff0000);
        ensure!(!ctx.is_null(), "seccomp unavailable");
        for name in include_str!("deny.txt").split_whitespace() {
            let nr = resolve(CString::new(name)?.as_ptr());
            ensure!(nr != -1, "unknown syscall {name}");
            if nr >= 0 {
                ensure!(add(ctx, DENY, nr, 0, std::ptr::null()) == 0, "deny {name}");
            }
        }
        let other = Compare {
            arg: 0,
            op: 1,
            a: 0,
            b: 0,
        };
        ensure!(
            add(ctx, DENY, resolve(c"prlimit64".as_ptr()), 1, &other) == 0,
            "prlimit64"
        );
        ensure!(load(ctx) == 0, "seccomp unavailable");
        release(ctx);
        for (key, n) in [
            (libc::RLIMIT_CORE, 0),
            (libc::RLIMIT_FSIZE, 512 << 20),
            (libc::RLIMIT_NOFILE, 1024),
        ] {
            checked(
                libc::setrlimit(
                    key,
                    &libc::rlimit {
                        rlim_cur: n,
                        rlim_max: n,
                    },
                )
                .into(),
            )?;
        }
    }
    Ok(())
}
