const PAGE_SIZE = 50;
export const ISSUE_SEARCH_LIMIT = 500;
const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets/';

export const JIRA_HOSTS = {
  'https://jira.mos.social': 'KISEMIAS2019',
  'http://jira.oblteh:8080': 'KIS'
};

export async function connectJira(origin) {
  if (!Object.hasOwn(JIRA_HOSTS, origin)) throw Error('Выберите поддерживаемую Jira.');
  const [tab] = await chrome.tabs.query({ url: `${origin}/*` });
  if (!tab) throw Error(`Откройте ${origin} в этом профиле браузера, войдите и повторите запуск.`);
  const get = async path => {
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [origin, path],
      func: async (expected, endpoint) => {
        if (location.origin !== expected || !endpoint.startsWith('/rest/api/2/')) return { status: 0 };
        const response = await fetch(endpoint, {
          credentials: 'same-origin', redirect: 'manual', headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(35000)
        });
        if (!response.ok || !response.headers.get('content-type')?.includes('json')) return { status: response.status };
        return { status: response.status, data: await response.json() };
      }
    }).catch(() => { throw Error('Не удалось прочитать Jira. Проверьте сеть и оставьте вкладку Jira открытой.'); });
    if (!frame?.result?.data) {
      const status = frame?.result?.status;
      if (!status || [200, 302, 401, 403].includes(status)) throw Error('Jira не дала доступ к API. Проверьте вход и права на проект во вкладке Jira.');
      throw Error(`Jira вернула HTTP ${status}. Проверьте доступ к проекту и задачам.`);
    }
    return frame.result.data;
  };
  const account = await get('/rest/api/2/myself');
  if (!(account.key || account.name || account.accountId)) throw Error('Jira не подтвердила вход пользователя.');
  return get;
}

const jqlString = value => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

async function loadComments(get, key, initial) {
  if (Array.isArray(initial?.comments) && initial.startAt === 0 && initial.total === initial.comments.length) {
    return initial.comments;
  }
  const all = [];
  for (;;) {
    const params = new URLSearchParams({ startAt: all.length, maxResults: PAGE_SIZE });
    const data = await get(`/rest/api/2/issue/${encodeURIComponent(key)}/comment?${params}`);
    if (!Array.isArray(data.comments) || !Number.isInteger(data.total) || data.total < 0 || data.startAt !== all.length) {
      throw Error(`Jira вернула неожиданный список комментариев для ${key}.`);
    }
    all.push(...data.comments);
    if (all.length >= data.total) return all;
    if (!data.comments.length) throw Error(`Jira вернула неполный список комментариев для ${key}.`);
  }
}

async function readIssueFields(get, key, fields) {
  const status = fields?.status;
  if (!key || !status?.id || !status?.name) throw Error('В ответе Jira отсутствует статус или ключ задачи.');
  const comments = await loadComments(get, key, fields.comment);
  comments.sort((a, b) => Date.parse(b.created) - Date.parse(a.created) || String(b.id).localeCompare(String(a.id), 'en', { numeric: true }));
  return { key, status: status.name, statusId: status.id, comments, commentsRead: true };
}

export async function rereadIssue(get, key) {
  const issue = await get(`/rest/api/2/issue/${encodeURIComponent(key)}?fields=status,comment`);
  return readIssueFields(get, issue.key, issue.fields);
}

export async function readIssueStatus(get, key) {
  const issue = await get(`/rest/api/2/issue/${encodeURIComponent(key)}?fields=status`);
  const status = issue.fields?.status;
  if (issue.key !== key || !status?.id || !status?.name) throw Error(`Jira не подтвердила статус задачи ${key}.`);
  return { status: status.name, statusId: status.id };
}

