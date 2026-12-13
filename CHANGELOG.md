# Изменения agentic-core

Версии — по тегам `vX.Y.Z` на коммитах слияния `main`. До 1.0.0 ломающее изменение допускается минорной версией — только через `/decision` и с разделом «Переход» (К9 п. 8).

## v0.14.0 — 13.12.2026 — полный профиль подписи HTTP по RFC 9421 (ПД1–ПД5)

Профиль подписи, который проверяется **любой стандартной реализацией RFC 9421** — шлюзом НСПК «ДАР», банком,
торговцем. Это условие сертификации в пилоте НСПК. Прежний «упрощённый» профиль не тронут и работает как работал.

### Добавлено
- **`src/http-signatures.ts`** — профиль RFC 9421: основа подписи со строкой `"@signature-params"` (§ 2.5);
  параметры `created`, `expires`, `nonce`, `keyid`, `alg`, `tag`; компоненты `@method`, `@target-uri`,
  `@authority`, `@scheme`, `@path`, `@query`, `@query-param`, `@request-target`, `@status`; подпись и проверка
  ответа с привязкой к запросу через `;req` (§ 2.4) — `signResponse` / `verifyResponse`.
- **`src/sf.ts`** — разбор и сборка структурированных полей (RFC 9651): словарь, внутренний список, параметры,
  строка, метка, целое, булево, последовательность байтов. Своя реализация, без сторонних библиотек.
- **`src/http-signatures-compat.ts`** — переходный режим: `verifyRequestCompat` принимает **оба** профиля до даты
  снятия `acceptLegacyUntilIso`; после неё прежний профиль отвергается кодом `LEGACY_PROFILE_EXPIRED`, негодная
  дата — тоже отказ (fail-closed). Подписи прежним профилем модуль не предоставляет.
- **`SECURITY.md`** — профиль подписи, границы ответственности ядра, порядок сообщения об уязвимости.
- Эталоны RFC 9421 — `tests/http-signatures-vectors.test.ts`: основа сверяется **побайтно** (B.2.2, B.2.6,
  пример § 2.4), опубликованная подпись `sig-b26` проверяется открытым ключом `test-key-ed25519`.

### Что было не так в прежнем профиле
Строки `"@signature-params"` в основе нет — состав подписанных полей и параметры **не подписаны**; время и
неповтор — заголовки `x-timestamp` / `x-nonce` вместо параметров; `Signature-Input` разбирался регулярным
выражением под метку `sig1` со строгим порядком параметров — **чужая корректная подпись отвергалась по форме**;
подписи ответа, `@status` и `;req` не было вовсе.

