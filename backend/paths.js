import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function dataRoot() {
    if (process.env.CUBBY_ENV === 'test') return '/tmp/cubby_test';
    if (process.env.APP_DATA_DIR) return process.env.APP_DATA_DIR; // set when several apps share one container (s42 hub)
    if (process.env.CLOUDRON) return '/app/data';
    return path.resolve(__dirname, '../.data');
}

const root = dataRoot();

export default {
    dataRoot,

    DATABASE_PATH: path.join(root, 'cubby.db'),

    USER_DATA_ROOT: path.join(root, 'data'),
    GROUPS_DATA_ROOT: path.join(root, 'groups'),
    TRASH_ROOT: path.join(root, '.trash'),
    UPLOADS_ROOT: path.join(root, '.uploads'),
    THUMBNAIL_ROOT: path.join(root, 'thumbnails'),
    SESSION_PATH: path.join(root, 'sessions'),
    SESSION_SECRET_FILE_PATH: path.join(root, '.session.secret'),
    SEARCH_INDEX_PATH: path.join(root, '.recoll'),
    SKELETON_FOLDER: path.resolve(__dirname, '../skeleton'),
};
