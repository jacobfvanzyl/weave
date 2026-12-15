use std::io::IsTerminal;
use std::io::Read;
use std::path::Path;
use std::path::PathBuf;

use anyhow::Context as _;
use anyhow::bail;

/// Resolve the requested directory on the other Host, or use the counterpart of
/// the current directory relative to the local home directory.
pub fn directory_on(dir: Option<&Path>, host: &str, flag: &str) -> anyhow::Result<PathBuf> {
    if let Some(dir) = dir {
        return there(dir, flag);
    }
    let here = std::env::current_dir()?;
    let here = here
        .canonicalize()
        .with_context(|| format!("directory {}", here.display()))?;
    under_home(&here).with_context(|| {
        format!(
            "{} is outside your home, so it has no counterpart on {host}: give {flag}, a \
             directory there",
            here.display()
        )
    })
}

/// `path`, given with `flag` for another computer's Host, if it names a directory there whole:
/// from its root, or under the home there, as one under this computer's home does.
fn there(path: &Path, flag: &str) -> anyhow::Result<PathBuf> {
    if path.is_absolute() {
        return Ok(under_home(path).unwrap_or_else(|| path.to_path_buf()));
    }
    if path.starts_with("~") {
        return Ok(path.to_path_buf());
    }
    bail!(
        "with --host, {flag} names a directory on that computer: give it whole, or under ~, \
         not {}",
        path.display()
    )
}

/// `path`, a directory on this computer, as the same one under the home on another: `~/…`.
fn under_home(path: &Path) -> Option<PathBuf> {
    let home = std::env::var_os("HOME")
        .filter(|home| !home.is_empty())
        .map(PathBuf::from)?;
    let home = home.canonicalize().unwrap_or(home);
    let under = path.strip_prefix(&home).ok()?;
    Some(match under.as_os_str().is_empty() {
        true => PathBuf::from("~"),
        false => Path::new("~").join(under),
    })
}

/// The prompt from the arguments, or stdin when there are none or just `-`.
pub(crate) fn prompt_text(words: &[String]) -> anyhow::Result<String> {
    let from_stdin = words.is_empty() || words == ["-"];
    let text = if from_stdin {
        if std::io::stdin().is_terminal() {
            bail!("give a prompt, or pipe one in");
        }
        let mut text = String::new();
        std::io::stdin()
            .read_to_string(&mut text)
            .context("reading the prompt from stdin")?;
        text
    } else {
        words.join(" ")
    };
    let text = text.trim().to_owned();
    if text.is_empty() {
        bail!("the prompt is empty");
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::*;

    #[test]
    fn a_directory_on_another_host_is_named_under_the_home_there() {
        let home = std::env::var_os("HOME").map(PathBuf::from).expect("a home");
        let home = home.canonicalize().unwrap_or(home);
        assert_eq!(under_home(&home), Some(PathBuf::from("~")));
        assert_eq!(
            under_home(&home.join("code/weave")),
            Some(PathBuf::from("~/code/weave"))
        );
        assert_eq!(under_home(Path::new("/srv/elsewhere")), None);
        // As given, but a shell's `~/…` is the home there too.
        assert_eq!(
            there(&home.join("code"), "--cwd").ok(),
            Some(PathBuf::from("~/code"))
        );
        assert_eq!(
            there(Path::new("~/code"), "--cwd").ok(),
            Some(PathBuf::from("~/code"))
        );
        assert_eq!(
            there(Path::new("/srv/code"), "--cwd").ok(),
            Some(PathBuf::from("/srv/code"))
        );
        assert!(there(Path::new("code"), "--cwd").is_err());
    }
}
