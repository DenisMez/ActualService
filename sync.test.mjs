import assert from 'node:assert/strict';
import test from 'node:test';
import { compareVersions, evaluateRows, inspectMentions, selectRows, serviceMatchers } from './core.mjs';
import { connectJira, connectSheets, readProjectIssues, spreadsheetId } from './integrations.mjs';
import { changeNote, keepsReleaseStatus, readHistory, trackedRelease } from './history.mjs';

const sheet = [
  ['Сервисы КИС'],
  ['Сервис', 'Краткое описание', 'WIKI', 'Name space', 'Ответственный разработчик',
    'Актуальная версия сервиса принятая в Релиз', 'Релиз', 'Задача с актуальной версией', 'Аналитик который вел задачу'],
  ['cardio', '', '', '', 'Иванов Иван', '1.2.9', '', '', 'Петрова Анна'],
  ['cardio-adapter', '', '', '', 'Петрова Анна', '2.0.0', '', '', 'Иванов Иван'],
  ['pmp', '', '', '', 'Иван Иванов', '1.0.6, 1.0.5']
];
const developer = { name: 'Иванов Иван Иванович', role: 'developer' };
const rows = selectRows(sheet, developer).rows;
const comment = (body, id = '1') => ({ id, body });
const issue = (key, status, ...comments) => ({ key, status, comments });

test('selects role and exact service, with either name order and optional patronymic', () => {
  assert.deepEqual(rows.map(row => [row.row, row.service]), [[3, 'cardio'], [5, 'pmp']]);
  assert.deepEqual(selectRows(sheet, { ...developer, role: 'analyst' }).rows.map(row => row.service), ['cardio-adapter']);
  assert.deepEqual(selectRows(sheet, { ...developer, service: 'CARDIO' }).rows.map(row => row.service), ['cardio']);
});

test('reads the new Services layout with the employee heading and the version in column C', () => {
  const registry = [[], [
    'Сервис', 'Ответственный разработчик', 'Актуальная версия сервиса принятая в Релиз',
    'Релиз', 'Задача с актуальной версией', 'Сотрудник который вел задачу'
  ], ['cardio', 'Иванов Иван', '1.2.9', '', '', 'Петрова Анна']];
  const selected = selectRows(registry, { name: 'Петрова Анна', role: 'analyst' });
  assert.deepEqual(selected.columns, { service: 0, developer: 1, analyst: 5, version: 2 });
  assert.deepEqual(selected.rows.map(({ service, owner, current, row }) => [service, owner, current, row]),
    [['cardio', 'Петрова Анна', '1.2.9', 3]]);
  assert.equal(selectRows(registry, developer).rows[0].service, 'cardio');
});

test('uses the highest released version and excludes other services and unreleased tasks', () => {
  assert.equal(compareVersions('1.2.10', '1.2.9'), 1);
  const issues = [
    issue('APP-1', 'В релиз', comment('Версия на проверке | `cardio` | v1.2.10', '51')),
    issue('APP-2', 'В релиз', comment('cardio версия 1.2.8')),
    issue('APP-3', 'Проверка', comment('cardio 2.0.0')),
    issue('APP-4', 'В релиз', comment('cardio-adapter: 9.0.0')),
    issue('APP-5', 'В релиз', comment('cardio.example: 9.0.0'))
  ];
  const [cardio, pmp] = evaluateRows(rows, issues, '', ['В релиз']);
  assert.deepEqual([cardio.result, cardio.version, cardio.issue, cardio.commentId], ['update', '1.2.10', 'APP-1', '51']);
  assert.equal(pmp.result, 'review');
  assert.equal(evaluateRows(rows, issues, '2.0.0', ['В релиз'])[0].result, 'same');
  assert.equal(evaluateRows(rows, issues, '1.2.10', ['В релиз'])[0].result, 'update');
  assert.equal(evaluateRows(rows, issues, '1.2.8', ['В релиз'])[0].result, 'same');
});

test('keeps current version when evidence is old, unreleased, ambiguous or superseded', () => {
  const [row] = rows;
  const run = tasks => evaluateRows([row], tasks, '', ['Релиз'])[0].result;
  assert.equal(run([issue('APP-1', 'Релиз', comment('cardio: 1.2.8'))]), 'same');
  assert.equal(run([issue('APP-2', 'Проверка', comment('cardio: 2.0.0'))]), 'same');
  assert.equal(run([issue('APP-3', 'Релиз', comment('cardio: 1.2.9'), comment('cardio: 2.0.0'))]), 'same');
  assert.equal(run([issue('APP-4', 'Релиз', comment('cardio: 1.2.10, 2.0.0'))]), 'review');
  assert.equal(run([issue('APP-5', 'Релиз', comment('cardio: 2.0.0 не включаем'))]), 'review');
  assert.equal(run([issue('APP-6', 'Релиз', comment('cardio: 1.2.10-rc.2'))]), 'same');
  assert.equal(run([issue('APP-7', 'Релиз', comment('cardio: 1.2.10\ncardio-adapter: 7.0.0'))]), 'update');
});

