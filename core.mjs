const aliases = {
  service: ['Сервис', 'Название сервиса'],
  developer: ['Ответственный разработчик'],
  analyst: ['Аналитик который вел задачу', 'Аналитик', 'Сотрудник который вел задачу'],
  version: ['Актуальная версия сервиса принятая в Релиз', 'Актуальная версия сервиса', 'Актуальная версия']
};

export const RELEASE_STATUS = 'В Релиз';

function serviceNames(value) {
  return [...new Set(value.split(',').map(name => name.trim().toLowerCase()).filter(Boolean))];
}

export function normalize(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function nameMatches(value, name) {
  const nameParts = text => String(text).normalize('NFKC').toLowerCase().replace(/ё/g, 'е').trim().split(/\s+/u);
  const words = nameParts(value);
  const search = nameParts(name);
  if (words.length < 2 || words.length > 3 || search.length < 2 || search.length > 3) return false;
  if (words.slice(0, 2).sort().join(' ') !== search.slice(0, 2).sort().join(' ')) return false;
  return !words[2] || !search[2] || words[2] === search[2];
}

export function versionParts(value) {
  const match = /^v?(\d{1,15}(?:\.\d{1,15}){1,5})$/i.exec(String(value ?? '').trim());
  return match ? match[1].split('.').map(Number) : null;
}

export function compareVersions(first, second) {
  const a = versionParts(first);
  const b = versionParts(second);
  if (!a || !b) throw Error('Для сравнения нужны числовые версии вида 1.2.34.');
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference) return Math.sign(difference);
  }
  return 0;
}

export function selectRows(rows, filter) {
  const fields = Object.keys(aliases);
  const header = rows.findIndex(row => fields.every(field => row.some(cell => aliases[field].map(normalize).includes(normalize(cell)))));
  if (header < 0) throw Error('На листе не найдены колонки сервиса, актуальной версии, разработчика и аналитика.');
  const columns = Object.fromEntries(fields.map(field => {
    const positions = rows[header].map((cell, index) => aliases[field].map(normalize).includes(normalize(cell)) ? index : -1)
      .filter(index => index !== -1);
    if (positions.length !== 1) throw Error(`Неоднозначный заголовок «${aliases[field][0]}».`);
    return [field, positions[0]];
  }));
  const found = rows.slice(header + 1).flatMap((cells, index) => {
    const service = String(cells[columns.service] ?? '').trim();
    const owner = String(cells[columns[filter.role]] ?? '').trim();
    if (!service || !nameMatches(owner, filter.name)) return [];
    if (filter.service && service.toLowerCase() !== filter.service.trim().toLowerCase() && !serviceNames(service).includes(filter.service.trim().toLowerCase())) return [];
    return [{ row: header + index + 2, service, owner, current: cells[columns.version] ?? '' }];
  });
  const counts = new Map();
  for (const row of found) for (const name of serviceNames(row.service)) counts.set(name, (counts.get(name) ?? 0) + 1);
  return {
    columns,
    rows: found.map(row => ({ ...row, duplicate: serviceNames(row.service).some(name => counts.get(name) > 1) }))
  };
}

const VERSION = /(?<![\p{L}\p{N}_.-])v?\d{1,15}(?:\.\d{1,15}){1,5}(?![\p{L}\p{N}_+-]|\.\d)/giu;
const SERVICE_CHARACTER = '[\\p{L}\\p{N}_.-]';
const QUALIFIER = /^(?:(?:на\s+проверке|версия|version|сервис)\s*[:=]?\s*)*[\s|:=;,–—-]*$/iu;
const NON_RELEASE_LINE = /(?:откат|не\s+(?:в\s+релиз|релизим|включаем|пош[её]л|актуальн)|не\s+использовать|rollback|revert)/iu;

