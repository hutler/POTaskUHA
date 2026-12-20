use super::*;
use std::io::{self, Write};
use tempfile::{Builder, TempDir};

const MARGIN: u64 = 8 * 1024 * 1024;

pub(super) fn capacity(available: u64, required: u64) -> Result<()> {
    if available < required.saturating_add(MARGIN) {
        return Err(space_error());
    }
    Ok(())
}
pub(super) fn space_error() -> Error {
    Error::new(
        "insufficient_space",
        "Недостаточно места для безопасного копирования.",
    )
}

pub(super) fn io_error(e: io::Error) -> Error {
    if matches!(
        e.kind(),
        io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded
    ) {
        space_error()
    } else {
        Error::new("backup_io", "Не удалось прочитать или записать файл копии.")
    }
}

pub(super) fn dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_dir() && !link(&m))
}

#[cfg(windows)]
fn link(m: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    m.file_attributes() & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT
}

#[cfg(not(windows))]
fn link(m: &fs::Metadata) -> bool {
    m.is_symlink()
}

pub(super) fn regular(path: &Path) -> Result<u64> {
    let m = fs::symlink_metadata(path).map_err(|_| invalid())?;
    if !m.is_file() || link(&m) {
        return Err(invalid());
    }
    Ok(m.len())
}

pub(super) fn copy(from: &Path, to: &Path) -> Result<()> {
    let size = regular(from)?;
    let mut source = File::open(from).map_err(|_| invalid())?;
    let mut destination = File::create_new(to).map_err(io_error)?;
    let written = io::copy(&mut source, &mut destination).map_err(io_error)?;
    if written != size {
        return Err(invalid());
    }
    destination.sync_all().map_err(io_error)?;
    Ok(())
}

pub(super) fn write(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file = File::create_new(path).map_err(io_error)?;
    file.write_all(bytes).map_err(io_error)?;
    file.sync_all().map_err(io_error)?;
    Ok(())
}

pub(super) fn sync_dir(path: &Path) -> Result<()> {
    #[cfg(unix)]
    File::open(path)?.sync_all().map_err(io_error)?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

pub(super) fn temp(path: &Path) -> Result<TempDir> {
    let mut builder = Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    builder
        .prefix(".potask-snapshot-")
        .tempdir_in(path)
        .map_err(io_error)
}

fn occupied() -> Error {
    Error::new(
        "target_not_empty",
        "Укажите новый или пустой каталог без ссылок.",
    )
}

pub(super) fn stage(path: &Path) -> Result<TempDir> {
    if !path.try_exists()? {
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.recursive(true).create(path).map_err(io_error)?;
    }
    if !dir(path) || fs::read_dir(path)?.next().is_some() {
        return Err(occupied());
    }
    temp(path)
}

// Stage inside the caller's empty, private directory to preserve its ACL.
// A snapshot has no manifest until all data is durable. A restored instance
// has no database until the pause marker and referenced files are in place.
pub(super) fn publish(stage: TempDir, target: &Path, last: &str) -> Result<()> {
    for entry in fs::read_dir(target)? {
        if entry?.file_name() != stage.path().file_name().ok_or_else(occupied)? {
            return Err(occupied());
        }
    }
    sync_dir(&stage.path().join(BLOBS))?;
    let first = if last == MANIFEST { DB } else { PAUSE };
    for name in [BLOBS, first, last] {
        let dest = target.join(name);
        if fs::symlink_metadata(&dest).is_ok() {
            return Err(occupied());
        }
        fs::rename(stage.path().join(name), dest).map_err(io_error)?;
        sync_dir(target)?;
    }
    stage.close().map_err(io_error)?;
    sync_dir(target)
}

#[cfg(test)]
mod tests {
    #[test]
    fn rejects_full_volume_and_overflow() {
        assert_eq!(
            super::capacity(1, 2).unwrap_err().code,
            "insufficient_space"
        );
        assert_eq!(
            super::capacity(1024, u64::MAX).unwrap_err().code,
            "insufficient_space"
        );
    }
}
