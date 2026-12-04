import { fetcher } from '@cloudron/pankow';
import { API_ORIGIN, parseResourcePath, toResourcePath } from '../utils.js';
import DirectoryModel from './DirectoryModel.js';

let configCache = {};

async function getProfile() {
  const result = await fetcher.get(`${API_ORIGIN}/api/v1/profile`);
  if (result.status !== 200) return null;

  return {
    id: result.body.id,
    username: result.body.username,
    email: result.body.email,
    displayName: result.body.displayName,
    isAdmin: result.body.isAdmin === true
  };
}

async function getConfig() {
  let error, result;
  try {
    result = await fetcher.get(`${API_ORIGIN}/api/v1/config`);
  } catch (e) {
    error = e;
  }

  if (error || result.status !== 200) throw new Error('Failed to get config', { cause: error || result })

  configCache = {
    viewers: {
      collabora: result.body.viewers?.collabora || {}
    },
    oidcProviderName: result.body.oidcProviderName || 'Cloudron',
    appPasswordsUrl: result.body.appPasswordsUrl || '',
    documentViewer: result.body.documentViewer !== false,
    trashExpungeDays: Number.isInteger(result.body.trashExpungeDays) ? result.body.trashExpungeDays : 30
  };

  return configCache;
}

async function getUsers() {
  let error, result;
  try {
    result = await fetcher.get(`${API_ORIGIN}/api/v1/users`);
  } catch (e) {
    error = e;
  }

  if (error || result.status !== 200) throw new Error('Failed to get users', { cause: error || result })

  return result.body.users;
}

async function getGroups() {
  let error, result;
  try {
    result = await fetcher.get(`${API_ORIGIN}/api/v1/groups`);
  } catch (e) {
    error = e;
  }

  if (error || result.status !== 200) throw new Error('Failed to get groups', { cause: error || result })

  return result.body.groups;
}

function craftViewerEnabled() {
  return configCache.documentViewer !== false;
}

const OFFICE_MANIFEST_IDS = new Set([
  'com.collaboraoffice.coudronapp',
  'com.onlyoffice.coudronapp',
  'com.onlyoffice_ee.coudronapp',
  'com.eurooffice.cloudronapp'
]);

async function getOffice() {
  let error, result;
  try {
    result = await fetcher.get(`${API_ORIGIN}/api/v1/settings/office`);
  } catch (e) {
    error = e;
  }

  if (error || result.status !== 200) throw new Error('Failed to get office settings', { cause: error || result });
  return result.body;
}

async function setOffice(origin) {
  let error, result;
  try {
    result = await fetcher.put(`${API_ORIGIN}/api/v1/settings/office`, { origin });
  } catch (e) {
    error = e;
  }

  if (error || result.status !== 200) throw new Error('Failed to save office settings', { cause: error || result });
  return result.body.origin || '';
}

async function setDocumentViewer(enabled) {
  let error, result;
  try {
    result = await fetcher.put(`${API_ORIGIN}/api/v1/settings/document-viewer`, { enabled });
  } catch (e) {
    error = e;
  }

  if (error || result.status !== 200) throw new Error('Failed to save document viewer', { cause: error || result });

  configCache.documentViewer = result.body.documentViewer !== false;
  return configCache.documentViewer;
}

async function getTrashSettings() {
  let error, result;
  try {
    result = await fetcher.get(`${API_ORIGIN}/api/v1/settings/trash`);
  } catch (e) {
    error = e;
  }

  if (error || result.status !== 200) throw new Error('Failed to get Trash settings', { cause: error || result });
  return result.body;
}

async function setTrashSettings(expungeDays) {
  let error, result;
  try {
    result = await fetcher.put(`${API_ORIGIN}/api/v1/settings/trash`, { expungeDays });
  } catch (e) {
    error = e;
  }

  if (error || result.status !== 200) throw new Error('Failed to save Trash settings', { cause: error || result });

  configCache.trashExpungeDays = result.body.expungeDays;
  return result.body.expungeDays;
}

function canHandleWithOffice(entry) {
  if (!configCache.viewers) return false;
  if (!configCache.viewers.collabora) return false;
  if (!configCache.viewers.collabora.extensions) return false;

  return configCache.viewers.collabora.extensions.find(function (e) { return entry.fileName.endsWith(e); });
}

async function getOfficeHandle(entry) {
  let result;
  try {
    result = await fetcher.get(`${API_ORIGIN}/api/v1/office/handle`, { resourcePath: entry.resourcePath });
  } catch (e) {
    return [e];
  }

  if (result.status !== 200) return [result];

  return [null, result.body];
}

async function recent() {
  let error, result;
  try {
    result = await fetcher.get(`${API_ORIGIN}/api/v1/recent`, { days_ago: 100 });
  } catch (e) {
    error = e;
  }

  if (error || result.status !== 200) throw new Error('Failed to fetch recent', { cause: error || result })

  const entries = [];

  for (const recentRow of result.body.recents) {
    const resource = parseResourcePath(toResourcePath(recentRow));
    if (!resource) continue;

    let entry;
    try {
      entry = await DirectoryModel.get(resource);
    } catch (e) {
      continue;
    }

    entry.atime = new Date(recentRow.accessedAt);
    entry.recent = recentRow;
    entry.previewUrl = `${API_ORIGIN}${entry.previewUrl}`;
    entry.href = `#/files${entry.resourcePath}`;

    if (entry.share) {
      if (entry.filePath === '/') entry.parentFolderUrl = null;
      else entry.parentFolderUrl = `#/files/shares/${entry.share.id}${entry.filePath.slice(0, -entry.fileName.length)}`;
    } else if (entry.group) {
      entry.parentFolderUrl = `#/files/groupfolders/${entry.group.id}${entry.filePath.slice(0, -entry.fileName.length)}`;
    } else {
      entry.parentFolderUrl = `#/files/home${entry.filePath.slice(0, -entry.fileName.length)}`;
    }

    entries.push(entry);
  }

  return entries;
}

async function activity(path, { limit = 50 } = {}) {
  let error, result;
  try {
    result = await fetcher.get(`${API_ORIGIN}/api/v1/activity`, { path, limit });
  } catch (e) {
    error = e;
  }

  if (error || result.status !== 200) throw new Error('Failed to fetch activity', { cause: error || result });

  return result.body.activity;
}

async function search(query, { signal } = {}) {
  let error, result;
  try {
    result = await fetcher.get(`${API_ORIGIN}/api/v1/search`, { query: { query } }, signal ? { signal } : {});
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    error = e;
  }

  if (error || result.status !== 200) throw new Error('Failed to search', { cause: error || result })

  // only needed for local development
  result.body.results.forEach((e) => { e.entry.previewUrl = `${API_ORIGIN}${e.entry.previewUrl}`; });

  return result.body.results;
}

async function logout() {
  try {
    await fetcher.get(`${API_ORIGIN}/auth/logout`);
  } catch (e) {
    console.error('Error logging out', e);
  }
}

export default {
  getProfile,
  getConfig,
  getUsers,
  getGroups,
  OFFICE_MANIFEST_IDS,
  craftViewerEnabled,
  getOffice,
  setOffice,
  setDocumentViewer,
  getTrashSettings,
  setTrashSettings,
  canHandleWithOffice,
  getOfficeHandle,
  recent,
  activity,
  search,
  logout,
};
