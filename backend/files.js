import assert from 'assert';
import paths from './paths.js';
import debug from 'debug';
import favorites from './favorites.js';
import fs from 'fs';
import fsPromises from 'fs/promises';
import groupFolders from './groupfolders.js';
import path from 'path';
import exec from './exec.js';
import mime from './mime.js';
import Entry from './entry.js';
import shares from './shares.js';
import filedrops from './filedrops.js';
import recoll from './recoll.js';
import recent from './recent.js';
import diskusage from './diskusage.js';
import activity from './activity.js';
import MainError from './mainerror.js';
import safe from '@cloudron/safetydance';
import uploads from './uploads.js';
import { pipeline } from 'node:stream/promises';

const debugLog = debug('cubby:files');

function isGroupfolder(usernameOrGroupfolder) {
    assert.strictEqual(typeof usernameOrGroupfolder, 'string');

    return usernameOrGroupfolder.indexOf('groupfolder-') === 0;
}

async function effectiveMtime(usernameOrGroupfolder, filePath, statMtime, recursive) {
    const activityAt = await activity.lastActivityAt(usernameOrGroupfolder, filePath, { recursive });
    if (!activityAt) return statMtime;
    return activityAt > statMtime ? activityAt : statMtime;
}

async function translateResourcePath(username, resourcePath) {
    const resource = resourcePath.split('/')[1];
    const filePath = resourcePath.slice(resource.length+1);

    // only shares may have optional auth
    if (resource !== 'shares' && !username) return null;

    if (resource === 'home') {
        return { resource, resourcePath, usernameOrGroupfolder: username, filePath };
    } else if (resource === 'shares') {
        const shareId = filePath.split('/')[1];
        if (!shareId) return null;

        const share = await shares.get(shareId);
        if (!share) return null;

        if (shares.isExpired(share)) return null;

        // check if this share is a public link or only for a specific user/group
        if (!await shares.isReceiverAllowed(share, username)) return null;

        // actual path is without shares/<shareId>/
        return { resource, resourcePath, usernameOrGroupfolder: share.ownerUserId || `groupfolder-${share.ownerGroupfolder}`, filePath: path.join(share.filePath, filePath.split('/').slice(2).join('/')), share };
    } else if (resource === 'groupfolders') {
        const groupId = filePath.split('/')[1];
        if (!groupId) return null;

        const group = await groupFolders.get(groupId);
        if (!group) throw new MainError(MainError.NOT_FOUND, 'no such groupfolder');

        // check if the user is part of the group (directly or via a group)
        if (!await groupFolders.isPartOf(group, username)) return null;

        // actual path is without groupfolder/<groupId>/
        return { resource, resourcePath, usernameOrGroupfolder: `groupfolder-${group.id}`, filePath: '/' + filePath.split('/').slice(2).join('/'), role: await groupFolders.getRole(group, username) };
    } else {
        return null;
    }
}

function getAbsolutePath(usernameOrGroupfolder, filePath) {
    const dataRoot = isGroupfolder(usernameOrGroupfolder) ? paths.GROUPS_DATA_ROOT : paths.USER_DATA_ROOT;
    const identifier = isGroupfolder(usernameOrGroupfolder) ? usernameOrGroupfolder.slice('groupfolder-'.length) : usernameOrGroupfolder;

    fs.mkdirSync(path.join(dataRoot, identifier), { recursive: true });

    const rootPath = path.resolve(dataRoot, identifier);
    const fullFilePath = path.resolve(path.join(rootPath, filePath));
    if (fullFilePath !== rootPath && !fullFilePath.startsWith(rootPath + path.sep)) return null;

    return fullFilePath;
}

async function applyMtime(fullFilePath, mtime) {
    const fd = safe.fs.openSync(fullFilePath, 'r+');
    if (fd === -1) throw new MainError(MainError.FS_ERROR, safe.error);

    if (!safe.fs.futimesSync(fd, mtime, mtime)) {
        safe.fs.closeSync(fd);
        throw new MainError(MainError.FS_ERROR, safe.error);
    }

    safe.fs.closeSync(fd);
}

