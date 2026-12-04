import assert from 'assert';
import debug from 'debug';
import files from '../files.js';
import favorites from '../favorites.js';
import relocate from '../relocate.js';
import Entry from '../entry.js';
import path from 'path';
import recent from '../recent.js';
import shares from '../shares.js';
import trash from '../trash.js';
import groupFolders from '../groupfolders.js';
import MainError from '../mainerror.js';
import safe from '@cloudron/safetydance';
import { HttpError, HttpSuccess } from '@cloudron/connect-lastmile';

const debugLog = debug('cubby:routes:files');

function boolLike(arg) {
    if (!arg) return false;
    if (typeof arg === 'number') return !!arg;
    if (typeof arg === 'string' && arg.toLowerCase() === 'false') return false;

    return true;
}

// raw reads are recent opens unless the caller opts out (slideshow neighbors)
function recordRecent(query) {
    return query.recent === undefined || boolLike(query.recent);
}

// sets isBinary on a single file (always) and on directory children (skipping text/* mime)
async function attachBinaryFlags(entry) {
    if (entry.isFile) {
        entry.isBinary = await files.isBinaryFile(entry._fullFilePath);
    } else if (entry.isDirectory) {
        for (const child of entry.files) {
            if (child.isFile && !child.mimeType.startsWith('text/')) child.isBinary = await files.isBinaryFile(child._fullFilePath);
        }
    }

    return entry;
}

async function add(req, res, next) {
    const directory = boolLike(req.query.directory);
    const overwrite = boolLike(req.query.overwrite);
    const mtime = req.query.mtime ? new Date(req.query.mtime) : null;
    const filePath = req.query.path || '';
    const chunk = req.query.chunk !== undefined ? parseInt(req.query.chunk, 10) : null;
    const chunks = req.query.chunks !== undefined ? parseInt(req.query.chunks, 10) : null;

    if (!filePath) return next(new HttpError(400, 'path must be a non-empty string'));

    if (chunk !== null && (!Number.isInteger(chunk) || !Number.isInteger(chunks) || chunk < 0 || chunks <= 0 || chunk >= chunks)) {
        return next(new HttpError(400, 'chunk and chunks must be positive integers with chunk < chunks'));
    }

    const [translateError, subject] = await safe(files.translateResourcePath(req.user?.id, filePath));
    if (translateError) return next(MainError.toHttpError(translateError));
    if (!subject) return next(new HttpError(403, 'not allowed'));

    if (subject.share?.readonly) return next(new HttpError(403, 'share is read-only'));
    if (subject.share?.passwordProtected && !shares.isUnlocked(req, subject.share.id)) return next(new HttpError(423, 'password required'));
    if (subject.role === groupFolders.ROLES.VIEWER) return next(new HttpError(403, 'group folder is read-only'));
    if (!subject.share && !req.user) return next(new HttpError(401, 'not allowed'));

    debugLog(`add: ${subject.resource} ${subject.filePath} chunk:${chunk === null ? 'none' : `${chunk}/${chunks}`} ${mtime}`);

    const actor = req.user?.id;
    let error;
    if (directory) {
        [error] = await safe(files.addDirectory(subject.usernameOrGroupfolder, subject.filePath, { actor }));
    } else if (chunk !== null) {
        [error] = await safe(files.addFileChunk(subject.usernameOrGroupfolder, subject.filePath, req, { chunk, chunks, mtime, overwrite, actor }));
    } else {
        [error] = await safe(files.addOrOverwriteFile(subject.usernameOrGroupfolder, subject.filePath, req, mtime, overwrite, { actor }));
    }
    if (error) return next(MainError.toHttpError(error));

    if (req.user && (chunk === null || chunk === chunks - 1)) await recent.add(req.user.id, subject.resourcePath);

    next(new HttpSuccess(200, {}));
}

