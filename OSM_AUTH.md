# Вход через OpenStreetMap (OAuth 2.0 + PKCE) и теги пакетов правок

## Что уже готово в коде

- Кнопка **👤 OSM** в шапке: вход/выход через osm.org.
- OAuth 2.0 Authorization Code + PKCE (без client secret — подходит для статического сайта на GitHub Pages).
- Запрашиваемые права: `read_prefs` (имя пользователя) и `write_api` (на будущее для загрузки правок; сейчас загрузка не выполняется).
- Токен хранится в `localStorage` браузера (`otc.osm.token`) до выхода из аккаунта.
- `src/changeset.ts` — заготовка тегов и XML для будущего создания changeset.

## Что нужно сделать один раз (регистрация приложения OSM)

1. Открой https://www.openstreetmap.org/oauth2/applications/new (под своим аккаунтом OSM).
2. **Name:** `OSM Transit Editor`.
3. **Redirect URI** (по одному на строку, точное совпадение со слешем):
   - `https://glebzilla.github.io/osm-transit-editor/`
   - `http://localhost:5173/` (если тестируешь локально; для `npm run preview` добавь `http://localhost:4173/`)
4. **Confidential application** — галочку НЕ ставить (публичный клиент + PKCE).
5. **Scopes:** отметь `read_prefs` и `write_api`.
6. Создай приложение и скопируй **Client ID**.
7. Впиши его в `src/oauth.ts`:
   ```ts
   export const OSM_CLIENT_ID = 'вставь_сюда_Client_ID';
   ```
   Затем `npm run build`, коммит и пуш в `main`.

Для быстрой проверки без пересборки можно выполнить в консоли браузера:
```js
localStorage.setItem('otc.osm.clientId', 'Client_ID');
```
(это перекрывает константу; после выхода из аккаунта ключ не удаляется).

## Теги пакетов правок (changeset) для OSMCha

В `src/changeset.ts` (`defaultChangesetTags(summary, extra)`) заложены:

| Тег | Значение |
|---|---|
| `created_by` | `osm-transit-editor/0.1` |
| `comment` | краткое описание действий, например «OSM Transit Editor: новый маршрут Автобус 88, route_master, остановки» |
| `host` | `https://glebzilla.github.io/osm-transit-editor/` |
| `locale` | `ru` |
| `hashtags` | `#osm-transit-editor` |

Опционально можно добавить:
- `source=survey` или `source=local knowledge` — если маршрут записан на месте;
- `imagery_used=Esri World Imagery` — если правили по спутнику (как в iD);
- `review_requested=yes` — если хотим, чтобы правки было удобно отфильтровать в OSMCha на проверку.

В OSMCha по этим тегам можно искать пакеты правок: по `created_by`, `hashtags`, `comment` и пользователю.

## Как будет выглядеть будущая загрузка (когда включим)

1. `POST https://api.openstreetmap.org/api/0.6/changeset/create` с XML из `buildCreateChangesetXml(summary)` и заголовком `Authorization: Bearer <token>` → получаем id changeset.
2. `POST /api/0.6/changeset/{id}/upload` с нашим `changes.osm` (обёрнутым в `<osmChange>` / с action-атрибутами).
3. `PUT /api/0.6/changeset/{id}/close`.
4. При ошибке — закрытие changeset и показ ошибки пользователю.

Пока эти шаги намеренно не подключены: сайт только авторизует и помнит пользователя.
