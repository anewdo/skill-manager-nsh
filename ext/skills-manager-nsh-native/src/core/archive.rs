use std::collections::HashSet;
use std::fs::{OpenOptions, create_dir_all};
use std::io::{Cursor, Read, Write};
use std::path::Path;

use super::error::{AppError, ErrorCode, Result};
use super::skill_path::{PathBudget, safe_relative_path};
use super::sources::common::DownloadObserver;

const MAX_EXTRACTED_BYTES: u64 = 100 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES: usize = 32768;

pub(crate) fn extract_site_archive(
    bytes: &[u8],
    destination: &Path,
    observer: &dyn DownloadObserver,
) -> Result<()> {
    observer.check_cancelled()?;
    if bytes.starts_with(b"PK\x03\x04") || bytes.starts_with(b"PK\x05\x06") {
        extract_zip(bytes, destination, observer)
    } else if bytes.starts_with(b"\x1f\x8b") {
        extract_tar_gz_with_limits(
            bytes,
            destination,
            MAX_EXTRACTED_BYTES,
            MAX_ARCHIVE_ENTRIES,
            observer,
        )
    } else {
        Err(invalid_skill("unsupported skill archive format"))
    }
}

fn extract_tar_gz_with_limits(
    bytes: &[u8],
    destination: &Path,
    max_bytes: u64,
    max_entries: usize,
    observer: &dyn DownloadObserver,
) -> Result<()> {
    // 完整预检包括 gzip 校验尾部，验证成功后再创建文件。
    visit_tar_gz(bytes, None, max_bytes, max_entries, observer)?;
    visit_tar_gz(bytes, Some(destination), max_bytes, max_entries, observer)
}

fn visit_tar_gz(
    bytes: &[u8],
    destination: Option<&Path>,
    max_bytes: u64,
    max_entries: usize,
    observer: &dyn DownloadObserver,
) -> Result<()> {
    // 除文件正文外，为每项的 header、对齐及归档尾部预留有限空间。
    let raw_limit = max_bytes + max_entries as u64 * 1024 + 1024;
    let mut reader = flate2::bufread::GzDecoder::new(bytes).take(raw_limit);
    let mut archive = tar::Archive::new(&mut reader);
    let mut paths = PathBudget::default();
    let mut seen = HashSet::new();
    let mut files = HashSet::new();
    let mut directories = HashSet::new();
    let mut remaining = max_bytes;
    let mut expected_end = 0;
    // raw 模式避免 GNU/PAX 扩展在验证大小前分配正文或改写路径。
    for (index, entry) in archive.entries().map_err(tar_error)?.raw(true).enumerate() {
        observer.check_cancelled()?;
        if index >= max_entries {
            return Err(invalid_skill("archive contains too many entries"));
        }
        let mut entry = entry.map_err(tar_error)?;
        let kind = entry.header().entry_type();
        if !kind.is_file() && !kind.is_dir() {
            return Err(AppError::unsafe_path(
                "archive contains a link, special file or unsupported metadata",
            ));
        }
        let size = entry.size();
        if size > remaining || (kind.is_dir() && size != 0) {
            return Err(invalid_skill("archive exceeds extraction size limit"));
        }
        expected_end = entry.raw_file_position() + size.div_ceil(512) * 512;
        let raw_name = entry.path_bytes();
        let mut name = std::str::from_utf8(&raw_name)
            .map_err(|_| AppError::unsafe_path("archive path is not UTF-8"))?;
        while let Some(relative) = name.strip_prefix("./") {
            name = relative;
        }
        if kind.is_dir() {
            if name == "." || (name.is_empty() && raw_name.starts_with(b"./")) {
                continue;
            }
            name = name.trim_end_matches('/');
        }
        paths.add(name)?;
        let key = name.to_lowercase();
        if !seen.insert(key.clone()) {
            return Err(invalid_skill("archive contains duplicate paths"));
        }
        if !kind.is_dir() && directories.contains(&key) {
            return Err(invalid_skill("archive contains conflicting paths"));
        }
        let mut ancestor = key.as_str();
        while let Some((parent, _)) = ancestor.rsplit_once('/') {
            if files.contains(parent) {
                return Err(invalid_skill("archive contains conflicting paths"));
            }
            directories.insert(parent.to_owned());
            ancestor = parent;
        }
        if kind.is_dir() {
            directories.insert(key);
        } else {
            files.insert(key);
        }
        if kind.is_dir() {
            if let Some(destination) = destination {
                create_dir_all(destination.join(safe_relative_path(name)?))?;
            }
            continue;
        }
        let written = if let Some(destination) = destination {
            let target = destination.join(safe_relative_path(name)?);
            if let Some(parent) = target.parent() {
                create_dir_all(parent)?;
            }
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(target)?;
            copy_with_cancel(&mut entry, &mut file, size, observer)?
        } else {
            copy_with_cancel(&mut entry, &mut std::io::sink(), size, observer).map_err(|error| {
                match error.code {
                    ErrorCode::Io => tar_error(error),
                    _ => error,
                }
            })?
        };
        if written != size {
            return Err(invalid_skill("archive contains a truncated file"));
        }
        remaining -= written;
    }
    if raw_limit - reader.limit() != expected_end + 512 {
        return Err(invalid_skill("archive is missing its end marker"));
    }
    let mut tail_bytes = 0;
    let mut buffer = [0u8; 64 * 1024];
    loop {
        observer.check_cancelled()?;
        let read = reader.read(&mut buffer).map_err(tar_error)?;
        if read == 0 {
            break;
        }
        if buffer[..read].iter().any(|byte| *byte != 0) {
            return Err(invalid_skill("archive contains data after its end marker"));
        }
        tail_bytes += read;
    }
    let mut decoder = reader.into_inner();
    if decoder.read(&mut buffer[..1]).map_err(tar_error)? != 0 {
        return Err(invalid_skill("archive exceeds extraction size limit"));
    }
    if tail_bytes < 512 || !decoder.get_ref().is_empty() {
        return Err(invalid_skill("archive has an invalid trailer"));
    }
    Ok(())
}

