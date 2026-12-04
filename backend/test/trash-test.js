import { describe, it, beforeEach, after } from 'mocha';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import database from '../database.js';
import files from '../files.js';
import groupfolders from '../groupfolders.js';
import MainError from '../mainerror.js';
import paths from '../paths.js';
import trash from '../trash.js';
import common from './common.js';
import safe from '@cloudron/safetydance';

describe('trash', function () {
    const { setup, cleanup, alice, user, addUserFile } = common;

    beforeEach(setup);
    after(cleanup);

    async function storageExists(id) {
        return fs.existsSync(path.join(paths.TRASH_ROOT, id));
    }

    it('moves a deleted file to Trash and restores it', async function () {
        await addUserFile(alice.username, '/notes.txt', 'hello trash');

        const id = await trash.moveToTrash(alice.id, '/notes.txt', { actor: alice.id });
        assert.equal(fs.existsSync(path.join(paths.USER_DATA_ROOT, alice.id, 'notes.txt')), false);
        assert.ok(await storageExists(id));

        const entries = await trash.list(alice.id);
        assert.equal(entries.length, 1);
        assert.equal(entries[0].id, id);
        assert.equal(entries[0].name, 'notes.txt');
        assert.equal(entries[0].filePath, '/notes.txt');
        assert.equal(entries[0].location, 'My files');
        assert.equal(entries[0].deletedBy, alice.username);

        await trash.restore(id, alice.id, { actor: alice.id });
        assert.equal(fs.readFileSync(path.join(paths.USER_DATA_ROOT, alice.id, 'notes.txt'), 'utf8'), 'hello trash');
        assert.equal(await storageExists(id), false);
        assert.deepEqual(await trash.list(alice.id), []);
    });

    it('recreates missing parent folders on restore', async function () {
        await addUserFile(alice.username, '/folder/inner.txt', 'inner');

        const id = await trash.moveToTrash(alice.id, '/folder/inner.txt', { actor: alice.id });
        await files.remove(alice.id, '/folder');

        await trash.restore(id, alice.id, { actor: alice.id });
        assert.equal(fs.readFileSync(path.join(paths.USER_DATA_ROOT, alice.id, 'folder', 'inner.txt'), 'utf8'), 'inner');
    });

    it('does not overwrite an existing path on restore', async function () {
        await addUserFile(alice.username, '/same.txt', 'first');
        const id = await trash.moveToTrash(alice.id, '/same.txt', { actor: alice.id });
        await addUserFile(alice.username, '/same.txt', 'second');

        const [error] = await safe(trash.restore(id, alice.id, { actor: alice.id }));
        assert.ok(error);
        assert.equal(error.reason, MainError.CONFLICT);
        assert.equal(fs.readFileSync(path.join(paths.USER_DATA_ROOT, alice.id, 'same.txt'), 'utf8'), 'second');
        assert.ok(await storageExists(id));
    });

    it('permanently deletes one item or empties Trash', async function () {
        await addUserFile(alice.username, '/one.txt', 'one');
        await addUserFile(alice.username, '/two.txt', 'two');

        const one = await trash.moveToTrash(alice.id, '/one.txt', { actor: alice.id });
        const two = await trash.moveToTrash(alice.id, '/two.txt', { actor: alice.id });

        await trash.remove(one, alice.id);
        assert.equal(await storageExists(one), false);
        assert.equal((await trash.list(alice.id)).length, 1);

        const removed = await trash.empty(alice.id);
        assert.equal(removed, 1);
        assert.equal(await storageExists(two), false);
        assert.deepEqual(await trash.list(alice.id), []);
    });

    it('expunges only items older than the configured age', async function () {
        await addUserFile(alice.username, '/old.txt', 'old');
        await addUserFile(alice.username, '/new.txt', 'new');

        const oldId = await trash.moveToTrash(alice.id, '/old.txt', { actor: alice.id });
        const newId = await trash.moveToTrash(alice.id, '/new.txt', { actor: alice.id });

        const oldDate = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
        await database.query('UPDATE trash SET deleted_at = ? WHERE id = ?', [ oldDate, oldId ]);

        assert.equal(await trash.expungeExpired(30), 1);
        assert.equal(await storageExists(oldId), false);
        assert.ok(await storageExists(newId));
        assert.deepEqual((await trash.list(alice.id)).map((entry) => entry.id), [ newId ]);
    });

    it('does not expunge anything when auto-expunge is Never', async function () {
        await addUserFile(alice.username, '/keep.txt', 'keep');
        const id = await trash.moveToTrash(alice.id, '/keep.txt', { actor: alice.id });
        await database.query('UPDATE trash SET deleted_at = ? WHERE id = ?', [ '2000-01-01T00:00:00.000Z', id ]);

        assert.equal(await trash.expungeExpired(0), 0);
        assert.ok(await storageExists(id));
    });

    it('keeps each user\'s home Trash private', async function () {
        await addUserFile(alice.username, '/private.txt', 'private');
        await trash.moveToTrash(alice.id, '/private.txt', { actor: alice.id });

        assert.equal((await trash.list(alice.id)).length, 1);
        assert.deepEqual(await trash.list(user.id), []);
    });

    it('shows group folder Trash to editors and owners but not viewers', async function () {
        await groupfolders.add('team', 'Team', alice.id);
        await files.addOrOverwriteFileContents('groupfolder-team', '/shared.txt', Buffer.from('shared'), null, true);

        const id = await trash.moveToTrash('groupfolder-team', '/shared.txt', { actor: alice.id });

        assert.equal((await trash.list(alice.id)).length, 1);
        assert.equal((await trash.list(alice.id))[0].location, 'Team');
        assert.deepEqual(await trash.list(user.id), []);

        await groupfolders.update('team', 'Team', [
            { userId: alice.id, username: alice.username, role: 'owner' },
            { userId: user.id, username: user.username, role: 'editor' }
        ]);

        const editorEntries = await trash.list(user.id);
        assert.equal(editorEntries.length, 1);
        assert.equal(editorEntries[0].owner, 'groupfolder-team');

        await trash.restore(id, user.id, { actor: user.id });
        assert.equal(fs.readFileSync(path.join(paths.GROUPS_DATA_ROOT, 'team', 'shared.txt'), 'utf8'), 'shared');

        await files.addOrOverwriteFileContents('groupfolder-team', '/again.txt', Buffer.from('again'), null, true);
        await trash.moveToTrash('groupfolder-team', '/again.txt', { actor: alice.id });
        await groupfolders.update('team', 'Team', [
            { userId: alice.id, username: alice.username, role: 'owner' },
            { userId: user.id, username: user.username, role: 'viewer' }
        ]);

        assert.deepEqual(await trash.list(user.id), []);
    });

    it('removes Trash of a group folder when the group folder is deleted', async function () {
        await groupfolders.add('team', 'Team', alice.id);
        await files.addOrOverwriteFileContents('groupfolder-team', '/gone.txt', Buffer.from('gone'), null, true);
        const id = await trash.moveToTrash('groupfolder-team', '/gone.txt', { actor: alice.id });

        await groupfolders.remove('team');

        assert.equal(await storageExists(id), false);
        const rows = await database.query('SELECT id FROM trash WHERE owner_groupfolder = ?', [ 'team' ]);
        assert.equal(rows.rows.length, 0);
    });
});
