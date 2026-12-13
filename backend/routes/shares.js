import assert from 'assert';
import debug from 'debug';
import shares from '../shares.js';
import users from '../users.js';
import activity from '../activity.js';
import files from '../files.js';
import path from 'path';
import MainError from '../mainerror.js';
import { HttpError, HttpSuccess } from '@cloudron/connect-lastmile';
import safe from '@cloudron/safetydance';
import { canWriteOwner, contentDisposition, parseExpiresAtMs, parseOwner } from './utils.js';

const debugLog = debug('cubby:routes:shares');

function boolLike(arg) {
    if (!arg) return false;
    if (typeof arg === 'number') return !!arg;
    if (typeof arg === 'string' && arg.toLowerCase() === 'false') return false;

    return true;
}

async function optionalAttachReceiver(req, res, next) {
    assert.strictEqual(typeof req.user, 'object');
    assert.strictEqual(typeof req.params.id, 'string');
    assert.strictEqual(typeof req.params.type, 'string');

    if (req.params.type !== 'shares') return next();

    const shareId = req.params.id;

    debugLog(`optionalAttachReceiver: ${shareId}`);

    const [error, share] = await safe(shares.get(shareId));
    if (error) return next(MainError.toHttpError(error));
    if (!share) return next(new HttpError(404, 'share not found'));

    if (shares.isExpired(share)) return next(new HttpError(404, 'share not found'));

    req.share = share;

    if (!await shares.isReceiverAllowed(share, req.user?.id)) return next(new HttpError(403, 'not allowed'));

    if (share.passwordProtected && !shares.isUnlocked(req, share.id)) return next(new HttpError(423, 'password required'));

    next();
}

async function attachReceiver(req, res, next) {
    assert.strictEqual(typeof req.user, 'object');
    assert.strictEqual(typeof req.params.id, 'string');

    const shareId = req.params.id;

    debugLog(`attachReceiver: ${shareId}`);

    const [error, share] = await safe(shares.get(shareId));
    if (error) return next(MainError.toHttpError(error));
    if (!share) return next(new HttpError(404, 'share not found'));

    if (shares.isExpired(share)) return next(new HttpError(404, 'share not found'));

    req.share = share;

    if (!await shares.isReceiverAllowed(share, req.user?.id)) return next(new HttpError(403, 'not allowed'));

    next();
}

async function getShareLink(req, res, next) {
    assert.strictEqual(typeof req.share, 'object');

    const filePath = req.query.path || '';//? decodeURIComponent(req.query.path) : '';
    const type = req.query.type;

    if (type && (type !== 'raw' && type !== 'download')) return next(new HttpError(400, 'type must be either empty, "download" or "raw"'));

    if (req.share.passwordProtected && !shares.isUnlocked(req, req.share.id)) {
        if (type === 'raw' || type === 'download') {
            const returnTo = encodeURIComponent(req.originalUrl);
            return res.redirect(`/share-password/${req.share.id}?returnTo=${returnTo}`);
        }
        return next(new HttpError(423, 'password required'));
    }

    debugLog(`get: ${req.share.id} path:${filePath} type:${type || 'json'}`);

    const [error, file] = await safe(files.get(req.share.ownerUserId ? req.share.ownerUserId : `groupfolder-${req.share.ownerGroupfolder}`, path.join(req.share.filePath, filePath)));
    if (error) return next(MainError.toHttpError(error));

    if (type === 'raw') {
        if (file.isDirectory) return res.redirect(301, `/#/files/shares/${req.share.id}/`);
        res.set('Content-Disposition', contentDisposition(file.fileName));
        res.sendFile(file._fullFilePath, { dotfiles: 'allow' });
        return;
    } else if (type === 'download') {
        if (file.isDirectory) return next(new HttpError(417, 'type "download" is not supported for directories'));
        return res.download(file._fullFilePath, { dotfiles: 'allow' });
    }

    // for now we only allow raw or download on publicly shared links
    // if (!req.user) return next(new HttpError(403, 'not allowed'));

    // those files are always part of this share
    file.files.forEach(function (f) { f.share = req.share; });
    file.share = req.share;

    next(new HttpSuccess(200, file.asShare(req.share.filePath).withoutPrivate(null)));
}