test('reads tasks and comments across all statuses without a status filter', async () => {
  const requests = [];
  const release = { id: '10', name: 'Релиз' };
  const get = async path => {
    const url = new URL(path, 'https://test.invalid');
    const startAt = Number(url.searchParams.get('startAt'));
    requests.push(url);
    if (url.pathname.endsWith('/search')) {
      assert.equal(url.searchParams.get('jql'), 'project in ("APP") ORDER BY created DESC, key DESC');
      return { startAt, total: 2, issues: [{ key: `APP-${startAt + 1}`, fields: { status: startAt ? release : { id: '20', name: 'Проверка' },
        ...(startAt ? { comment: { startAt: 0, total: 0, comments: [] } } : {}) } }] };
    }
    return { startAt, total: 2, comments: [{ id: `${startAt + 1}`, created: '2026-01-01', body: 'cardio: 1.2.10' }] };
  };
  const tasks = [];
  const count = await readProjectIssues(get, ['APP'], () => {}, task => tasks.push(task));
  assert.equal(requests.length, 4);
  assert.deepEqual(tasks[0].comments.map(entry => entry.id), ['2', '1']);
  assert.equal(tasks[0].status, 'Проверка');
  assert.equal(count, 2);
});

test('caps the combined projects search at the 500 newest tasks', async () => {
  const offsets = [];
  const progress = [];
  const inspected = [];
  const get = async path => {
    const params = new URL(path, 'https://test.invalid').searchParams;
    assert.equal(params.get('jql'), 'project in ("APP","OTHER") ORDER BY created DESC, key DESC');
    const startAt = Number(params.get('startAt'));
    const maxResults = Number(params.get('maxResults'));
    offsets.push(startAt);
    assert.equal(maxResults, Math.min(50, 500 - startAt));
    return { startAt, total: 520, issues: Array.from({ length: 49 }, (_, index) => {
      const number = 520 - startAt - index;
      return { key: `${number % 2 ? 'APP' : 'OTHER'}-${number}`, fields: {
        status: { id: '20', name: 'Проверка' }, comment: { startAt: 0, total: 0, comments: [] }
      } };
    }) };
  };
  const count = await readProjectIssues(get, ['APP', 'OTHER'], (...step) => progress.push(step), task => inspected.push(task.key));
  assert.equal(count, 500);
  assert.equal(inspected.length, 500);
  assert.equal(inspected[0], 'OTHER-520');
  assert.equal(inspected.at(-1), 'APP-21');
  assert.equal(offsets.at(-1), 490);
  assert.deepEqual(progress.at(-1), [500, 500]);
});

test('identifies individual services listed in one cell and keeps mentions without a version', () => {
  const grouped = [...sheet, ['simi, simi_service', '', '', '', 'Иванов Иван', '1.0.51']];
  const found = selectRows(grouped, { ...developer, service: 'simi' }).rows;
  assert.equal(found.length, 1);
  const remarks = [comment('Проверили simi.', '3'), comment('simi_service 1.0.53', '2'), comment('x_simi 9.0.0', '1')];
  let matches = inspectMentions(remarks, serviceMatchers(found));
  let mention = matches.get(found[0].service);
  assert.deepEqual([...mention.names], ['simi', 'simi_service']);
  assert.equal(mention.evidence.version, '1.0.53');
  matches = inspectMentions(remarks, serviceMatchers(found, 'simi'));
  mention = matches.get(found[0].service);
  assert.deepEqual([...mention.names], ['simi']);
  assert.equal(mention.commentId, '3');
  assert.equal(mention.evidence, undefined);
});

test('requires a Jira browser tab and authenticates in that tab', async () => {
  const old = globalThis.chrome;
  const jira = 'https://jira.mos.social';
  let tabs = [];
  globalThis.chrome = { tabs: { query: async () => tabs }, scripting: { executeScript: async details => {
    assert.equal(details.target.tabId, 17);
    assert.deepEqual(details.args, [jira, '/rest/api/2/myself']);
    return [{ result: { status: 200, data: { name: 'user' } } }];
  } } };
  try {
    await assert.rejects(() => connectJira(jira), /Откройте/);
    tabs = [{ id: 17 }];
    assert.equal(typeof await connectJira(jira), 'function');
  } finally { globalThis.chrome = old; }
});