fn tar_error(error: impl std::fmt::Display) -> AppError {
    invalid_skill(format!("invalid skill archive: {error}"))
}

pub(crate) fn extract_zip(
    bytes: &[u8],
    destination: &Path,
    observer: &dyn DownloadObserver,
) -> Result<()> {
    extract_zip_with_limits(
        bytes,
        destination,
        MAX_EXTRACTED_BYTES,
        MAX_ARCHIVE_ENTRIES,
        observer,
    )
}

fn extract_zip_with_limits(
    bytes: &[u8],
    destination: &Path,
    max_bytes: u64,
    max_entries: usize,
    observer: &dyn DownloadObserver,
) -> Result<()> {
    reject_duplicate_archive_entries(bytes)?;
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).map_err(zip_error)?;
    if archive.len() > max_entries {
        return Err(invalid_skill("archive contains too many entries"));
    }

    let mut declared_bytes = 0u64;
    let mut paths = PathBudget::default();
    let mut seen = HashSet::new();
    for index in 0..archive.len() {
        observer.check_cancelled()?;
        let entry = archive.by_index(index).map_err(zip_error)?;
        let name = entry.name().trim_end_matches('/');
        paths.add(name)?;
        if !seen.insert(name.to_owned()) {
            return Err(invalid_skill("archive contains duplicate paths"));
        }
        if let Some(mode) = entry.unix_mode() {
            let kind = mode & 0o170000;
            if kind != 0 && kind != 0o100000 && kind != 0o040000 {
                return Err(AppError::unsafe_path(
                    "archive contains a link or special file",
                ));
            }
        }
        declared_bytes = declared_bytes
            .checked_add(entry.size())
            .ok_or_else(|| invalid_skill("archive size overflow"))?;
        if declared_bytes > max_bytes {
            return Err(invalid_skill("archive exceeds extraction size limit"));
        }
    }

    let mut remaining = max_bytes;
    for index in 0..archive.len() {
        observer.check_cancelled()?;
        let mut entry = archive.by_index(index).map_err(zip_error)?;
        let relative = safe_relative_path(entry.name().trim_end_matches('/'))?;
        let target = destination.join(relative);
        if entry.is_dir() {
            create_dir_all(target)?;
            continue;
        }
        if let Some(parent) = target.parent() {
            create_dir_all(parent)?;
        }
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(target)?;
        let written = copy_with_cancel(&mut entry, &mut file, remaining, observer)?;
        remaining -= written;
        let mut extra = [0u8; 1];
        if entry.read(&mut extra)? != 0 {
            return Err(invalid_skill("archive exceeds extraction size limit"));
        }
    }
    Ok(())
}

