import assert from 'assert';
import { ZipArchive } from 'archiver';
import debug from 'debug';
import files from '../files.js';
import fs from 'fs';
import groupFolders from '../groupfolders.js';
import MainError from '../mainerror.js';
import office from '../office.js';
import path from 'path';
import preview from '../preview.js';
import recoll from '../recoll.js';
import recent from '../recent.js';
import safe from '@cloudron/safetydance';
import settings from '../settings.js';
import shares from '../shares.js';
import { appBridge } from '@cloudron/tegel';
import { HttpError, HttpSuccess } from '@cloudron/connect-lastmile';

const debugLog = debug('cubby:routes:misc');

// This is a public route, be careful what to send
async function getConfig(req, res, next) {
    const webadminOrigin = process.env.CLOUDRON_WEBADMIN_ORIGIN || '';

    const tmp = {
        viewers: {},
        oidcProviderName: process.env.CLOUDRON_OIDC_PROVIDER_NAME || 'Cloudron',
        // Where desktop clients should start the OpenID device flow. The
        // dashboard URL below is enough on Cloudron, but exposing the issuer
        // also makes local development and custom deployments work.
        oidcIssuer: process.env.CLOUDRON_OIDC_ISSUER || process.env.OIDC_ISSUER_BASE_URL || '',
        // Cloudron dashboard profile (App passwords live at /#/profile)
        appPasswordsUrl: webadminOrigin ? `${webadminOrigin}/#/profile` : '',
        // Missing or unreadable means the Craft editors stay on.
        documentViewer: true,
        // 0 means items stay in Trash until the user deletes them.
        trashExpungeDays: settings.DEFAULT_TRASH_EXPUNGE_DAYS
    };

    const [settingsError, documentViewer] = await safe(settings.getDocumentViewer());
    if (settingsError) console.error('Failed to read document viewer setting. Leaving it enabled.', settingsError);
    else tmp.documentViewer = documentViewer;

    const [trashSettingsError, trashExpungeDays] = await safe(settings.getTrashExpungeDays());
    if (trashSettingsError) console.error('Failed to read trash setting. Using the default.', trashSettingsError);
    else tmp.trashExpungeDays = trashExpungeDays;

    const collaboraHost = await office.getWopiHost();
    if (collaboraHost) {
        const [error, extensions] = await safe(office.getSupportedExtensions(collaboraHost));
        if (error) console.error('Failed to get collabora config. Disabling office viewer.', error);
        else tmp.viewers.collabora = { extensions };
    }

    next(new HttpSuccess(200, tmp));
}

async function installedApps() {
    try {
        return await appBridge.listInstalledApps();
    } catch (error) {
        console.error('Failed to list installed apps:', error);
        return [];
    }
}

function originFor(app) {
    return app?.fqdn ? `https://${app.fqdn}` : '';
}

async function getOffice(req, res, next) {
    assert.strictEqual(typeof req.user, 'object');

    const locked = office.envOfficeOrigin();
    if (locked) return next(new HttpSuccess(200, { configurable: false, origin: locked, apps: [] }));

    const [viewerError, documentViewer] = await safe(settings.getDocumentViewer());
    if (viewerError) return next(MainError.toHttpError(viewerError));

    const [storedError, stored] = await safe(settings.getOfficeOrigin());
    if (storedError) return next(MainError.toHttpError(storedError));

    next(new HttpSuccess(200, { configurable: true, origin: documentViewer ? '' : (stored || ''), apps: await installedApps() }));
}

async function setOffice(req, res, next) {
    assert.strictEqual(typeof req.user, 'object');

    if (office.envOfficeOrigin()) return next(new HttpError(409, 'Office origin is set by the environment'));
    if (typeof req.body?.origin !== 'string') return next(new HttpError(400, 'origin must be a string'));

    const origin = req.body.origin.replace(/\/$/, '');
    if (origin) {
        const apps = await installedApps();
        const allowed = apps.some((app) => office.OFFICE_MANIFEST_IDS.has(app.manifestId) && originFor(app) === origin);
        if (!allowed) return next(new HttpError(400, 'origin is not an installed office app'));
    }

    const [error] = await safe(settings.setOfficeOrigin(origin));
    if (error) return next(MainError.toHttpError(error));

    const [viewerError] = await safe(settings.setDocumentViewer(!origin));
    if (viewerError) return next(MainError.toHttpError(viewerError));

    next(new HttpSuccess(200, { origin }));
}