async function runChangeHooks(usernameOrGroupfolder, filePath, activityContext = null) {
    assert.strictEqual(typeof usernameOrGroupfolder, 'string');
    assert.strictEqual(typeof filePath, 'string');

    const directoryPath = path.posix.dirname(filePath) || '/';
    await diskusage.calculateByUsernameAndDirectory(usernameOrGroupfolder, directoryPath);

    if (isGroupfolder(usernameOrGroupfolder)) {
        await recoll.indexByGroupFolder(usernameOrGroupfolder.slice('groupfolder-'.length), true);
    } else {
        await recoll.indexByUsername(usernameOrGroupfolder, true);
    }

    if (!activityContext) return;

    assert(activityContext.actor === null || typeof activityContext.actor === 'string');
    assert.strictEqual(typeof activityContext.action, 'string');

    // clear the actitvity log of a deleted file from the past
    if (activityContext.action === 'created') await activity.clearByPath(usernameOrGroupfolder, filePath);

    await activity.log({
        actor: activityContext.actor,
        owner: usernameOrGroupfolder,
        filePath,
        action: activityContext.action,
        details: activityContext.details ?? null
    });
}

async function addDirectory(usernameOrGroupfolder, filePath, { actor } = {}) {
    assert.strictEqual(typeof usernameOrGroupfolder, 'string');
    assert.strictEqual(typeof filePath, 'string');
    assert(actor === undefined || typeof actor === 'string');

    const fullFilePath = getAbsolutePath(usernameOrGroupfolder, filePath);
    if (!fullFilePath) throw new MainError(MainError.INVALID_PATH);

    debugLog('addDirectory:', fullFilePath);

    if (fs.existsSync(fullFilePath)) throw new MainError(MainError.ALREADY_EXISTS);

    const [error] = await safe(fsPromises.mkdir(fullFilePath, { recursive: true }));
    if (error) throw new MainError(MainError.FS_ERROR, error);

    await runChangeHooks(usernameOrGroupfolder, filePath, actor ? { actor, action: 'created', details: { isDirectory: true } } : null);
}

async function writeStreamToFile(stream, destPath, { append = false } = {}) {
    assert.strictEqual(typeof stream, 'object');
    assert.strictEqual(typeof destPath, 'string');
    assert.strictEqual(typeof append, 'boolean');

    const writeStream = fs.createWriteStream(destPath, { flags: append ? 'a' : 'w' });
    const [pipelineError] = await safe(pipeline(stream, writeStream));
    if (pipelineError) throw new MainError(MainError.FS_ERROR, pipelineError);
}

// move a fully written part file into place, run change hooks and apply mtime
async function finalizeUploadedFile(usernameOrGroupfolder, filePath, partPath, mtime, overwrite, existedBefore, actor) {
    assert.strictEqual(typeof usernameOrGroupfolder, 'string');
    assert.strictEqual(typeof filePath, 'string');
    assert.strictEqual(typeof partPath, 'string');
    assert.strictEqual(typeof mtime, 'object');
    assert.strictEqual(typeof overwrite, 'boolean');
    assert.strictEqual(typeof existedBefore, 'boolean');
    assert(actor === undefined || typeof actor === 'string');

    const fullFilePath = getAbsolutePath(usernameOrGroupfolder, filePath);
    if (!fullFilePath) throw new MainError(MainError.INVALID_PATH);

    // refuse to clobber a file that appeared while we were uploading
    if (!overwrite && !existedBefore && fs.existsSync(fullFilePath)) throw new MainError(MainError.ALREADY_EXISTS);

    const [renameError] = await safe(fsPromises.rename(partPath, fullFilePath));
    if (renameError) throw new MainError(MainError.FS_ERROR, renameError);

    await runChangeHooks(usernameOrGroupfolder, filePath, actor ? { actor, action: existedBefore && overwrite ? 'updated' : 'created' } : null);

    if (!mtime) return;

    const [mtimeError] = await safe(applyMtime(fullFilePath, mtime));
    if (mtimeError) {
        await safe(fsPromises.rm(fullFilePath));
        throw mtimeError;
    }
}

