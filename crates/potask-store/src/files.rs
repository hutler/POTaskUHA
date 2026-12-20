//! Blobs live under generated IDs. User supplied names never become paths.
use super::Error;
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{ImageFormat, ImageReader, Limits};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs,
    io::{Cursor, Write},
    path::Path,
};
use uuid::Uuid;

const LIMIT: usize = 25 * 1024 * 1024;
fn identifier(id: &str) -> Result<(), Error> {
    if Uuid::parse_str(id).is_ok_and(|v| v.to_string() == id) {
        Ok(())
    } else {
        Err(Error::new("invalid_input", "Некорректный ID вложения"))
    }
}
fn preview(data: &[u8]) -> Option<(&'static str, Vec<u8>)> {
    let format = image::guess_format(data).ok()?;
    let mime = match format {
        ImageFormat::Png => "image/png",
        ImageFormat::Jpeg => "image/jpeg",
        _ => return None,
    };
    let mut reader = ImageReader::with_format(Cursor::new(data), format);
    let mut limits = Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(64 * 1024 * 1024);
    reader.limits(limits);
    let image = reader.decode().ok()?;
    let mut png = Cursor::new(Vec::new());
    image
        .thumbnail(640, 480)
        .write_to(&mut png, ImageFormat::Png)
        .ok()?;
    Some((mime, png.into_inner()))
}
fn publish(dir: &Path, name: &str, data: &[u8]) -> Result<(), Error> {
    let tmp = dir.join(format!("{name}.part"));
    let mut f = fs::File::create_new(&tmp)?;
    f.write_all(data)?;
    f.sync_all()?;
    drop(f);
    fs::rename(tmp, dir.join(name))?;
    Ok(())
}
pub(crate) fn upload(
    root: &Path,
    id: &str,
    name: &str,
    content_base64: &str,
    available_bytes: u64,
) -> Result<Value, Error> {
    identifier(id)?;
    if name.trim().is_empty()
        || name.chars().count() > 240
        || name
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\' | ':'))
        || matches!(name, "." | "..")
    {
        return Err(Error::new("invalid_input", "Укажите имя файла без пути"));
    }
    let large = || Error::new("payload_too_large", "Файл больше 25 МиБ");
    if content_base64.len() > LIMIT.div_ceil(3) * 4 {
        return Err(large());
    }
    let bytes = STANDARD
        .decode(content_base64)
        .map_err(|_| Error::new("invalid_input", "Некорректное содержимое файла"))?;
    if bytes.len() > LIMIT {
        return Err(large());
    }
    if bytes.len() as u64 > available_bytes {
        return Err(Error::new("quota_exceeded", "Превышена квота проекта"));
    }
    let dir = root.join("attachments");
    fs::create_dir_all(&dir)?;
    let preview = preview(&bytes);
    let mime = preview.as_ref().map_or("application/octet-stream", |p| p.0);
    if let Some((_, png)) = &preview {
        publish(&dir, &format!("{id}.png"), png)?
    }
    publish(&dir, id, &bytes)?;
    use sha2::{Digest, Sha256};
    Ok(
        json!({"id":id,"name":name,"mime":mime,"size":bytes.len(),"preview":preview.is_some(),"sha256":format!("{:x}",Sha256::digest(&bytes))}),
    )
}
pub(crate) fn download(
    root: &Path,
    id: &str,
    metadata: &Value,
    preview: bool,
) -> Result<Value, Error> {
    identifier(id)?;
    if preview && metadata["preview"] != true {
        return Err(Error::new("not_found", "Превью недоступно"));
    }
    let file = if preview {
        format!("{id}.png")
    } else {
        id.to_string()
    };
    let bytes = fs::read(root.join("attachments").join(file))?;
    let mime = if preview {
        "image/png"
    } else {
        metadata["mime"]
            .as_str()
            .unwrap_or("application/octet-stream")
    };
    Ok(json!({"name":metadata["name"],"mime":mime,"content_base64":STANDARD.encode(bytes)}))
}
pub(crate) fn cleanup(root: &Path, live: &HashSet<String>) -> Result<(), Error> {
    let dir = root.join("attachments");
    if !dir.exists() {
        return Ok(());
    }
    for f in fs::read_dir(dir)? {
        let f = f?;
        if !f.file_type()?.is_file() {
            continue;
        }
        let name = f.file_name();
        let Some(name) = name.to_str() else { continue };
        let base = name.strip_suffix(".part").unwrap_or(name);
        let id = base.strip_suffix(".png").unwrap_or(base);
        if identifier(id).is_ok() && (!live.contains(id) || base != name) {
            fs::remove_file(f.path())?
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn file_lifecycle() {
        let tmp = tempfile::tempdir().unwrap();
        let id = Uuid::new_v4().to_string();
        let invalid = |name, limit| upload(tmp.path(), &id, name, "YQ==", limit).is_err();
        assert!(invalid("../test", 10));
        assert!(invalid("photo", 0));
        let mut png = Cursor::new(vec![]);
        image::DynamicImage::new_rgb8(4, 4)
            .write_to(&mut png, ImageFormat::Png)
            .unwrap();
        let encoded = STANDARD.encode(png.into_inner());
        let meta = upload(tmp.path(), &id, "фото.png", &encoded, 10000).unwrap();
        assert_eq!(meta["preview"], true);
        cleanup(tmp.path(), &HashSet::from([id.clone()])).unwrap();
        assert_eq!(
            download(tmp.path(), &id, &meta, false).unwrap()["content_base64"],
            encoded
        );
        assert_eq!(
            download(tmp.path(), &id, &meta, true).unwrap()["mime"],
            "image/png"
        );
        cleanup(tmp.path(), &HashSet::new()).unwrap();
        assert!(download(tmp.path(), &id, &meta, false).is_err());
    }
}
