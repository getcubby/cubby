import constants from './constants.js';
import cors from './cors.js';
import activity from './routes/activity.js';
import appadmin from './appadmin.js';
import favorites from './routes/favorites.js';
import files from './routes/files.js';
import groupFolders from './routes/groupfolders.js';
import groups from './routes/groups.js';
import http from 'http';
import { lastMile } from '@cloudron/connect-lastmile';
import misc from './routes/misc.js';
import mobile from './routes/mobile.js';
import office from './routes/office.js';
import path from 'path';
import shares from './routes/shares.js';
import settings from './settings.js';
import tokens from './tokens.js';
import trash from './routes/trash.js';
import trashStore from './trash.js';
import uploads from './uploads.js';
import filedrops from './routes/filedrops.js';
import users from './routes/users.js';
import groupsDb from './groups.js';
import usersDb from './users.js';
import webdav from './routes/webdav.js';
import { deactivateDirectoryUsers, isScimEnabled, saveDirectoryGroups, saveDirectoryUsers, SYNC_INTERVAL_MS } from './scimSync.js';
import * as tegel from '@cloudron/tegel';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT || 3000;
const APP_ORIGIN = process.env.APP_ORIGIN || `http://localhost:${PORT}`;
const TOKEN_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const UPLOAD_MAX_AGE_MS = 24 * 60 * 60 * 1000;

let gHttpServer = null;
let directorySync = null;
let gTokenCleanupInterval = null;
let gUploadCleanupInterval = null;
let gTrashCleanupInterval = null;

// Test-mode user injection. Routes read x-test-user to pick an existing database user;
// leaving it unset keeps public (optionalAuth) routes anonymous.
function testUserResolver(req) {
    const username = req.get('x-test-user');
    if (!username) return {};
    return { username, email: `${username}@test.local`, name: username };
}

