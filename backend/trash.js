import assert from 'assert';
import crypto from 'crypto';
import debug from 'debug';
import fs from 'fs';
import fsPromises from 'fs/promises';
import path from 'path';
import database from './database.js';
import files from './files.js';
import groupFolders from './groupfolders.js';
import mime from './mime.js';
import mimeIcons from './mimeicons.js';
import MainError from './mainerror.js';
import paths from './paths.js';
import safe from '@cloudron/safetydance';
import sqlutil from './sqlutil.js';

const debugLog = debug('cubby:trash');

const DAY_MS = 24 * 60 * 60 * 1000;

function normalizePath(filePath) {
    assert.strictEqual(typeof filePath, 'string');

    filePath = filePath.replace(/\/+/g, '/');
    if (filePath.length > 1 && filePath.endsWith('/')) filePath = filePath.slice(0, -1);

    return filePath;
}

function storagePath(id) {
    assert.strictEqual(typeof id, 'string');

    return path.join(paths.TRASH_ROOT, id);
}

function iconFor(mimeType) {
    if (mimeType === 'inode/directory') return '/mime-types/inode-directory.svg';

    const parts = mimeType.split('/');
    const key = `${parts[0]}-${parts[1]}`;
    if (mimeIcons[key]) return '/mime-types/' + mimeIcons[key];

    const genericKey = `${parts[0]}-x-generic`;
    if (mimeIcons[genericKey]) return '/mime-types/' + mimeIcons[genericKey];

    return '/mime-types/application-x-generic.svg';
}

function postProcess(row) {
    const isDirectory = !!row.is_directory;
    const mimeType = isDirectory ? 'inode/directory' : mime(row.file_path);

    return {
        id: row.id,
        name: path.posix.basename(row.file_path) || row.file_path,
        filePath: row.file_path,
        owner: row.owner_groupfolder ? `groupfolder-${row.owner_groupfolder}` : row.owner_user_id,
        location: row.owner_groupfolder ? (row.groupfolder_name || row.owner_groupfolder) : 'My files',
        deletedAt: row.deleted_at,
        deletedBy: row.deleted_by_username || null,
        isDirectory,
        mimeType,
        previewUrl: iconFor(mimeType)
    };
}

// group folders where the user may restore or delete items
async function writableGroupFolderIds(userId) {
    assert.strictEqual(typeof userId, 'string');

    const result = [];
    for (const group of await groupFolders.list(userId)) {
        if (await groupFolders.getRole(group, userId) === groupFolders.ROLES.VIEWER) continue;
        result.push(group.id);
    }

    return result;
}

async function canAccess(row, userId) {
    assert.strictEqual(typeof row, 'object');
    assert.strictEqual(typeof userId, 'string');

    if (row.owner_user_id === userId) return true;
    if (!row.owner_groupfolder) return false;

    const group = await groupFolders.get(row.owner_groupfolder);
    if (!group) return false;

    return await groupFolders.getRole(group, userId) !== groupFolders.ROLES.VIEWER;
}

async function getAccessibleRow(id, userId) {
    assert.strictEqual(typeof id, 'string');
    assert.strictEqual(typeof userId, 'string');

    const result = await database.query(`SELECT t.*, u.username AS deleted_by_username, g.name AS groupfolder_name
        FROM trash t
        LEFT JOIN users u ON u.id = t.deleted_by
        LEFT JOIN groupfolders g ON g.id = t.owner_groupfolder
        WHERE t.id = ?`, [ id ]);
    const row = result.rows[0];
    if (!row) throw new MainError(MainError.NOT_FOUND, 'trash item not found');

    if (!await canAccess(row, userId)) throw new MainError(MainError.NOT_FOUND, 'trash item not found');

    return row;
}

async function list(userId) {
    assert.strictEqual(typeof userId, 'string');

    const groupFolderIds = await writableGroupFolderIds(userId);
    const args = [ userId, ...groupFolderIds ];
    const groupCondition = groupFolderIds.length ? `OR t.owner_groupfolder IN (${groupFolderIds.map(() => '?').join(', ')})` : '';

    const result = await database.query(`SELECT t.*, u.username AS deleted_by_username, g.name AS groupfolder_name
        FROM trash t
        LEFT JOIN users u ON u.id = t.deleted_by
        LEFT JOIN groupfolders g ON g.id = t.owner_groupfolder
        WHERE t.owner_user_id = ? ${groupCondition}
        ORDER BY t.deleted_at DESC, t.rowid DESC`, args);

    return result.rows.map(postProcess);
}

async function count(userId) {
    assert.strictEqual(typeof userId, 'string');

    const groupFolderIds = await writableGroupFolderIds(userId);
    const args = [ userId, ...groupFolderIds ];
    const groupCondition = groupFolderIds.length ? `OR owner_groupfolder IN (${groupFolderIds.map(() => '?').join(', ')})` : '';

    const result = await database.query(`SELECT COUNT(*) AS count FROM trash WHERE owner_user_id = ? ${groupCondition}`, args);

    return Number(result.rows[0].count);
}

