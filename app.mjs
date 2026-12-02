import { compareVersions, evaluateRows, inspectMentions, normalize, RELEASE_STATUS, selectRows, serviceMatchers, versionParts } from './core.mjs';
import { connectJira, connectSheets, ISSUE_SEARCH_LIMIT, JIRA_HOSTS, readIssueStatus, readProjectIssues, rereadIssue, spreadsheetId } from './integrations.mjs';
import { changeNote, keepsReleaseStatus, trackedRelease } from './history.mjs';

const form = document.querySelector('#sync-form');
const fields = document.querySelector('#fields');
const status = document.querySelector('#status');
const results = document.querySelector('#results');
const resultRows = document.querySelector('#result-rows');
const jiraLink = document.querySelector('#jira-link');
const journalSection = document.querySelector('#jira-log');
const journalRows = document.querySelector('#jira-log-rows');
const journalScroll = document.querySelector('#jira-log-scroll');
const journalEmpty = document.querySelector('#jira-log-empty');
const mentionsSection = document.querySelector('#jira-mentions');
const mentionsRows = document.querySelector('#jira-mentions-rows');
const mentionsScroll = document.querySelector('#jira-mentions-scroll');
const mentionsSummary = document.querySelector('#jira-mentions-summary');

function showStatus(message, failed = false) {
  status.textContent = message;
  status.toggleAttribute('data-error', failed);
}

function renderTaskLink(cell, jira, key, commentId, label = key) {
  if (!key) {
    cell.textContent = '—';
    return;
  }
  const link = document.createElement('a');
  const comment = commentId ? `?focusedCommentId=${encodeURIComponent(commentId)}` : '';
  link.href = `${jira}/browse/${encodeURIComponent(key)}${comment}`;
  link.target = '_blank';
  link.rel = 'noopener';
  link.textContent = label;
  cell.append(link);
}

function renderRows(list, jira) {
  resultRows.replaceChildren();
  for (const row of list) {
    const tr = resultRows.insertRow();
    for (const value of [row.service, row.current, row.version]) tr.insertCell().textContent = String(value || '—');
    renderTaskLink(tr.insertCell(), jira, row.issue, row.commentId);
    tr.insertCell().textContent = row.message;
  }
  results.hidden = !list.length;
}

function startJournal(jira) {
  const records = new Map();
  journalRows.replaceChildren();
  journalScroll.hidden = true;
  journalEmpty.hidden = false;
  journalSection.hidden = false;
  return {
    add(stage, issue, description) {
      const id = `${stage}/${issue.key}`;
      if (records.has(id)) return;
      const row = journalRows.insertRow();
      renderTaskLink(row.insertCell(), jira, issue.key);
      row.insertCell().textContent = issue.status || '—';
      row.insertCell().textContent = stage;
      const detail = row.insertCell();
      const base = description ?? (issue.failed ? 'Не удалось прочитать задачу или её комментарии.'
        : `Комментариев прочитано: ${issue.comments.length}.`);
      detail.textContent = base;
      records.set(id, { detail, base, matches: new Map(), commentsRead: issue.commentsRead });
      journalEmpty.hidden = true;
      journalScroll.hidden = false;
    },
    match(stage, key, service, found, commentId) {
      const record = records.get(`${stage}/${key}`);
      if (!record) return;
      record.matches.set(service, { found, commentId });
      record.detail.textContent = record.base;
      for (const [serviceName, match] of record.matches) {
        const line = document.createElement('div');
        line.textContent = `${serviceName} — ${versionLabel(match.found)}`;
        if (match.commentId) {
          line.append(' · ');
          renderTaskLink(line, jira, key, match.commentId, 'комментарий');
        }
        record.detail.append(line);
      }
    },
    finish() {
      for (const record of records.values()) {
        if (record.commentsRead && !record.matches.size) {
          record.detail.textContent = `${record.base} Упоминаний выбранных сервисов не найдено.`;
        }
      }
    }
  };
}

function versionLabel(evidence) {
  if (!evidence) return 'Версия не распознана';
  return evidence.ambiguous ? 'Неоднозначная версия' : evidence.version;
}

function startMentions(jira) {
  const found = new Set();
  mentionsRows.replaceChildren();
  mentionsScroll.hidden = true;
  mentionsSection.hidden = true;
  return {
    add(issue, mentions) {
      if (!mentions.size) return;
      found.add(issue.key);
      for (const { names, commentId, evidence } of mentions.values()) {
        const row = mentionsRows.insertRow();
        renderTaskLink(row.insertCell(), jira, issue.key, evidence?.commentId || commentId);
        row.insertCell().textContent = issue.status;
        row.insertCell().textContent = [...names].join(', ');
        row.insertCell().textContent = versionLabel(evidence);
      }
      mentionsScroll.hidden = false;
      mentionsSection.hidden = false;
      mentionsSummary.textContent = `Задач с упоминаниями: ${found.size}.`;
    },
    finish() {
      mentionsSection.hidden = false;
      if (!found.size) mentionsSummary.textContent = 'В проверенных комментариях упоминаний выбранных сервисов нет.';
    }
  };
}