async function addOrOverwriteFile(usernameOrGroupfolder, filePath, stream, mtime, overwrite, { actor } = {}) {
    assert.strictEqual(typeof usernameOrGroupfolder, 'string');
    assert.strictEqual(typeof filePath, 'string');
    assert.strictEqual(typeof mtime, 'object');
    assert.strictEqual(typeof overwrite, 'boolean');
    assert.strictEqual(typeof stream, 'object');
    assert(actor === undefined || typeof actor === 'string');

    const fullFilePath = getAbsolutePath(usernameOrGroupfolder, filePath);
    if (!fullFilePath) throw new MainError(MainError.INVALID_PATH);

    debugLog(`addOrOverwriteFile: ${usernameOrGroupfolder} ${fullFilePath} mtime:${mtime} overwrite:${overwrite}`);

    const existed = fs.existsSync(fullFilePath);
    if (existed && !overwrite) throw new MainError(MainError.ALREADY_EXISTS);

    const [mkdirError] = await safe(fsPromises.mkdir(path.dirname(fullFilePath), { recursive: true }));
    if (mkdirError) throw new MainError(MainError.FS_ERROR, mkdirError);

    // upload to a temp part file, then atomically rename into place
    const tempPartPath = uploads.createPartFile();
    try {
        await writeStreamToFile(stream, tempPartPath);
        await finalizeUploadedFile(usernameOrGroupfolder, filePath, tempPartPath, mtime, overwrite, existed, actor);
    } catch (error) {
        await uploads.removePartFile(tempPartPath);
        throw error;
    }
}

async function addFileChunk(usernameOrGroupfolder, filePath, stream, { chunk, chunks, mtime, overwrite, actor } = {}) {
    assert.strictEqual(typeof usernameOrGroupfolder, 'string');
    assert.strictEqual(typeof filePath, 'string');
    assert.strictEqual(typeof stream, 'object');
    assert.strictEqual(typeof chunk, 'number');
    assert.strictEqual(typeof chunks, 'number');
    assert.strictEqual(typeof mtime, 'object');
    assert.strictEqual(typeof overwrite, 'boolean');
    assert(actor === undefined || typeof actor === 'string');
    assert(Number.isInteger(chunk) && Number.isInteger(chunks));
    assert(chunk >= 0 && chunk < chunks);

    const fullFilePath = getAbsolutePath(usernameOrGroupfolder, filePath);
    if (!fullFilePath) throw new MainError(MainError.INVALID_PATH);

    debugLog(`addFileChunk: ${usernameOrGroupfolder} ${fullFilePath} chunk:${chunk}/${chunks} overwrite:${overwrite}`);

    const uploadId = uploads.uploadIdFor(usernameOrGroupfolder, filePath);
    const partPath = uploads.partPath(uploadId);

    const isFirst = chunk === 0;
    const isLast = chunk === chunks - 1;

    let existed;
    if (isFirst) {
        existed = fs.existsSync(fullFilePath);
        if (existed && !overwrite) throw new MainError(MainError.ALREADY_EXISTS);

        const [mkdirError] = await safe(fsPromises.mkdir(path.dirname(fullFilePath), { recursive: true }));
        if (mkdirError) throw new MainError(MainError.FS_ERROR, mkdirError);

        uploads.resetSession(uploadId, { chunks, received: 0, existed });
    } else {
        const meta = await uploads.readMeta(uploadId);
        if (!meta || meta.chunks !== chunks || meta.received !== chunk) {
            await uploads.removeSession(uploadId);
            throw new MainError(MainError.BAD_STATE, 'chunk out of order or missing upload session');
        }
        existed = !!meta.existed;
    }

    try {
        await writeStreamToFile(stream, partPath, { append: !isFirst });
        await uploads.writeMeta(uploadId, { chunks, received: chunk + 1, existed });
    } catch (error) {
        await uploads.removeSession(uploadId);
        throw error;
    }

    if (!isLast) return;

    try {
        await finalizeUploadedFile(usernameOrGroupfolder, filePath, partPath, mtime, overwrite, existed, actor);
    } catch (error) {
        await uploads.removeSession(uploadId);
        throw error;
    }

    await uploads.removeSession(uploadId);
}

