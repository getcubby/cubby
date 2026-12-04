import { describe, it, before, beforeEach, after } from 'mocha';
import assert from 'node:assert/strict';
import superagent from '@cloudron/superagent';
import common from './common.js';

describe('trash API', function () {
    const { setup, cleanup, serverUrl, alice, user, withToken, addUserFile } = common;

    before(setup);
    after(cleanup);

    beforeEach(async function () {
        await withToken(superagent.del(`${serverUrl}/api/v1/trash`), alice.token).ok(() => true);
        await withToken(superagent.del(`${serverUrl}/api/v1/trash`), user.token).ok(() => true);
    });

    async function deleteFile(userInfo, filePath) {
        const response = await withToken(superagent.del(`${serverUrl}/api/v1/files`), userInfo.token)
            .query({ path: filePath });
        assert.equal(response.status, 200);
    }

    it('moves a deleted file to Trash and lists it', async function () {
        await addUserFile(alice.username, '/api-trash.txt', 'api trash');

        await deleteFile(alice, '/home/api-trash.txt');

        const list = await withToken(superagent.get(`${serverUrl}/api/v1/trash`), alice.token);
        assert.equal(list.status, 200);
        assert.equal(list.body.entries.length, 1);
        assert.equal(list.body.entries[0].name, 'api-trash.txt');
        assert.equal(list.body.entries[0].filePath, '/api-trash.txt');
        assert.equal(list.body.entries[0].location, 'My files');
        assert.equal(list.body.entries[0].deletedBy, alice.username);

        const otherList = await withToken(superagent.get(`${serverUrl}/api/v1/trash`), user.token);
        assert.deepEqual(otherList.body.entries, []);

        const count = await withToken(superagent.get(`${serverUrl}/api/v1/trash/count`), alice.token);
        assert.equal(count.status, 200);
        assert.equal(count.body.count, 1);

        const otherCount = await withToken(superagent.get(`${serverUrl}/api/v1/trash/count`), user.token);
        assert.equal(otherCount.body.count, 0);
    });

    it('restores and permanently deletes a Trash item', async function () {
        await addUserFile(alice.username, '/api-restore.txt', 'restore me');
        await deleteFile(alice, '/home/api-restore.txt');

        let list = await withToken(superagent.get(`${serverUrl}/api/v1/trash`), alice.token);
        const id = list.body.entries[0].id;

        const restore = await withToken(superagent.post(`${serverUrl}/api/v1/trash/${id}/restore`), alice.token);
        assert.equal(restore.status, 200);
        assert.equal(restore.body.filePath, '/api-restore.txt');

        list = await withToken(superagent.get(`${serverUrl}/api/v1/trash`), alice.token);
        assert.deepEqual(list.body.entries, []);

        const file = await withToken(superagent.get(`${serverUrl}/api/v1/files`), alice.token)
            .query({ path: '/home/api-restore.txt' });
        assert.equal(file.status, 200);

        await deleteFile(alice, '/home/api-restore.txt');
        list = await withToken(superagent.get(`${serverUrl}/api/v1/trash`), alice.token);
        const deleteId = list.body.entries[0].id;

        const remove = await withToken(superagent.del(`${serverUrl}/api/v1/trash/${deleteId}`), alice.token);
        assert.equal(remove.status, 200);

        list = await withToken(superagent.get(`${serverUrl}/api/v1/trash`), alice.token);
        assert.deepEqual(list.body.entries, []);
    });

    it('returns a conflict when restoring onto an existing path', async function () {
        await addUserFile(alice.username, '/api-conflict.txt', 'first');
        await deleteFile(alice, '/home/api-conflict.txt');
        await addUserFile(alice.username, '/api-conflict.txt', 'second');

        const list = await withToken(superagent.get(`${serverUrl}/api/v1/trash`), alice.token);
        const id = list.body.entries[0].id;

        const restore = await withToken(superagent.post(`${serverUrl}/api/v1/trash/${id}/restore`), alice.token)
            .ok(() => true);
        assert.equal(restore.status, 409);
    });

    it('empties Trash', async function () {
        await addUserFile(alice.username, '/api-empty-one.txt', 'one');
        await addUserFile(alice.username, '/api-empty-two.txt', 'two');
        await deleteFile(alice, '/home/api-empty-one.txt');
        await deleteFile(alice, '/home/api-empty-two.txt');

        const empty = await withToken(superagent.del(`${serverUrl}/api/v1/trash`), alice.token);
        assert.equal(empty.status, 200);
        assert.equal(empty.body.removed, 2);

        const list = await withToken(superagent.get(`${serverUrl}/api/v1/trash`), alice.token);
        assert.deepEqual(list.body.entries, []);
    });

    it('exposes the auto-expunge setting in config and admin settings', async function () {
        const config = await withToken(superagent.get(`${serverUrl}/api/v1/config`), alice.token);
        assert.equal(config.status, 200);
        assert.equal(config.body.trashExpungeDays, 30);

        const settings = await withToken(superagent.get(`${serverUrl}/api/v1/settings/trash`), alice.token);
        assert.equal(settings.status, 200);
        assert.equal(settings.body.expungeDays, 30);

        const update = await withToken(superagent.put(`${serverUrl}/api/v1/settings/trash`), alice.token)
            .send({ expungeDays: 7 });
        assert.equal(update.status, 200);
        assert.equal(update.body.expungeDays, 7);

        const updatedConfig = await withToken(superagent.get(`${serverUrl}/api/v1/config`), alice.token);
        assert.equal(updatedConfig.body.trashExpungeDays, 7);

        const invalid = await withToken(superagent.put(`${serverUrl}/api/v1/settings/trash`), alice.token)
            .send({ expungeDays: -1 })
            .ok(() => true);
        assert.equal(invalid.status, 400);
    });

    it('reports the admin flag in the profile', async function () {
        const profile = await withToken(superagent.get(`${serverUrl}/api/v1/profile`), alice.token);
        assert.equal(profile.status, 200);
        assert.equal(profile.body.isAdmin, true);
    });

    it('makes group folder Trash visible to editors and restorable', async function () {
        await withToken(superagent.post(`${serverUrl}/api/v1/settings/groupfolders`), alice.token)
            .send({ slug: 'api-trash-team', name: 'API Trash Team' });

        const groupFilePath = '/groupfolders/api-trash-team/group-file.txt';
        const upload = await withToken(superagent.post(`${serverUrl}/api/v1/files`), alice.token)
            .query({ path: groupFilePath })
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from('group file'));
        assert.equal(upload.status, 200);

        await withToken(superagent.put(`${serverUrl}/api/v1/settings/groupfolders/api-trash-team`), alice.token)
            .send({
                name: 'API Trash Team',
                members: [
                    { userId: alice.id, role: 'owner' },
                    { userId: user.id, role: 'editor' }
                ]
            });

        await deleteFile(alice, groupFilePath);

        const aliceList = await withToken(superagent.get(`${serverUrl}/api/v1/trash`), alice.token);
        assert.equal(aliceList.body.entries.length, 1);
        assert.equal(aliceList.body.entries[0].location, 'API Trash Team');
        assert.equal(aliceList.body.entries[0].owner, 'groupfolder-api-trash-team');

        const userList = await withToken(superagent.get(`${serverUrl}/api/v1/trash`), user.token);
        assert.equal(userList.body.entries.length, 1);

        const id = userList.body.entries[0].id;
        const restore = await withToken(superagent.post(`${serverUrl}/api/v1/trash/${id}/restore`), user.token);
        assert.equal(restore.status, 200);

        const restored = await withToken(superagent.get(`${serverUrl}/api/v1/files`), alice.token)
            .query({ path: groupFilePath });
        assert.equal(restored.status, 200);
    });
});