// If a share for the receiver and filepath already exists, just reuse that
async function createShare(req, res, next) {
    assert.strictEqual(typeof req.user, 'object');

    if (!req.body.path) return next(new HttpError(400, 'path must be a non-empty string'));

    const parsedOwner = parseOwner(req.body);
    if (parsedOwner.error) return next(new HttpError(400, parsedOwner.error));
    const { ownerUserId, ownerGroupfolder } = parsedOwner;

    const [accessError, allowed] = await safe(canWriteOwner(req.user.id, ownerUserId, ownerGroupfolder));
    if (accessError) return next(MainError.toHttpError(accessError));
    if (!allowed) return next(new HttpError(403, 'not allowed'));

    const filePath = req.body.path.replace(/\/+/g, '/');
    const receiverUserId = req.body.receiverUserId || null;
    const receiverEmail = req.body.receiverEmail || null;
    const receiverGroup = req.body.receiverGroup || null;
    const readonly = boolLike(req.body.readonly);
    const parsed = parseExpiresAtMs(req.body.expiresAt);
    if (parsed.error) return next(new HttpError(400, parsed.error));
    const expiresAt = parsed.expiresAtMs;

    let password = req.body.password;
    if (password !== undefined && password !== null && typeof password !== 'string') return next(new HttpError(400, 'password must be a string'));
    if (typeof password === 'string') {
        password = password.trim();
        if (!password) return next(new HttpError(400, 'password must be a non-empty string'));
    } else {
        password = null;
    }

    const isPublicLink = !receiverUserId && !receiverEmail && !receiverGroup;
    let name = null;
    if (req.body.name !== undefined && req.body.name !== null) {
        if (typeof req.body.name !== 'string') return next(new HttpError(400, 'name must be a non-empty string'));
        name = req.body.name.trim();
        if (!name) return next(new HttpError(400, 'name must be a non-empty string'));
    }
    if (isPublicLink && !name) return next(new HttpError(400, 'name must be a non-empty string'));

    debugLog(`createShare: ${filePath} receiver:${receiverUserId || receiverEmail || receiverGroup || 'link'}`);

    if (receiverEmail || receiverUserId || receiverGroup) {
        const [error, existingShares] = await safe(shares.getByOwnerAndReceiverAndFilepath(ownerUserId, ownerGroupfolder, receiverUserId || receiverEmail || receiverGroup, filePath, true /* exact match */));
        if (error) return next(MainError.toHttpError(error));

        if (existingShares && existingShares.length) {
            debugLog(`create: share already exists. Reusing ${existingShares[0].id}`);
            return next(new HttpSuccess(200, { shareId: existingShares[0].id }));
        }
    }

    const [error, shareId] = await safe(shares.create({ ownerUserId, ownerGroupfolder, filePath, receiverUserId, receiverEmail, receiverGroup, readonly, expiresAt, password, name }));
    if (error) return next(MainError.toHttpError(error));

    const owner = ownerUserId || `groupfolder-${ownerGroupfolder}`;
    const receiver = receiverUserId ? await users.get(receiverUserId) : null;
    await activity.log({ actor: req.user.id, owner, filePath, action: 'shared', details: { shareId, receiverUserId, receiverUsername: receiver?.username || null, receiverEmail, receiverGroup } });

    next(new HttpSuccess(200, { shareId }));
}

async function listShares(req, res, next) {
    assert.strictEqual(typeof req.user, 'object');

    debugLog('listShares');

    const [error, result] = await safe(shares.list(req.user.id));
    if (error) return next(MainError.toHttpError(error));

    const validShares = [];
    // Collect all file entries from shares
    for (const share of result) {
        const [error, file] = await safe(files.get(share.ownerUserId ? share.ownerUserId : `groupfolder-${share.ownerGroupfolder}`, share.filePath));
        if (error) debugLog('listShares: Share does not map to a file or folder', share, error);
        if (!file) continue;

        share.file = file.withoutPrivate(req.user.id);
        validShares.push(share);
    }

    next(new HttpSuccess(200, { shares: validShares }));
}

async function unlockShare(req, res, next) {
    assert.strictEqual(typeof req.params.id, 'string');

    const shareId = req.params.id;
    const candidatePassword = req.body?.password;

    if (typeof candidatePassword !== 'string' || !candidatePassword) return next(new HttpError(400, 'password must be a non-empty string'));

    const [getError, share] = await safe(shares.get(shareId));
    if (getError) return next(MainError.toHttpError(getError));
    if (!share) return next(new HttpError(404, 'share not found'));

    if (shares.isExpired(share)) return next(new HttpError(404, 'share not found'));

    const [verifyError, ok] = await safe(shares.verifyPassword(shareId, candidatePassword));
    if (verifyError) return next(MainError.toHttpError(verifyError));

    if (!ok) return next(new HttpError(401, 'Invalid password'));

    req.session.shareUnlock = { ...(req.session.shareUnlock || {}), [shareId]: true };

    next(new HttpSuccess(200, {}));
}

async function removeShare(req, res, next) {
    assert.strictEqual(typeof req.user, 'object');

    const shareId = req.query.shareId;

    if (!shareId) return next(new HttpError(400, 'share_id must be a non-empty string'));

    debugLog(`removeShare: ${shareId}`);

    const [getError, share] = await safe(shares.get(shareId));
    if (getError) return next(new HttpError(500, getError));
    if (!share) return next(new HttpError(404, 'not found'));

    const [accessError, allowed] = await safe(canWriteOwner(req.user.id, share.ownerUserId, share.ownerGroupfolder));
    if (accessError) return next(MainError.toHttpError(accessError));
    if (!allowed) return next(new HttpError(403, 'not allowed'));

    const [error] = await safe(shares.remove(shareId));
    if (error) return next(MainError.toHttpError(error));

    const owner = share.ownerUserId || `groupfolder-${share.ownerGroupfolder}`;
    await activity.log({ actor: req.user.id, owner, filePath: share.filePath, action: 'unshared', details: { shareId, receiverUserId: share.receiverUserId, receiverEmail: share.receiverEmail, receiverGroup: share.receiverGroup } });

    next(new HttpSuccess(200, {}));
}

export default {
    optionalAttachReceiver,
    attachReceiver,
    getShareLink,
    listShares,
    createShare,
    unlockShare,
    removeShare
};