async function head(req, res, next) {
    const filePath = req.query.path;
    if (!filePath) return next(new HttpError(400, 'path must be a non-empty string'));

    const [translateError, subject] = await safe(files.translateResourcePath(req.user?.id, filePath));
    if (translateError) return next(MainError.toHttpError(translateError));
    if (!subject) return next(new HttpError(403, 'not allowed'));
    if (!subject.share && !req.user) return next(new HttpError(401, 'not allowed'));

    if (subject.share?.passwordProtected && !shares.isUnlocked(req, subject.share.id)) return next(new HttpError(423, 'password required'));

    debugLog(`head: ${subject.resource} ${subject.filePath}`);

    const [error, result] = await safe(files.head(subject.usernameOrGroupfolder, subject.filePath));
    if (error) return next(MainError.toHttpError(error));

    next(new HttpSuccess(200, result));
}

// raw bytes are embedded by the PDF viewer, so this app may frame them
function sendFile(res, file) {
    const headers = {
        'Content-Security-Policy': "frame-ancestors 'self'",
        'X-Frame-Options': 'SAMEORIGIN'
    };
    // special treatment for json, so the clients do not parse it as json api response!
    if (file.mimeType === 'application/json') headers['content-type'] = 'text/plain';

    res.sendFile(file._fullFilePath, { headers, dotfiles: 'allow' });
}

