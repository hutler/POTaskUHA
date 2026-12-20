use std::fmt;

#[derive(Debug)]
pub struct Error {
    pub code: String,
    pub message: String,
    pub current_revision: Option<i64>,
}

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn new(code: &str, message: &str) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            current_revision: None,
        }
    }

    pub(crate) fn invalid(message: &str) -> Self {
        Self::new("invalid_input", message)
    }
    pub(crate) fn forbidden() -> Self {
        Self::new("forbidden", "Для этого действия недостаточно прав.")
    }
    pub(crate) fn auth() -> Self {
        Self::new(
            "unauthenticated",
            "Проверьте данные для входа или срок действия ключа.",
        )
    }
    pub(crate) fn missing() -> Self {
        Self::new("not_found", "Объект не найден.")
    }
    pub(crate) fn revision(current: i64) -> Self {
        Self {
            current_revision: Some(current),
            ..Self::new(
                "revision_conflict",
                "Объект уже изменён. Перечитайте текущую версию.",
            )
        }
    }
    pub(crate) fn internal() -> Self {
        Self::new("internal", "Не удалось обработать запрос.")
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}
impl std::error::Error for Error {}

impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        use rusqlite::{Error as SqlError, ErrorCode};
        match &e {
            SqlError::QueryReturnedNoRows => Self::missing(),
            _ => match e.sqlite_error_code() {
                Some(ErrorCode::ConstraintViolation) => Self::new(
                    "already_exists",
                    "Такая запись уже существует или конфликтует со связанной записью.",
                ),
                Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => {
                    Self::new("busy", "Хранилище занято. Повторите запрос позже.")
                }
                _ => Self::internal(),
            },
        }
    }
}

impl From<std::io::Error> for Error {
    fn from(_: std::io::Error) -> Self {
        Self::new("internal", "Не удалось прочитать или сохранить файл.")
    }
}

impl From<serde_json::Error> for Error {
    fn from(_: serde_json::Error) -> Self {
        Self::internal()
    }
}
