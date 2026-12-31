use std::io::Write;
use std::path::{Path, PathBuf};

use git2::{AttrCheckFlags, AttrValue, ObjectType, Oid, Repository, Tree};

use super::diff::baseline_tree;
use super::index::{check_out_path, in_the_way_of, renamed_from};
use super::state::Baseline;
use crate::env::to_host_path;
use crate::models::{NodeRevert, RevertedPath, StoredContent};

const MAX_REVERTED_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PathContent {
    pub symlink: bool,
    pub permissions: Option<u32>,
    pub bytes: Vec<u8>,
}

pub struct RevertTarget {
    repo: Repository,
    root: PathBuf,
    baseline: Baseline,
}

impl RevertTarget {
    pub fn open(repo_path: &str, baseline: Baseline) -> Result<Self, String> {
        let host = to_host_path(repo_path);
        let repo = super::primitives::open_at(&host)
            .map_err(|e| format!("failed to open repo at {host}: {e}"))?;
        let root = repo
            .workdir()
            .ok_or_else(|| "Git repository has no working directory".to_string())?
            .to_path_buf();
        Ok(Self {
            repo,
            root,
            baseline,
        })
    }

    pub fn content(&self, path: &str) -> Result<Option<PathContent>, String> {
        let full = self.place_of(path)?;
        let failed = |e: std::io::Error| format!("failed to read {path}: {e}");
        let found = match std::fs::symlink_metadata(&full) {
            Ok(found) => found,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(failed(e)),
        };
        if found.file_type().is_symlink() {
            let target = std::fs::read_link(&full).map_err(failed)?;
            return Ok(Some(PathContent {
                symlink: true,
                permissions: None,
                bytes: link_bytes(&target),
            }));
        }
        if !found.is_file() {
            return Err(format!(
                "cannot revert {path}: it is a folder, a submodule or another special file. \
                 Use Git in a terminal instead."
            ));
        }
        if found.len() > MAX_REVERTED_BYTES {
            return Err(format!("cannot revert {path}: it is over 64 MiB"));
        }
        Ok(Some(PathContent {
            symlink: false,
            permissions: permissions_of(&found),
            bytes: std::fs::read(&full).map_err(failed)?,
        }))
    }

    fn content_after_rename(
        &self,
        path: &str,
        renamed: &[String],
    ) -> Result<Option<PathContent>, String> {
        let (rel, full) = (Path::new(path), self.root.join(path));
        let gave_way = renamed.iter().map(Path::new).any(|other| {
            not_a_folder_above(&self.root, rel) == Some(other)
                || holds_only(&full, &self.root.join(other))
        });
        if gave_way {
            return Ok(None);
        }
        self.content(path)
    }

    fn place_of(&self, path: &str) -> Result<PathBuf, String> {
        let rel = Path::new(path);
        if rel.iter().any(|part| part.eq_ignore_ascii_case(".git")) {
            return Err(format!("cannot revert {path}: it belongs to Git"));
        }
        if let Some(place) = not_a_folder_above(&self.root, rel) {
            return Err(format!(
                "cannot revert {path}: {} is in the way",
                place.display()
            ));
        }
        Ok(self.root.join(rel))
    }

    pub fn blob(&self, id: &str) -> Result<Vec<u8>, String> {
        Oid::from_str_ext(id, self.repo.object_format())
            .and_then(|id| self.repo.find_blob(id))
            .map(|blob| blob.content().to_vec())
            .map_err(|e| format!("failed to read the earlier content: {e}"))
    }

    pub fn head_content(&self, path: &str) -> Option<Vec<u8>> {
        let (id, _, _) = entry_at(self.head_tree().as_ref(), Path::new(path))?;
        Some(self.repo.find_blob(id).ok()?.content().to_vec())
    }