async function addOrOverwriteFileContents(usernameOrGroupfolder, filePath, content, mtime, overwrite, { actor, details } = {}) {
    assert.strictEqual(typeof usernameOrGroupfolder, 'string');
    assert.strictEqual(typeof filePath, 'string');
    assert.strictEqual(typeof mtime, 'object');
    assert.strictEqual(typeof overwrite, 'boolean');
    assert.strict(Buffer.isBuffer(content));
    assert(actor === undefined || actor === null || typeof actor === 'string');
    assert(details === undefined || details === null || typeof details === 'object');

    const fullFilePath = getAbsolutePath(usernameOrGroupfolder, filePath);
    if (!fullFilePath) throw new MainError(MainError.INVALID_PATH);

    debugLog(`addOrOverwriteFileContents: ${usernameOrGroupfolder} ${fullFilePath} mtime:${mtime} overwrite:${overwrite}`);

    const existed = fs.existsSync(fullFilePath);
    if (existed && !overwrite) throw new MainError(MainError.ALREADY_EXISTS);

    const [mkdirError] = await safe(fsPromises.mkdir(path.dirname(fullFilePath), { recursive: true }));
    if (mkdirError) throw new MainError(MainError.FS_ERROR, mkdirError);

    const [writeError] = await safe(fsPromises.writeFile(fullFilePath, content, 'utf8'));
    if (writeError) throw new MainError(MainError.FS_ERROR, writeError);

    await runChangeHooks(usernameOrGroupfolder, filePath, (actor !== undefined || details !== undefined) ? { actor, action: existed && overwrite ? 'updated' : 'created', details } : null);

    if (!mtime) return;

    const [mtimeError] = await safe(applyMtime(fullFilePath, mtime));
    if (mtimeError) throw mtimeError;
}

async function getDirectory(usernameOrGroupfolder, fullFilePath, filePath, stats) {
    assert.strictEqual(typeof usernameOrGroupfolder, 'string');
    assert.strictEqual(typeof fullFilePath, 'string');
    assert.strictEqual(typeof filePath, 'string');
    assert.strictEqual(typeof stats, 'object');

    debugLog(`getDirectory: from ${usernameOrGroupfolder} at ${fullFilePath} filePath:${filePath}`);

    const ownerUsername = isGroupfolder(usernameOrGroupfolder) ? null : usernameOrGroupfolder;
    const ownerGroupfolder = isGroupfolder(usernameOrGroupfolder) ? usernameOrGroupfolder.slice('groupfolder-'.length) : null;

    // for groups attach it
    const group = ownerGroupfolder ? await groupFolders.get(ownerGroupfolder) : null;

    const [readdirError, contents] = await safe(fsPromises.readdir(fullFilePath));
    if (readdirError) throw new MainError(MainError.FS_ERROR, readdirError);

    const files = [];
    for (const name of contents) {
        const childFullPath = path.join(fullFilePath, name);
        const stat = safe.fs.statSync(childFullPath);
        if (!stat) {
            debugLog(`getDirectory: cannot stat ${childFullPath}`, safe.error);
            continue;
        }
        if (!stat.isDirectory() && !stat.isFile()) continue;

        const childFilePath = path.join(filePath, name);
        const mtime = await effectiveMtime(usernameOrGroupfolder, childFilePath, stat.mtime, stat.isDirectory());
        files.push(new Entry({
            fullFilePath: childFullPath,
            fileName: name,
            filePath: childFilePath,
            size: stat.size,
            mtime,
            atime: stat.atime,
            isDirectory: stat.isDirectory(),
            isFile: stat.isFile(),
            group: group,
            owner: usernameOrGroupfolder,
            mimeType: stat.isDirectory() ? 'inode/directory' : mime(name)
        }));
    }

    // attach shares
    const sharedWith = await shares.getByOwnerAndFilepath(ownerUsername, ownerGroupfolder, filePath);
    for (const file of files) {
        file.sharedWith = await shares.getByOwnerAndFilepath(ownerUsername, ownerGroupfolder, file.filePath);
    }

    // attach filedrops
    const dirFileDrops = await filedrops.getByOwnerAndFilepath(ownerUsername, ownerGroupfolder, filePath) || [];
    for (const file of files) {
        file.fileDrops = await filedrops.getByOwnerAndFilepath(ownerUsername, ownerGroupfolder, file.filePath) || [];
    }

    // attach diskusage
    const size = await diskusage.getByUsernameAndDirectory(usernameOrGroupfolder, filePath);
    for (const file of files) {
        if (!file.isDirectory) continue;

        file.size = await diskusage.getByUsernameAndDirectory(usernameOrGroupfolder, file.filePath);
    }

    // attach favorites - rest api filters later and adds favorite property
    const favs = await favorites.listByOwnerAndFilePath(usernameOrGroupfolder, filePath);
    for (const file of files) {
        file.favorites = await favorites.listByOwnerAndFilePath(usernameOrGroupfolder, file.filePath);
    }

    const base = path.basename(filePath);
    const directoryFileName = base || (group ? group.name : path.basename(fullFilePath));

    return new Entry({
        fullFilePath: fullFilePath,
        fileName: directoryFileName,
        filePath: filePath,
        size: size,
        mtime: await effectiveMtime(usernameOrGroupfolder, filePath, stats.mtime, true),
        atime: stats.atime,
        isDirectory: true,
        isFile: false,
        group: group,
        favorites: favs,
        owner: usernameOrGroupfolder,
        sharedWith: sharedWith || [],
        fileDrops: dirFileDrops,
        mimeType: 'inode/directory',
        files: files
    });
}

