# Рабочий контракт M0–M2

База `/api/v1`. Общие правила из [PROTOCOL](PROTOCOL.md). Успех HTTP 200 или 201 с `{schema_version:1,request_id,data}`. Ошибка `{schema_version:1,request_id,error:{code,message,current_revision?}}`. Коллекции в data всегда `{items:[...]}`. Остальные ответы в data — объект. ID непрозрачные строки, ревизия целое число, время UTC. Входные имена как ниже, ? обозначает необязательные поля.

Аутентификация Bearer или защищённая сессионная cookie. Браузер посылает `X-Potask: 1` при всех изменениях. Сервер проверяет Origin браузера. Все POST/PATCH/DELETE кроме auth.* требуют `Idempotency-Key` (UUID). Обязательная ревизия обозначена rev и передаётся заголовком `If-Match: "7"`. В CLI или MCP это `idempotency_key` и `expected_revision` в JSON. Внутренние ID для `/projects/{project_id}` обозначены P, для `P/tasks/{task_id}` обозначены T. Для task_id годится также ключ TIDE-1.

## Сеанс

| Операция | Метод и путь | Вход | Выход data |
| --- | --- | --- | --- |
| auth.activate | POST /auth/activate | code, username, password | как auth.login |
| auth.login | POST /auth/login | username, password | token, user_id, username (в браузере token только в cookie) |
| auth.logout | POST /auth/logout | — | ok |
| whoami | GET /whoami | — | user_id, username, kind (human/agent), admin (bool), owner_id? |
| capabilities | GET /capabilities | project_id? | operations (массив строк) |
| project.list | GET /projects | — | items из Project |
| project.create | POST /projects | key, name, demo? (bool) | Project |
| project.update | PATCH P | rev, archived (bool) | Project |
| team.list | GET P/teams | — | items из Team |
| team.create | POST P/teams | name | Team |
| member.list | GET P/members | — | items из Member |
| member.add | POST P/members | username, role, team_id? | Member и code? для активации нового участника |
| member.revoke | DELETE P/members/{user_id} | — | ok |
| agent.create | POST P/agents | name, scopes (строки операций), ttl_seconds? | agent_id, token |
| agent.revoke | DELETE P/agents/{agent_id} | — | ok |

Project содержит id, key, name, role, archived, revision. При создании и чтении списка учебный проект дополнительно содержит `demo: true`. Администратор установки может передать `{"key":"TIDE","name":"Tide","demo":true}` в project.create. Проект и учебные данные сохраняются одной транзакцией. Повтор с тем же ключом идемпотентности и телом возвращает исходный результат. Занятый ключ проекта требует выбора другого ключа. По умолчанию проект пустой.

Team имеет id, name. Member имеет user_id, username, role, team_id? . Роли owner, planner, member, qa, viewer. Повтор member.add для существующего пользователя изменяет роль и команду. Создатель проекта получает owner. Имя пользователя 2–64 символа, пароль 12–128. Начальный код в файле activation.txt каталога данных.

## Карточки

| Операция | Метод и путь | Вход | Выход data |
| --- | --- | --- | --- |
| task.list | GET P/tasks | archived? (bool) | items из Task |
| task.create | POST P/tasks | title, type?, поля карточки? | Task |
| task.get | GET T | — | Task с массивами comments, links, attachments, children |
| task.preview · M13 | GET T/preview | — | [Краткая карточка](SHARILLA-CONTRACT.md) из семи полей для активной задачи и проекта |
| task.update | PATCH T | rev, поля карточки, archived? | Task |
| task.transition | POST T/transitions | rev, status, reason? | Task |
| task.history | GET T/history | — | items из History |
| link.add | POST T/links | kind, target_id | Link |
| link.remove | DELETE T/links/{link_id} | — | ok |
| comment.add | POST T/comments | body | Comment |
| comment.update | PATCH T/comments/{comment_id} | rev комментария, body | Comment |
| attachment.add | POST T/attachments | name, content_base64 | Attachment |
| attachment.get | GET T/attachments/{attachment_id} | — | байты файла, `?preview=true` для превью |

Task содержит id, key, title, type, status, priority, revision, archived, blocked (bool). Поля для записи — title, description, priority (low/medium/high), assignee_id, team_id, discipline, labels (массив строк), due_date (YYYY-MM-DD), estimate (целое), version (строка), parent_id, block_reason, platform, steps, expected, actual, qa_required (bool). Пустое необязательное значение допускает null. Тип и статус как в PROTOCOL. children — краткие объекты задачи с id, key, title, status. Link содержит id, kind (blocks, blocked_by, duplicate, duplicated_by, related), target_id, target_key. На запись доступны blocks, duplicate, related. Comment содержит id, body, username, created_at, revision. History содержит action, username, created_at, details. Attachment содержит id, name, size, mime, preview (bool).

## CLI и автоматизация

Входная схема каждой команды доступна через `potask --json catalog`. Для `auth activate`, `auth login`, `agent create`, `member add` и `attachment get` передайте `--out` с именем нового файла. Код приглашения и токены не выводятся в stdout. Если человек уже активирован, изменение членства не создаёт файл приглашения. Повтор успешной выдачи доступа по тому же ключу возвращает `secret_issued`, без повторной выдачи секрета. Комментарии поддерживают упоминания `@username` и `@{Имя с пробелами}` внутри проекта. Примеры в [руководстве](QUICKSTART.md).

Пример `potask --json --server https://127.0.0.1:7445 --ca cert.pem --token-file agent.token task get --project <id> --task TIDE-1`. Пара команды и подкоманды совпадает с именем операции через точку. `--input <путь к JSON или ->` задаёт объект полей. `--out <новый файл>` сохраняет токен либо файл вложения. `--data-dir` по умолчанию .potask. Локальные команды `init`, `doctor` и `serve` принимают `--listen 127.0.0.1:7445`. `potask mcp` использует те же параметры доверия, авторизации и проекта. Для MCP имена через подчёркивание, например `task_get`. Администрирование и вложения исключены из MCP.
