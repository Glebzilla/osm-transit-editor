/** Теги пакетов правок (changeset) для OSM API и OSMCha. */
export const EDITOR_CHANGESET_NAME = 'osm-transit-editor';
export const EDITOR_VERSION = '0.1';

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

/** XML для POST /api/0.6/changeset/create (теги changeset). */
export function buildCreateChangesetXml(summary: string, extra?: Record<string, string>): string {
  const tags = defaultChangesetTags(summary, extra);
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n<osm version="0.6" generator="' + EDITOR_CHANGESET_NAME + '">\n  <changeset>\n';
  for (const [key, value] of Object.entries(tags)) {
    xml += '    <tag k="' + xmlEscape(key) + '" v="' + xmlEscape(value) + '"/>\n';
  }
  xml += '  </changeset>\n</osm>\n';
  return xml;
}
