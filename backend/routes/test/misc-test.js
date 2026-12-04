import { describe, it, before, after } from 'mocha';
import assert from 'node:assert/strict';
import common from './common.js';
import database from '../../database.js';
import recent from '../../recent.js';
import superagent from '@cloudron/superagent';

describe('misc API', function () {
    const { setup, cleanup, serverUrl, alice, withToken, addUserFile } = common;

    before(setup);
    after(cleanup);

    it('can healthcheck', async function () {
        const response = await superagent.get(`${serverUrl}/api/healthcheck`);
        assert.equal(response.status, 200);
    });

    it('can get public config', async function () {
        const response = await superagent.get(`${serverUrl}/api/v1/config`);
        assert.equal(response.status, 200);
        assert.ok(response.body.viewers);
        assert.equal(typeof response.body.appPasswordsUrl, 'string');
        assert.equal(typeof response.body.oidcIssuer, 'string');
        assert.equal(response.body.documentViewer, true);
    });

    it('updates the document viewer setting', async function () {
        const denied = await superagent.put(`${serverUrl}/api/v1/settings/document-viewer`)
            .send({ enabled: false })
            .ok(() => true);
        assert.equal(denied.status, 401);

        const invalid = await withToken(superagent.put(`${serverUrl}/api/v1/settings/document-viewer`), alice.token)
            .send({ enabled: 'no' })
            .ok(() => true);
        assert.equal(invalid.status, 400);

        const updated = await withToken(superagent.put(`${serverUrl}/api/v1/settings/document-viewer`), alice.token)
            .send({ enabled: false });
        assert.equal(updated.status, 200);
        assert.equal(updated.body.documentViewer, false);

        const config = await superagent.get(`${serverUrl}/api/v1/config`);
        assert.equal(config.body.documentViewer, false);

        const restored = await withToken(superagent.put(`${serverUrl}/api/v1/settings/document-viewer`), alice.token)
            .send({ enabled: true });
        assert.equal(restored.body.documentViewer, true);
    });

    it('requires entries to download', async function () {
        const response = await withToken(superagent.get(`${serverUrl}/api/v1/download`), alice.token)
            .ok(() => true);
        assert.equal(response.status, 400);
    });

    it('zips multiple entries sent as repeated entry params', async function () {
        await addUserFile(alice.username, '/zip-multi/one.txt', 'one');
        await addUserFile(alice.username, '/zip-multi/two.txt', 'two');

        const response = await withToken(superagent.get(`${serverUrl}/api/v1/download?name=zip-multi&skipPath=%2Fzip-multi%2F&entry=%2Fhome%2Fzip-multi%2Fone.txt&entry=%2Fhome%2Fzip-multi%2Ftwo.txt`), alice.token);
        assert.equal(response.status, 200);
        assert.match(response.headers['content-type'], /zip/);
    });

    it('zips an entry whose name contains a comma', async function () {
        await addUserFile(alice.username, '/zip-comma/we,ird.txt', 'odd');
        await addUserFile(alice.username, '/zip-comma/plain.txt', 'plain');

        const response = await withToken(superagent.get(`${serverUrl}/api/v1/download?name=zip-comma&skipPath=%2Fzip-comma%2F&entry=%2Fhome%2Fzip-comma%2Fwe%2Cird.txt&entry=%2Fhome%2Fzip-comma%2Fplain.txt`), alice.token);
        assert.equal(response.status, 200);
        assert.match(response.headers['content-type'], /zip/);
    });

    it('still accepts the legacy comma separated entries list', async function () {
        await addUserFile(alice.username, '/zip-legacy/one.txt', 'one');
        await addUserFile(alice.username, '/zip-legacy/two.txt', 'two');

        const response = await withToken(superagent.get(`${serverUrl}/api/v1/download`), alice.token)
            .query({ name: 'zip-legacy', skipPath: '/zip-legacy/', entries: '/home/zip-legacy/one.txt,/home/zip-legacy/two.txt' });
        assert.equal(response.status, 200);
        assert.match(response.headers['content-type'], /zip/);
    });

    it('lists recent files within days_ago', async function () {
        await addUserFile(alice.username, '/recent-new.txt', 'new');
        await addUserFile(alice.username, '/recent-old.txt', 'old');
        await recent.add(alice.id, '/home/recent-new.txt');
        await recent.add(alice.id, '/home/recent-old.txt');

        const fiveDaysAgo = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
        await database.query('UPDATE recents SET accessed_at = ? WHERE file_path = ?', [ fiveDaysAgo, '/recent-old.txt' ]);

        async function listNames(query) {
            const response = await withToken(superagent.get(`${serverUrl}/api/v1/recent`), alice.token).query(query);
            assert.equal(response.status, 200);
            return response.body.recents.map(r => r.filePath).sort();
        }

        assert.deepEqual(await listNames({}), [ '/recent-new.txt', '/recent-old.txt' ]);
        assert.deepEqual(await listNames({ days_ago: 2 }), [ '/recent-new.txt' ]);
        assert.deepEqual(await listNames({ days_ago: 1000 }), [ '/recent-new.txt', '/recent-old.txt' ]);

        const invalid = await withToken(superagent.get(`${serverUrl}/api/v1/recent`), alice.token)
            .query({ days_ago: '-1' })
            .ok(() => true);
        assert.equal(invalid.status, 400);
    });
});