export function serviceMatchers(rows, filter = '') {
  return new Map([...new Set(rows.map(row => row.service))].map(service => {
    const names = serviceNames(service);
    const requested = filter.trim().toLowerCase();
    const pattern = (names.includes(requested) ? [requested] : names).sort((a, b) => b.length - a.length)
      .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    return [service, new RegExp(`(?<!${SERVICE_CHARACTER})(?:${pattern || '(?!)'})(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}_.-])`, 'giu')];
  }));
}

function commentEvidence(body, servicePattern) {
  const candidates = [];
  for (const plain of body.split(/\r?\n/)) {
    const versions = [...plain.matchAll(VERSION)];
    if (!versions.length) continue;
    for (const name of plain.matchAll(servicePattern)) {
      const start = name.index + name[0].length;
      const first = versions.find(version => version.index >= start);
      if (!first || !QUALIFIER.test(plain.slice(start, first.index).trim())) continue;
      if (versions.length > 1 || NON_RELEASE_LINE.test(plain)) return { ambiguous: true };
      candidates.push(first[0].replace(/^v/i, ''));
    }
  }
  if (!candidates.length) return null;
  if (candidates.some(version => compareVersions(version, candidates[0]) !== 0)) return { ambiguous: true };
  return { version: candidates[0] };
}

export function inspectMentions(comments, services) {
  const mentions = new Map();
  for (const comment of comments) {
    const body = String(comment.body ?? '').replace(/[`*_]/g, (symbol, offset, source) =>
      symbol === '_' && /[\p{L}\p{N}_]/u.test(source[offset - 1] ?? '') && /[\p{L}\p{N}_]/u.test(source[offset + 1] ?? '') ? symbol : '');
    for (const [service, pattern] of services) {
      const names = [...body.matchAll(pattern)].map(name => name[0].toLowerCase());
      if (!names.length) continue;
      const commentId = String(comment.id ?? '');
      const mention = mentions.get(service) ?? { names: new Set(), commentId };
      for (const name of names) mention.names.add(name);
      if (!mention.evidence) {
        const found = commentEvidence(body, pattern);
        if (found) mention.evidence = { ...found, commentId };
      }
      mentions.set(service, mention);
    }
  }
  return mentions;
}

export function evaluateRows(rows, issues, proposed, releaseValues, onMatch) {
  const statuses = new Set(releaseValues.map(normalize));
  const services = serviceMatchers(rows);
  return rows.map(row => {
    if (row.duplicate) return { ...row, result: 'review', message: 'Несколько строк этого сервиса у выбранного ответственного.' };
    if (!versionParts(row.current)) return { ...row, result: 'review', message: 'В ячейке нет одной числовой версии.' };
    if (proposed && compareVersions(proposed, row.current) <= 0) {
      return { ...row, result: 'same', message: 'Указанная версия не выше версии в таблице.' };
    }
    const evidence = [];
    const ambiguous = [];
    for (const issue of issues) {
      if (!statuses.has(normalize(issue.status)) && !statuses.has(normalize(issue.statusId))) continue;
      const found = (issue.mentions ?? inspectMentions(issue.comments, services)).get(row.service)?.evidence;
      if (!found) continue;
      onMatch?.(issue.key, row.service, found, found.commentId);
      if (found.ambiguous) ambiguous.push(issue.key);
      else evidence.push({ ...found, issue: issue.key, statusId: issue.statusId });
    }
    const confirmed = evidence.filter(item => !proposed || compareVersions(item.version, proposed) === 0)
      .sort((a, b) => compareVersions(b.version, a.version))[0];
    if (confirmed && compareVersions(confirmed.version, row.current) > 0) {
      return { ...row, ...confirmed, result: 'update', message: 'В Jira подтверждена более высокая версия.' };
    }
    if (ambiguous.length) {
      return { ...row, result: 'review', issue: ambiguous[0], message: 'В релизной задаче указано несколько версий или есть упоминание отката.' };
    }
    return { ...row, ...confirmed, result: 'same', message: confirmed
      ? 'Подтверждённая версия не выше версии в таблице.'
      : 'В комментариях к релизным задачам подтверждение не найдено.' };
  });
}