async function get(req, res, next) {
    assert.strictEqual(typeof req.user, 'object');

    const type = req.query.type;
    let filePath = req.query.path;

    if (!filePath) return next(new HttpError(400, 'path must be a non-empty string'));
    if (type && (type !== 'raw' && type !== 'download' && type !== 'json')) return next(new HttpError(400, 'type must be either empty, "download" or "raw"'));

    const resource = filePath.split('/')[1];
    if (!resource) return next(new HttpError(400, 'invalid resource'));
    filePath = filePath.slice(resource.length+1);

    debugLog(`get: ${resource} ${filePath} type:${type || 'json'}`);

    // only shares may have optional auth
    if (resource !== 'shares' && !req.user) return next(new HttpError(401, 'Unauthorized'));

    if (resource === 'home') {
        const [error, result] = await safe(files.get(req.user.id, filePath));
        if (error) return next(MainError.toHttpError(error));

        if (type === 'raw') {
            if (result.isDirectory) return next(new HttpError(417, 'type "raw" is not supported for directories'));

            if (req.user && recordRecent(req.query)) await recent.add(req.user.id, req.query.path);

            return sendFile(res, result);
        } else if (type === 'download') {
            if (result.isDirectory) return next(new HttpError(417, 'type "download" is not supported for directories'));
            return res.download(result._fullFilePath, { dotfiles: 'allow' });
        }

        await attachBinaryFlags(result);
        next(new HttpSuccess(200, result.withoutPrivate(req.user.id)));
    } else if (resource === 'shares') {
        const shareId = filePath.split('/')[1];
        if (shareId) {
            const share = await shares.get(shareId);
            if (!share) return next(new HttpError(404, 'no such share'));

            if (shares.isExpired(share)) return next(new HttpError(404, 'no such share'));

            // ensure the current user is an allowed receiver (public link/email/group aware)
            if (!await shares.isReceiverAllowed(share, req.user?.id)) return next(new HttpError(403, 'not allowed'));

            if (share.passwordProtected && !shares.isUnlocked(req, share.id)) return next(new HttpError(423, 'password required'));

            // actual path is without shares/<shareId>/
            const shareFilePath = filePath.split('/').slice(2).join('/');

            const [error, file] = await safe(files.get(share.ownerUserId || `groupfolder-${share.ownerGroupfolder}`, path.join(share.filePath, shareFilePath)));
            if (error) return next(MainError.toHttpError(error));

            if (type === 'raw') {
                if (file.isDirectory) return res.redirect(301, `/#/files/shares/${shareId}/`);

                if (req.user && recordRecent(req.query)) await recent.add(req.user.id, req.query.path);

                return sendFile(res, file);
            } else if (type === 'download') {
                if (file.isDirectory) return next(new HttpError(417, 'type "download" is not supported for directories'));
                return res.download(file._fullFilePath, { dotfiles: 'allow' });
            }

            // for now we only allow raw or download on publicly shared links
            // if (!req.user) return next(new HttpError(403, 'not allowed'));

            // those files are always part of this share
            file.files.forEach(function (f) { f.share = share; });
            file.share = share;
            await attachBinaryFlags(file);
            const shareFile = file.asShare(share.filePath);
            await favorites.attachToShareTree(shareFile, shareId);

            next(new HttpSuccess(200, shareFile.withoutPrivate(req.user ? req.user.id : null)));
        } else {
            debugLog('listShares');

            // only allowed for authenticated users
            if (!req.user) return next(new HttpError(401, 'not allowed'));

            const [listError, result] = await safe(shares.listSharedWith(req.user.id));
            if (listError) return next(MainError.toHttpError(listError));

            // Collect all file entries from shares
            const sharedFiles = [];
            for (const share of result) {
                const owner = share.ownerGroupfolder ? `groupfolder-${share.ownerGroupfolder}` : share.ownerUserId;

                const [getError, file] = await safe(files.get(owner, share.filePath));
                if (getError) {
                    // TODO maybe delete share from db if file/folder is gone
                    console.error('Failed to list share files.', getError);
                    continue;
                }

                file.isShare = true;
                file.share = share;
                const shareEntry = file.asShare(share.filePath);
                shareEntry.id = share.id;

                sharedFiles.push(shareEntry);
            }

            const entry = new Entry({
                id: 'shares',
                fullFilePath: '/shares',
                fileName: 'Shares',
                filePath: '/',
                isDirectory: true,
                isFile: false,
                isShare: true,
                favorites: [],
                owner: req.user.id,
                mimeType: 'inode/share',
                files: sharedFiles
            });

            next(new HttpSuccess(200, entry.withoutPrivate(req.user.id)));
        }
    } else if (resource === 'groupfolders') {
        const groupFolderId = filePath.split('/')[1];
        if (groupFolderId) {
            const group = await groupFolders.get(groupFolderId);
            if (!group) return next(new HttpError(404, 'no such groupfolder'));

            if (!await groupFolders.isPartOf(group, req.user.id)) return next(new HttpError(403, 'not allowed'));

            // actual path is without groupfolder/<groupId>/
            const groupFilePath = '/' + filePath.split('/').slice(2).join('/');

            const [error, file] = await safe(files.get(`groupfolder-${group.id}`, groupFilePath));
            if (error) return next(MainError.toHttpError(error));

            // children share the group object of their directory
            if (file.group) file.group.myRole = await groupFolders.getRole(group, req.user.id);

            if (type === 'raw') {
                if (file.isDirectory) return res.redirect(301, `/#/files/groupfolders/${groupFolderId}/`);

                if (req.user && recordRecent(req.query)) await recent.add(req.user.id, req.query.path);

                return sendFile(res, file);
            } else if (type === 'download') {
                if (file.isDirectory) return next(new HttpError(417, 'type "download" is not supported for directories'));
                return res.download(file._fullFilePath, { dotfiles: 'allow' });
            }

            await attachBinaryFlags(file);
            next(new HttpSuccess(200, file.asGroup().withoutPrivate(req.user.id)));
        } else {
            debugLog('listGroupFolders');

            // only allowed for authenticated users
            if (!req.user) return next(new HttpError(401, 'not allowed'));

            const [listError, result] = await safe(groupFolders.list(req.user.id));
            if (listError) return next(MainError.toHttpError(listError));

            // Collect all file entries from groupfolder
            const memberOfGroups = [];
            for (const group of result) {
                const [getError, file] = await safe(files.get(`groupfolder-${group.id}`, '/'));
                if (getError) return next(MainError.toHttpError(getError));

                file.fileName = group.name;
                file.isShare = false;
                file.isGroup = true;
                if (file.group) file.group.myRole = await groupFolders.getRole(group, req.user.id);
                const groupEntry = file.asGroup('/');
                groupEntry.id = group.id;

                memberOfGroups.push(groupEntry);
            }

            const entry = new Entry({
                id: 'groupfolders',
                fullFilePath: '/groupfolders',
                fileName: 'Group folders',
                filePath: '/',
                favorites: [],
                isDirectory: true,
                isFile: false,
                isShare: false,
                isGroup: true,
                size: 0, // toplevel groupfolder has no size
                owner: req.user.id,
                mimeType: 'inode/share',
                files: memberOfGroups
            });

            next(new HttpSuccess(200, entry.withoutPrivate(req.user.id)));
        }
    } else {
        next(new HttpError(404, `Unknown resource type ${resource}`));
    }
}