    pub fn refuse_filtered(&self, path: &str) -> Result<(), String> {
        for name in ["filter", "working-tree-encoding"] {
            let value = self
                .repo
                .get_attr(Path::new(path), name, AttrCheckFlags::FILE_THEN_INDEX)
                .map_err(|e| format!("failed to read the Git attributes of {path}: {e}"))?;
            let value = AttrValue::from_string(value);
            if !matches!(value, AttrValue::Unspecified | AttrValue::False) {
                return Err(format!(
                    "cannot revert {path}: Git writes it through its `{name}` attribute, as Git \
                     LFS does. Use Git in a terminal instead."
                ));
            }
        }
        Ok(())
    }

    pub fn replace(
        &self,
        path: &str,
        before: &PathContent,
        bytes: Vec<u8>,
    ) -> Result<RevertedPath, String> {
        let stored = self.store(Some(before))?;
        let next = PathContent {
            bytes,
            ..before.clone()
        };
        self.put(path, Some(&next))?;
        Ok(RevertedPath {
            path: path.to_string(),
            before: stored,
            after: self.fingerprint(self.content(path)?.as_ref())?,
        })
    }

    pub fn restore(&self, path: &str, before: Option<&PathContent>) -> Result<NodeRevert, String> {
        self.refuse_filtered(path)?;
        let rel = Path::new(path);
        let base = baseline_tree(&self.repo, &self.baseline);
        let stored = self.store(before)?;
        match entry_at(base.as_ref(), rel).map(|(_, _, kind)| kind) {
            Some(Some(ObjectType::Blob)) => {
                self.check_out(path, before)?;
                self.outcome(base.as_ref(), vec![(path.to_string(), stored)])
            }
            Some(Some(ObjectType::Commit)) => Err(format!(
                "cannot revert {path}: it was a submodule. Use Git in a terminal instead."
            )),
            _ => {
                let Some(old_path) = renamed_from(&self.repo, &self.baseline, rel)? else {
                    self.put(path, None)?;
                    return self.outcome(base.as_ref(), vec![(path.to_string(), stored)]);
                };
                let old = old_path.to_string_lossy().into_owned();
                self.refuse_filtered(&old)?;
                let old_place = self.root.join(&old_path);
                let gives_way = |place: &Path| {
                    place == rel
                        || (place == old_path && holds_only(&old_place, &self.root.join(rel)))
                };
                if let Some(blocker) =
                    in_the_way_of(&self.root, &old_path).filter(|place| !gives_way(place))
                {
                    return Err(format!(
                        "cannot restore {old}: {} is in the way",
                        blocker.display()
                    ));
                }
                self.put(path, None)?;
                self.check_out(&old, None)
                    .and_then(|()| {
                        let changed = vec![(old.clone(), None), (path.to_string(), stored)];
                        self.outcome(base.as_ref(), changed)
                    })
                    .map_err(|error| {
                        self.put(&old, None).ok();
                        also(error, self.put(path, before))
                    })
            }
        }
    }

    pub fn undo(&self, files: &[RevertedPath]) -> Result<(), String> {
        let paths: Vec<String> = files.iter().map(|file| file.path.clone()).collect();
        let mut steps = Vec::new();
        for file in files {
            let now = self.content_after_rename(&file.path, &paths)?;
            if self.fingerprint(now.as_ref())? != file.after {
                return Err(format!(
                    "{} has changed since the revert, so nothing was undone.",
                    file.path
                ));
            }
            let earlier = match &file.before {
                Some(stored) => Some(PathContent {
                    symlink: stored.symlink,
                    permissions: stored.permissions,
                    bytes: self.blob(&stored.blob)?,
                }),
                None => None,
            };
            steps.push((&file.path, now, earlier));
        }
        steps.sort_by_key(|(_, _, earlier)| earlier.is_some());
        for (done, (path, _, earlier)) in steps.iter().enumerate() {
            if let Err(error) = self.put(path, earlier.as_ref()) {
                let back = steps[..done].iter().rev();
                return Err(back.fold(error, |error, (path, now, _)| {
                    also(error, self.put(path, now.as_ref()))
                }));
            }
        }
        Ok(())
    }