export async function readProjectIssues(get, projects, progress, onIssue) {
  const jql = `project in (${projects.map(jqlString).join(',')}) ORDER BY created DESC, key DESC`;
  const seen = new Set();
  let startAt = 0;
  for (;;) {
    const remaining = ISSUE_SEARCH_LIMIT - startAt;
    const params = new URLSearchParams({ jql, startAt, maxResults: Math.min(PAGE_SIZE, remaining), fields: 'status,comment' });
    const data = await get(`/rest/api/2/search?${params}`);
    if (!Array.isArray(data.issues) || !Number.isInteger(data.total) || data.total < 0 || data.startAt !== startAt) {
      throw Error('Jira вернула неожиданный результат поиска задач.');
    }
    const target = Math.min(data.total, ISSUE_SEARCH_LIMIT);
    const page = data.issues.slice(0, remaining);
    for (let offset = 0; offset < page.length; offset += 4) {
      const entries = page.slice(offset, offset + 4);
      const batch = await Promise.allSettled(entries.map(entry => readIssueFields(get, entry.key, entry.fields)));
      batch.forEach((result, index) => {
        const entry = entries[index];
        if (result.status === 'rejected') onIssue({ key: entry.key, status: entry.fields?.status?.name, failed: true });
        else if (!seen.has(entry.key)) {
          seen.add(entry.key);
          onIssue(result.value);
        }
      });
      const failure = batch.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
      progress(Math.min(startAt + offset + batch.length, target), target);
    }
    startAt += page.length;
    if (startAt >= target) return seen.size;
    if (!page.length) throw Error('Jira вернула неполный список задач. Повторите запуск.');
  }
}

export function spreadsheetId(link) {
  const match = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/([\w-]+)(?:[/?#]|$)/i.exec(link);
  if (!match) throw Error('Вставьте ссылку на Google Таблицу.');
  return match[1];
}

async function googleToken(interactive) {
  if (!chrome.runtime.getManifest().oauth2?.client_id) throw Error('Для Google Таблиц ещё не настроен OAuth. Инструкция доступна в README.');
  const { token } = await chrome.identity.getAuthToken({ interactive });
  if (!token) throw Error('Google не выдал разрешение на доступ к таблицам.');
  return token;
}

export async function connectSheets(id) {
  let token = await googleToken(true);
  async function request(path, body) {
    const run = () => fetch(`${SHEETS_API}${id}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}`, ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(45000)
    });
    let response = await run();
    if (response.status === 401) {
      await chrome.identity.removeCachedAuthToken({ token });
      token = await googleToken(false);
      response = await run();
    }
    if (!response.ok) {
      if (response.status === 403) throw Error('Google отклонил запрос. Проверьте права на таблицу и включение Google Sheets API для OAuth-клиента.');
      if (response.status === 404) throw Error('Таблица не найдена или недоступна с выбранного Google-аккаунта.');
      if (response.status === 400) throw Error('Google отклонил запрос к таблице. Проверьте формат файла, название листа и права на диапазон.');
      throw Error(`Google Sheets API вернул HTTP ${response.status}.`);
    }
    return response.json();
  }
  return {
    async read(sheetName) {
      const params = new URLSearchParams({ ranges: `'${sheetName.replace(/'/g, "''")}'`,
        fields: 'sheets(properties(sheetId,title),data(rowData(values(userEnteredValue,note))))' });
      const metadata = await request(`?${params}`);
      const tab = metadata.sheets?.find(sheet => sheet.properties.title === sheetName);
      if (!tab) throw Error(`Лист «${sheetName}» не найден.`);
      const grid = tab.data?.[0]?.rowData ?? [];
      return {
        id: tab.properties.sheetId,
        rows: grid.map(row => (row.values ?? []).map(cell => {
          const value = cell?.userEnteredValue;
          return value?.formulaValue ?? value?.stringValue ?? value?.numberValue ?? value?.boolValue ?? '';
        })),
        notes: grid.map(row => (row.values ?? []).map(cell => cell?.note ?? ''))
      };
    },
    async apply(sheetId, versionColumn, changes) {
      if (!changes.length) return;
      const requests = changes.map(change => ({ updateCells: {
        start: { sheetId, rowIndex: change.row - 1, columnIndex: versionColumn },
        rows: [{ values: [{ userEnteredValue: { stringValue: change.version }, note: change.note }] }],
        fields: 'userEnteredValue,note'
      } }));
      await request(':batchUpdate', { requests });
    }
  };
}