async function setDocumentViewer(req, res, next) {
    assert.strictEqual(typeof req.user, 'object');

    if (typeof req.body?.enabled !== 'boolean') return next(new HttpError(400, 'enabled must be a boolean'));

    const [error, documentViewer] = await safe(settings.setDocumentViewer(req.body.enabled));
    if (error) return next(MainError.toHttpError(error));

    next(new HttpSuccess(200, { documentViewer }));
}

async function getTrashSettings(req, res, next) {
    assert.strictEqual(typeof req.user, 'object');

    const [error, expungeDays] = await safe(settings.getTrashExpungeDays());
    if (error) return next(MainError.toHttpError(error));

    next(new HttpSuccess(200, { expungeDays }));
}

async function setTrashSettings(req, res, next) {
    assert.strictEqual(typeof req.user, 'object');

    const expungeDays = req.body?.expungeDays;
    if (!Number.isInteger(expungeDays) || expungeDays < 0 || expungeDays > settings.MAX_TRASH_EXPUNGE_DAYS) {
        return next(new HttpError(400, `expungeDays must be an integer between 0 and ${settings.MAX_TRASH_EXPUNGE_DAYS}`));
    }

    const [error, saved] = await safe(settings.setTrashExpungeDays(expungeDays));
    if (error) return next(MainError.toHttpError(error));

    next(new HttpSuccess(200, { expungeDays: saved }));
}

async function getPreview(req, res, next) {
    assert.strictEqual(typeof req.user, 'object');

    const type = req.params.type;
    const id = req.params.id; // id depends on type (either username or shareId)
    const hash = req.params.hash;
    const filePath = req.query.path; // relative to the home, share or group folder

    debugLog(`getPreview: type=${type} id=${id} hash=${hash} path=${filePath}`);

    // do not leak if the owner, file or hash exists
    if (typeof filePath !== 'string' || !filePath.startsWith('/')) return next(new HttpError(404, 'not found'));

    let usernameOrGroupfolder, rootPath;
    if (type === 'files') {
        if (!req.user || id !== req.user.id) return next(new HttpError(404, 'not found'));

        usernameOrGroupfolder = req.user.id;
        rootPath = '/';
    } else if (type === 'shares') {
        // permissions are checked in routes/shares.js
        if (!req.share) return next(new HttpError(404, 'not found'));

        usernameOrGroupfolder = req.share.ownerUserId || `groupfolder-${req.share.ownerGroupfolder}`;
        rootPath = req.share.filePath;
    } else if (type === 'groups') {
        if (!req.user) return next(new HttpError(401, 'not authorized'));

        const group = await groupFolders.get(id);
        if (!group || !await groupFolders.isPartOf(group, req.user.id)) return next(new HttpError(404, 'not found'));

        usernameOrGroupfolder = `groupfolder-${group.id}`;
        rootPath = '/';
    } else {
        return next(new HttpError(404, 'not found'));
    }

    const fullRootPath = files.getAbsolutePath(usernameOrGroupfolder, rootPath);
    const fullFilePath = files.getAbsolutePath(usernameOrGroupfolder, path.join(rootPath, filePath));
    if (!fullRootPath || !fullFilePath) return next(new HttpError(404, 'not found'));
    if (fullFilePath !== fullRootPath && !fullFilePath.startsWith(fullRootPath + path.sep)) return next(new HttpError(404, 'not found'));
    if (preview.hashFromPath(fullFilePath) !== hash || !fs.existsSync(fullFilePath)) return next(new HttpError(404, 'not found'));

    const localPreviewPath = preview.getLocalPath(hash);
    if (localPreviewPath) return res.sendFile(localPreviewPath, { dotfiles: 'allow' });

    next(new HttpError(412, 'try again later'));
}