async function update(req, res, next) {
    const action = req.query.action;

    const filePath = req.query.path;
    if (!filePath) return next(new HttpError(400, 'path must be a non-empty string'));

    const newFilePath = req.query.new_path;
    if (!newFilePath) return next(new HttpError(400, 'action requires new_path argument'));

    // from
    const [translateError, subject] = await safe(files.translateResourcePath(req.user?.id, filePath));
    if (translateError) return next(MainError.toHttpError(translateError));
    if (!subject) return next(new HttpError(403, 'not allowed'));

    // target - if we support actions without target, this needs to move into the ifs
    const [newTranslateError, newSubject] = await safe(files.translateResourcePath(req.user?.id, newFilePath));
    if (newTranslateError) return next(MainError.toHttpError(newTranslateError));
    if (!newSubject) return next(new HttpError(403, 'not allowed'));

    if (subject.share?.readonly || newSubject.share?.readonly) return next(new HttpError(403, 'share is read-only'));
    if (subject.share?.passwordProtected && !shares.isUnlocked(req, subject.share.id)) return next(new HttpError(423, 'password required'));
    if (newSubject.share?.passwordProtected && !shares.isUnlocked(req, newSubject.share.id)) return next(new HttpError(423, 'password required'));
    if (subject.role === groupFolders.ROLES.VIEWER || newSubject.role === groupFolders.ROLES.VIEWER) return next(new HttpError(403, 'group folder is read-only'));
    if (!subject.share && !newSubject.share && !req.user) return next(new HttpError(401, 'not allowed'));

    debugLog(`update: [${action}] ${subject.resource} ${subject.usernameOrGroupfolder} ${subject.filePath} -> ${newSubject.resource} ${newSubject.usernameOrGroupfolder} ${newSubject.filePath}`);

    let error;
    if (action === 'move') {
        [error] = await safe(relocate.relocate({
            actor: req.user?.id,
            fromOwner: subject.usernameOrGroupfolder,
            fromPath: subject.filePath,
            toOwner: newSubject.usernameOrGroupfolder,
            toPath: newSubject.filePath
        }));
    } else if (action === 'copy') {
        [error] = await safe(files.copy(subject.usernameOrGroupfolder, subject.filePath, newSubject.usernameOrGroupfolder, newSubject.filePath, false, { actor: req.user?.id }));
    } else if (action === 'extract') {
        [error] = await safe(files.extract(subject.usernameOrGroupfolder, subject.filePath, newSubject.usernameOrGroupfolder, newSubject.filePath));
    } else {
        return next(new HttpError(400, 'unknown action. Must be one of "move", "copy"'));
    }
    if (error) return next(MainError.toHttpError(error));

    return next(new HttpSuccess(200, {}));
}

async function remove(req, res, next) {
    const filePath = req.query.path;
    if (!filePath) return next(new HttpError(400, 'path must be a non-empty string'));

    const [translateError, subject] = await safe(files.translateResourcePath(req.user?.id, filePath));
    if (translateError) return next(MainError.toHttpError(translateError));
    if (!subject) return next(new HttpError(403, 'not allowed'));

    if (subject.share?.readonly) return next(new HttpError(403, 'share is read-only'));
    if (subject.share?.passwordProtected && !shares.isUnlocked(req, subject.share.id)) return next(new HttpError(423, 'password required'));
    if (subject.role === groupFolders.ROLES.VIEWER) return next(new HttpError(403, 'group folder is read-only'));
    if (!subject.share && !req.user) return next(new HttpError(401, 'not allowed'));

    debugLog(`remove: ${subject.resource} ${subject.usernameOrGroupfolder} ${subject.filePath}`);

    const [error] = await safe(trash.moveToTrash(subject.usernameOrGroupfolder, subject.filePath, { actor: req.user?.id }));
    if (error) return next(MainError.toHttpError(error));

    if (req.user) await recent.remove(req.user.id, subject.resourcePath);

    next(new HttpSuccess(200, {}));
}

export default {
    add,
    head,
    get,
    update,
    remove,
};