// detect binary buffers by sniffing for a null byte, honoring text BOMs
function isBinaryBuffer(buffer) {
    assert(Buffer.isBuffer(buffer));

    // UTF-8 BOM
    if (buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF) return false;
    // UTF-16 LE/BE BOM
    if (buffer.length >= 2 && ((buffer[0] === 0xFF && buffer[1] === 0xFE) || (buffer[0] === 0xFE && buffer[1] === 0xFF))) return false;
    // UTF-32 LE/BE BOM
    if (buffer.length >= 4 && buffer[0] === 0xFF && buffer[1] === 0xFE && buffer[2] === 0x00 && buffer[3] === 0x00) return false;
    if (buffer.length >= 4 && buffer[0] === 0x00 && buffer[1] === 0x00 && buffer[2] === 0xFE && buffer[3] === 0xFF) return false;

    return buffer.includes(0);
}

async function isBinaryFile(fullFilePath) {
    assert.strictEqual(typeof fullFilePath, 'string');

    let handle;
    try {
        handle = await fsPromises.open(fullFilePath, 'r');
    } catch (error) {
        // unreadable files are treated as binary so they get downloaded
        debugLog(`isBinaryFile: cannot open ${fullFilePath}`, error);
        return true;
    }

    try {
        const buffer = Buffer.alloc(8000);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        return isBinaryBuffer(buffer.subarray(0, bytesRead));
    } catch (error) {
        // treat unreadable content as binary so it gets downloaded
        debugLog(`isBinaryFile: cannot read ${fullFilePath}`, error);
        return true;
    } finally {
        await handle.close();
    }
}

