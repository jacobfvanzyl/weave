use super::*;
use sha2::Digest;
use std::io::BufRead;
use std::io::BufReader;
use std::io::Seek;
use std::io::SeekFrom;

// The sidecar is writable by the command. Only the digest held by Compute
// authorizes its use. A new process always scans the actual checkout.
impl Session {
    pub(super) fn load(&self, proof: &str) -> Result<Tree> {
        let (file, _) = read(&self.home, &format!("{}.index", self.name))?;
        let mut reader = BufReader::new(file);
        let mut tree = Tree::new();
        loop {
            let mut line = vec![];
            if (&mut reader).take(2049).read_until(b'\n', &mut line)? == 0 {
                break;
            }
            ensure!(line.len() <= 2048 && tree.len() < COUNT, "oversized index");
            let (path, id, size, executable): (String, String, u64, bool) =
                serde_json::from_slice(&line)?;
            validate(&path, &self.rules)?;
            ensure!(
                size <= MAX
                    && id.len() == 64
                    && tree
                        .insert(
                            path,
                            Entry {
                                id,
                                size,
                                executable
                            }
                        )
                        .is_none(),
                "invalid index"
            );
        }
        ensure!(digest(&tree)? == proof, "stale index");
        Ok(tree)
    }
    pub(super) fn remember(&self, tree: &Tree) -> Result<()> {
        replace(
            &self.home,
            &format!("{}.index", self.name),
            &index(tree)?,
            Mode::RUSR | Mode::WUSR,
            Publication::Cache,
            &mut false,
        )
    }
    fn partial(&self) -> String {
        format!("{}.partial", self.name)
    }
    fn discard(&self) -> Result<()> {
        match unlinkat(&self.home, self.partial(), AtFlags::empty()) {
            Ok(()) | Err(rustix::io::Errno::NOENT) => Ok(()),
            Err(e) => Err(e.into()),
        }
    }
    pub(super) fn prepare(&mut self) -> Result<()> {
        let mut dirs = BTreeSet::new();
        for path in self.base.keys() {
            for (i, _) in path.match_indices('/') {
                ensure!(!self.base.contains_key(&path[..i]), "file covers directory");
                dirs.insert(&path[..i]);
            }
        }
        for path in &self.current.omitted {
            for i in path.match_indices('/').map(|(i, _)| i).chain([path.len()]) {
                ensure!(
                    !self.base.contains_key(&path[..i]),
                    "would overwrite local content"
                );
            }
        }
        let required = self.base.values().map(|e| e.size).sum::<u64>();
        let space = fstatvfs(&self.root)?;
        let mut available = space.f_bavail * space.f_frsize;
        if let Some(st) = status(&self.home, &self.partial())? {
            regular(&st)?;
            available += st.st_size as u64;
        }
        ensure!(
            required <= TOTAL && required.saturating_sub(self.current.bytes) <= available,
            "insufficient space"
        );
        self.dirty = true;
        // Move obsolete files only into empty destinations. Swaps involving
        // directories are handled by the removal pass before downloads.
        let files = &mut self.current.files;
        let mut moves: BTreeMap<_, _> = files
            .iter()
            .filter(|(p, _)| !self.base.contains_key(*p))
            .map(|(p, e)| ((e.id.clone(), e.size), p.clone()))
            .collect();
        for (p, e) in &self.base {
            let key = (e.id.clone(), e.size);
            if files.contains_key(p)
                || !moves.contains_key(&key)
                || p.match_indices('/')
                    .any(|(i, _)| files.contains_key(&p[..i]))
            {
                continue;
            }
            progress()?;
            let (b, n) = parent(&self.root, p, true)?;
            if status(&b, &n)?.is_none() {
                let old = moves.remove(&key).context("missing source")?;
                let (a, s) = parent(&self.root, &old, false)?;
                renameat(a, s, b, n)?;
                let moved = files.remove(&old).context("missing file")?;
                files.insert(p.clone(), moved);
            }
        }
        let mut reuse = BTreeMap::new();
        for (p, e) in files.iter() {
            progress()?;
            if let Some(wanted) = self.base.get(p) {
                if wanted.id == e.id && wanted.size == e.size {
                    reuse.insert(&e.id, p);
                    if e.executable != wanted.executable {
                        let (d, n) = parent(&self.root, p, false)?;
                        fchmod(read(&d, &n)?.0, wanted.mode())?;
                    }
                }
            } else {
                let (d, n) = parent(&self.root, p, false)?;
                unlinkat(d, n, AtFlags::empty())?;
            }
        }
        for p in &self.current.folders {
            if !dirs.contains(p.as_str()) {
                let (d, n) = parent(&self.root, p, false)?;
                if let Err(e) = unlinkat(d, n, AtFlags::REMOVEDIR)
                    && (e != rustix::io::Errno::NOTEMPTY || self.base.contains_key(p))
                {
                    return Err(e.into());
                }
            }
        }
        for (p, e) in &self.base {
            if files
                .get(p)
                .is_some_and(|x| x.id == e.id && x.size == e.size)
            {
                continue;
            }
            if let Some(source) = reuse.get(&e.id) {
                self.copies.push((p.clone(), (*source).clone()));
            } else {
                self.missing.push(p.clone());
                reuse.insert(&e.id, p);
            }
        }
        Ok(())
    }
    pub(super) fn resume(&mut self, op: &Value) -> Result<usize> {
        let p = string(op, "path")?;
        ensure!(
            self.complete() && self.missing.get(self.position).is_some_and(|x| x == p),
            "unexpected resume"
        );
        let hashes = op["hashes"].as_array().context("missing hashes")?;
        let size = self.base[p].size as usize;
        ensure!(size > BLOCK && hashes.len() * BLOCK < size, "bad prefix");
        if hashes.is_empty() {
            self.discard()?
        }
        let mut f: File = openat(
            &self.home,
            self.partial(),
            OFlags::RDWR | OFlags::CREATE | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK,
            Mode::RUSR | Mode::WUSR,
        )?
        .into();
        let meta = fstat(&f)?;
        regular(&meta)?;
        ensure!(meta.st_size as u64 <= MAX, "oversized partial");
        let mut h = Sha256::new();
        let mut count = 0;
        let mut data = vec![0; BLOCK];
        for id in hashes {
            progress()?;
            if f.read_exact(&mut data).is_err() || *id != sha(&data) {
                break;
            }
            h.update(&data);
            count += 1;
        }
        let offset = (count * BLOCK) as u64;
        f.seek(SeekFrom::Start(offset))?;
        f.set_len(offset)?;
        self.download = Some((f, h));
        Ok(count)
    }
    pub(super) fn write(&mut self, p: &str, offset: u64, data: &[u8]) -> Result<()> {
        ensure!(
            self.missing.get(self.position).is_some_and(|x| x == p),
            "unexpected file"
        );
        let e = &self.base[p];
        ensure!(
            offset <= e.size
                && data.len() as u64 <= e.size - offset
                && (!data.is_empty() || e.size == 0),
            "invalid slice"
        );
        let partial = self.partial();
        if let Some((f, h)) = &mut self.download {
            ensure!(
                offset == f.stream_position()?
                    && data.len() == BLOCK.min((e.size - offset) as usize),
                "bad offset"
            );
            f.write_all(data)?;
            h.update(data);
            if f.stream_position()? == e.size {
                ensure!(hex::encode(h.finalize_reset()) == e.id, "wrong download");
                fchmod(&*f, e.mode())?;
                let st = fstat(&*f)?;
                regular(&st)?;
                ensure!(
                    Some(stamp(&st)) == status(&self.home, &partial)?.as_ref().map(stamp),
                    "changed download"
                );
                let (d, n) = parent(&self.root, p, true)?;
                renameat(&self.home, partial, d, n)?;
                self.download = None;
                self.position += 1;
            }
        } else {
            ensure!(
                e.size <= BLOCK as u64 && offset == self.small.len() as u64,
                "bad slice"
            );
            self.small.extend(data);
            if self.small.len() as u64 == e.size {
                ensure!(sha(&self.small) == e.id, "wrong file");
                let (d, n) = parent(&self.root, p, true)?;
                replace(
                    &d,
                    &n,
                    &self.small,
                    e.mode(),
                    Publication::Cache,
                    &mut false,
                )?;
                self.small.clear();
                self.position += 1;
            }
        }
        Ok(())
    }
    pub(super) fn seal(&mut self, proof: &str) -> Result<Value> {
        ensure!(self.position == self.missing.len(), "missing content");
        for (p, source) in &self.copies {
            progress()?;
            let e = &self.base[p];
            let (d, n) = parent(&self.root, p, true)?;
            let (src, name) = parent(&self.root, source, false)?;
            let (f, st) = read(&src, &name)?;
            ensure!(st.st_size as u64 == e.size, "changed copy");
            let tmp = format!(".weave-{}", uuid::Uuid::new_v4());
            let mut dest: File = openat(
                &d,
                &tmp,
                OFlags::CREATE | OFlags::EXCL | OFlags::WRONLY,
                Mode::RUSR | Mode::WUSR,
            )?
            .into();
            let result = (|| -> Result<()> {
                ensure!(
                    std::io::copy(&mut f.take(e.size), &mut dest)? == e.size,
                    "short copy"
                );
                fchmod(&dest, e.mode())?;
                renameat(&d, &tmp, &d, n)?;
                Ok(())
            })();
            if result.is_err() {
                let _ = unlinkat(&d, &tmp, AtFlags::empty());
            }
            result?;
        }
        if self.dirty {
            self.current = scan(&self.root, &self.rules)?;
        }
        ensure!(digest(&self.current.files)? == proof, "unverified install");
        self.discard()?;
        self.remember(&self.current.files)?;
        info(&self.current.files)
    }
}
