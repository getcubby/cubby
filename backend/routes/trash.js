import assert from 'assert';
import debug from 'debug';
import trash from '../trash.js';
import MainError from '../mainerror.js';
import safe from '@cloudron/safetydance';
import { HttpError, HttpSuccess } from '@cloudron/connect-lastmile';

const debugLog = debug('cubby:routes:trash');

async function list(req, res, next) {
    assert.strictEqual(typeof req.user, 'object');

    debugLog(`list: ${req.user.id}`);

    const [error, entries] = await safe(trash.list(req.user.id));
    if (error) return next(MainError.toHttpError(error));

    next(new HttpSuccess(200, { entries }));
}

async function count(req, res, next) {
    assert.strictEqual(typeof req.user, 'object');

    debugLog(`count: ${req.user.id}`);

    const [error, count] = await safe(trash.count(req.user.id));
    if (error) return next(MainError.toHttpError(error));

    next(new HttpSuccess(200, { count }));
}

async function restore(req, res, next) {
    assert.strictEqual(typeof req.user, 'object');

    const id = req.params.id;
    if (!id) return next(new HttpError(400, 'id must be a non-empty string'));

    debugLog(`restore: ${req.user.id} ${id}`);

    const [error, result] = await safe(trash.restore(id, req.user.id, { actor: req.user.id }));
    if (error) return next(MainError.toHttpError(error));

    next(new HttpSuccess(200, result));
}

async function remove(req, res, next) {
    assert.strictEqual(typeof req.user, 'object');

    const id = req.params.id;
    if (!id) return next(new HttpError(400, 'id must be a non-empty string'));

    debugLog(`remove: ${req.user.id} ${id}`);

    const [error] = await safe(trash.remove(id, req.user.id));
    if (error) return next(MainError.toHttpError(error));

    next(new HttpSuccess(200, {}));
}

async function empty(req, res, next) {
    assert.strictEqual(typeof req.user, 'object');

    debugLog(`empty: ${req.user.id}`);

    const [error, removed] = await safe(trash.empty(req.user.id));
    if (error) return next(MainError.toHttpError(error));

    next(new HttpSuccess(200, { removed }));
}

export default {
    list,
    count,
    restore,
    remove,
    empty
};
