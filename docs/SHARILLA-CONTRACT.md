# M13 · Эталоны локального чтения

[Примеры v1](../schemas/v1/sharilla.json) и [проверки](../tests/sharilla-contract.mjs) уточняют [F13](SHARILLA.md). Выполнить из корня POTaskUHA командой `node --test tests/sharilla-contract.mjs`. Сеть, ключи и запущенные серверы для этой проверки не нужны. Живую пару проверяет [A13](SHARILLA-PLAN.md).

## POTaskUHA

Сборка M13 добавляет `GET /api/v1/projects/{project_id}/tasks/{task_id}/preview` и `potask --json --project <project_id> --task <ID-или-ключ> task preview`. Операция `task.preview` использует права `task.get`. Агенту достаточно области `task.get`, отдельно выдать область `task.preview` нельзя. Для проекта в архиве операция исключается из возможностей и возвращает `forbidden`. Для архивной задачи или задачи другого проекта возвращается `not_found`. MCP сохраняет прежний набор инструментов.

В [каталоге RC3 на 1722ef2](https://github.com/hutler/POTaskUHA/blob/1722ef2/schemas/v1/operations.json) доступны `whoami`, `project.list`, `capabilities` с параметром `project_id` и `task.get`. Эталон RC3 использует [полную карточку](../schemas/v1/examples.json) с ключом TIDE-142. Для сверки M13 от неё остаются только ID, ключ, заголовок, статус и ревизия. ID и ключ проекта получены из разрешённой записи проекта.

| Поле data в ответе task.preview | Источник и проверка |
| --- | --- |
| `project_id`, `task_id` | Непустые непрозрачные строки `Project.id` и `Task.id` |
| `project_key`, `task_key` | Ключ проекта по [протоколу](PROTOCOL.md), затем ключ задачи с тем же префиксом и положительным номером без ведущих нулей |
| `title`, `status` | Непустой заголовок и одно из состояний `todo`, `in_progress`, `in_review`, `done` |
| `revision` | Положительное целое, точно представимое клиентом |

Проверка `assertPreviewResponse(response)` требует `schema_version` 1, непустой `request_id` и `data`. Проверка `assertTaskPreview(data)` принимает только семь полей таблицы. Обе возвращают проверенную проекцию. Два примера намеренно совпадают по ID и ключам. Чтобы различать установки, клиент добавляет к паре ID свой локальный `installation_id` вне DTO.

## SHARillA

В [маршрутах M01 на d039104](https://github.com/hutler/SHARillA/blob/d039104/src/main.rs) доступны список страниц и чтение по ID. В [store::read](https://github.com/hutler/SHARillA/blob/d039104/src/store.rs) запрос выбирает `ORDER BY revision DESC LIMIT 1`. При расхождении текущей и ожидаемой ревизий остановить сверку. Наличие старой записи в SQLite не даёт клиенту HTTP доступа к ней. Поля `list`, `current` и `after_edit` моделируют независимые ответы M01 без обёртки POTaskUHA.

## Отказ

В `failures` даны классы для локальной сверки. HTTP 401, 403 и 404 дают единый результат `unavailable`. Для тайм-аута используется `timeout`, для неподдерживаемой версии формата — `unsupported_version`. Ошибки структуры `invalid_preview_response` и `invalid_task_preview` не включают содержимого отвергнутого ответа. Ни один отказ не даёт разрешения на вывод ранее прочитанной карточки.