/// Copies one archive entry block by block, so cancelling does not wait for a
/// whole file to be written.
fn copy_with_cancel(
    reader: &mut impl Read,
    writer: &mut impl Write,
    limit: u64,
    observer: &dyn DownloadObserver,
) -> Result<u64> {
    let mut buffer = [0u8; 64 * 1024];
    let mut remaining = limit;
    let mut written = 0u64;
    while remaining > 0 {
        observer.check_cancelled()?;
        let want = buffer.len().min(remaining as usize);
        let read = reader.read(&mut buffer[..want])?;
        if read == 0 {
            break;
        }
        writer.write_all(&buffer[..read])?;
        remaining -= read as u64;
        written += read as u64;
    }
    Ok(written)
}

fn reject_duplicate_archive_entries(bytes: &[u8]) -> Result<()> {
    const EOCD_LEN: usize = 22;
    const CENTRAL_HEADER_LEN: usize = 46;
    let Some(eocd) = (0..=bytes.len().saturating_sub(EOCD_LEN))
        .rev()
        .find(|offset| {
            bytes.get(*offset..*offset + 4) == Some(b"PK\x05\x06")
                && u16_at(bytes, *offset + 20).is_some_and(|comment_len| {
                    *offset + EOCD_LEN + comment_len as usize == bytes.len()
                })
        })
    else {
        return Ok(());
    };
    let entries = u16_at(bytes, eocd + 10)
        .ok_or_else(|| invalid_skill("archive has a truncated directory"))?;
    let central_size = u32_at(bytes, eocd + 12)
        .ok_or_else(|| invalid_skill("archive has a truncated directory"))?
        as usize;
    let central_offset = u32_at(bytes, eocd + 16)
        .ok_or_else(|| invalid_skill("archive has a truncated directory"))?
        as usize;
    if u16_at(bytes, eocd + 4) != Some(0)
        || u16_at(bytes, eocd + 6) != Some(0)
        || u16_at(bytes, eocd + 8) != Some(entries)
        || entries == u16::MAX
        || central_size == u32::MAX as usize
        || central_offset == u32::MAX as usize
    {
        return Err(invalid_skill(
            "multi-disk and ZIP64 skill archives are not supported",
        ));
    }
    let central_end = central_offset
        .checked_add(central_size)
        .filter(|end| *end <= eocd)
        .ok_or_else(|| invalid_skill("archive directory is out of bounds"))?;
    let mut cursor = central_offset;
    let mut seen = HashSet::new();
    for _ in 0..entries {
        if bytes.get(cursor..cursor + 4) != Some(b"PK\x01\x02") {
            return Err(invalid_skill("archive has an invalid central directory"));
        }
        let name_len = u16_at(bytes, cursor + 28)
            .ok_or_else(|| invalid_skill("archive has a truncated entry"))?
            as usize;
        let extra_len = u16_at(bytes, cursor + 30)
            .ok_or_else(|| invalid_skill("archive has a truncated entry"))?
            as usize;
        let comment_len = u16_at(bytes, cursor + 32)
            .ok_or_else(|| invalid_skill("archive has a truncated entry"))?
            as usize;
        let name_start = cursor + CENTRAL_HEADER_LEN;
        let name_end = name_start
            .checked_add(name_len)
            .filter(|end| *end <= central_end)
            .ok_or_else(|| invalid_skill("archive entry name is out of bounds"))?;
        let mut name = &bytes[name_start..name_end];
        while name.last() == Some(&b'/') {
            name = &name[..name.len() - 1];
        }
        if !seen.insert(name.to_vec()) {
            return Err(invalid_skill("archive contains duplicate paths"));
        }
        cursor = name_end
            .checked_add(extra_len)
            .and_then(|end| end.checked_add(comment_len))
            .filter(|end| *end <= central_end)
            .ok_or_else(|| invalid_skill("archive entry is out of bounds"))?;
    }
    Ok(())
}

fn u16_at(bytes: &[u8], offset: usize) -> Option<u16> {
    Some(u16::from_le_bytes(
        bytes.get(offset..offset + 2)?.try_into().ok()?,
    ))
}

fn u32_at(bytes: &[u8], offset: usize) -> Option<u32> {
    Some(u32::from_le_bytes(
        bytes.get(offset..offset + 4)?.try_into().ok()?,
    ))
}

fn invalid_skill(message: impl Into<String>) -> AppError {
    AppError::new(ErrorCode::InvalidSkill, message)
}