    fn head_tree(&self) -> Option<Tree<'_>> {
        baseline_tree(&self.repo, &Baseline::WorkingTree)
    }

    fn check_out(&self, path: &str, before: Option<&PathContent>) -> Result<(), String> {
        let tree = baseline_tree(&self.repo, &self.baseline)
            .ok_or_else(|| "failed to resolve the merge-base".to_string())?;
        let place = self.root.join(path);
        let failed = |e: std::io::Error| format!("failed to restore {path}: {e}");
        let libgit2_needs_a_folder_there = matches!(
            entry_at(self.head_tree().as_ref(), Path::new(path)),
            Some((_, _, Some(ObjectType::Tree)))
        );
        remove_empty_folders(&place).map_err(failed)?;
        if libgit2_needs_a_folder_there || before.is_some_and(|content| content.symlink) {
            self.put(path, None)?;
        }
        if libgit2_needs_a_folder_there {
            std::fs::create_dir_all(&place).map_err(failed)?;
        }
        let mut opts = git2::build::CheckoutBuilder::new();
        opts.force();
        let written = check_out_path(&self.repo, &tree, Path::new(path), &mut opts)
            .and_then(|()| self.content(path))
            .and_then(|content| {
                content
                    .map(drop)
                    .ok_or_else(|| format!("failed to restore {path}: git did not write the file"))
            });
        written.map_err(|error| {
            let back = remove_empty_folders(&place)
                .map_err(failed)
                .and_then(|()| self.put(path, before));
            also(error, back)
        })
    }

    fn outcome(
        &self,
        base: Option<&Tree<'_>>,
        changed: Vec<(String, Option<StoredContent>)>,
    ) -> Result<NodeRevert, String> {
        let head = self.head_tree();
        let was_committed = changed.iter().any(|(path, _)| {
            let path = Path::new(path);
            entry_at(base, path) != entry_at(head.as_ref(), path)
        });
        let paths: Vec<String> = changed.iter().map(|(path, _)| path.clone()).collect();
        let files = changed
            .into_iter()
            .map(|(path, before)| {
                let now = self.content_after_rename(&path, &paths)?;
                let after = self.fingerprint(now.as_ref())?;
                Ok(RevertedPath {
                    path,
                    before,
                    after,
                })
            })
            .collect::<Result<_, String>>()?;
        Ok(NodeRevert {
            files,
            was_committed,
        })
    }

    fn store(&self, content: Option<&PathContent>) -> Result<Option<StoredContent>, String> {
        describe(content, |bytes| self.repo.blob(bytes))
    }

    fn fingerprint(&self, content: Option<&PathContent>) -> Result<Option<StoredContent>, String> {
        let format = self.repo.object_format();
        describe(content, |bytes| {
            Oid::hash_object_ext(ObjectType::Blob, bytes, format)
        })
    }

    fn put(&self, path: &str, content: Option<&PathContent>) -> Result<(), String> {
        let full = self.place_of(path)?;
        let written = match content {
            Some(content) => write_content(&full, content),
            None => match std::fs::remove_file(&full) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
                _ => Ok(()),
            },
        };
        written.map_err(|e| format!("failed to write {path}: {e}"))
    }
}

fn describe(
    content: Option<&PathContent>,
    blob: impl FnOnce(&[u8]) -> Result<Oid, git2::Error>,
) -> Result<Option<StoredContent>, String> {
    content
        .map(|content| {
            Ok(StoredContent {
                symlink: content.symlink,
                permissions: content.permissions,
                blob: blob(&content.bytes)
                    .map_err(|e| format!("failed to keep the earlier content: {e}"))?
                    .to_string(),
            })
        })
        .transpose()
}

fn entry_at(tree: Option<&Tree<'_>>, path: &Path) -> Option<(Oid, i32, Option<ObjectType>)> {
    let entry = tree?.get_path(path).ok()?;
    Some((entry.id(), entry.filemode(), entry.kind()))
}