test('writes the version as text and its history note in the same cell update', async () => {
  const old = globalThis.chrome;
  const oldFetch = globalThis.fetch;
  globalThis.chrome = { runtime: { getManifest: () => ({ oauth2: { client_id: 'configured' } }) },
    identity: { getAuthToken: async () => ({ token: 'test-token' }) } };
  globalThis.fetch = async (url, options) => {
    assert.equal(url, 'https://sheets.googleapis.com/v4/spreadsheets/sheet_id:batchUpdate');
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    const { requests } = JSON.parse(options.body);
    assert.deepEqual(requests[0].updateCells, {
      start: { sheetId: 7, rowIndex: 2, columnIndex: 5 },
      rows: [{ values: [{ userEnteredValue: { stringValue: '1.2.10' }, note: 'history' }] }],
      fields: 'userEnteredValue,note'
    });
    return { ok: true, json: async () => ({ replies: [{}] }) };
  };
  try {
    const google = await connectSheets(spreadsheetId('https://docs.google.com/spreadsheets/d/sheet_id/edit'));
    await google.apply(7, 5, [{ row: 3, current: '1.2.9', version: '1.2.10', note: 'history' }]);
  } finally {
    globalThis.fetch = oldFetch;
    globalThis.chrome = old;
  }
});

test('records release history and restores older versions in order while preserving prior notes', () => {
  const origin = 'https://jira.mos.social';
  const statuses = ['В релиз'];
  const now = '2026-12-01T10:00:00Z';
  const write = (current, version, key, note, result = 'update') => changeNote({
    service: 'cardio', current, version, issue: key, statusId: '10', result
  }, note, origin, statuses, now);
  const first = write('1.2.9', '1.2.10', 'APP-1', 'Моё примечание');
  const second = write('1.2.10', '1.2.11', 'APP-2', first);
  const current = trackedRelease(second, '1.2.11').release;
  assert.equal(current.prior, '1.2.10');
  assert.equal(current.issue, 'APP-2');
  assert.equal(keepsReleaseStatus(current, { status: 'Переименованный релиз', statusId: '10' }), true);
  assert.equal(keepsReleaseStatus(current, { status: 'Проверка', statusId: '22' }), false);
  assert.equal(trackedRelease(second, '3.0.0').release, null);
  const rolledBack = write('1.2.11', '1.2.10', 'APP-2', second, 'rollback');
  assert.equal(trackedRelease(rolledBack, '1.2.10').release.issue, 'APP-1');
  const baseline = write('1.2.10', '1.2.9', 'APP-1', rolledBack, 'rollback');
  const history = readHistory(baseline);
  assert.equal(history.text, 'Моё примечание');
  assert.equal(history.active, null);
  assert.deepEqual(history.events.map(event => [event.type, event.prior, event.version]), [
    ['release', '1.2.9', '1.2.10'], ['release', '1.2.10', '1.2.11'],
    ['rollback', '1.2.11', '1.2.10'], ['rollback', '1.2.10', '1.2.9']
  ]);
  assert.equal(readHistory(`${second} damaged`).invalid, true);
});