async function getFile(usernameOrGroupfolder, fullFilePath, filePath, stats) {
    assert.strictEqual(typeof usernameOrGroupfolder, 'string');
    assert.strictEqual(typeof fullFilePath, 'string');
    assert.strictEqual(typeof filePath, 'string');
    assert.strictEqual(typeof stats, 'object');

    debugLog(`getFile: ${usernameOrGroupfolder} ${fullFilePath}`);

    const ownerUsername = isGroupfolder(usernameOrGroupfolder) ? null : usernameOrGroupfolder;
    const ownerGroupfolder = isGroupfolder(usernameOrGroupfolder) ? usernameOrGroupfolder.slice('groupfolder-'.length) : null;

    const [sharesError, sharesResult] = await safe(shares.getByOwnerAndFilepath(ownerUsername, ownerGroupfolder, filePath));
    if (sharesError) console.error(sharesError);

    const [filedropsError, filedropsResult] = await safe(filedrops.getByOwnerAndFilepath(ownerUsername, ownerGroupfolder, filePath));
    if (filedropsError) console.error(filedropsError);

    let size = 0;

    if (stats.isDirectory()) {
        const [duError, duSize] = await safe(diskusage.getByUsernameAndDirectory(usernameOrGroupfolder, filePath));
        if (duError) console.error(duError);
        else size = duSize;
    } else {
        size = stats.size;
    }

    // for groups attach it
    const group = ownerGroupfolder ? await groupFolders.get(ownerGroupfolder) : null;

    // attach favorites - rest api filters later and adds favorite property
    const favs = await favorites.listByOwnerAndFilePath(usernameOrGroupfolder, filePath);

    return new Entry({
        fullFilePath: fullFilePath,
        fileName: path.basename(fullFilePath),
        filePath: filePath,
        favorites: favs,
        size: size,
        group: group,
        mtime: await effectiveMtime(usernameOrGroupfolder, filePath, stats.mtime, false),
        atime: stats.atime,
        isDirectory: stats.isDirectory(),
        isFile: stats.isFile(),
        sharedWith: sharesResult || [],
        fileDrops: filedropsResult || [],
        owner: usernameOrGroupfolder,
        mimeType: stats.isDirectory() ? 'inode/directory' : mime(filePath)
    });
}

async function getByAbsolutePath(absolutePath) {
    assert.strictEqual(typeof absolutePath, 'string');

    if (absolutePath.indexOf(paths.USER_DATA_ROOT) === 0) {
        // user path
        const tmp = absolutePath.slice(paths.USER_DATA_ROOT.length);
        const username = tmp.split('/')[1];
        const filePath = tmp.slice(username.length+1);
        return await get(username, filePath);
    } else if (absolutePath.indexOf(paths.GROUPS_DATA_ROOT) === 0) {
        // groupfolder path
        const tmp = absolutePath.slice(paths.GROUPS_DATA_ROOT.length);
        const groupFolder = tmp.split('/')[1];
        const filePath = tmp.slice(groupFolder.length+1);
        return await get('groupfolder-' + groupFolder, filePath);
    }

    console.error(`getByAbsolutePath: invalid path, should not happen ${absolutePath}`);

    throw new MainError(MainError.NOT_FOUND);
}

async function get(usernameOrGroupfolder, filePath) {
    assert.strictEqual(typeof usernameOrGroupfolder, 'string');
    assert.strictEqual(typeof filePath, 'string');

    debugLog(`get: ${usernameOrGroupfolder} ${filePath}`);

    const fullFilePath = getAbsolutePath(usernameOrGroupfolder, filePath);
    if (!fullFilePath) throw new MainError(MainError.INVALID_PATH);

    const [statError, stat] = await safe(fsPromises.stat(fullFilePath));
    if (statError) {
        if (statError.code === 'ENOENT') throw new MainError(MainError.NOT_FOUND);
        throw new MainError(MainError.FS_ERROR, statError);
    }

    let result;
    if (stat.isDirectory()) result = await getDirectory(usernameOrGroupfolder, fullFilePath, filePath, stat);
    if (stat.isFile()) result = await getFile(usernameOrGroupfolder, fullFilePath, filePath, stat);

    return result;
}

async function head(usernameOrGroupfolder, filePath) {
    assert.strictEqual(typeof usernameOrGroupfolder, 'string');
    assert.strictEqual(typeof filePath, 'string');

    debugLog(`head: ${usernameOrGroupfolder} ${filePath}`);

    const fullFilePath = getAbsolutePath(usernameOrGroupfolder, filePath);
    if (!fullFilePath) throw new MainError(MainError.INVALID_PATH);

    const [statError, stat] = await safe(fsPromises.stat(fullFilePath));
    if (statError) {
        if (statError.code === 'ENOENT') throw new MainError(MainError.NOT_FOUND);
        throw new MainError(MainError.FS_ERROR, statError);
    }

    return {
        fileName: path.basename(fullFilePath),
        filePath: filePath,
        size: stat.size,
        mtime: stat.mtime,
        isDirectory: stat.isDirectory(),
        isFile: stat.isFile(),
        // sharedWith: result || [],
        owner: usernameOrGroupfolder,
        mimeType: stat.isDirectory() ? 'inode/directory' : mime(filePath)
    };
}

