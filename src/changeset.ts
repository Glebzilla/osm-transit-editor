import packageInfo from '../package.json';

/** Теги пакетов правок (changeset) для OSM API и OSMCha. */
export const EDITOR_CHANGESET_NAME = 'osm-transit-editor';
/** Версия берётся из package.json, чтобы created_by в changeset не отставал от релиза. */
export const EDITOR_VERSION = String(packageInfo.version);

function xmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function defaultChangesetTags(summary: string, extra?: Record<string, string>): Record<string, string> {
  const tags: Record<string, string> = {
    created_by: EDITOR_CHANGESET_NAME + '/' + EDITOR_VERSION,
    comment: summary.trim() || 'Правки OSM Transit Editor',
    host: 'https://glebzilla.github.io/osm-transit-editor/',
    locale: 'ru',
    hashtags: '#osm-transit-editor',
  };
  for (const [key, value] of Object.entries(extra ?? {})) {
    const k = key.trim();
    const v = value.trim();
    if (k && v) tags[k] = v;
  }
  return tags;
}

/** XML для PUT /api/0.6/changeset/create (теги changeset). */
export function buildCreateChangesetXml(summary: string, extra?: Record<string, string>): string {
  const tags = defaultChangesetTags(summary, extra);
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n<osm version="0.6" generator="' + EDITOR_CHANGESET_NAME + '">\n  <changeset>\n';
  for (const [key, value] of Object.entries(tags)) {
    xml += '    <tag k="' + xmlEscape(key) + '" v="' + xmlEscape(value) + '"/>\n';
  }
  xml += '  </changeset>\n</osm>\n';
  return xml;
}

export interface OsmChangeParts {
  create: string[];
  modify: string[];
  delete: string[];
}

const OSM_ELEMENT_RE = /<(node|way|relation)\b[^>]*?(?:\/>|>[\s\S]*?<\/\1>)/g;

/**
 * Превратить .osm (JOSM-формат с action="modify"/"delete" и отрицательными id)
 * в osmChange для загрузки через OSM API. Неизменённые существующие объекты
 * (контекст для JOSM) пропускаются.
 */
export function osmChangeFromOsm(osmXml: string): { xml: string; created: number; modified: number; deleted: number; total: number; osmChange: string } {
  const parts: OsmChangeParts = { create: [], modify: [], delete: [] };
  for (const match of osmXml.matchAll(OSM_ELEMENT_RE)) {
    const block = match[0];
    const openEnd = block.indexOf('>');
    const openTag = openEnd >= 0 ? block.slice(0, openEnd + 1) : block;
    const idMatch = /\bid="(-?\d+)"/.exec(openTag);
    if (!idMatch) continue;
    const id = Number(idMatch[1]);
    const action = /\baction="([^"]+)"/.exec(openTag)?.[1] ?? '';
    const cleaned = block.replace(/^(\s*<(?:node|way|relation)\b[^>]*?)\s+action="[^"]*"/, '$1');
    if (action === 'delete') {
      parts.delete.push(cleaned);
    } else if (action === 'modify') {
      parts.modify.push(cleaned);
    } else if (!action && id < 0) {
      parts.create.push(cleaned);
    }
    // существующие объекты без action — контекст для JOSM, в загрузку не идут
  }
  let body = '';
  for (const key of ['create', 'modify', 'delete'] as const) {
    if (parts[key].length === 0) continue;
    body += '  <' + key + '>\n';
    for (const block of parts[key]) body += block.split('\n').map((line) => '    ' + line).join('\n') + '\n';
    body += '  </' + key + '>\n';
  }
  const osmChange = '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<osmChange version="0.6" generator="' + EDITOR_CHANGESET_NAME + '">\n'
    + body
    + '</osmChange>\n';
  const created = parts.create.length;
  const modified = parts.modify.length;
  const deleted = parts.delete.length;
  return { xml: osmChange, created, modified, deleted, total: created + modified + deleted, osmChange };
}