fn zip_error(error: zip::result::ZipError) -> AppError {
    invalid_skill(format!("invalid skill archive: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::skill_path::{MAX_PATH_BYTES, MAX_PATH_DEPTH};
    use crate::core::sources::common::SilentObserver;
    use crate::core::test_support::TempDir;
    use zip::write::SimpleFileOptions;

    fn archive(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (name, bytes) in entries {
            writer
                .start_file(
                    *name,
                    SimpleFileOptions::default()
                        .compression_method(zip::CompressionMethod::Deflated),
                )
                .unwrap();
            writer.write_all(bytes).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    fn tar_bytes(entries: &[(&str, u8, &[u8])]) -> Vec<u8> {
        let mut builder = tar::Builder::new(Vec::new());
        for (name, kind, bytes) in entries {
            let mut header = tar::Header::new_ustar();
            header.as_mut_bytes()[..name.len()].copy_from_slice(name.as_bytes());
            header.set_mode(0o644);
            header.set_size(bytes.len() as u64);
            header.set_entry_type(tar::EntryType::new(*kind));
            header.set_cksum();
            builder.append(&header, *bytes).unwrap();
        }
        builder.into_inner().unwrap()
    }

    fn gzip(bytes: &[u8]) -> Vec<u8> {
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        encoder.write_all(bytes).unwrap();
        encoder.finish().unwrap()
    }

    #[test]
    fn detects_site_archives_by_contents_and_extracts_tar_root_paths() {
        let entries = [
            ("./", b'5', b"".as_slice()),
            ("./SKILL.md", b'0', b"skill"),
            ("./references/", b'5', b""),
            ("./references/guide.md", b'0', b"guide"),
        ];
        let bytes = gzip(&tar_bytes(&entries));
        let temp = TempDir::new();
        extract_tar_gz_with_limits(&bytes, temp.path(), 10, 4, &SilentObserver).unwrap();
        assert_eq!(
            std::fs::read(temp.path().join("SKILL.md")).unwrap(),
            b"skill"
        );
        assert_eq!(
            std::fs::read(temp.path().join("references/guide.md")).unwrap(),
            b"guide"
        );
        for bytes in [bytes, archive(&[("SKILL.md", b"skill")])] {
            let temp = TempDir::new();
            extract_site_archive(&bytes, temp.path(), &SilentObserver).unwrap();
            assert!(temp.path().join("SKILL.md").is_file());
        }
        let temp = TempDir::new();
        assert!(extract_site_archive(b"not an archive", temp.path(), &SilentObserver).is_err());
    }

    #[test]
    fn rejects_unsafe_tar_paths_metadata_and_collisions_before_writing() {
        for name in [
            "../escaped",
            "./../escaped",
            "/escaped",
            "nested/../../escaped",
            "C:/escaped",
            "nested\\escaped",
            "nested/./escaped",
            "nested//escaped",
            "NUL.md",
            "trailing.",
        ] {
            let bytes = gzip(&tar_bytes(&[
                ("SKILL.md", b'0', b"skill"),
                (name, b'0', b"bad"),
            ]));
            let temp = TempDir::new();
            assert!(
                extract_site_archive(&bytes, temp.path(), &SilentObserver).is_err(),
                "{name}"
            );
            assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 0);
        }
        for kind in *b"123467SLKxg" {
            let bytes = gzip(&tar_bytes(&[
                ("SKILL.md", b'0', b"skill"),
                ("other", kind, b""),
            ]));
            let temp = TempDir::new();
            assert!(
                extract_site_archive(&bytes, temp.path(), &SilentObserver).is_err(),
                "{kind}"
            );
            assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 0);
        }
        for entries in [
            vec![
                ("SKILL.md", b'0', b"a".as_slice()),
                ("./SKILL.md", b'0', b"b"),
            ],
            vec![
                ("SKILL.md", b'0', b"a".as_slice()),
                ("skill.md", b'0', b"b"),
            ],
            vec![("ref", b'0', b"a".as_slice()), ("ref/guide.md", b'0', b"b")],
            vec![("ref/guide.md", b'0', b"a".as_slice()), ("ref", b'0', b"b")],
            vec![("ref/", b'5', b"".as_slice()), ("REF", b'0', b"b")],
            vec![("/", b'5', b"".as_slice())],
            vec![("directory/", b'5', b"unexpected".as_slice())],
        ] {
            let temp = TempDir::new();
            let bytes = gzip(&tar_bytes(&entries));
            assert!(extract_site_archive(&bytes, temp.path(), &SilentObserver).is_err());
            assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 0);
        }
    }

    #[test]
    fn rejects_truncated_corrupt_and_over_budget_tar_gzip_before_writing() {
        let raw = tar_bytes(&[("SKILL.md", b'0', &[b'a'; 8192])]);
        let valid = gzip(&raw);
        let mut bad_crc = valid.clone();
        let crc_offset = bad_crc.len() - 8;
        bad_crc[crc_offset] ^= 1;
        let mut bad_size = valid.clone();
        let size_offset = bad_size.len() - 4;
        bad_size[size_offset] ^= 1;
        let mut trailing = valid.clone();
        trailing.push(0);
        let mut concatenated = valid.clone();
        concatenated.extend_from_slice(&valid);
        let mut bad_header = raw.clone();
        bad_header[10] ^= 1;
        let mut bad_tail = raw.clone();
        *bad_tail.last_mut().unwrap() = 1;
        let mut huge_tail = raw.clone();
        huge_tail.resize(1024 * 1024, 0);
        for bytes in [
            valid[..valid.len() - 1].to_vec(),
            valid[..valid.len() / 2].to_vec(),
            bad_crc,
            bad_size,
            trailing,
            concatenated,
            gzip(&bad_header),
            gzip(&raw[..raw.len() - 512]),
            gzip(&raw[..512 + 8192]),
            gzip(&raw[..1024]),
            gzip(&bad_tail),
            gzip(&huge_tail),
        ] {
            let temp = TempDir::new();
            assert!(
                extract_tar_gz_with_limits(&bytes, temp.path(), 8192, 1, &SilentObserver).is_err()
            );
            assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 0);
        }
        for (max_bytes, max_entries) in [(8191, 1), (8192, 0)] {
            let temp = TempDir::new();
            assert!(
                extract_tar_gz_with_limits(
                    &valid,
                    temp.path(),
                    max_bytes,
                    max_entries,
                    &SilentObserver
                )
                .is_err()
            );
            assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 0);
        }
    }

    #[test]
    fn cancels_tar_gzip_during_preflight_and_preserves_existing_files() {
        use std::cell::Cell;

        struct CancelObserver(Cell<usize>);
        impl DownloadObserver for CancelObserver {
            fn check_cancelled(&self) -> Result<()> {
                let remaining = self.0.get();
                if remaining == 0 {
                    return Err(AppError::new(ErrorCode::Cancelled, "operation cancelled"));
                }
                self.0.set(remaining - 1);
                Ok(())
            }

            fn report(&self, _: super::super::sources::common::DownloadProgress) -> Result<()> {
                self.check_cancelled()
            }
        }
        let bytes = gzip(&tar_bytes(&[("SKILL.md", b'0', &[b'a'; 256 * 1024])]));
        let temp = TempDir::new();
        let error =
            extract_site_archive(&bytes, temp.path(), &CancelObserver(Cell::new(3))).unwrap_err();
        assert_eq!(error.code, ErrorCode::Cancelled);
        assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 0);

        std::fs::write(temp.path().join("SKILL.md"), b"existing").unwrap();
        assert!(extract_site_archive(&bytes, temp.path(), &SilentObserver).is_err());
        assert_eq!(
            std::fs::read(temp.path().join("SKILL.md")).unwrap(),
            b"existing"
        );
    }

    #[test]
    fn cancels_tar_gzip_while_writing_an_entry() {
        struct CancelObserver(std::path::PathBuf);
        impl DownloadObserver for CancelObserver {
            fn check_cancelled(&self) -> Result<()> {
                if std::fs::metadata(&self.0).is_ok_and(|metadata| metadata.len() > 0) {
                    return Err(AppError::new(ErrorCode::Cancelled, "operation cancelled"));
                }
                Ok(())
            }

            fn report(&self, _: super::super::sources::common::DownloadProgress) -> Result<()> {
                self.check_cancelled()
            }
        }
        let bytes = gzip(&tar_bytes(&[("SKILL.md", b'0', &[b'a'; 256 * 1024])]));
        let temp = TempDir::new();
        let target = temp.path().join("SKILL.md");
        let error =
            extract_site_archive(&bytes, temp.path(), &CancelObserver(target.clone())).unwrap_err();
        assert_eq!(error.code, ErrorCode::Cancelled);
        assert!((1..=64 * 1024).contains(&std::fs::metadata(target).unwrap().len()));
    }

    #[test]
    fn extracts_valid_bundle_at_exact_byte_limit() {
        let bytes = archive(&[("SKILL.md", b"skill"), ("references/guide.md", b"guide")]);
        let temp = TempDir::new();
        extract_zip_with_limits(&bytes, temp.path(), 10, 2, &SilentObserver).unwrap();
        assert_eq!(
            std::fs::read(temp.path().join("references/guide.md")).unwrap(),
            b"guide"
        );
    }

    #[test]
    fn rejects_traversal_links_and_duplicates_before_writing() {
        for name in [
            "../escaped",
            "/escaped",
            "nested/../../escaped",
            "C:/escaped",
            "nested\\escaped",
            "./escaped",
        ] {
            let bytes = archive(&[("SKILL.md", b"skill"), (name, b"bad")]);
            let temp = TempDir::new();
            assert!(
                extract_zip(&bytes, temp.path(), &SilentObserver).is_err(),
                "{name}"
            );
            assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 0);
        }

        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        writer
            .add_symlink("linked", "../escaped", SimpleFileOptions::default())
            .unwrap();
        let bytes = writer.finish().unwrap().into_inner();
        let temp = TempDir::new();
        assert!(extract_zip(&bytes, temp.path(), &SilentObserver).is_err());
        assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 0);

        let mut bytes = archive(&[("SKILL.md", b"one"), ("OTHER.md", b"two")]);
        for index in 0..=bytes.len() - b"OTHER.md".len() {
            if &bytes[index..index + b"OTHER.md".len()] == b"OTHER.md" {
                bytes[index..index + b"OTHER.md".len()].copy_from_slice(b"SKILL.md");
            }
        }
        let temp = TempDir::new();
        assert!(extract_zip(&bytes, temp.path(), &SilentObserver).is_err());
        assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 0);
    }

    #[test]
    fn rejects_expansion_entry_count_and_path_budgets() {
        let bytes = archive(&[
            ("SKILL.md", &[b'a'; 4096]),
            ("references/guide.md", &[b'b'; 4096]),
        ]);
        for (max_bytes, max_entries) in [(8191, 2), (8192, 1)] {
            let temp = TempDir::new();
            assert!(
                extract_zip_with_limits(
                    &bytes,
                    temp.path(),
                    max_bytes,
                    max_entries,
                    &SilentObserver
                )
                .is_err()
            );
            assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 0);
        }

        let long = "a".repeat(MAX_PATH_BYTES + 1);
        let deep = format!("{}SKILL.md", "a/".repeat(MAX_PATH_DEPTH));
        for name in [long, deep] {
            let bytes = archive(&[("SKILL.md", b"skill"), (&name, b"bad")]);
            let temp = TempDir::new();
            assert!(extract_zip(&bytes, temp.path(), &SilentObserver).is_err());
            assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 0);
        }
    }

    #[test]
    fn refuses_existing_files_and_file_directory_collisions() {
        let bytes = archive(&[("SKILL.md", b"second")]);
        let temp = TempDir::new();
        std::fs::write(temp.path().join("SKILL.md"), b"first").unwrap();
        assert!(extract_zip(&bytes, temp.path(), &SilentObserver).is_err());
        assert_eq!(
            std::fs::read(temp.path().join("SKILL.md")).unwrap(),
            b"first"
        );

        for entries in [
            vec![("reference", b"a".as_slice()), ("reference/guide.md", b"b")],
            vec![("reference/guide.md", b"a".as_slice()), ("reference", b"b")],
        ] {
            let temp = TempDir::new();
            assert!(extract_zip(&archive(&entries), temp.path(), &SilentObserver).is_err());
        }
    }

    #[test]
    fn understated_entry_size_cannot_write_past_the_limit() {
        let mut bytes = archive(&[("SKILL.md", &vec![b'a'; 1_000_000])]);
        let local = bytes.windows(4).position(|w| w == b"PK\x03\x04").unwrap();
        bytes[local + 22..local + 26].copy_from_slice(&10u32.to_le_bytes());
        let central = bytes.windows(4).position(|w| w == b"PK\x01\x02").unwrap();
        bytes[central + 24..central + 28].copy_from_slice(&10u32.to_le_bytes());
        let temp = TempDir::new();
        assert!(extract_zip_with_limits(&bytes, temp.path(), 100, 10, &SilentObserver).is_err());
        let written = std::fs::metadata(temp.path().join("SKILL.md"))
            .map(|metadata| metadata.len())
            .unwrap_or(0);
        assert!(written <= 100);
    }
}