async function move(usernameOrGroupfolder, filePath, newUsernameOrGroupfolder, newFilePath) {
    assert.strictEqual(typeof usernameOrGroupfolder, 'string');
    assert.strictEqual(typeof filePath, 'string');
    assert.strictEqual(typeof newUsernameOrGroupfolder, 'string');
    assert.strictEqual(typeof newFilePath, 'string');

    const fullFilePath = getAbsolutePath(usernameOrGroupfolder, filePath);
    if (!fullFilePath) throw new MainError(MainError.INVALID_PATH);

    const fullNewFilePath = getAbsolutePath(newUsernameOrGroupfolder, newFilePath);
    if (!fullNewFilePath) throw new MainError(MainError.INVALID_PATH);

    debugLog(`move ${fullFilePath} -> ${fullNewFilePath}`);

    if (path.resolve(fullFilePath) === path.resolve(fullNewFilePath)) throw new MainError(MainError.CONFLICT);

    const [mkdirError] = await safe(fsPromises.mkdir(path.dirname(fullNewFilePath), { recursive: true }));
    if (mkdirError) throw new MainError(MainError.FS_ERROR, mkdirError);

    const [renameError] = await safe(fsPromises.rename(fullFilePath, fullNewFilePath));
    if (renameError) {
        if (renameError.code === 'EEXIST' || renameError.code === 'EISDIR' || renameError.code === 'ENOTDIR' || renameError.code === 'ENOTEMPTY') throw new MainError(MainError.CONFLICT);
        throw new MainError(MainError.FS_ERROR, renameError);
    }
}

async function copy(usernameOrGroupfolder, filePath, newUsernameOrGroupfolder, newFilePath, overwrite = false, { actor } = {}) {
    assert.strictEqual(typeof usernameOrGroupfolder, 'string');
    assert.strictEqual(typeof filePath, 'string');
    assert.strictEqual(typeof newUsernameOrGroupfolder, 'string');
    assert.strictEqual(typeof newFilePath, 'string');
    assert.strictEqual(typeof overwrite, 'boolean');
    assert(actor === undefined || typeof actor === 'string');

    const fullFilePath = getAbsolutePath(usernameOrGroupfolder, filePath);
    if (!fullFilePath) throw new MainError(MainError.INVALID_PATH);

    const fullNewFilePath = getAbsolutePath(newUsernameOrGroupfolder, newFilePath);
    if (!fullNewFilePath) throw new MainError(MainError.INVALID_PATH);

    debugLog(`copy ${fullFilePath} -> ${fullNewFilePath} overwrite=${overwrite}`);

    const [copyError] = await safe(fsPromises.cp(fullFilePath, fullNewFilePath, { force: overwrite, recursive: true, errorOnExist: !overwrite }));
    if (copyError) {
        if (copyError.code === 'ERR_FS_CP_EINVAL') {
            if (copyError.info?.message === 'src and dest cannot be the same') throw new MainError(MainError.CONFLICT);
            throw new MainError(MainError.BAD_FIELD);
        }
        if (copyError.code === 'ERR_FS_CP_EEXIST') throw new MainError(MainError.CONFLICT);
        throw new MainError(MainError.FS_ERROR, copyError);
    }

    await runChangeHooks(newUsernameOrGroupfolder, newFilePath, actor ? { actor, action: 'copied', details: { fromOwner: usernameOrGroupfolder, fromPath: filePath } } : null);
}