### Исправлено
- **`cross-spawn` 7.0.6 → 7.1.2** (кирпич `ПД0.1`, PR #57): `audit-ci` находил **critical** —
  `GHSA-ghv9-86vm-4v8m`, `GHSA-m6qr-m48x-3xhh`, `GHSA-w3gc-668g-rf8f`. Источник один: `audit-ci@7.1.0` тянул
  `cross-spawn`, то есть зависимость dev-инструмента; прод-зависимостей у ядра нет. Поднято
  `npm audit fix --package-lock-only`, ручной правки lock нет.
- **Исключение `GHSA-fc5q-39xc-vjpf` снято** из `audit-ci.json`: `audit-ci` сам писал «Consider not allowlisting
  advisory» ещё до правки — исключение было уже лишним.

### Переход с 0.13.2
Ломающих изменений нет: публичный API прежнего профиля не менялся, `signing.ts` остался на месте.
- Новые интеграции — на `signMessage` / `verifyMessage`.
- Уже выпущенные стороны подписывают по-старому: на время их обновления проверка ставится через
  `verifyRequestCompat` с датой снятия. **Дату назначает владелец**, модуль её не подразумевает.
- Состав обязательных компонентов и допустимые алгоритмы задаются приложением (`VerifyPolicy`), в ядре не зашиты:
  профиль НСПК «ДАР» до получения его документации не придумывается.

### Остаточный риск
Закрытый ключ эталона RFC в репозитории не хранится, поэтому подпись `sig-b26` не воспроизводится побайтно нашим
кодом, а проверяется опубликованной. Это слабее ровно в одном: ошибка, одинаково смещающая и нашу подпись, и нашу
проверку, тестом не ловится. Разрешение хранить опубликованные тестовые ключи RFC — решение владельца.
## v0.13.2 — 03.12.2026 — описание закрытия запроса подтверждения при чтении (Т9.2а; PS-35, #54)

Патч: публичный API не менялся — ни экспорта, ни типа, ни кода отказа не добавлено и не убрано. **ПАО остаётся 1.4.0.**
Номер по правилам ядра и по прецеденту `v0.2.1` (редакция копии ПАО) и `v0.2.2` (поведение при неизменном публичном API).

### Изменено
- **`spec/agent-protocol.yaml`** — у `GET /pao/v1/confirmations/{id}` появилось `description` (РП76 п. 2–4 Платформы):
  чтение **закрывает** ожидающий запрос подтверждения, если мандат отозван, — ответ со `status: REJECTED`; причина
  закрытия агенту не отдаётся (поля о причине в представлении `Confirmation` нет, доказательство отзыва — в выписке
  мандата); два одновременных чтения дают один и тот же `REJECTED`, запись закрытия и событие `confirmation.rejected`
  при этом **одни** (условная запись); сбой хранилища — 503 `STATE_UNAVAILABLE` по §6, неподтверждённое состояние не
  выдаётся за «ещё ждёт».
- **`PAO_SPEC_SHA256`** — `48bd3397…9ad9da` → `18af7430…e836aa` (пересчёт `npm run gen:pao`). Значение константы, а не
  её наличие или тип.
- `spec/SOURCE.md` — исключение из порядка К5 и К16 для этой редакции: копия правится в ядре **раньше** Платформы,
  потому что Платформа при старте сверяет свой `PAO_SPEC_SHA256` с копией ядра (самопроверка `pao.spec`), и обратный
  порядок уронил бы её собственный CI. Порядок К16 возвращается после слияния PR Платформы #128.

### Переход с 0.13.1
Раздел не обязателен (ломающего изменения нет), но потребителю **недостаточно сменить тег**: Платформа сверяет
`PAO_SPEC_SHA256` ядра со своей копией `docs/core/agent-protocol.yaml`, поэтому смена тега без переноса того же текста
описания в свою копию даёт красную самопроверку `pao.spec`. Переносится это одним кирпичом (Т9.2б Платформы). Другим
потребителям (агент, marketplace-api), которые своей копии спецификации не держат, делать нечего, кроме смены тега.

### Не изменилось
`src/` (кроме значения константы выше), `sql/` (001–004), векторы (`version` 2), `dependencies` пусты, лицензии — как в 0.13.1.

## v0.13.1 — 16.11.2026 — лицензии проекта (К26, Р-1565)

Только лицензии и документы. **Код — как в 0.13.0:** `git diff v0.13.0 -- src tests scripts sql vectors spec` и конфигурация сборки пусты. Раздел «Переход» не нужен: публичный API не менялся, потребителю делать нечего, кроме смены тега.

### Добавлено
- **`LICENSE`** — Apache License 2.0: код можно использовать, изменять и встраивать, в том числе в закрытые и коммерческие продукты, при сохранении указания авторства и файла `NOTICE`.
- **`NOTICE`** — правообладатель и реквизиты. По п. 4 Apache 2.0 его содержимое сохраняется во всех производных работах.
- **`LICENSE-DOCS`** — условия для документов: группа **A** (CC BY 4.0) — техническая документация (`README.md`, `START-HERE.md`, `CLAUDE.md`, `CHANGELOG.md`, `docs/core/`, копия спецификации ПАО в `spec/`); группа **B** (CC BY-ND 4.0, целиком и без изменений) — нормативные и проектно-нормативные тексты (`docs/reference/`: планы «Россия» и «Запад», концепция боевого контура, `MODULES.md`, `projects-function-map.md`). При неочевидности — группа B.
  - **Файлы в `src/` и `vectors/` — часть кода и идут по Apache 2.0** (Р-1575), даже если по форме это данные или копии реестров (`src/trials/registry/forks.json`, `conflicts.json`, `vectors/vectors.json`): их читает код, и перенос кода без них не работал бы. Закреплено отдельной строкой в `LICENSE-DOCS`.
- **`TRADEMARK.md`** — права на наименования, обозначения и логотипы проекта ни одной из этих лицензий не предоставляются.
- **`THIRD-PARTY-NOTICES.md`** — перечень продакшн-зависимостей и их лицензий. Пересобирается при изменении состава зависимостей: `npx --yes license-checker-rseidelsohn --production --markdown --out THIRD-PARTY-NOTICES.md`. Продакшн-зависимостей у ядра нет — единственная запись — само ядро, `Apache-2.0`.
- `README.md` — раздел «Лицензии».

### Изменено
- `package.json`: `"license": "Apache-2.0"`, `"repository"`; **`private: true` снято**, вместо него предохранитель `"prepublishOnly": "node -e \"process.exit(1)\""` (Р-1576). Причина: инструменты перечня лицензий для пакета с `private: true` печатают `UNLICENSED` и поле `license` не читают — у принимающей стороны ядро выглядело бы как код без выданных прав. Предохранитель срабатывает только на `npm publish`; на `npm pack`, `prepare` и установку по git не влияет. **Остаточный риск:** `npm publish --ignore-scripts` его обходит — ядро в реестр не публикуется, устанавливается по git.

## v0.13.0 — набор продавца `/merchant` (К25, CO-4)

### Добавлено
- **Подмодуль `@kuzin4u/agentic-core/merchant`** (К25; РП22 платформы) — проверка агента и пакета агентской оплаты у продавца. Одна реализация для marketplace-api, lucklyrics-platform, сторонних продавцов и эмулятора продавцов платформы.
  - `parseAgentJwks(body)` — строгий разбор каталога ключей агентов (JWKS: `OKP`/`Ed25519`, `x` — 32 байта в каноническом base64url, не слабый ключ, `kid` = отпечаток RFC 7638, частные члены `agent_code`, `nbf`, `exp`). Ключ не по форме и дубли `kid` пропускаются и считаются в `skipped`. Ещё `okpThumbprint`, `jwkSpki`.
  - `MerchantAgentVerifier(source, options)` с методом `verify(req)` проверяет обращение в порядке MERCHANT-API §3: `KEY_UNKNOWN`, `AGENT_MISMATCH`, `KEY_EXPIRED`, `SIGNATURE_INVALID`.
    - Каталог приходит через порт `AgentKeySource = () => Promise<{ body, maxAgeSec? }>`, HTTP в ядре нет. Кэш живёт `max-age`; без него действует `defaultMaxAgeSec` = 300. Неизвестный `kid` даёт одно перечитывание, не чаще `refetchMinSec` = 30. Одновременные обращения ждут одного чтения.
    - Сбой чтения — `KEYS_UNAVAILABLE`, кэш очищается, как у платформы.
    - `{ kind: "unsigned" }` — только без заголовков агента.
    - Подпись проверяется по байтам тела (К22). Если `body` не задан — как у пустого тела.
    - Nonce — у каждого агента свой (`AsyncNonceStore` потребителя).
    - `catalog()` отдаёт состояние каталога для диагностики.
  - `verifyPackage(req)` — пакет агентской оплаты: сначала подпись, затем строгий UTF-8 и разбор `PACKAGE_INVALID`. Если `aoi.agent_code` ≠ агенту подписи — `PACKAGE_AGENT_MISMATCH`.
  - `parsePaymentPackage`, `decodePaymentPackage` — тип `PaymentPackage` до ПАО 1.5.0; `Aoi` берётся из `/pao` только типом. `acquirerMetadata(pkg)` — признак агентской операции и метаданные для эквайрера.
  - Реестр `MERCHANT_DIAG` (7 кодов, формат `/diag`, `component: "core"`) и перечень `MERCHANT_DIAG_CODES`.
- README — заметка о статусах реквизита ПАО 1.4.0 (№ 57 агента): копия `spec/` не меняется, правка текста передана платформе (agentic-ps-platform#100).

### Переход с 0.12.x
Не нужен: только добавление. Основной вход и прежние подмодули не меняются. Подключение набора — `import … from "@kuzin4u/agentic-core/merchant"`.

### Не изменилось
- `spec/` (ПАО 1.4.0), `sql/` (001–004), векторы (`version` 2). `dependencies` пусты.

## v0.12.0 — тело подписи байтами, текст `AGENT_UNKNOWN`, `PaoStubCall.agentCode` (К22–К24; #40, #41, #44)

### Добавлено
- **Тело байтами в подписи** (К22, #40 платформы): `HttpLike.body` — `string | Uint8Array`; `contentDigest`, `signRequest`, `verifyRequest`, `verifyRequestAsync` считают digest от байтов как есть (строка — от UTF-8, как прежде). Digest — от байтов самого представления (`byteOffset`, `byteLength`), не от `.buffer`. `signRequest` обобщённая: возвращает тип запроса с заголовками подписи.
- **`PaoStubCall.agentCode`** (К24, #44 агента) — код агента обращения, только после успешной проверки подписи (и у приостановленного); нет у неподписанных операций, неизвестного агента, отказа подписи, 404.

### Изменено
- **`PaoStub`** (К22 п. 4) проверяет подпись по байтам тела, затем — после статуса агента — декодирует строго (`fatal`, BOM не снимается — как у Платформы): тело не UTF-8 — 400 `REQUEST_INVALID` и «тело не UTF-8» в `violations`.
- **`PAO_DIAG.AGENT_UNKNOWN`** (К23, #41 агента) — текст оператору: агента нет в реестре **или** Платформа отклонила сертификат канала mTLS; если агент в реестре — перевыпуск сертификата канала. Текст человеку, `action`, `since` — прежние.

### Переход с 0.11.x
- **`HttpLike.body` шире.** Свой код, который читает `HttpLike.body` (или тело результата `verifyRequest`-подобных обёрток) как `string`, должен учесть `Uint8Array`. Результат `signRequest` сохраняет тип запроса: со строковым телом — `string`, как прежде. Тело из сети проверяйте байтами (`parseAs: "buffer"` и т. п.), затем строго декодируйте — иначе тело не UTF-8 даёт `SIGNATURE_INVALID` вместо отказа разбора.
- **`PaoStub`: тело не UTF-8** — было 401 `SIGNATURE_INVALID`, стало 400 `REQUEST_INVALID` (после проверки подписи). Тесты потребителя, ждавшие 401 на таком теле, — поправить.
- **`PaoStubCall` пополнился `agentCode`.** Сравнение записи журнала целиком (`toEqual` по объекту) увидит новое поле.
- Отправка байтов через `fetch`: в типах `lib` `Uint8Array<ArrayBufferLike>` не `BodyInit` — `Buffer` или приведение.

### Не изменилось
- Клиент ПАО (тело — каноническая JSON-строка), `spec/` (ПАО 1.4.0), `sql/` (001–004), векторы (`version` 2). `dependencies` пусты.

## v0.11.0 — строгий разбор дат, `setLimit` (К20; #36 платформы)

### Добавлено
- **`setLimit(id, limit: Money)`** — изменение предела открытого счёта удержаний: `HoldLedger` (возвращает `Account`), `AsyncHoldLedger`, `AsyncMemoryHoldLedger`, `PgHoldLedger` (`Promise<Account>`). Новый предел не ниже `committed + reserved`, иначе **`LIMIT_BELOW_USED`** (новый код `HoldError`); ровно до использованного — можно. Тот же предел — счёт без изменений, `version` не растёт. На PG — одна команда `UPDATE` с условием, миграции нет. `openAccount` после `setLimit` сверяет с текущим пределом.
- **Векторы `holds_set_limit`** — отдельный сценарий (18 шагов, сверка `available` и `account`). Раздел `holds` не изменился, `version` векторов — 2.
- Каталог испытаний ядра: ситуации РЗ-77…РЗ-80 (движок `/trials`), область `agentic-core` — 24 пункта.

### Изменено
- **Строгий разбор дат** (К20 п. 1) в `/catalog` (`updatedAt` в `validateShop`/`validateProduct`, `checkedAt` в `checkLiveOffer`, `yml_catalog@date` в `parseYml`) и `/diag` (`checked_at` в `checkSelfCheckReport`): компоненты сверяются по календарю вместо `Date.parse` — месяц 01…12, день по месяцу и високосному году, час 00…23, минуты и секунды 00…59, пояс не больше ±14:00. Коды отказов прежние.
- **Реестр развилок** `TRIAL_FORKS` — Р-1…Р-86 (копия PR #37, `d089c857…`).
- Прогон векторов ядра падает на неизвестном разделе или шаге (правило для всех реализаций — README, «Тестовые векторы»).

### Переход с 0.10.x
- **Даты.** Строки, которые `Date.parse` нормализовал, теперь отказ: «2026-02-30», 29 февраля невисокосного года, `T24:00`, секунда `:60`, пояс вне ±14:00 (`+15:00`, `+14:30`). Было — принималось; стало — `BAD_DATE` (`validateShop`, `validateProduct`), `LIVE_INVALID` (`checkLiveOffer`), `YML_DATE` (`parseYml`; в том числе `offset` вне ±14:00 у даты без своего пояса), `SELFCHECK_FIELD` (`checkSelfCheckReport`). Действие: проверить фиды и источники живой проверки на такие даты.
- **`AsyncHoldLedger` расширен методом `setLimit`.** Свои реализации интерфейса у потребителя не собираются, пока не добавят метод (порядок проверок — README, «Изменение предела счёта удержаний»).
- **`HoldError.code` пополнился `LIMIT_BELOW_USED`.** Исчерпывающий `switch` по коду потребует ветки. Для Платформы (РП45 п. 1): при `LIMIT_BELOW_USED` — сузить до удержанного (`setLimit(committed + reserved)`), остаток 0, новых резервов до конца периода нет.
- Свои переносы ядра (другие языки), заявляющие совместимость `holds` с v0.11.0, проходят и раздел `holds_set_limit`.

### Не изменилось
- `/pao`, `spec/` (ПАО 1.4.0), `sql/` (миграции 001–004), разделы векторов, кроме нового. `dependencies` пусты.

## v0.10.0 — только добавление (матрица испытаний и эмулятор ситуаций, К19; Р-74)

### Добавлено
- **Подмодуль `/trials`** (`import … from "@kuzin4u/agentic-core/trials"`, К19). Основной вход его не реэкспортирует.
  - Формат ситуации `TrialSituation` — только данные: `refs` (`РЗ-N` / `КП-N`), `params`, `exclude`, `expect` (правила `when`), `rejected` или `rejectedNone`; `outcomeMatches` — по подмножеству ключей. `checkSituations` — замечания `TRIALS_*` без текста.
  - Сетка и выборка: `expandCases` (`grid` — до `maxCases`, `sample` — mulberry32 от обязательного зерна), ключ случая `<id>#<номер>`, `caseByKey`, `mulberry32`.
  - Движок `runTrials(stand, situations, mode, options)` против порта `TrialStand` потребителя, режим «отклонённый вариант обязан провалиться» (`any` по умолчанию, `all`), `TRIAL_UNSUPPORTED`, `replayCase`, `formatTrialFailure`.
  - Полнота `checkCoverage({ scope, situations, exclusions })`, `trialScope(repo)`, «вне испытаний» `TrialExclusion` с основаниями `TRIAL_EXCLUSION_BASES` (`legal`, `pilot`, `external`, `process`).
  - Реестр `TRIAL_FORKS` (развилки Р-1…Р-76 чата, копия комментария PR #35, `778e3abf…`), `TRIAL_CONFLICTS` (К1…К20 пула, `0bc924e`), `TRIAL_ITEMS`, `TRIAL_REPOS`; источники — `src/trials/registry/SOURCE.md`, скрипт `npm run gen:trials`.
- Каталог испытаний ядра (`tests/trials/`): область `agentic-core` покрыта — 12 пунктов ситуациями, 8 процессных — `process`.

### Не изменилось
- Основной вход, `/pao`, `/catalog`, `/diag`, векторы, SQL-миграции, `spec/`. `dependencies` пусты.
- Строгий разбор дат перенесён в v0.11.0 (К19).

## v0.9.0 — клиент ПАО: перенаправления, необязательный подписант, коды клиента (К18; #32 агента)

### Добавлено
- **`PAO_CLIENT_DIAG`** (`/pao`) — реестр кодов отказов клиента ПАО в формате `/diag`, `component: "core"`, `since: "0.9.0"`. Коды: `PAO_CLIENT_REDIRECT` и `PAO_CLIENT_SIGNER_MISSING`, оба с `action: "after_fix"`. Перечень `PAO_CLIENT_CODES`, тип `PaoClientCode`. `PAO_DIAG` не изменился: в нём 20 кодов спецификации.
- **`PaoCallError.clientCode`** — код отказа самого клиента; в этом случае `message` равен коду. Геттер `code` по-прежнему возвращает только `ErrorCode` ПАО.
- **`PaoUnsignedOperationKey`** (генерируется из спецификации: операции без `Signature`) и **`PaoAllowedOperationKey<O>`**. `PaoClient` стал обобщённым, `PaoClient<O extends PaoClientOptions = PaoClientOptions>`.
- **`PaoClientOptions.signer` необязателен.** Без подписанта `call` по типам принимает только неподписанные операции (сейчас `GET /.well-known/pao-configuration`). Подписанная операция не компилируется, а в JS даёт отказ `PAO_CLIENT_SIGNER_MISSING` до запроса в сеть. Агент может снять подписанта-заглушку.

### Изменено
- **`PaoClient` не следует HTTP-перенаправлениям** — ни у подписанных, ни у неподписанных операций (#32). В `fetch` уходит `redirect: "manual"`. Ответ 3xx, `opaqueredirect` или ответ с `redirected === true` дают `PaoCallError` с `clientCode: "PAO_CLIENT_REDIRECT"`, без повтора и без `inspectResponse`. До v0.9.0 клиент шёл по `Location` и уносил туда подпись, заголовки агента и тело. В ПАО 1.4.0 ответов 3xx нет (`x-pao-errors`, `errors` операций), `PaoStub` их не даёт, поэтому «Перехода» нет. Свой `fetch` потребителя должен передавать `redirect` дальше: иначе запрос уйдёт на чужой адрес раньше отказа.

### Не изменилось
- Основной вход, векторы, SQL-миграции, `spec/` (ПАО 1.4.0, `48bd3397…9ad9da`), состав подписи, повторы по `retry`, `PaoStub` — как в v0.8.0. `dependencies` пусты. Клиент с подписантом и клиент из переменной типа `PaoClientOptions` принимают все операции, как прежде.
- Строгий разбор дат перенесён в v0.10.0 (К18 п. 6).

## v0.8.0 — только добавление (система диагностики, К17; CO-1 агента)

### Добавлено
- **Подмодуль `/diag`** (`import … from "@kuzin4u/agentic-core/diag"`, К17). Основной вход его не реэкспортирует.
  - Формат записи реестра кодов отказов `DiagEntry`: `code`, `component`, `source[]`, `action`, `human`, `operator` (тексты по языкам, `ru` обязателен), `norm`, `since`. Перечни `DIAG_COMPONENTS`, `DIAG_SOURCES`, `DIAG_ACTIONS`.
  - `checkDiagRegistry(codes, registry, { langs })` — проверка полноты, замечания `DIAG_*` без текста.
  - `diagAction(registry, code)` — для кода не из реестра возвращает `stop`.
  - **Отчёт самопроверки (К17 п. 8):** `SelfCheckReport`, `SelfCheckItem`, `SelfCheckStatus`, `buildSelfCheckReport` (`ready` вычисляется: нет ни одного `fail`), `checkSelfCheckReport` — замечания `SELFCHECK_*`. `checked_at` проверяется только по формату, строгий разбор дат — в v0.9.0.
- **`PAO_DIAG`** (`/pao`) — 20 записей, по одной на код `ErrorCode` ПАО 1.4.0; `action` — по `retry` из `x-pao-errors`. `PAO_RETRY_ACTION` — соответствие `retry` → действие.
- **`CATALOG_DIAG`** (`/catalog`) — 32 записи на коды `CatalogIssueCode`, `A5SignalCode`, `LiveCheckCode`. Перечни `CATALOG_ISSUE_CODES`, `A5_SIGNAL_CODES`, `LIVE_CHECK_CODES`, `CATALOG_DIAG_CODES`; тип `CatalogDiagCode`. Действия `LIVE_*` — по решению владельца 19.10.

### Изменено
- **`PaoClient`: запрос без подписи (`GET /.well-known/pao-configuration`) больше не отправляет `x-agent-code`, `x-timestamp`, `x-nonce`** (CO-1 агента, #31). Подписанные операции не меняются. В ПАО 1.4.0 у `/.well-known/pao-configuration` нет параметров `AgentCode`, `X-Timestamp`, `X-Nonce` и подписи, `PaoStub` отвечает 200 и без них, поэтому «Перехода» нет.

### Не изменилось
- Основной вход, векторы, SQL-миграции, `spec/` (ПАО 1.4.0, `48bd3397…9ad9da`) — как в v0.7.0. `dependencies` пусты.

## v0.7.0 — ПАО 1.4.0, для типов ломающий (К16)

### Изменено
- **Копия ПАО 1.4.0** (подмодуль `/pao`, К16; РП37, РП38 платформы). `spec/agent-protocol.yaml` побайтно взят из agentic-ps-platform `docs/core/agent-protocol.yaml` на `main` (`4948c74`, слияние PR #30), sha-256 `48bd339746e83c0468fb8354d6b2d8f0c82020904af549063d3e44b1a51ad9da`. `PAO_VERSION` — `1.4.0`, `PAO_SPEC_SHA256` — `48bd3397…9ad9da`. Промежуточная редакция `4569a86b…` (только ответы РП33–РП35, план патча v0.6.1) не выпускается: её перекрыла 1.4.0.
- **`Mandate.agent_code` — обязательное поле** (РП37 п. 8). Платформа отдавала его всегда; для протокола совместимо (AGENT-PROTOCOL §7 ред. 5), для типов TypeScript — нет.
- **`PaoStub` проверяет ответ обработчика по схеме 1.4.0:** ответ `Mandate` без `agent_code` даёт запись в `violations`.
- `PAO_OPERATIONS["POST /pao/v1/mandates"].errors` — 400, 401, 403, 404, 409, 503 (было 400, 409); `PAO_OPERATIONS["GET /pao/v1/mandates/{id}"].errors` — 401, 403, 404, 503 (было 404) — РП33, РП34.

### Добавлено
- `Mandate.revocation_order?: string` — порядок отзыва; задаёт Платформа из соглашения участника, агент в запросе его не передаёт, а показывает человеку из ответа (РП37).
- `Evidence.records?: JournalRecord[]` и тип `JournalRecord` (`seq`, `kind`, `ref`, `parent_ref`, `at`, `payload`, `prev_hash`, `hash`) — вся цепочка журнала согласий: по ней агент проверяет хэши и подпись банка без Платформы (РП38 п. 7).
- Описания у `201` `POST /pao/v1/mandates` (РП35: после `201` проверять `status`), у `verify`, `relinquish`, `evidence` — в спецификации; на типы не влияют.

### Чего в ПАО 1.4.0 нет
- **Подпись ответов и событий Платформы — с ПАО 1.5.0, не 1.4.0** (РП37 п. 9; AGENT-PROTOCOL ред. 5, §2). В 1.2.0–1.4.0 Платформа их не подписывает. Прежний пакет «ПАО 1.4.0» (подпись ответов и событий, `use` у ключа Платформы, `CERTIFICATE_INVALID`, `PaymentPackage`, общие 401/403/429/503, пакет агента п. 1–4, задел РП30) теперь называется ПАО 1.5.0; проверка подписи ответа и события (`verifyResponse`) в ядре — тоже с 1.5.0.

### Не изменилось
- `ErrorCode`, `PAO_ERRORS` (`x-pao-errors`), `MandateRequest`; клиент ПАО — поведение прежнее.
- Основной вход, `/catalog`, векторы, SQL-миграции — как в v0.6.0.

### Переход с 0.6.x
1. **`agent_code` в `Mandate` обязателен.** Каждый объект типа `Mandate`, который потребитель строит сам (ответы обработчиков `PaoStub`, заготовки в тестах, ответы сервера), должен содержать `agent_code: string` — иначе не соберётся TypeScript. Чтение `m.agent_code` больше не требует проверки на `undefined`.
2. **`PAO_VERSION` — `1.4.0`.** Сверки версии (`PAO_VERSION === "1.3.0"`, контрактные тесты, заголовки копий спецификации) перевести на `1.4.0`; хэш копии — `48bd3397…9ad9da`.
3. **`PaoStub.violations`.** Обработчик, который отдаёт `Mandate` без `agent_code`, теперь даёт нарушение вида `POST /pao/v1/mandates ответ $.agent_code: обязательное поле`; тесты, проверяющие `violations` на пустоту, покраснеют — добавить `agent_code` в ответ обработчика.
4. `revocation_order` и `records` читать как необязательные (в ответах Платформы `revocation_order` есть всегда, но тип оставлен необязательным по схеме).

## v0.6.0 — только добавление (каталог продавца: К8, К14, К15)

### Добавлено
- **Подмодуль `/catalog`** (`import … from "@kuzin4u/agentic-core/catalog"`). Основной вход его не реэкспортирует.
  - **Модель и валидатор (К8, CO-К1):** типы `CatalogShop`, `CatalogReturns`, `CatalogProduct`, `CatalogAvailability`, `CatalogDeliveryMethod`, `CatalogDelivery`; функции `validateShop`, `validateProduct`, `isInn`, `isGtin`; типы `CatalogIssue`, `CatalogIssueCode`.
  - **Проверка A5 (К8):** `checkProductA5`, `checkShopA5`, типы `A5Signal`, `A5SignalCode`.
  - **Коннектор YML (К14, CO-К3 часть 1):** `parseYml`, типы `YmlOptions`, `YmlResult`. Разборщик XML свой, DTD не исполняет: короткий `DOCTYPE` пропускается, внутреннее подмножество даёт отказ. Есть пределы размера и вложенности, разбор линеен.
  - **Живая проверка цены и наличия (К15, CO-К3 часть 2):** `checkLiveOffer`, `compareLiveOffer`, порт `LiveOfferSource`, типы `LiveOfferRequest`, `LiveOffer`, `LiveCheckCode`, `LiveCheckOptions`, `LiveCheckResult`. Коды `LIVE_*` без текста; цена сверяется строгим равенством.
- Подробности и ограничения — в README, раздел «Каталог продавца».

### Не изменилось
- Основной вход, `/pao`, `spec/`, векторы и SQL-миграции — побайтно как в v0.5.0. `PAO_VERSION` остаётся `1.3.0`, `PAO_SPEC_SHA256` — `46e1c7e6…07c7`.
- **ПАО с ответами РП33–РП35 платформы (целевой sha-256 `4569a86b…`) в v0.6.0 не входит.** Он выйдет отдельным патчем v0.6.1 после слияния PR #30 платформы в её `main` (решение владельца 18.10.2026, вариант Б).

### Переход с 0.5.x
Не нужен: ничего не удалено и не изменено. Достаточно поднять ссылку до `#v0.6.0`.

## v0.5.0 — меняет поведение основного входа (К12; `PaoStub` по РП23 — К13)

### Изменено
- **`canonicalJson` отказывает на значениях вне JSON (К12, расхождение №18).** `TypeError`, в `message` — код:
  - `NON_FINITE_NUMBER` — `NaN` и `±Infinity` (было `Error` с тем же сообщением);
  - `NON_PLAIN_OBJECT` — объект, у которого прототип не `Object.prototype` и не `null`: `Date`, `Map`, `Set`, `Buffer`, типизированные массивы, `RegExp`, обёртки, `Error`, экземпляры классов (было `{}` из собственных полей);
  - `NON_JSON_VALUE` — `undefined` как значение или элемент массива, дыра в массиве (было `"[]"` и `"[,1]"`), функция или `symbol` (в поле давали `{"f":undefined}`), `bigint`, циклическая ссылка (было `RangeError` переполнения стека).

  Поле объекта со значением `undefined` по-прежнему пропускается. Векторы `canonical` прежние.
- **`PaoStub` (подмодуль `/pao`, К13, расхождение №19) — порядок проверки по РП23 п. 6 платформы:** агент → подпись → статус. Приостановленный (`SUSPENDED`) и исключённый (`EXCLUDED`) агент получает 200 на `GET /pao/v1/agent`, на прочие методы — 403 `AGENT_SUSPENDED`; неподписанное обращение — 401 раньше статуса (было 403 на всё до подписи). Nonce запоминается только после успешной проверки. В `GET /pao/v1/agent` — только действующие ключи (как у Платформы).

### Добавлено
- `PaoStubAgent`: `status` `EXCLUDED`, `operator`, `class`, `level`, `rateLimitPerMin`. `PaoStubKey` (новый тип ключа): `validFrom`, `validTo` (ключ с наступившим `validTo` — `EXPIRED` на момент проверки), `status` необязателен (по умолчанию `ACTIVE`).
- `PaoStubOptions`: `keyTtlDays` (90), `keyOverlapDays` (7).
- `PaoStubCall`: `method`, `path`, `code` (код отказа ПАО), `kid` (keyid из `Signature-Input`).
- **`POST /pao/v1/agent/keys` без своего обработчика** — регистрация по РП23 п. 2–4, доп. 1, 6, 7 и РП31 п. 2: `kid` — отпечаток RFC 7638; свой действующий ключ повторно — тот же `Key` 201; `alg` не из `configuration.algorithms` (разбор есть только для `ed25519`), ключ не разбирается, неканоническая запись, слабый ключ, ключ другого агента, свой отозванный или истёкший — 422 `KEY_INVALID`; нет `alg` или `public_key` — 400 `REQUEST_INVALID`. Новый ключ дописывается в `keys` агента и сразу годен для подписи; прежним действующим `validTo` сокращается до `now + keyOverlapDays`.

### Переход с 0.4.x
1. **`canonicalJson`, а через неё журнал и идемпотентность.** `payload` в `HashChainJournal`/`AsyncHashChainJournal`/`PgJournalStore`, тело в `IdempotencyStore`/`AsyncMemoryIdempotencyStore`/`PgIdempotencyStore` и результат асинхронных хранилищ идемпотентности теперь бросают `TypeError` на значениях выше. До передачи: дата → строка ISO 8601 (`d.toISOString()`), `Map` → `Object.fromEntries(m)`, `Set` → `[...s]`, экземпляр класса → простой объект, `Buffer` → строка base64. Ловушки по `instanceof Error` и по `message === "NON_FINITE_NUMBER"` работают как прежде.
2. **Тесты против `PaoStub`.** Если тест ждал 403 `AGENT_SUSPENDED` на `GET /pao/v1/agent` или на неподписанное обращение приостановленного агента — теперь 200 и 401 соответственно. Если тест ждал в `GET /pao/v1/agent` отозванные или истёкшие ключи — их там больше нет. `POST /pao/v1/agent/keys` без обработчика раньше давал 500 и запись в `violations`, теперь регистрирует ключ; свой обработчик по-прежнему имеет приоритет.
3. **Типы `/pao`.** `PaoStubAgent.status` получил `EXCLUDED` — исчерпывающий `switch` по нему дополните; `keys[].status` (`PaoStubKey`) необязателен — при strict читайте как `k.status ?? "ACTIVE"`; в `PaoStubCall` новые обязательные `method` и `path` — если тест сам собирает такой объект, добавьте их.
4. **Nonce в `PaoStub`.** Отклонённое обращение (неверная подпись, окно, отозванный ключ) nonce больше не занимает: повтор с тем же nonce после 401 принимается, если подписан верно.
5. **Фикстура агентов.** Регистрация ключа без обработчика меняет переданный объект: дописывает ключ в `agents[i].keys` и сокращает `validTo` прежних. Общую фикстуру на несколько тестов или заглушек копируйте (`structuredClone`) для каждой.

## v0.4.0 — ломающий (ПАО 1.3.0, К11)

### Добавлено
- **ПАО 1.3.0 (РП31 платформы) в `/pao`:** коды `ErrorCode` `REQUEST_INVALID` (400, `after_fix`, тело не по схеме метода) и `KEY_INVALID` (422, `after_fix`, ключ не принят в `POST /pao/v1/agent/keys`); строки в `PAO_ERRORS`; `PAO_VERSION` — `1.3.0`, `PAO_SPEC_SHA256` — `46e1c7e6…07c7`. Клиент на оба кода не повторяет, заглушка отвечает по `PAO_ERRORS`.
- Основной вход и векторы не изменились.

### Переход с 0.3.x
1. **`ErrorCode` расширен.** Таблицы `Record<ErrorCode, …>` и исчерпывающие `switch` по `ErrorCode` без `REQUEST_INVALID` и `KEY_INVALID` не соберутся: добавьте обе строки (`after_fix` — ошибка вызывающему, без повтора). Сверка набора кодов с ядром (у платформы — `ERROR_CODES_MATCH_CORE`) — на теге `v0.4.0`.
2. Копия спецификации у потребителя (`PAO_SPEC_SHA256`) — обновить до ПАО 1.3.0 тем же файлом (sha-256 `46e1c7e6fdab61e5b7e5708326da5e8ae7b8dc7acc952e1c2ad177663bfc07c7`).

## v0.3.0 — ломающий (CO-1, CO-2, К6, К9, К10)

### Добавлено
- **Журнал на PostgreSQL (CO-1, К6 пп. 1–9):** `SqlClient`, `applyMigrations`, `migrationsDir`, `chainGenesis`, `AsyncJournalStore`, `AsyncMemoryJournalStore`, `AsyncHashChainJournal`, `JournalAppendConflict`, `PgJournalStore`; миграция `sql/001_journal.sql`; векторы `journal_chain_genesis`.
- **Суммы (К9):** `Money`, `CurrencyCode`, `MoneyError`, `MoneyErrorCode`, `money`, `assertMinor`, `isCurrencyCode`, `addMoney`, `splitMoney`; векторы `money`.
- **Удержания на PostgreSQL (CO-2, К6 п. 10):** `AsyncHoldLedger`, `AsyncMemoryHoldLedger`, `PgHoldLedger`; миграция `sql/002_holds.sql`.
- **Идемпотентность на PostgreSQL (К6 п. 11):** `AsyncIdempotencyStore`, `IdempotencyOptions`, `AsyncMemoryIdempotencyStore`, `PgIdempotencyStore`, `IdempotencyInProgress`; миграция `sql/003_idempotency.sql`.
- **Nonce на PostgreSQL (К6 пп. 12–13):** `AsyncNonceStore`, `NonceStoreOptions`, `AsyncMemoryNonceStore`, `PgNonceStore`, `verifyRequestAsync`; миграция `sql/004_nonces.sql`.
- **Слабые ключи Ed25519 (К10):** `isWeakEd25519(x: Buffer)` из основного входа; векторы `ed25519_weak_keys`.
- Векторы — `version` 2; разделы `canonical`, `journal`, `journal_chain_genesis` побайтно прежние.

### Переход с 0.2.x
1. **`money`.** `assertKop` и `splitByWeights` удалены.
   - `assertKop(n)` → `assertMinor(n)`: целое ≥ 0 и `Number.isSafeInteger`; ошибка — `MoneyError("BAD_AMOUNT")`.
   - `splitByWeights(total, weights)` → `splitMoney({ amount: total, currency }, weights)`: возвращает `Money[]`.
   - **Веса — неотрицательные целые.** Дробные веса прежней функции переведите в целые: доли — в базисных пунктах (`0.25` → `2500` из `10000`) или миллионных долях. Остаток теперь уходит последней доле **с положительным весом** (было — просто последней).
2. **`holds`.** Суммы — `Money`, счёт и его удержания в одной валюте.
   - `openAccount(id, limit: number)` → `openAccount(id, { amount, currency })`.
   - `reserve(account, amount: number, ref, expires_at?)` → `reserve(account, { amount, currency }, ref, expires_at?)`.
   - `commit(holdId, amount: number, releaseRest?)` → `commit(holdId, { amount, currency }, releaseRest?)`.
   - `available(id)` возвращает `Money`, а не число; у `Account` и `Hold` — поле `currency`.
   - Новые коды `HoldError`: `CURRENCY_MISMATCH` (валюта не счёта), `ACCOUNT_CONFLICT` (повторное открытие с другим лимитом или валютой; прежде счёт молча перезаписывался и терял `reserved`), `BAD_CURRENCY` (код не по шаблону). `switch` по `HoldError.code` дополните.
   - `expires_at` и `expire(now)` — безопасные целые мс, иначе `RangeError`.
3. **PostgreSQL.** Миграции `sql/001…004` применяйте своим средством или `applyMigrations(pool)`. Хранилищам передавайте пул или соединение в autocommit, не клиент внутри своей транзакции.
4. **Node ≥ 20.19** (`engines`; было `>=20`): на 20.0–20.18 пакет не поддерживается (vitest 5 и матрица CI; расхождение №16).
5. Перенос ядра на другой язык (К3) обязан пройти новые разделы векторов `money`, `holds` (переписан), `ed25519_weak_keys`.

## v0.2.2
- Расхождение №12: `ed25519Verifier` отвергает слабые открытые ключи Ed25519; публичный API без изменений.

## v0.2.1
- ПАО 1.2.0 (К7): таблица ошибок `PAO_ERRORS` из `x-pao-errors`, `retry` по ней в клиенте и заглушке.

## v0.2.0
- CO-3 (К5): подмодуль `/pao` — типы ПАО, клиент с подписью и повторами, сервер-заглушка.
