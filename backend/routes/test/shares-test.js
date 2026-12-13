import { describe, it, before, after } from 'mocha';
import assert from 'node:assert/strict';
import common from './common.js';
import superagent from '@cloudron/superagent';

describe('shares API', function () {
    const { setup, cleanup, serverUrl, alice, user, withToken, addUserFile } = common;

    before(setup);
    after(cleanup);

    it('can create and list shares', async function () {
        await addUserFile(alice.username, '/shared-api.txt', 'shared via api');

        const createResponse = await withToken(superagent.post(`${serverUrl}/api/v1/shares`), alice.token)
            .send({
                ownerUserId: alice.id,
                path: '/shared-api.txt',
                receiverUserId: user.id
            });
        assert.equal(createResponse.status, 200);
        assert.ok(createResponse.body.shareId);

        const listResponse = await withToken(superagent.get(`${serverUrl}/api/v1/shares`), alice.token);
        assert.equal(listResponse.body.shares.length, 1);
        assert.equal(listResponse.body.shares[0].id, createResponse.body.shareId);
    });

    it('can access a public share link', async function () {
        await addUserFile(alice.username, '/public.txt', 'public share');

        const createResponse = await withToken(superagent.post(`${serverUrl}/api/v1/shares`), alice.token)
            .send({
                ownerUserId: alice.id,
                path: '/public.txt',
                readonly: true,
                name: 'Public'
            });
        const shareId = createResponse.body.shareId;

        const shareResponse = await superagent.get(`${serverUrl}/api/v1/shares/${shareId}`)
            .query({ path: '' });
        assert.equal(shareResponse.status, 200);
        assert.equal(shareResponse.body.fileName, 'public.txt');

        const listResponse = await withToken(superagent.get(`${serverUrl}/api/v1/shares`), alice.token);
        const share = listResponse.body.shares.find((s) => s.id === shareId);
        assert.equal(share.name, 'Public');
    });

    it('can zip download a public share link folder anonymously', async function () {
        await addUserFile(alice.username, '/public-folder/one.txt', 'one');
        await addUserFile(alice.username, '/public-folder/two.txt', 'two');

        const createResponse = await withToken(superagent.post(`${serverUrl}/api/v1/shares`), alice.token)
            .send({ ownerUserId: alice.id, path: '/public-folder', readonly: true, name: 'Public folder' });
        const shareId = createResponse.body.shareId;

        const response = await superagent.get(`${serverUrl}/api/v1/download`)
            .query({ entry: `/shares/${shareId}/`, name: 'public-folder' });
        assert.equal(response.status, 200);
        assert.match(response.headers['content-type'], /zip/);
    });

    it('does not allow anonymous zip downloads outside of shares', async function () {
        const response = await superagent.get(`${serverUrl}/api/v1/download`)
            .query({ entry: '/home/not-signed-in.txt' })
            .ok(() => true);
        assert.equal(response.status, 401);
    });

    it('rejects a public link without a name', async function () {
        await addUserFile(alice.username, '/unnamed.txt', 'unnamed');

        const response = await withToken(superagent.post(`${serverUrl}/api/v1/shares`), alice.token)
            .send({ ownerUserId: alice.id, path: '/unnamed.txt' })
            .ok(() => true);
        assert.equal(response.status, 400);
    });

    it('can remove a share', async function () {
        await addUserFile(alice.username, '/remove-share.txt', 'remove share');

        const createResponse = await withToken(superagent.post(`${serverUrl}/api/v1/shares`), alice.token)
            .send({
                ownerUserId: alice.id,
                path: '/remove-share.txt',
                receiverEmail: 'guest@test.local'
            });

        const removeResponse = await withToken(superagent.del(`${serverUrl}/api/v1/shares`), alice.token)
            .query({ shareId: createResponse.body.shareId });
        assert.equal(removeResponse.status, 200);

        const listResponse = await withToken(superagent.get(`${serverUrl}/api/v1/shares`), alice.token);
        assert.equal(listResponse.body.shares.some((share) => share.id === createResponse.body.shareId), false);
    });

    it('logs unshared when a share is removed', async function () {
        await addUserFile(alice.username, '/unshare-activity.txt', 'unshare activity');

        const createResponse = await withToken(superagent.post(`${serverUrl}/api/v1/shares`), alice.token)
            .send({
                ownerUserId: alice.id,
                path: '/unshare-activity.txt',
                receiverUserId: user.id
            });

        await withToken(superagent.del(`${serverUrl}/api/v1/shares`), alice.token)
            .query({ shareId: createResponse.body.shareId });

        const activityResponse = await withToken(superagent.get(`${serverUrl}/api/v1/activity`), alice.token)
            .query({ path: '/home/unshare-activity.txt' });
        assert.equal(activityResponse.status, 200);
        assert.equal(activityResponse.body.activity[0].action, 'unshared');
        assert.equal(activityResponse.body.activity[0].details.shareId, createResponse.body.shareId);
    });

    it('protects a public link share with a password', async function () {
        await addUserFile(alice.username, '/secret.txt', 'password protected');

        const createResponse = await withToken(superagent.post(`${serverUrl}/api/v1/shares`), alice.token)
            .send({
                ownerUserId: alice.id,
                path: '/secret.txt',
                readonly: true,
                password: 'hunter2',
                name: 'Secret'
            });
        assert.equal(createResponse.status, 200);
        const shareId = createResponse.body.shareId;

        // locked without a session unlock
        const lockedResponse = await superagent.get(`${serverUrl}/api/v1/shares/${shareId}`)
            .query({ path: '' })
            .ok(() => true);
        assert.equal(lockedResponse.status, 423);

        // wrong password is rejected
        const wrongResponse = await superagent.post(`${serverUrl}/api/v1/shares/${shareId}/unlock`)
            .send({ password: 'wrong' })
            .ok(() => true);
        assert.equal(wrongResponse.status, 401);

        // correct password unlocks and sets a session cookie
        const unlockResponse = await superagent.post(`${serverUrl}/api/v1/shares/${shareId}/unlock`)
            .send({ password: 'hunter2' });
        assert.equal(unlockResponse.status, 200);
        const cookie = (unlockResponse.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
        assert.ok(cookie);

        // now the share can be accessed with the session cookie
        const unlockedResponse = await superagent.get(`${serverUrl}/api/v1/shares/${shareId}`)
            .query({ path: '' })
            .set('cookie', cookie);
        assert.equal(unlockedResponse.status, 200);
        assert.equal(unlockedResponse.body.fileName, 'secret.txt');

        // the share is reported as protected in the owner's list
        const listResponse = await withToken(superagent.get(`${serverUrl}/api/v1/shares`), alice.token);
        const share = listResponse.body.shares.find((s) => s.id === shareId);
        assert.equal(share.passwordProtected, true);
    });

    it('redirects protected raw links to the password page', async function () {
        await addUserFile(alice.username, '/secret-raw.txt', 'password protected raw');

        const createResponse = await withToken(superagent.post(`${serverUrl}/api/v1/shares`), alice.token)
            .send({
                ownerUserId: alice.id,
                path: '/secret-raw.txt',
                readonly: true,
                password: 'hunter2',
                name: 'Secret'
            });
        const shareId = createResponse.body.shareId;

        const redirectResponse = await superagent.get(`${serverUrl}/api/v1/shares/${shareId}`)
            .query({ type: 'raw' })
            .redirects(0)
            .ok(() => true);
        assert.equal(redirectResponse.status, 302);
        assert.ok(redirectResponse.headers.location.startsWith(`/share-password/${shareId}?returnTo=`));

        // the password page itself is served
        const pageResponse = await superagent.get(`${serverUrl}/share-password/${shareId}`)
            .ok(() => true);
        assert.equal(pageResponse.status, 200);
        assert.match(pageResponse.headers['content-type'], /text\/html/);
    });

    it('requires the password to zip download a protected share', async function () {
        await addUserFile(alice.username, '/secret-zip.txt', 'password protected zip');

        const createResponse = await withToken(superagent.post(`${serverUrl}/api/v1/shares`), alice.token)
            .send({ ownerUserId: alice.id, path: '/secret-zip.txt', readonly: true, password: 'hunter2', name: 'Secret' });
        const shareId = createResponse.body.shareId;

        const lockedResponse = await superagent.get(`${serverUrl}/api/v1/download`)
            .query({ entry: `/shares/${shareId}/` })
            .ok(() => true);
        assert.equal(lockedResponse.status, 423);

        const unlockResponse = await superagent.post(`${serverUrl}/api/v1/shares/${shareId}/unlock`)
            .send({ password: 'hunter2' });
        const cookie = (unlockResponse.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');

        const unlockedResponse = await superagent.get(`${serverUrl}/api/v1/download`)
            .query({ entry: `/shares/${shareId}/` })
            .set('cookie', cookie);
        assert.equal(unlockedResponse.status, 200);
        assert.match(unlockedResponse.headers['content-type'], /zip/);
    });

    it('requires the password to list activity of a protected share', async function () {
        await addUserFile(alice.username, '/secret-activity.txt', 'password protected activity');

        const createResponse = await withToken(superagent.post(`${serverUrl}/api/v1/shares`), alice.token)
            .send({ ownerUserId: alice.id, path: '/secret-activity.txt', readonly: true, password: 'hunter2', name: 'Secret' });
        const shareId = createResponse.body.shareId;

        const response = await withToken(superagent.get(`${serverUrl}/api/v1/activity`), user.token)
            .query({ path: `/shares/${shareId}/` })
            .ok(() => true);
        assert.equal(response.status, 423);
    });

    it('cannot share files of another user', async function () {
        await addUserFile(alice.username, '/not-yours.txt', 'not yours');

        const response = await withToken(superagent.post(`${serverUrl}/api/v1/shares`), user.token)
            .send({ ownerUserId: alice.id, path: '/not-yours.txt' })
            .ok(() => true);
        assert.equal(response.status, 403);
    });

    it('requires exactly one owner', async function () {
        const none = await withToken(superagent.post(`${serverUrl}/api/v1/shares`), alice.token)
            .send({ path: '/public.txt' })
            .ok(() => true);
        assert.equal(none.status, 400);

        const both = await withToken(superagent.post(`${serverUrl}/api/v1/shares`), alice.token)
            .send({ ownerUserId: alice.id, ownerGroupfolder: 'team', path: '/public.txt' })
            .ok(() => true);
        assert.equal(both.status, 400);
    });

    it('cannot remove a share of another user', async function () {
        await addUserFile(alice.username, '/keep-share.txt', 'keep share');

        const createResponse = await withToken(superagent.post(`${serverUrl}/api/v1/shares`), alice.token)
            .send({ ownerUserId: alice.id, path: '/keep-share.txt', name: 'Keep' });

        const removeResponse = await withToken(superagent.del(`${serverUrl}/api/v1/shares`), user.token)
            .query({ shareId: createResponse.body.shareId })
            .ok(() => true);
        assert.equal(removeResponse.status, 403);

        const listResponse = await withToken(superagent.get(`${serverUrl}/api/v1/shares`), alice.token);
        assert.ok(listResponse.body.shares.some((share) => share.id === createResponse.body.shareId));
    });

    it('requires write access to share from a group folder', async function () {
        await withToken(superagent.post(`${serverUrl}/api/v1/settings/groupfolders`), alice.token)
            .send({ slug: 'share-team', name: 'Team' });
        await withToken(superagent.put(`${serverUrl}/api/v1/settings/groupfolders/share-team`), alice.token)
            .send({ name: 'Team', members: [ { userId: alice.id, role: 'owner' }, { userId: user.id, role: 'viewer' } ] });

        const viewerCreate = await withToken(superagent.post(`${serverUrl}/api/v1/shares`), user.token)
            .send({ ownerGroupfolder: 'share-team', path: '/' })
            .ok(() => true);
        assert.equal(viewerCreate.status, 403);

        const unknownCreate = await withToken(superagent.post(`${serverUrl}/api/v1/shares`), alice.token)
            .send({ ownerGroupfolder: 'no-such-team', path: '/' })
            .ok(() => true);
        assert.equal(unknownCreate.status, 403);

        const ownerCreate = await withToken(superagent.post(`${serverUrl}/api/v1/shares`), alice.token)
            .send({ ownerGroupfolder: 'share-team', path: '/', name: 'Team' });
        assert.equal(ownerCreate.status, 200);

        const viewerRemove = await withToken(superagent.del(`${serverUrl}/api/v1/shares`), user.token)
            .query({ shareId: ownerCreate.body.shareId })
            .ok(() => true);
        assert.equal(viewerRemove.status, 403);

        await withToken(superagent.put(`${serverUrl}/api/v1/settings/groupfolders/share-team`), alice.token)
            .send({ name: 'Team', members: [ { userId: alice.id, role: 'owner' }, { userId: user.id, role: 'editor' } ] });

        const editorRemove = await withToken(superagent.del(`${serverUrl}/api/v1/shares`), user.token)
            .query({ shareId: ownerCreate.body.shareId });
        assert.equal(editorRemove.status, 200);
    });

    it('serves a public link for a file with a decomposed umlaut', async function () {
        const fileName = 'Lützenkirchen_Labour_Law.pdf'.normalize('NFD');
        await addUserFile(alice.username, `/${fileName}`, 'pdf content');

        const createResponse = await withToken(superagent.post(`${serverUrl}/api/v1/shares`), alice.token)
            .send({ ownerUserId: alice.id, path: `/${fileName}`, readonly: true, name: 'Umlaut' });
        const shareId = createResponse.body.shareId;

        const rawResponse = await superagent.get(`${serverUrl}/api/v1/shares/${shareId}`)
            .query({ type: 'raw' });
        assert.equal(rawResponse.status, 200);
        assert.equal(rawResponse.headers['content-disposition'], 'inline; filename="Lu_tzenkirchen_Labour_Law.pdf"; filename*=UTF-8\'\'Lu%CC%88tzenkirchen_Labour_Law.pdf');

        const downloadResponse = await superagent.get(`${serverUrl}/api/v1/shares/${shareId}`)
            .query({ type: 'download' });
        assert.equal(downloadResponse.status, 200);
        assert.match(downloadResponse.headers['content-disposition'], /^attachment; /);
        assert.match(downloadResponse.headers['content-disposition'], /filename\*=UTF-8''Lu%CC%88tzenkirchen_Labour_Law\.pdf$/);
    });

    it('serves a public link for a file with a non-ASCII name and a quote', async function () {
        const fileName = '文件 "test".pdf';
        await addUserFile(alice.username, `/${fileName}`, 'pdf content');

        const createResponse = await withToken(superagent.post(`${serverUrl}/api/v1/shares`), alice.token)
            .send({ ownerUserId: alice.id, path: `/${fileName}`, readonly: true, name: 'Unicode' });
        const shareId = createResponse.body.shareId;

        const rawResponse = await superagent.get(`${serverUrl}/api/v1/shares/${shareId}`)
            .query({ type: 'raw' });
        assert.equal(rawResponse.status, 200);
        assert.equal(rawResponse.headers['content-disposition'], 'inline; filename="__ _test_.pdf"; filename*=UTF-8\'\'%E6%96%87%E4%BB%B6%20%22test%22.pdf');
    });
});
