import assert from 'assert';
import database from './database.js';

const DOCUMENT_VIEWER = 'documentViewer';
const OFFICE_ORIGIN = 'officeOrigin';
const TRASH_EXPUNGE_DAYS = 'trashExpungeDays';
const DEFAULT_TRASH_EXPUNGE_DAYS = 30;
const MAX_TRASH_EXPUNGE_DAYS = 3650;

async function getDocumentViewer() {
    const result = await database.query('SELECT value FROM settings WHERE key = ?', [ DOCUMENT_VIEWER ]);
    if (result.rows.length === 0) return true;
    return result.rows[0].value !== '0';
}

async function setDocumentViewer(enabled) {
    assert.strictEqual(typeof enabled, 'boolean');

    await database.query('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [ DOCUMENT_VIEWER, enabled ? '1' : '0' ]);
    return enabled;
}

async function getOfficeOrigin() {
    const result = await database.query('SELECT value FROM settings WHERE key = ?', [ OFFICE_ORIGIN ]);
    if (result.rows.length === 0) return '';
    return String(result.rows[0].value || '').replace(/\/$/, '');
}

async function setOfficeOrigin(origin) {
    assert.strictEqual(typeof origin, 'string');

    await database.query('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [ OFFICE_ORIGIN, origin ]);
    return origin;
}

// 0 means items stay in Trash until the user deletes them.
async function getTrashExpungeDays() {
    const result = await database.query('SELECT value FROM settings WHERE key = ?', [ TRASH_EXPUNGE_DAYS ]);
    if (result.rows.length === 0) return DEFAULT_TRASH_EXPUNGE_DAYS;

    const days = Number(result.rows[0].value);
    if (!Number.isInteger(days) || days < 0 || days > MAX_TRASH_EXPUNGE_DAYS) return DEFAULT_TRASH_EXPUNGE_DAYS;

    return days;
}

async function setTrashExpungeDays(days) {
    assert(Number.isInteger(days));
    assert(days >= 0 && days <= MAX_TRASH_EXPUNGE_DAYS);

    await database.query('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [ TRASH_EXPUNGE_DAYS, String(days) ]);
    return days;
}

export default {
    DEFAULT_TRASH_EXPUNGE_DAYS,
    MAX_TRASH_EXPUNGE_DAYS,

    getDocumentViewer,
    setDocumentViewer,
    getOfficeOrigin,
    setOfficeOrigin,
    getTrashExpungeDays,
    setTrashExpungeDays
};
