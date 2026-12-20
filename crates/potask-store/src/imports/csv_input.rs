//! Decode the Jira export as data, never evaluate formula-like values.
use super::*;
use csv::{ReaderBuilder, StringRecord};

const COLUMNS: [(&str, &str); 11] = [
    ("id", "Issue id"),
    ("key", "Issue key"),
    ("title", "Summary"),
    ("type", "Issue Type"),
    ("status", "Status"),
    ("description", "Description"),
    ("priority", "Priority"),
    ("parent", "Parent id"),
    ("assignee", "Assignee"),
    ("version", "Fix Version/s"),
    ("blocks", "Blocks"),
];

fn normalize(s: &str) -> String {
    s.trim().to_lowercase()
}

fn columns(mapping: &Value, headers: &StringRecord) -> Result<HashMap<&'static str, usize>> {
    let mut input = HashMap::new();
    if headers.len() > 256 {
        return Err(too_large());
    }
    for (i, s) in headers.iter().enumerate() {
        if s.trim().is_empty() || input.insert(normalize(s), i).is_some() {
            return Err(Error::invalid(
                "Заголовки CSV должны быть непустыми и уникальными.",
            ));
        }
    }
    let mut found = HashMap::new();
    for (field, default) in COLUMNS {
        let required = matches!(field, "id" | "key" | "title");
        let custom = mapping["columns"].get(field);
        if !required && custom.is_some_and(Value::is_null) {
            continue;
        }
        let header = match custom {
            None => default,
            Some(v) => v
                .as_str()
                .ok_or_else(|| Error::invalid("Некорректная карта колонок."))?,
        };
        if let Some(i) = input.get(&normalize(header)) {
            if found.values().any(|j| j == i) {
                return Err(Error::invalid("Одна колонка назначена нескольким полям."));
            }
            found.insert(field, *i);
        } else if required || custom.is_some() {
            return Err(Error::invalid(&format!("Не найдена колонка для {field}.")));
        }
    }
    Ok(found)
}

fn translate(mapping: &Value, group: &str, raw: &str) -> Option<String> {
    if let Some(custom) = mapping[group].get(raw) {
        return custom.as_str().map(str::to_owned);
    }
    let value = normalize(raw);
    let canonical = match (group, value.as_str()) {
        ("types", "sub-task" | "subtask") => "subtask",
        ("types", "story") => "story",
        ("types", "epic") => "epic",
        ("types", "task") => "task",
        ("types", "bug") => "bug",
        ("statuses", "open" | "to do" | "todo") => "todo",
        ("statuses", "in progress" | "in_progress") => "in_progress",
        ("statuses", "in review" | "in_review") => "in_review",
        ("statuses", "done" | "closed" | "resolved") => "done",
        ("priorities", "highest" | "high") => "high",
        ("priorities", "medium" | "normal") => "medium",
        ("priorities", "low" | "lowest") => "low",
        _ => return None,
    };
    Some(canonical.to_owned())
}

fn validate(mapping: &Value) -> Result<u8> {
    let obj = mapping
        .as_object()
        .ok_or_else(|| Error::invalid("Карта должна быть объектом JSON."))?;
    for (group, values) in obj {
        if group == "delimiter" {
            continue;
        }
        let fields = values
            .as_object()
            .ok_or_else(|| Error::invalid("Ожидается объект сопоставлений."))?;
        if !matches!(
            group.as_str(),
            "columns" | "people" | "types" | "statuses" | "priorities"
        ) {
            return Err(Error::invalid("Неизвестный раздел карты."));
        }
        for (k, v) in fields {
            let value = v.as_str().unwrap_or("");
            let ok = match group.as_str() {
                "columns" => {
                    COLUMNS.iter().any(|(key, _)| key == k)
                        && (v.is_null() || !value.trim().is_empty())
                }
                "people" => v.is_null() || !value.trim().is_empty(),
                "types" => potask_domain::TASK_TYPES.contains(&value),
                "statuses" => matches!(value, "todo" | "in_progress" | "in_review" | "done"),
                "priorities" => matches!(value, "high" | "medium" | "low"),
                _ => false,
            };
            if !ok || k.trim().is_empty() {
                return Err(Error::invalid(&format!("Проверьте раздел карты {group}.")));
            }
        }
    }
    match mapping.get("delimiter") {
        None => Ok(b','),
        Some(v) if v == "," => Ok(b','),
        Some(v) if v == ";" => Ok(b';'),
        _ => Err(Error::invalid(
            "Допустимы разделители запятая и точка с запятой.",
        )),
    }
}

