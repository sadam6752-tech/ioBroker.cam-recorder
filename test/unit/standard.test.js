'use strict';

const assert = require('node:assert/strict');
const {
    StandardCommands,
    STANDARD_COMMANDS,
    isStandardCommand,
    resolveCamera,
    safeFileName,
} = require('../../lib/standard');

/** @param {string} id @param {string} name */
const cam = (id, name) => /** @type {any} */ ({ id, name });

const CAMERAS = [cam('eingang', 'Eingang'), cam('garten-flur', 'Garten-Flur'), cam('garten-garage', 'Garten-Garage')];
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

/**
 * @param {Record<string, any>} [over] - Replaced dependencies
 * @returns {{commands: StandardCommands, calls: any[], files: Map<string, Buffer>, warnings: string[]}} Test setup
 */
function setup(over = {}) {
    const calls = [];
    const files = new Map();
    const warnings = [];
    const deps = {
        cameras: () => CAMERAS,
        take: async (camera, kind, request) => {
            calls.push({ camera: camera.id, kind, request });
            return kind === 'snapshot'
                ? { file: `/opt/media/${camera.id}.jpg`, size: JPEG.length, format: 'jpg', time: 1000, duration: 0 }
                : {
                      file: `/opt/media/${camera.id}.mp4`,
                      size: 2048,
                      format: 'mp4',
                      time: 2000,
                      duration: (request.duration ?? 5) + (request.pre ?? 0),
                      realDuration: 7.96,
                  };
        },
        readFile: async file => (file.endsWith('.jpg') ? JPEG : Buffer.from('video')),
        writeFile: async (name, data) => void files.set(name, data),
        storageId: () => 'cam-recorder.0.storage',
        maxFileBytes: 25 * 1024 * 1024,
        online: async () => true,
        room: async camera => (camera.id === 'eingang' ? 'Flur' : undefined),
        lastClip: async () => null,
        defaultDuration: () => 5,
        warn: text => warnings.push(text),
        ...over,
    };
    return { commands: new StandardCommands(/** @type {any} */ (deps)), calls, files, warnings };
}

/**
 * @param {StandardCommands} commands - Under test
 * @param {string} command - Full name
 * @param {unknown} message - Parameters
 * @returns {Promise<any[]>} Every answer sent
 */
async function ask(commands, command, message) {
    const answers = [];
    await commands.handle(command, message, a => answers.push(a));
    return answers;
}