test('the form previews, applies an update, and rolls it back on the next run', async () => {
  const saved = new Map(['chrome', 'document', 'navigator', 'FormData', 'fetch'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const use = (key, value) => Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  const elements = Object.fromEntries(Object.entries({ ...developer, service: 'cardio', version: '',
    sheet: 'Services', jira: 'https://jira.mos.social', projects: 'APP', spreadsheet: 'https://docs.google.com/spreadsheets/d/test_sheet/edit' })
    .map(([key, value]) => [key, { value, addEventListener() {} }]));
  const form = {
    elements: { ...elements, namedItem: key => elements[key] },
    addEventListener(_, handler) { this.submit = handler; }
  };
  const statusLine = { textContent: '', toggleAttribute() {} };
  const journal = [];
  const mentions = [];
  const element = () => ({ textContent: '', children: [], append(value) { this.children.push(value); } });
  const tableBody = list => ({
    replaceChildren() { list.length = 0; },
    insertRow() {
      const cells = [];
      list.push(cells);
      return { insertCell() { const cell = element(); cells.push(cell); return cell; } };
    }
  });
  const ui = { '#sync-form': form, '#fields': {}, '#status': statusLine, '#results': {}, '#jira-link': {},
    '#jira-log': {}, '#jira-log-scroll': {}, '#jira-log-empty': {}, '#jira-log-rows': tableBody(journal),
    '#jira-mentions': {}, '#jira-mentions-scroll': {}, '#jira-mentions-summary': {}, '#jira-mentions-rows': tableBody(mentions),
    '#result-rows': { replaceChildren() {}, insertRow: () => ({ insertCell: () => ({ append() {} }) }) } };
  use('document', { querySelector: key => ui[key], createElement: element });
  use('FormData', class { *[Symbol.iterator]() { for (const [key, field] of Object.entries(elements)) yield [key, field.value]; } });
  use('navigator', { locks: { request: async (_, __, action) => action({}) } });
  let released = true;
  let stored = { userEnteredValue: { stringValue: '1.2.9' }, note: 'Команда проверила базовую версию.' };
  const key = 'APP-1';
  use('chrome', {
    storage: { local: { get: async () => ({}), set: async () => {} } },
    runtime: { getManifest: () => ({ oauth2: { client_id: 'configured' } }) },
    identity: { getAuthToken: async () => ({ token: 'test-token' }) }, tabs: { query: async () => [{ id: 1 }] },
    scripting: { executeScript: async ({ args: [_, path] }) => {
      const fields = { status: released ? { id: '10', name: 'В Релиз' } : { id: '20', name: 'Проверка' },
        comment: { startAt: 0, total: 1, comments: [comment('cardio: 1.2.10')] } };
      const other = { key: 'APP-2', fields: { ...fields, comment: { startAt: 0, total: 0, comments: [] } } };
      const pending = { key: 'APP-3', fields: { status: { id: '20', name: 'Проверка' },
        comment: { startAt: 0, total: 1, comments: [comment('cardio: 2.0.0', '7')] } } };
      const noVersion = { key: 'APP-4', fields: { ...fields,
        comment: { startAt: 0, total: 1, comments: [comment('Обсудили cardio.', '8')] } } };
      const data = path.endsWith('/myself') ? { name: 'user' }
        : path.includes('/search?') ? { startAt: 0, total: 4, issues: [{ key, fields }, other, pending, noVersion] }
          : { key, fields };
      return [{ result: { status: 200, data } }];
    } }
  });
  use('fetch', async (url, options) => {
    if (options.method === 'POST') stored = JSON.parse(options.body).requests[0].updateCells.rows[0].values[0];
    const rowData = sheet.slice(0, 3).map(row => ({ values: row.map(value => ({ userEnteredValue: { stringValue: value } })) }));
    rowData[2].values[5] = stored;
    return { ok: true, json: async () => ({ sheets: [{ properties: { title: 'Services', sheetId: 7 }, data: [{ rowData }] }] }) };
  });
  const submit = value => form.submit({ preventDefault() {}, submitter: { value } });
  try {
    await import('./app.mjs');
    await submit('preview');
    assert.match(statusLine.textContent, /Можно обновить: 1/);
    assert.equal(stored.userEnteredValue.stringValue, '1.2.9');
    assert.deepEqual(journal.map(row => row[0].children[0].textContent), ['APP-1', 'APP-2', 'APP-3', 'APP-4']);
    assert.match(journal[0][3].children[0].textContent, /cardio.*1\.2\.10/);
    assert.match(journal[0][3].children[0].children[1].href, /focusedCommentId=1/);
    assert.match(journal[1][3].textContent, /Упоминаний выбранных сервисов не найдено/);
    assert.deepEqual(mentions.map(row => [row[0].children[0].textContent, row[1].textContent, row[3].textContent]),
      [['APP-1', 'В Релиз', '1.2.10'], ['APP-3', 'Проверка', '2.0.0'], ['APP-4', 'В Релиз', 'Версия не распознана']]);
    await submit('apply');
    assert.match(statusLine.textContent, /Обновлено: 1/);
    assert.equal(stored.userEnteredValue.stringValue, '1.2.10');
    assert.ok(journal.some(row => row[2].textContent === 'Перед записью'));
    released = false;
    await submit('apply');
    assert.match(statusLine.textContent, /Восстановлено: 1/);
    assert.equal(stored.userEnteredValue.stringValue, '1.2.9');
    assert.deepEqual(readHistory(stored.note).events.map(event => event.type), ['release', 'rollback']);
    assert.deepEqual(journal.filter(row => row[2].textContent !== 'Поиск упоминаний').map(row => [row[1].textContent, row[2].textContent]),
      [['Проверка', 'Проверка отката'], ['Проверка', 'Откат перед записью']]);
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});
