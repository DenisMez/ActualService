import { compareVersions, normalize, versionParts } from './core.mjs';

const marker = '\n\n[Актуализация версий сервисов v1]\n';

export function readHistory(note) {
  const index = note.lastIndexOf(marker);
  if (index < 0) return { text: note, events: [], active: null };
  try {
    const history = JSON.parse(note.slice(index + marker.length));
    if (!Array.isArray(history.events)) throw Error();
    const validParent = (parent, index) => parent === null || (Number.isInteger(parent) && parent >= 0
      && parent < index && history.events[parent]?.type === 'release');
    if (!validParent(history.active, history.events.length) || !history.events.every((entry, index) => entry
      && ['release', 'rollback'].includes(entry.type) && versionParts(entry.prior) && versionParts(entry.version)
      && typeof entry.issue === 'string' && typeof entry.service === 'string' && validParent(entry.parent, index)
      && (entry.type === 'rollback' || (typeof entry.origin === 'string' && typeof entry.statusId === 'string'
        && Array.isArray(entry.statuses) && entry.statuses.every(value => typeof value === 'string'))))) throw Error();
    return { text: note.slice(0, index), events: history.events, active: history.active };
  } catch {
    return { invalid: true };
  }
}

export function trackedRelease(note, current) {
  const history = readHistory(note);
  if (history.invalid || history.active === null) return { history };
  const release = history.events[history.active];
  return { history, release: versionParts(current) && compareVersions(current, release.version) === 0 ? release : null };
}

export function keepsReleaseStatus(saved, issue) {
  const accepts = new Set([saved.statusId, ...saved.statuses].map(normalize));
  return accepts.has(normalize(issue.statusId)) || accepts.has(normalize(issue.status));
}

export function changeNote(change, note, origin, statuses, now) {
  const { history, release } = trackedRelease(note, change.current);
  if (history.invalid) throw Error(`Повреждена история версий сервиса «${change.service}».`);
  const event = {
    type: change.result === 'rollback' ? 'rollback' : 'release', issue: change.issue, service: change.service,
    prior: String(change.current), version: change.version, at: now
  };
  let active;
  if (event.type === 'rollback') {
    if (!release || release.service !== change.service || release.issue !== change.issue || release.prior !== change.version) {
      throw Error('Запись для отката изменилась.');
    }
    active = release.parent;
    event.parent = active;
  } else {
    Object.assign(event, { origin, statusId: String(change.statusId), statuses, parent: release ? history.active : null });
    active = history.events.length;
  }
  const events = [...history.events, event];
  return history.text + marker + JSON.stringify({ active, events });
}