async function download(req, res, next) {
    assert.strictEqual(typeof req.user, 'object');

    // `entry` is sent once per path so that a name containing a comma stays a single entry
    const entries = Array.isArray(req.query.entry) ? req.query.entry : [ req.query.entry ];
    if (entries.some(function (entry) { return typeof entry !== 'string' || !entry; })) {
        return next(new HttpError(400, 'entry must be a non-empty resource path'));
    }

    const skipPath = req.query.skipPath || '';
    const name = req.query.name || 'cubby';

    debugLog(`download: type=zip skipPath=${skipPath}`, entries);

    const archive = new ZipArchive({
        zlib: { level: 9 }
    });

    archive.on('warning', function (error) {
        debugLog('download: archiver warning:', error);
    });

    // good practice to catch this error explicitly
    archive.on('error', function (error) {
        console.error('download: archiver error:', error);
        next(new HttpError(500, error));
    });

    // collect and attach all requested files
    for (const resourcePath of entries) {
        const resource = resourcePath.split('/')[1];
        if (!resource) return next(new HttpError(400, 'invalid resource'));
        const filePath = resourcePath.slice(resource.length+1);

        let getArgs;

        if (resource === 'home') {
            if (!req.user) return next(new HttpError(401, 'Unauthorized'));

            getArgs = [ req.user.id, filePath ];
        } else if (resource === 'shares') {
            const shareId = filePath.split('/')[1];
            if (!shareId)  return next(new HttpError(404, 'missing share id'));

            const share = await shares.get(shareId);
            if (!share) return next(new HttpError(404, 'no such share'));

            if (shares.isExpired(share)) return next(new HttpError(404, 'no such share'));

            if (!await shares.isReceiverAllowed(share, req.user?.id)) return next(new HttpError(403, 'not allowed'));

            if (share.passwordProtected && !shares.isUnlocked(req, share.id)) return next(new HttpError(423, 'password required'));

            const actualFilePath = '/' + filePath.split('/').slice(2).join('/');
            getArgs = [ share.ownerUserId || `groupfolder-${share.ownerGroupfolder}`, path.join(share.filePath, actualFilePath) ];
        } else if (resource === 'groupfolders') {
            if (!req.user) return next(new HttpError(401, 'Unauthorized'));

            const groupFolderSlug = filePath.split('/')[1];
            if (!groupFolderSlug)  return next(new HttpError(404, 'missing groupFolderSlug'));

            const groupFolder = await groupFolders.get(groupFolderSlug);
            if (!groupFolder) return next(new HttpError(404, 'no such groupfolder'));

            if (!await groupFolders.isPartOf(groupFolder, req.user.id)) return next(new HttpError(403, 'not allowed'));

            const actualFilePath = '/' + filePath.split('/').slice(2).join('/');
            getArgs = [ 'groupfolder-' + groupFolderSlug, actualFilePath ];
        } else {
            return next(new HttpError(404, `resource ${resource} not supported for download`));
        }

        const [error, file] = await safe(files.get(...getArgs));
        if (error) {
            console.error('download: cannot get file', resourcePath, error);
            return next(MainError.toHttpError(error));
        }

        debugLog(`download: add ${file.isDirectory ? 'directory' : 'file'} to archive: ${file._fullFilePath} as ${file.filePath.slice(skipPath.length)}`);

        if (file.isDirectory) archive.directory(file._fullFilePath, file.filePath.slice(skipPath.length));
        else archive.file(file._fullFilePath, { name: file.filePath.slice(skipPath.length) });
    }

    res.attachment(`${name}.zip`);
    archive.pipe(res);

    archive.finalize();
}

async function getRecent(req, res, next) {
    assert.strictEqual(typeof req.user, 'object');

    const daysAgoArg = req.query.days_ago;
    if (daysAgoArg !== undefined && (typeof daysAgoArg !== 'string' || !/^\d+$/.test(daysAgoArg))) return next(new HttpError(400, 'days_ago must be a non-negative integer'));
    const daysAgo = daysAgoArg === undefined ? 10 : Math.min(parseInt(daysAgoArg, 10), recent.MAX_DAYS);
    const maxFiles = 100;

    debugLog(`get: recent daysAgo:${daysAgo} maxFiles:${maxFiles}`);

    const [error, entries] = await safe(recent.list(req.user.id, daysAgo, maxFiles));
    if (error) return next(MainError.toHttpError(error));

    next(new HttpSuccess(200, { recents: entries }));
}

async function search(req, res, next) {
    assert.strictEqual(typeof req.user, 'object');

    const query = req.query.query || '';
    if (!query) return next(new HttpError(400, 'non-empty query arg required'));

    debugLog(`search: ${req.user.id} ${query}`);

    const [error, results] = await safe(recoll.searchByUsername(req.user.id, query));
    if (error) {
        console.error('search error:', error);
        return next(new HttpError(500, 'search failed'));
    }

    next(new HttpSuccess(200, { results }));
}

export default {
    getConfig,
    getOffice,
    setOffice,
    setDocumentViewer,
    getTrashSettings,
    setTrashSettings,
    getPreview,
    download,
    getRecent,
    search
};