function listOf(value) {
  return [...new Set(value.split(',').map(part => part.trim()).filter(Boolean))];
}

async function checkTrackedRows(rows, jira, origin, report) {
  const statuses = new Map();
  const decisions = new Map();
  for (const row of rows) {
    if (row.duplicate) continue;
    const { history, release } = trackedRelease(row.note, row.current);
    if (history.invalid || (release && release.service !== row.service)) {
      decisions.set(row.row, { ...row, result: 'review', message: 'История в примечании повреждена или относится к другому сервису.' });
      continue;
    }
    if (!release) continue;
    if (release.origin !== origin) {
      decisions.set(row.row, { ...row, result: 'review', message: 'Для проверки отката выберите Jira, из которой пришла текущая версия.' });
      continue;
    }
    if (!statuses.has(release.issue)) {
      statuses.set(release.issue, await readIssueStatus(jira, release.issue).catch(() => null));
    }
    const status = statuses.get(release.issue);
    const stillReleased = status && keepsReleaseStatus(release, status);
    report({ key: release.issue, ...status }, !status ? 'Не удалось получить статус задачи.'
      : stillReleased ? 'Задача остаётся в релизном статусе.' : 'Задача вышла из релизного статуса.');
    if (!status) {
      decisions.set(row.row, { ...row, issue: release.issue, result: 'review', message: 'Не удалось прочитать статус задачи, по которой внесена версия.' });
    } else if (!stillReleased) {
      decisions.set(row.row, { ...row, issue: release.issue, version: release.prior, result: 'rollback',
        message: 'Задача вышла из релиза. Будет восстановлена предыдущая версия.' });
    }
  }
  return decisions;
}