async function start() {
    if (gHttpServer) return;
    const oidcConfig = constants.TEST ? null : (process.env.CLOUDRON ? { extraScope: 'offline_access' } : {
        issuer: process.env.OIDC_ISSUER_BASE_URL,
        clientId: process.env.OIDC_CLIENT_ID,
        clientSecret: process.env.OIDC_CLIENT_SECRET,
        callbackUrl: `${APP_ORIGIN}/auth/callback`,
        extraScope: 'offline_access'
    });

    const { app, router, express } = await tegel.createExpressApp({
            oidcConfig,
            testMode: constants.TEST ? testUserResolver : null,
            skipLastMile: true,
            jsonBodySizeLimit: '100mb'
        });

        router.del = router.delete;

        // Auth routes (tegel)
        router.get('/auth/login', tegel.oidcRedirectToLoginProvider);
        router.get('/auth/callback', tegel.oidcCallback('/', '/?error=auth_failed', async (user) => {
            await usersDb.syncFromOidc({
                username: user.username,
                email: user.email ?? '',
                displayName: user.displayName ?? user.name ?? user.username
            }, { updateProfile: true });
        }));
        router.get('/auth/logout', tegel.logout('/'));

        // Public route
        router.get('/api/v1/config', misc.getConfig);

        router.get('/api/v1/profile', users.isAuthenticated, appadmin.attachAdmin, users.profile);

        router.post('/api/v1/settings/groupfolders', users.isAuthenticated, groupFolders.add);
        router.get('/api/v1/settings/groupfolders', users.isAuthenticated, groupFolders.list);
        router.put('/api/v1/settings/groupfolders/:id', users.isAuthenticated, groupFolders.update);
        router.del('/api/v1/settings/groupfolders/:id', users.isAuthenticated, groupFolders.remove);
        router.put('/api/v1/settings/document-viewer', users.isAuthenticated, appadmin.requireAdmin, misc.setDocumentViewer);
        router.get('/api/v1/settings/office', users.isAuthenticated, appadmin.requireAdmin, misc.getOffice);
        router.put('/api/v1/settings/office', users.isAuthenticated, appadmin.requireAdmin, misc.setOffice);
        router.get('/api/v1/settings/trash', users.isAuthenticated, appadmin.requireAdmin, misc.getTrashSettings);
        router.put('/api/v1/settings/trash', users.isAuthenticated, appadmin.requireAdmin, misc.setTrashSettings);

        router.get('/api/v1/users', users.isAuthenticated, users.list);

        router.get('/api/v1/groups', users.isAuthenticated, groups.list);

        router.head('/api/v1/files', users.optionalAuth, files.head);
        router.get('/api/v1/files', users.optionalAuth, files.get);
        router.post('/api/v1/files', users.optionalAuth, files.add);
        router.put('/api/v1/files', users.optionalAuth, files.update);
        router.del('/api/v1/files', users.optionalAuth, files.remove);

        router.post('/api/v1/favorites', users.isAuthenticated, favorites.create);
        router.get('/api/v1/favorites', users.isAuthenticated, favorites.list);
        router.get('/api/v1/favorites/:id', users.isAuthenticated, favorites.get);
        router.del('/api/v1/favorites/:id', users.isAuthenticated, favorites.remove);

        router.get('/api/v1/shares', users.isAuthenticated, shares.listShares);
        router.post('/api/v1/shares', users.isAuthenticated, shares.createShare);
        router.del('/api/v1/shares', users.isAuthenticated, shares.removeShare);

        router.get('/api/v1/shares/:id', users.optionalAuth, shares.attachReceiver, shares.getShareLink);
        router.post('/api/v1/shares/:id/unlock', users.optionalAuth, shares.unlockShare);

        router.post('/api/v1/filedrops', users.isAuthenticated, filedrops.createFiledrop);
        router.get('/api/v1/filedrops', users.isAuthenticated, filedrops.listFiledrops);
        router.del('/api/v1/filedrops', users.isAuthenticated, filedrops.removeFiledrop);
        router.get('/api/v1/filedrops/:id', users.optionalAuth, filedrops.getFiledropInfo);
        router.post('/api/v1/filedrops/:id', users.optionalAuth, filedrops.uploadToFiledrop);
        router.post('/api/v1/filedrops/:id/unlock', users.optionalAuth, filedrops.unlockFiledrop);

        router.get('/filedrop/:id', users.optionalAuth, (req, res) => {
            res.sendFile(path.resolve(__dirname, '../frontend-dist/filedrop.html'));
        });

        router.get('/share-password/:id', users.optionalAuth, (req, res) => {
            res.sendFile(path.resolve(__dirname, '../frontend-dist/share-password.html'));
        });

        router.get('/api/v1/preview/:type/:id/:hash', users.optionalAuth, shares.optionalAttachReceiver, misc.getPreview);

        router.get('/api/v1/recent', users.isAuthenticated, misc.getRecent);
        router.get('/api/v1/trash', users.isAuthenticated, trash.list);
        router.get('/api/v1/trash/count', users.isAuthenticated, trash.count);
        router.post('/api/v1/trash/:id/restore', users.isAuthenticated, trash.restore);
        router.del('/api/v1/trash/:id', users.isAuthenticated, trash.remove);
        router.del('/api/v1/trash', users.isAuthenticated, trash.empty);
        router.get('/api/v1/activity', users.isAuthenticated, activity.list);
        router.get('/api/v1/download', users.optionalAuth, misc.download);
        router.get('/api/v1/search', users.isAuthenticated, misc.search);

        router.get('/api/v1/office/handle', users.optionalAuth, office.getHandle);
        router.get('/api/v1/office/wopi/files/:handleId', office.wopiAuth, office.checkFileInfo);
        router.get('/api/v1/office/wopi/files/:handleId/contents', office.wopiAuth, office.getFile);
        router.post('/api/v1/office/wopi/files/:handleId/contents', office.wopiAuth, express.raw({ type: '*/*', limit: '1gb' }), office.putFile);
        router.post('/api/v1/office/wopi/files/:handleId', office.wopiAuth, office.postFile);

        router.get('/api/v1/mobile/config', mobile.getConfig);

        app.use('/', express.static(path.resolve(__dirname, '../frontend-dist'), {
            setHeaders: function (res, filePath) {
                if (filePath.endsWith('.wasm')) res.setHeader('Content-Type', 'application/wasm');
            }
        }));
        app.use(lastMile());

        const mainApp = express();
        mainApp.use(cors({ origins: ['*'], allowCredentials: true }));
        mainApp.use('/api/healthcheck', (req, res) => { res.status(200).send(); });
        mainApp.use('/api', express.json());
        mainApp.use('/api', express.urlencoded({ limit: '100mb' }));
        mainApp.use(webdav.express());
        mainApp.use(app);

        const httpServer = http.createServer({ headersTimeout: 0, requestTimeout: 0 }, mainApp);
        gHttpServer = httpServer;

        // When Windows (or other clients) send PUT with Expect: 100-continue, we must send
        // 100 Continue before they send the body, otherwise the body never arrives (0-byte uploads).
        httpServer.on('checkContinue', (req, res) => {
            if (req.method === 'PUT' && req.url && req.url.startsWith('/webdav/')) {
                res.writeContinue();
                mainApp(req, res);
            } else {
                res.writeHead(417, { 'Content-Length': '0' });
                res.end();
            }
        });

    if (!constants.TEST && isScimEnabled()) {
        directorySync = tegel.userDirectory.startSync({
            listUsers: () => usersDb.list(),
            saveUsers: saveDirectoryUsers,
            onDeactivated: deactivateDirectoryUsers,
            listGroups: () => groupsDb.list(),
            saveGroups: saveDirectoryGroups,
            intervalMs: SYNC_INTERVAL_MS
        });
        try {
            await directorySync.started;
        } catch (error) {
            console.error('Initial SCIM sync failed:', error);
        }
    }

    const host = constants.TEST ? '127.0.0.1' : undefined;

    await new Promise((resolve, reject) => {
        gHttpServer.listen(PORT, host, function () {
            if (!constants.TEST) {
                const address = gHttpServer.address();
                console.log(`Listening on http://${address.address}:${address.port}`);
            }
            resolve();
        });
        gHttpServer.once('error', reject);
    });

    if (!constants.TEST) {
        tokens.cleanup(TOKEN_MAX_AGE_MS).catch((err) => {
            console.error('Initial token cleanup failed:', err);
        });
        gTokenCleanupInterval = setInterval(() => {
            tokens.cleanup(TOKEN_MAX_AGE_MS).catch((err) => {
                console.error('Token cleanup failed:', err);
            });
        }, 60 * 60 * 1000);

        uploads.cleanupStale(UPLOAD_MAX_AGE_MS).catch((err) => {
            console.error('Initial upload cleanup failed:', err);
        });
        gUploadCleanupInterval = setInterval(() => {
            uploads.cleanupStale(UPLOAD_MAX_AGE_MS).catch((err) => {
                console.error('Upload cleanup failed:', err);
            });
        }, 60 * 60 * 1000);

        const expungeTrash = async () => {
            try {
                const days = await settings.getTrashExpungeDays();
                await trashStore.expungeExpired(days);
            } catch (error) {
                console.error('Trash auto-expunge failed:', error);
            }
        };

        expungeTrash();
        gTrashCleanupInterval = setInterval(expungeTrash, 60 * 60 * 1000);
    }
}

async function stop() {
    if (directorySync) {
        directorySync.stop();
        directorySync = null;
    }

    if (gTokenCleanupInterval) {
        clearInterval(gTokenCleanupInterval);
        gTokenCleanupInterval = null;
    }

    if (gUploadCleanupInterval) {
        clearInterval(gUploadCleanupInterval);
        gUploadCleanupInterval = null;
    }

    if (gTrashCleanupInterval) {
        clearInterval(gTrashCleanupInterval);
        gTrashCleanupInterval = null;
    }

    if (!gHttpServer) return;

    await new Promise((resolve, reject) => {
        gHttpServer.close((error) => error ? reject(error) : resolve());
    });
    gHttpServer = null;
}

export default {
    start,
    stop,
    init: start
};
