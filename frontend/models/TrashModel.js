import { fetcher } from '@cloudron/pankow';
import { API_ORIGIN } from '../utils.js';

async function list() {
  let error, result;
  try {
    result = await fetcher.get(`${API_ORIGIN}/api/v1/trash`);
  } catch (e) {
    error = e;
  }

  if (error || result.status !== 200) throw new Error('Failed to fetch Trash', { cause: error || result });

  return result.body.entries.map((entry) => ({
    ...entry,
    previewUrl: `${API_ORIGIN}${entry.previewUrl}`,
    modified: new Date(entry.deletedAt)
  }));
}

async function count() {
  let error, result;
  try {
    result = await fetcher.get(`${API_ORIGIN}/api/v1/trash/count`);
  } catch (e) {
    error = e;
  }

  if (error || result.status !== 200) throw new Error('Failed to count Trash', { cause: error || result });

  return result.body.count;
}

async function restore(id) {
  let error, result;
  try {
    result = await fetcher.post(`${API_ORIGIN}/api/v1/trash/${encodeURIComponent(id)}/restore`);
  } catch (e) {
    error = e;
  }

  if (error || result.status !== 200) throw new Error('Failed to restore item', { cause: error || result });

  return result.body;
}

async function remove(id) {
  let error, result;
  try {
    result = await fetcher.del(`${API_ORIGIN}/api/v1/trash/${encodeURIComponent(id)}`);
  } catch (e) {
    error = e;
  }

  if (error || result.status !== 200) throw new Error('Failed to delete item', { cause: error || result });

  return result.body;
}

async function empty() {
  let error, result;
  try {
    result = await fetcher.del(`${API_ORIGIN}/api/v1/trash`);
  } catch (e) {
    error = e;
  }

  if (error || result.status !== 200) throw new Error('Failed to empty Trash', { cause: error || result });

  return result.body;
}

export default {
  list,
  count,
  restore,
  remove,
  empty,
};