async function sync(config, apply, journal, mentionTable) {
  const id = spreadsheetId(config.spreadsheet);
  if (!/^[\p{L}]+(?:[-'][\p{L}]+)*(?:\s+[\p{L}]+(?:[-'][\p{L}]+)*){1,2}$/u.test(config.name)) {
    throw Error('Введите фамилию и имя. Отчество можно добавить.');
  }
  if (config.version && !versionParts(config.version)) throw Error('Введите предполагаемую версию в формате 1.2.34.');
  const projects = listOf(config.projects);
  const statuses = [RELEASE_STATUS];
  if (!projects.length || projects.some(project => !/^[a-z][a-z0-9_]*$/i.test(project))) {
    throw Error('Укажите ключи проектов Jira, например KISEMIAS2019 или KIS.');
  }
  if (!config.sheet) throw Error('Укажите имя листа таблицы.');
  await chrome.storage.local.set({ config });
  showStatus('Проверяем вход в Jira…');
  const jira = await connectJira(config.jira);
  showStatus('Читаем Google Таблицу…');
  const google = await connectSheets(id);
  const sheet = await google.read(config.sheet);
  const selected = selectRows(sheet.rows, config);
  if (!selected.rows.length) {
    showStatus('Для указанных ФИО, роли и фильтра сервиса строки не найдены. Проверьте написание имени и выбранную роль.');
    return;
  }
  const versionColumn = selected.columns.version;
  for (const row of selected.rows) row.note = sheet.notes[row.row - 1]?.[versionColumn] ?? '';
  showStatus('Проверяем, остались ли задачи предыдущих обновлений в релизе…');
  const prior = await checkTrackedRows(selected.rows, jira, config.jira, (issue, detail) => journal.add('Проверка отката', issue, detail));
  const services = serviceMatchers(selected.rows, config.service);
  const released = [];
  showStatus(`Ищем последние ${ISSUE_SEARCH_LIMIT} задач Jira во всех статусах…`);
  const checkedTasks = await readProjectIssues(jira, projects,
    (done, total) => showStatus(`Проверено задач Jira: ${done} из ${total}.`), issue => {
      journal.add('Поиск упоминаний', issue);
      if (issue.failed) return;
      const mentions = inspectMentions(issue.comments, services);
      mentionTable.add(issue, mentions);
      for (const [service, mention] of mentions) {
        journal.match('Поиск упоминаний', issue.key, service, mention.evidence, mention.evidence?.commentId || mention.commentId);
      }
      if (mentions.size && normalize(issue.status) === normalize(RELEASE_STATUS)) {
        released.push({ key: issue.key, status: issue.status, statusId: issue.statusId, mentions });
      }
    });
  mentionTable.finish();
  const list = selected.rows.map(row => {
    if (prior.has(row.row)) return prior.get(row.row);
    const result = evaluateRows([row], released, config.version, statuses)[0];
    if (!checkedTasks && result.result === 'same' && !result.issue) {
      result.message = 'Jira не вернула доступных задач в выбранных проектах.';
    }
    return result;
  });
  const updates = list.filter(row => ['update', 'rollback'].includes(row.result));
  if (apply && updates.length) {
    showStatus('Повторно сверяем задачи и строки таблицы…');
    const refreshedIssues = new Map();
    const keys = [...new Set(updates.filter(row => row.result === 'update').map(row => row.issue))];
    for (let i = 0; i < keys.length; i += 4) {
      const batch = await Promise.allSettled(keys.slice(i, i + 4).map(async key => {
        try {
          const issue = await rereadIssue(jira, key);
          refreshedIssues.set(key, { ...issue, mentions: inspectMentions(issue.comments, services) });
          journal.add('Перед записью', issue);
        } catch (error) {
          journal.add('Перед записью', { key, failed: true });
          throw error;
        }
      }));
      const failure = batch.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    }
    const rollbackRows = updates.filter(row => row.result === 'rollback');
    const rollbacks = await checkTrackedRows(rollbackRows, jira, config.jira,
      (issue, detail) => journal.add('Откат перед записью', issue, detail));
    const latest = await google.read(config.sheet);
    const target = selectRows(latest.rows, config);
    if (latest.id !== sheet.id || target.columns.version !== selected.columns.version) throw Error('Во время проверки изменилась структура таблицы. Запустите проверку повторно.');
    const rowsByNumber = new Map(target.rows.map(row => [row.row, row]));
    const now = new Date().toISOString();
    const ready = updates.filter(row => {
      const current = rowsByNumber.get(row.row);
      const refreshed = row.result === 'rollback' ? rollbacks.get(row.row)
        : evaluateRows([row], [refreshedIssues.get(row.issue)], row.version, statuses,
          (...match) => journal.match('Перед записью', ...match))[0];
      if (refreshed?.result !== row.result || refreshed.issue !== row.issue || compareVersions(refreshed.version, row.version) !== 0) {
        Object.assign(row, { result: 'review', message: 'Данные Jira изменились во время проверки. Запустите её повторно.' });
        return false;
      }
      const note = latest.notes[row.row - 1]?.[versionColumn] ?? '';
      if (current?.service !== row.service || current.owner !== row.owner || current.current !== row.current || current.duplicate || note !== row.note) {
        Object.assign(row, { result: 'review', message: 'Строка изменилась в таблице. Запустите проверку повторно.' });
        return false;
      }
      row.commentId = refreshed.commentId;
      row.statusId = refreshed.statusId;
      row.note = changeNote(row, note, config.jira, statuses, now);
      return true;
    });
    if (ready.length) {
      showStatus('Записываем версии и сохраняем историю…');
      await google.apply(latest.id, versionColumn, ready);
      const verified = await google.read(config.sheet);
      const checked = selectRows(verified.rows, config);
      const verifiedRows = new Map(checked.rows.map(row => [row.row, row]));
      for (const row of ready) {
        const actual = verifiedRows.get(row.row);
        if (verified.id !== sheet.id || checked.columns.version !== versionColumn || actual?.service !== row.service
          || actual.current !== row.version || verified.notes[row.row - 1]?.[versionColumn] !== row.note) {
          Object.assign(row, { result: 'review', message: 'Не удалось подтвердить запись. Проверьте ячейку в таблице.' });
        } else if (row.result === 'rollback') {
          Object.assign(row, { result: 'rolled-back', message: 'Предыдущая версия восстановлена.' });
        } else Object.assign(row, { result: 'written', message: 'Версия обновлена.' });
      }
    }
  }
  const changed = list.filter(row => row.result === (apply ? 'written' : 'update')).length;
  const rolledBack = list.filter(row => row.result === (apply ? 'rolled-back' : 'rollback')).length;
  const review = list.filter(row => row.result === 'review').length;
  renderRows(list, config.jira);
  showStatus(`Задач Jira проверено: ${checkedTasks}. Строк реестра: ${list.length}. ${apply ? 'Обновлено' : 'Можно обновить'}: ${changed}. ${apply ? 'Восстановлено' : 'К восстановлению'}: ${rolledBack}. На ручную проверку: ${review}.`);
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  const config = Object.fromEntries([...new FormData(form)].map(([key, value]) => [key, value.trim()]));
  fields.disabled = true;
  results.hidden = true;
  const journal = startJournal(config.jira);
  const mentionTable = startMentions(config.jira);
  try {
    await navigator.locks.request('service-version-sync', { ifAvailable: true }, async lock => {
      if (!lock) throw Error('Обновление уже выполняется в другой вкладке утилиты.');
      await sync(config, event.submitter?.value === 'apply', journal, mentionTable);
    });
    journal.finish();
  } catch (error) {
    showStatus(error.message || 'Не удалось завершить актуализацию.', true);
  } finally {
    fields.disabled = false;
  }
});

form.elements.jira.addEventListener('change', () => {
  jiraLink.href = form.elements.jira.value;
  form.elements.projects.value = JIRA_HOSTS[form.elements.jira.value];
});

chrome.storage.local.get('config').then(({ config }) => {
  for (const [key, value] of Object.entries(config ?? {})) {
    if (form.elements.namedItem(key)) form.elements.namedItem(key).value = value;
  }
  jiraLink.href = form.elements.jira.value;
}).catch(error => showStatus(error.message, true));
