//! Reserve a private editor socket for each terminal.
use std::path::Path;
use std::path::PathBuf;
pub const VARIABLE: &str = "WEAVE_NVIM";
pub(crate) fn socket(dir: &Path, id: &str) -> Option<PathBuf> {
    let path = dir.join(format!("{id}.sock"));
    (path.as_os_str().len() < max_socket_path()).then_some(path)
}

/// The bytes a Unix socket's path may have, less its terminating NUL's: 104 on macOS, 108 on
/// Linux.
fn max_socket_path() -> usize {
    // SAFETY: an all-zero sockaddr_un is valid.
    let address: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    address.sun_path.len()
}

/// Makes the sockets' directory, readable only by the user.
pub(crate) fn prepare(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt as _;
    std::fs::create_dir_all(dir)?;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
}

/// The terminal `id` is gone: so is its socket, if a Neovim left one.
pub(crate) fn forget(dir: &Path, id: &str) {
    if let Some(socket) = socket(dir, id) {
        let _ = std::fs::remove_file(socket);
    }
}

/// Removes the sockets of terminals that aren't among `live`: what a Neovim left when its
/// terminal ended while the Host wasn't running.
pub(crate) fn sweep(dir: &Path, live: &[String]) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if let Some(id) = name.strip_suffix(".sock")
            && !live.iter().any(|live| live == id)
        {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}