fn not_a_folder_above<'p>(root: &Path, path: &'p Path) -> Option<&'p Path> {
    path.ancestors().skip(1).find(|place| {
        std::fs::symlink_metadata(root.join(place)).is_ok_and(|found| !found.is_dir())
    })
}

fn holds_only(folder: &Path, file: &Path) -> bool {
    let is_folder =
        |place: &Path| std::fs::symlink_metadata(place).is_ok_and(|found| found.is_dir());
    file != folder
        && std::fs::symlink_metadata(file).is_ok()
        && file.starts_with(folder)
        && file
            .ancestors()
            .skip(1)
            .take_while(|place| place.starts_with(folder))
            .all(|place| {
                is_folder(place) && std::fs::read_dir(place).is_ok_and(|found| found.count() == 1)
            })
}

fn remove_empty_folders(place: &Path) -> std::io::Result<()> {
    if !std::fs::symlink_metadata(place).is_ok_and(|found| found.is_dir()) {
        return Ok(());
    }
    for entry in std::fs::read_dir(place)? {
        remove_empty_folders(&entry?.path())?;
    }
    std::fs::remove_dir(place)
}

fn also(error: String, next: Result<(), String>) -> String {
    match next {
        Ok(()) => error,
        Err(next) => format!("{error}. Then it {next}"),
    }
}

fn write_content(path: &Path, content: &PathContent) -> std::io::Result<()> {
    remove_empty_folders(path)?;
    let folder = path.parent().unwrap_or(path);
    std::fs::create_dir_all(folder)?;
    let mut builder = tempfile::Builder::new();
    builder.prefix(".buildmesh-revert-");
    if content.symlink {
        let link = builder.make_in(folder, |place| make_link(&content.bytes, place))?;
        link.persist(path).map_err(|e| e.error)?;
        return Ok(());
    }
    let mut file = builder.tempfile_in(folder)?;
    file.write_all(&content.bytes)?;
    set_permissions(file.as_file(), content.permissions)?;
    file.as_file().sync_all()?;
    file.persist(path).map_err(|e| e.error)?;
    Ok(())
}

#[cfg(unix)]
fn permissions_of(found: &std::fs::Metadata) -> Option<u32> {
    use std::os::unix::fs::PermissionsExt;
    Some(found.permissions().mode() & 0o7777)
}

#[cfg(not(unix))]
fn permissions_of(_found: &std::fs::Metadata) -> Option<u32> {
    None
}

#[cfg(unix)]
fn set_permissions(file: &std::fs::File, permissions: Option<u32>) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    match permissions {
        Some(mode) => file.set_permissions(std::fs::Permissions::from_mode(mode)),
        None => Ok(()),
    }
}

#[cfg(not(unix))]
fn set_permissions(_file: &std::fs::File, _permissions: Option<u32>) -> std::io::Result<()> {
    Ok(())
}

#[cfg(unix)]
fn link_bytes(target: &Path) -> Vec<u8> {
    use std::os::unix::ffi::OsStrExt;
    target.as_os_str().as_bytes().to_vec()
}

#[cfg(not(unix))]
fn link_bytes(target: &Path) -> Vec<u8> {
    target.to_string_lossy().replace('\\', "/").into_bytes()
}

#[cfg(unix)]
fn make_link(target: &[u8], place: &Path) -> std::io::Result<()> {
    use std::os::unix::ffi::OsStrExt;
    std::os::unix::fs::symlink(std::ffi::OsStr::from_bytes(target), place)
}

#[cfg(not(unix))]
fn make_link(target: &[u8], place: &Path) -> std::io::Result<()> {
    let target = String::from_utf8_lossy(target).replace('/', "\\");
    let folder = place.parent().unwrap_or(place);
    if folder.join(&target).is_dir() {
        std::os::windows::fs::symlink_dir(target, place)
    } else {
        std::os::windows::fs::symlink_file(target, place)
    }
}