/** Добавить changeset="id" ко всем node/way/relation в osmChange: OSM API требует его у изменяемых и удаляемых объектов. */
export function withChangesetId(osmChangeXml: string, changesetId: number): string {
  return osmChangeXml.replace(/<(node|way|relation)\b([^>]*?)(\/?)>/g, (full, tag: string, attrs: string, slash: string) => {
    if (/\bchangeset="/.test(attrs)) return full;
    return '<' + tag + attrs + ' changeset="' + changesetId + '"' + slash + '>';
  });
}

const OSM_API = 'https://api.openstreetmap.org/api/0.6';

/** Текст ошибки OSM API: убираем HTML-страницу, оставляем короткую суть. */
function shortOsmError(status: number, text: string): string {
  const clean = text.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const head = clean.slice(0, 240);
  return 'OSM ' + status + (head ? ': ' + head : '');
}

export interface OsmUploadResult {
  changesetId: number;
  url: string;
  /** Ответ <diffResult> от OSM: old_id → new_id / new_version для созданных и изменённых объектов. */
  diffResult: string;
}

export interface OsmDiffEntry {
  newId: number;
  newVersion: number;
}
/** Разобрать <diffResult> OSM API в карту «тип:old_id → { newId, newVersion }». */
export function parseOsmDiffResult(xml: string): Map<string, OsmDiffEntry> {
  const out = new Map<string, OsmDiffEntry>();
  for (const match of xml.matchAll(/<(node|way|relation)\b([^>]*?)\/?>/g)) {
    const attrs = match[2];
    const attr = (name: string): string => {
      const found = new RegExp('\\b' + name + '="([^"]*)"').exec(attrs);
      return found ? found[1] : '';
    };
    const oldId = Number(attr('old_id'));
    const newIdRaw = attr('new_id');
    const newId = Number(newIdRaw || String(oldId));
    const newVersion = Number(attr('new_version'));
    if (!Number.isFinite(oldId) || !Number.isFinite(newId)) continue;
    out.set(match[1] + ':' + oldId, {
      newId,
      newVersion: Number.isFinite(newVersion) && newVersion > 0 ? newVersion : 0,
    });
  }
  return out;
}

/** Конфликт версий при загрузке в OSM: объект успели изменить на сервере. */
export interface OsmVersionConflict {
  type: 'node' | 'way' | 'relation';
  id: number;
  providedVersion: number;
  serverVersion: number;
}

/** Разобрать ответ OSM API с ошибкой Version mismatch (может быть несколько строк). */
export function parseOsmVersionConflicts(text: string): OsmVersionConflict[] {
  const out: OsmVersionConflict[] = [];
  const re = /Version mismatch:\s*Provided\s+(\d+),\s*server had:\s*(\d+)\s+of\s+(Node|Way|Relation)\s+(\d+)/gi;
  for (const match of text.matchAll(re)) {
    const type = match[3].toLowerCase() as OsmVersionConflict['type'];
    const id = Number(match[4]);
    const providedVersion = Number(match[1]);
    const serverVersion = Number(match[2]);
    if ((type === 'node' || type === 'way' || type === 'relation')
      && Number.isFinite(id) && Number.isFinite(providedVersion) && Number.isFinite(serverVersion)) {
      if (!out.some((item) => item.type === type && item.id === id)) {
        out.push({ type, id, providedVersion, serverVersion });
      }
    }
  }
  return out;
}

/** Ошибка загрузки из-за устаревших версий: можно обновить версии/слить правки и повторить. */
export class OsmVersionConflictError extends Error {
  conflicts: OsmVersionConflict[];
  changesetId: number;
  constructor(message: string, conflicts: OsmVersionConflict[], changesetId: number) {
    super(message);
    this.name = 'OsmVersionConflictError';
    this.conflicts = conflicts;
    this.changesetId = changesetId;
  }
}

/** Создать changeset, загрузить osmChange и закрыть changeset (при ошибке тоже закрываем). */
export async function uploadOsmChange(
  token: string,
  summary: string,
  osmChangeXml: string,
  extraTags?: Record<string, string>,
  onProgress?: (step: string) => void,
): Promise<OsmUploadResult> {
  const headers = { Authorization: 'Bearer ' + token };
  onProgress?.('Создаём пакет правок…');
  // OSM API создаёт changeset только методом PUT (POST отдаёт 404).
  const createRes = await fetch(OSM_API + '/changeset/create', {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'text/xml; charset=utf-8' },
    body: buildCreateChangesetXml(summary, extraTags),
  });
  const createText = await createRes.text().catch(() => '');
  if (!createRes.ok) throw new Error('Не удалось создать пакет правок (changeset/create): ' + shortOsmError(createRes.status, createText));
  const changesetId = Number(createText.trim());
  if (!Number.isInteger(changesetId) || changesetId <= 0) throw new Error('OSM не вернул id пакета правок: ' + createText.slice(0, 120));
  let uploadError: Error | null = null;
  let diffResult = '';
  try {
    onProgress?.('Загружаем изменения в changeset #' + changesetId + '…');
    const uploadRes = await fetch(OSM_API + '/changeset/' + changesetId + '/upload', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'text/xml; charset=utf-8' },
      body: withChangesetId(osmChangeXml, changesetId),
    });
    const uploadText = await uploadRes.text().catch(() => '');
    if (!uploadRes.ok) {
      const message = 'Не удалось загрузить изменения: ' + shortOsmError(uploadRes.status, uploadText);
      const conflicts = parseOsmVersionConflicts(uploadText);
      if (conflicts.length > 0) throw new OsmVersionConflictError(message, conflicts, changesetId);
      throw new Error(message);
    }
    diffResult = uploadText;
  } catch (error) {
    uploadError = error instanceof Error ? error : new Error(String(error));
  } finally {
    try {
      await fetch(OSM_API + '/changeset/' + changesetId + '/close', { method: 'PUT', headers });
    } catch { /* попробуем закрыть, даже если сеть моргнула */ }
  }
  if (uploadError) {
    uploadError.message += ' (changeset #' + changesetId + ' закрыт)';
    if (uploadError instanceof OsmVersionConflictError) throw uploadError;
    throw uploadError;
  }
  return { changesetId, url: 'https://www.openstreetmap.org/changeset/' + changesetId, diffResult };
}