describe('shared commands, family camera', () => {
    it('lists the commands with their standard and knows them by full name only', () => {
        assert.deepEqual(
            STANDARD_COMMANDS.map(c => c.command),
            ['camera.getCameras', 'camera.snapshot', 'camera.record', 'camera.getClip'],
        );
        for (const c of STANDARD_COMMANDS) {
            assert.equal(c.standard, c.command);
        }
        assert.equal(isStandardCommand('camera.snapshot'), true);
        assert.equal(isStandardCommand('snapshot'), false);
        assert.equal(isStandardCommand('camera.getStreamUrl'), false);
    });

    it('finds a camera by id or name without case, exact before partial', () => {
        assert.equal(/** @type {any} */ (resolveCamera(CAMERAS, 'EINGANG')).camera.id, 'eingang');
        assert.equal(/** @type {any} */ (resolveCamera(CAMERAS, 'garten-flur')).camera.id, 'garten-flur');
        assert.equal(/** @type {any} */ (resolveCamera(CAMERAS, 'garage')).camera.id, 'garten-garage');
        const two = /** @type {any} */ (resolveCamera(CAMERAS, 'garten'));
        assert.equal(two.reason, 'AMBIGUOUS');
        assert.deepEqual(two.candidates, ['Garten-Flur', 'Garten-Garage']);
        const none = /** @type {any} */ (resolveCamera(CAMERAS, 'Keller'));
        assert.equal(none.reason, 'NOT_FOUND');
        assert.deepEqual(none.candidates, ['Eingang', 'Garten-Flur', 'Garten-Garage']);
        assert.equal(/** @type {any} */ (resolveCamera(CAMERAS, '')).reason, 'BAD_REQUEST');
        assert.equal(/** @type {any} */ (resolveCamera([CAMERAS[0]], undefined)).camera.id, 'eingang');
        // an exact name wins although it is also part of a longer one
        const flur = [cam('flur', 'Flur'), cam('flur-oben', 'Flur-Oben')];
        assert.equal(/** @type {any} */ (resolveCamera(flur, 'flur')).camera.id, 'flur');
    });

    it('accepts only plain file names below the storage folder', () => {
        assert.equal(safeFileName('door', 'jpg'), 'door.jpg');
        assert.equal(safeFileName('/snaps/door.jpg', 'jpg'), 'snaps/door.jpg');
        assert.equal(safeFileName('../door.jpg', 'jpg'), null);
        assert.equal(safeFileName('a//b.jpg', 'jpg'), null);
        assert.equal(safeFileName('tür.jpg', 'jpg'), null);
        assert.equal(safeFileName('', 'jpg'), null);
    });

    it('getCameras answers {cameras: [{id, name, room?, online?}]}', async () => {
        const { commands } = setup({ online: async camera => camera.id !== 'garten-flur' });
        const [answer] = await ask(commands, 'camera.getCameras', undefined);
        assert.deepEqual(answer, {
            cameras: [
                { id: 'eingang', name: 'Eingang', room: 'Flur', online: true },
                { id: 'garten-flur', name: 'Garten-Flur', online: false },
                { id: 'garten-garage', name: 'Garten-Garage', online: true },
            ],
        });
        assert.equal('error' in answer, false);
    });

    it('snapshot answers plain base64 and a content type, never a path of the host', async () => {
        const { commands, calls } = setup();
        const [answer] = await ask(commands, 'camera.snapshot', { camera: 'eingang', width: 640, height: 480 });
        assert.deepEqual(answer, { data: JPEG.toString('base64'), contentType: 'image/jpeg', time: 1000 });
        assert.equal(answer.data.startsWith('data:'), false);
        assert.deepEqual(calls, [{ camera: 'eingang', kind: 'snapshot', request: { width: 640 } }]);
    });

    it('snapshot with fileName stores the picture in the files of the adapter', async () => {
        const { commands, files } = setup();
        const [answer] = await ask(commands, 'camera.snapshot', { camera: 'Eingang', fileName: 'door' });
        assert.deepEqual(answer, { file: 'cam-recorder.0.storage/door.jpg', contentType: 'image/jpeg', time: 1000 });
        assert.deepEqual(files.get('door.jpg'), JPEG);
        const [bad] = await ask(commands, 'camera.snapshot', { camera: 'Eingang', fileName: '../x' });
        assert.equal(bad.reason, 'BAD_REQUEST');
    });

    it('answers errors as {error, reason} and takes nothing from an offline or unknown camera', async () => {
        const { commands, calls } = setup({ online: async () => false });
        const [offline] = await ask(commands, 'camera.snapshot', { camera: 'eingang' });
        assert.equal(offline.reason, 'NOT_CONNECTED');
        assert.equal(typeof offline.error, 'string');
        const [unknown] = await ask(commands, 'camera.record', { camera: 'keller' });
        assert.equal(unknown.reason, 'NOT_FOUND');
        assert.ok(Array.isArray(unknown.candidates));
        assert.equal(calls.length, 0);
    });

    it('a failing take still answers, with the text of the error', async () => {
        const { commands } = setup({
            take: async () => {
                throw new Error('Connection refused');
            },
        });
        const answers = await ask(commands, 'camera.snapshot', 'eingang');
        assert.deepEqual(answers, [{ error: 'Connection refused' }]);
    });

    it('record answers when a short clip is done, with a file of the storage', async () => {
        const { commands, calls, files } = setup();
        const [answer] = await ask(commands, 'camera.record', { camera: 'eingang', seconds: 5, preSeconds: 3 });
        assert.deepEqual(calls, [{ camera: 'eingang', kind: 'record', request: { format: 'mp4', duration: 5, pre: 3 } }]);
        assert.deepEqual(answer, {
            file: 'cam-recorder.0.storage/eingang.mp4',
            contentType: 'video/mp4',
            seconds: 8,
            time: 2000,
            camera: 'Eingang',
        });
        assert.ok(files.has('eingang.mp4'));
        assert.equal('data' in answer, false);
    });

    it('record of a long clip answers {ok, pending} at once and finishes in the background', async () => {
        let finish = () => undefined;
        const { commands, files } = setup({
            take: () =>
                new Promise(resolve => {
                    finish = () =>
                        resolve({ file: '/opt/media/eingang.mp4', size: 10, format: 'mp4', time: 3, duration: 30 });
                }),
        });
        const answers = [];
        const done = commands.handle('camera.record', { camera: 'eingang', seconds: 30 }, a => answers.push(a));
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(answers, [{ ok: true, pending: true }]);
        finish();
        await done;
        assert.equal(answers.length, 1);
        assert.ok(files.has('eingang.mp4'));
    });

    it('record refuses seconds of 0 or less', async () => {
        const { commands, calls } = setup();
        const [answer] = await ask(commands, 'camera.record', { camera: 'eingang', seconds: 0 });
        assert.equal(answer.reason, 'BAD_REQUEST');
        assert.equal(calls.length, 0);
    });

    it('getClip gives the newest clip, of one camera or of all', async () => {
        const clips = {
            eingang: { file: '/m/e.mp4', size: 5, format: 'mp4', time: 100, duration: 8, realDuration: null },
            'garten-flur': { file: '/m/g.gif', size: 5, format: 'gif', time: 200, duration: 0, realDuration: null },
        };
        const { commands } = setup({ lastClip: async camera => clips[camera.id] || null });
        const [newest] = await ask(commands, 'camera.getClip', {});
        assert.deepEqual(newest, {
            file: 'cam-recorder.0.storage/garten-flur.gif',
            contentType: 'image/gif',
            time: 200,
            camera: 'Garten-Flur',
        });
        const [one] = await ask(commands, 'camera.getClip', { camera: 'Eingang' });
        assert.equal(one.file, 'cam-recorder.0.storage/eingang.mp4');
        assert.equal(one.seconds, 8);
        const [byId] = await ask(commands, 'camera.getClip', { id: 'x' });
        assert.equal(byId.reason, 'NOT_SUPPORTED');
        const [none] = await ask(commands, 'camera.getClip', { camera: 'Garten-Garage' });
        assert.equal(none.reason, 'NOT_FOUND');
    });

    it('a clip too large for the file storage is refused, not sent as data', async () => {
        const { commands, files } = setup({ maxFileBytes: 1 });
        const [answer] = await ask(commands, 'camera.record', { camera: 'eingang', seconds: 2 });
        assert.equal(answer.reason, 'TOO_LARGE');
        assert.equal(files.size, 0);
    });
});