// move an item from a user home or group folder into Trash. The caller checks
// write permissions first, exactly like a permanent delete did before.
async function moveToTrash(usernameOrGroupfolder, filePath, { actor } = {}) {
    assert.strictEqual(typeof usernameOrGroupfolder, 'string');
    assert.strictEqual(typeof filePath, 'string');
    assert(actor === undefined || typeof actor === 'string');

    filePath = normalizePath(filePath);
    if (filePath === '/') throw new MainError(MainError.INVALID_PATH);

    const fullFilePath = files.getAbsolutePath(usernameOrGroupfolder, filePath);
    if (!fullFilePath) throw new MainError(MainError.INVALID_PATH);

    const stat = safe.fs.statSync(fullFilePath);
    if (!stat) throw new MainError(MainError.NOT_FOUND, 'file not found');

    const isDirectory = stat.isDirectory();
    const id = crypto.randomUUID();
    const targetPath = storagePath(id);

    debugLog(`moveToTrash: ${usernameOrGroupfolder}${filePath} -> ${targetPath}`);

    const [mkdirError] = await safe(fsPromises.mkdir(paths.TRASH_ROOT, { recursive: true }));
    if (mkdirError) throw new MainError(MainError.FS_ERROR, mkdirError);

    const [renameError] = await safe(fsPromises.rename(fullFilePath, targetPath));
    if (renameError) {
        if (renameError.code === 'ENOENT') throw new MainError(MainError.NOT_FOUND, 'file not found');
        throw new MainError(MainError.FS_ERROR, renameError);
    }

    const { ownerUserId, ownerGroupfolder } = sqlutil.ownerToDbColumns(usernameOrGroupfolder);
    const [insertError] = await safe(database.query('INSERT INTO trash (id, owner_user_id, owner_groupfolder, file_path, deleted_by, is_directory) VALUES (?, ?, ?, ?, ?, ?)', [
        id, ownerUserId, ownerGroupfolder, filePath, actor || null, isDirectory
    ]));
    if (insertError) {
        await safe(fsPromises.rename(targetPath, fullFilePath));
        throw new MainError(MainError.DATABASE_ERROR, insertError);
    }

    await files.removeReferences(usernameOrGroupfolder, filePath, isDirectory);
    await files.runChangeHooks(usernameOrGroupfolder, filePath, actor ? { actor, action: 'deleted' } : null);

    return id;
}

async function restore(id, userId, { actor } = {}) {
    assert.strictEqual(typeof id, 'string');
    assert.strictEqual(typeof userId, 'string');
    assert(actor === undefined || typeof actor === 'string');

    const row = await getAccessibleRow(id, userId);
    const owner = row.owner_groupfolder ? `groupfolder-${row.owner_groupfolder}` : row.owner_user_id;
    const filePath = row.file_path;

    if (!filePath || filePath === '/') throw new MainError(MainError.BAD_STATE, 'cannot restore this item');

    const fullFilePath = files.getAbsolutePath(owner, filePath);
    if (!fullFilePath) throw new MainError(MainError.INVALID_PATH);

    if (fs.existsSync(fullFilePath)) throw new MainError(MainError.CONFLICT, 'an item with this name already exists');

    debugLog(`restore: ${storagePath(id)} -> ${fullFilePath}`);

    const [mkdirError] = await safe(fsPromises.mkdir(path.dirname(fullFilePath), { recursive: true }));
    if (mkdirError) throw new MainError(MainError.FS_ERROR, mkdirError);

    const [renameError] = await safe(fsPromises.rename(storagePath(id), fullFilePath));
    if (renameError) {
        if (renameError.code === 'ENOENT') throw new MainError(MainError.NOT_FOUND, 'trash item not found');
        throw new MainError(MainError.FS_ERROR, renameError);
    }

    const [deleteError] = await safe(database.query('DELETE FROM trash WHERE id = ?', [ id ]));
    if (deleteError) {
        await safe(fsPromises.rename(fullFilePath, storagePath(id)));
        throw new MainError(MainError.DATABASE_ERROR, deleteError);
    }

    await files.runChangeHooks(owner, filePath, actor ? { actor, action: 'restored' } : null);

    return { owner, filePath };
}

async function remove(id, userId) {
    assert.strictEqual(typeof id, 'string');
    assert.strictEqual(typeof userId, 'string');

    await getAccessibleRow(id, userId);

    debugLog(`remove: ${id}`);

    const [rmError] = await safe(fsPromises.rm(storagePath(id), { recursive: true, force: true }));
    if (rmError) throw new MainError(MainError.FS_ERROR, rmError);

    await database.query('DELETE FROM trash WHERE id = ?', [ id ]);
}

async function empty(userId) {
    assert.strictEqual(typeof userId, 'string');

    const entries = await list(userId);

    let removed = 0;
    for (const entry of entries) {
        const [error] = await safe(remove(entry.id, userId));
        if (error) {
            console.error(`Failed to permanently delete trash item ${entry.id}.`, error);
            continue;
        }
        removed++;
    }

    return removed;
}

// Permanently delete items older than `days`. 0 means never.
async function expungeExpired(days) {
    assert(Number.isInteger(days));

    if (days <= 0) return 0;

    const cutoff = new Date(Date.now() - days * DAY_MS).toISOString();
    const result = await database.query('SELECT id FROM trash WHERE deleted_at < ?', [ cutoff ]);

    let removed = 0;
    for (const row of result.rows) {
        const [rmError] = await safe(fsPromises.rm(storagePath(row.id), { recursive: true, force: true }));
        if (rmError) {
            console.error(`Failed to expunge trash item ${row.id}.`, rmError);
            continue;
        }

        const [deleteError] = await safe(database.query('DELETE FROM trash WHERE id = ?', [ row.id ]));
        if (deleteError) {
            console.error(`Failed to delete trash row ${row.id}.`, deleteError);
            continue;
        }

        removed++;
    }

    debugLog(`expungeExpired: ${days} days, removed ${removed}`);
    return removed;
}

export default {
    list,
    count,
    moveToTrash,
    restore,
    remove,
    empty,
    expungeExpired
};