async function extract(usernameOrGroupfolder, filePath, newUsernameOrGroupfolder, newFilePath) {
    assert.strictEqual(typeof usernameOrGroupfolder, 'string');
    assert.strictEqual(typeof filePath, 'string');
    assert.strictEqual(typeof newUsernameOrGroupfolder, 'string');
    assert.strictEqual(typeof newFilePath, 'string');

    const fullFilePath = getAbsolutePath(usernameOrGroupfolder, filePath);
    if (!fullFilePath) throw new MainError(MainError.INVALID_PATH);

    const fullNewFilePath = getAbsolutePath(newUsernameOrGroupfolder, newFilePath);
    if (!fullNewFilePath) throw new MainError(MainError.INVALID_PATH);

    debugLog(`extract ${fullFilePath} -> ${fullNewFilePath}`);

    const tarFormats = ['.tar', '.tgz', '.tar.gz', '.tar.xz', '.tar.bz2'];

    let cmd, args;
    if (fullFilePath.endsWith('.zip')) {
        cmd = '/usr/bin/unzip';
        args = [ '-n', '-d', path.dirname(fullFilePath), fullFilePath ];
    } else if (tarFormats.findIndex(function (t) { return fullFilePath.endsWith(t); }) !== -1) {
        cmd = '/bin/tar';
        args = [ '-x', '-C', path.dirname(fullFilePath), '-f', fullFilePath ];
    } else if (fullFilePath.endsWith('.7z')) {
        cmd = '/usr/bin/7z';
        args = [ 'x', '-y', fullFilePath, `-o${path.dirname(fullFilePath)}` ];
    } else {
        throw new MainError(MainError.BAD_STATE, 'file is not an archive');
    }

    const [execError] = await safe(exec(cmd, args));
    if (execError) throw new MainError(MainError.EXTERNAL_ERROR, execError.stderr || execError);

    await runChangeHooks(newUsernameOrGroupfolder, newFilePath);
}

// remove shares, filedrops, favorites and recents that reference this path
// (or, for directories, anything beneath it). Otherwise a new file/folder
// created later at the same path would re-attach the stale share.
async function removeReferences(usernameOrGroupfolder, filePath, isDirectory) {
    assert.strictEqual(typeof usernameOrGroupfolder, 'string');
    assert.strictEqual(typeof filePath, 'string');
    assert.strictEqual(typeof isDirectory, 'boolean');

    await shares.removeByOwnerAndPath(usernameOrGroupfolder, filePath, isDirectory);
    await filedrops.removeByOwnerAndPath(usernameOrGroupfolder, filePath, isDirectory);
    await favorites.removeByOwnerAndPath(usernameOrGroupfolder, filePath, isDirectory);
    await recent.removeByOwnerAndPath(usernameOrGroupfolder, filePath, isDirectory);
}

async function remove(usernameOrGroupfolder, filePath, { actor } = {}) {
    assert.strictEqual(typeof usernameOrGroupfolder, 'string');
    assert.strictEqual(typeof filePath, 'string');
    assert(actor === undefined || typeof actor === 'string');

    // normalize the logical path so the DB cleanup below (which matches on
    // file_path) is robust to redundant or trailing slashes in the request
    filePath = filePath.replace(/\/+/g, '/');
    if (filePath.length > 1 && filePath.endsWith('/')) filePath = filePath.slice(0, -1);

    const fullFilePath = getAbsolutePath(usernameOrGroupfolder, filePath);
    if (!fullFilePath) throw new MainError(MainError.INVALID_PATH);

    debugLog(`remove ${fullFilePath}`);

    // capture whether we are deleting a directory before it is gone, so we can
    // also clean up shares/filedrops/favorites/recents pointing inside it
    const stat = safe.fs.statSync(fullFilePath);
    const isDirectory = !!stat && stat.isDirectory();

    const [error] = await safe(fsPromises.rm(fullFilePath, { recursive: true }));
    if (error) {
        if (error.code === 'ENOENT') throw new MainError(MainError.NOT_FOUND, 'file not found');
        throw new MainError(MainError.FS_ERROR, error);
    }

    await removeReferences(usernameOrGroupfolder, filePath, isDirectory);

    await runChangeHooks(usernameOrGroupfolder, filePath, actor ? { actor, action: 'deleted' } : null);
}

export default {
    HOME: 'home',

    isGroupfolder,
    translateResourcePath,
    getAbsolutePath,

    addDirectory,
    addOrOverwriteFile,
    addFileChunk,
    addOrOverwriteFileContents,
    getByAbsolutePath,
    get,
    head,
    isBinaryFile,
    isBinaryBuffer,
    move,
    copy,
    extract,
    remove,
    removeReferences,
    runChangeHooks,
};