fn record(
    row: &mut Row,
    raw: &StringRecord,
    cols: &HashMap<&str, usize>,
    mapping: &Value,
    members: &HashSet<String>,
) -> Result<()> {
    let get = |key: &str| cols.get(key).and_then(|i| raw.get(*i)).unwrap_or("");
    if row.external_id.is_empty()
        || row.external_id.len() > 128
        || row.external_id.chars().any(char::is_control)
    {
        return Err(Error::invalid("Отсутствует или недопустим внешний ID."));
    }
    let key = row.old_key.split_once('-');
    if row.old_key.len() > 128
        || !key.is_some_and(|(prefix, n)| {
            prefix.starts_with(|c: char| c.is_ascii_alphabetic())
                && prefix
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'_')
                && !n.is_empty()
                && n.bytes().all(|c| c.is_ascii_digit())
        })
    {
        return Err(Error::invalid(
            "Укажите прежний ключ Jira, например OLD-17.",
        ));
    }
    let title = get("title").trim();
    if title.is_empty() || title.chars().count() > 240 {
        return Err(Error::invalid(
            "Нужен заголовок длиной от 1 до 240 символов.",
        ));
    }
    row.fields["title"] = json!(title);
    row.fields["old_key"] = json!(row.old_key);
    for (field, group, label) in [
        ("type", "types", "тип"),
        ("status", "statuses", "статус"),
        ("priority", "priorities", "приоритет"),
    ] {
        let value = get(field).trim();
        if !value.is_empty() {
            row.fields[field] = json!(
                translate(mapping, group, value).ok_or_else(|| Error::invalid(&format!(
                    "Неизвестный {label}. Уточните карту."
                )))?
            );
        }
    }
    for (field, max) in [("description", 65536), ("version", 256)] {
        if !cols.contains_key(field) {
            continue;
        }
        let value = get(field);
        if value.len() > max {
            return Err(Error::invalid(&format!("Слишком длинное поле {field}.")));
        }
        row.fields[field] = if value.is_empty() {
            Value::Null
        } else {
            json!(value)
        };
    }
    if cols.contains_key("assignee") {
        let name = get("assignee").trim();
        if name.is_empty() {
            row.fields["assignee_id"] = Value::Null
        } else {
            match mapping["people"].get(name) {
                Some(Value::Null) => row.fields["assignee_id"] = Value::Null,
                Some(Value::String(id)) if members.contains(id) => {
                    row.fields["assignee_id"] = json!(id)
                }
                _ => {
                    return Err(Error::invalid(
                        "Не сопоставлен исполнитель. Выберите участника или null в people.",
                    ));
                }
            }
        }
    }
    if cols.contains_key("parent") {
        let parent = get("parent").trim();
        row.fields["parent_id"] = if parent.is_empty() {
            Value::Null
        } else {
            json!(parent)
        };
    }
    if cols.contains_key("blocks") {
        let refs = get("blocks")
            .split('|')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect::<BTreeSet<_>>();
        row.fields["blocks"] = json!(refs);
    }
    Ok(())
}

// Reject malformed quoting and oversized records before allocating a
// StringRecord. Keep physical line numbers across CRLF and multiline cells.
fn layout(source: &str, delimiter: u8) -> Result<Vec<u64>> {
    let mut bytes = source.bytes().peekable();
    let mut lines = Vec::new();
    let (mut physical, mut columns) = (1_u64, 1);
    let (mut start, mut quoted, mut closed) = (true, false, false);
    let invalid = |n| Error::invalid(&format!("Проверьте кавычки CSV в строке {n}."));
    while let Some(c) = bytes.next() {
        if matches!(c, b'\r' | b'\n') {
            if c == b'\r' {
                bytes.next_if_eq(&b'\n');
            }
            physical += 1;
            if !quoted {
                (columns, start, closed) = (1, true, false);
            }
            continue;
        }
        if start && columns == 1 {
            if lines.len() > MAX_ROWS {
                return Err(too_large());
            }
            lines.push(physical);
        }
        if quoted {
            if c == b'"' && bytes.next_if_eq(&b'"').is_none() {
                (quoted, closed) = (false, true);
            }
        } else if c == delimiter {
            columns += 1;
            if columns > 256 {
                return Err(too_large());
            }
            (start, closed) = (true, false);
        } else if closed || (c == b'"' && !start) {
            return Err(invalid(physical));
        } else {
            start = false;
            quoted = c == b'"';
        }
    }
    if quoted {
        return Err(invalid(*lines.last().unwrap_or(&physical)));
    }
    Ok(lines)
}

pub(super) fn read(
    body: &str,
    mapping: &Value,
    members: &HashSet<String>,
) -> Result<(Vec<Row>, Vec<String>)> {
    let delimiter = validate(mapping)?;
    let source = body.strip_prefix('\u{feff}').unwrap_or(body);
    if source.contains('\0') {
        return Err(Error::invalid("CSV содержит недопустимый нулевой байт."));
    }
    let lines = layout(source, delimiter)?;
    let mut csv = ReaderBuilder::new()
        .delimiter(delimiter)
        .flexible(true)
        .from_reader(source.as_bytes());
    let headers = csv
        .headers()
        .map_err(|_| Error::invalid("Не удалось прочитать заголовок CSV."))?
        .clone();
    let cols = columns(mapping, &headers)?;
    let ignored = headers
        .iter()
        .enumerate()
        .filter(|(i, _)| !cols.values().any(|n| i == n))
        .map(|(_, s)| s.to_owned())
        .collect();
    let mut rows = Vec::new();
    let mut ids = HashSet::new();
    let mut keys = HashSet::new();
    for item in csv.records() {
        let raw = item.map_err(|_| Error::invalid("Не удалось прочитать строку CSV."))?;
        if rows.len() >= MAX_ROWS || raw.len() > 256 {
            return Err(too_large());
        }
        let get = |k: &str| raw.get(cols[k]).unwrap_or("").trim();
        let mut row = Row {
            line: *lines.get(rows.len() + 1).ok_or_else(Error::internal)?,
            external_id: get("id").to_owned(),
            old_key: get("key").to_ascii_uppercase(),
            title: get("title").chars().take(240).collect(),
            fields: json!({}),
            task: uid(),
            ..Row::default()
        };
        if raw.len() != headers.len() {
            row.reject("Число полей отличается от заголовка.")
        } else if let Err(e) = record(&mut row, &raw, &cols, mapping, members) {
            row.reject(&e.message)
        } else if !ids.insert(row.external_id.clone()) {
            row.reject("Повтор внешнего ID.")
        } else if !keys.insert(row.old_key.clone()) {
            row.reject("Коллизия прежнего ключа.")
        }
        rows.push(row);
    }
    if rows.is_empty() {
        return Err(Error::invalid("В CSV нет записей."));
    }
    Ok((rows, ignored))
}
