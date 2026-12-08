'use strict';

/**
 * Commands of the shared catalog of ioBroker adapters, family `camera`
 * (https://github.com/ioBroker/ioBroker.assistant/blob/main/HELP.md). They live under their full names next to the old
 * commands (`listCameras`, `snapshot`, `record`), which keep their own answers for old scripts. Answers follow the
 * catalog: success without `error`, failure `{error, reason}`, pictures as base64 `{data, contentType}`, videos only as
 * a file of the ioBroker file storage, never a path on the disk of the host.
 */

const path = require('node:path');
const { cameraId } = require('./config');

/**
 * @typedef {import('./types').Camera} Camera
 * @typedef {import('./types').RecordResult} RecordResult
 * @typedef {import('./types').RecordRequest} RecordRequest
 */

/** The commands of the catalog this adapter answers, as they appear in the answer of `help`. */
const STANDARD_COMMANDS = [
    { command: 'camera.getCameras', write: false, standard: 'camera.getCameras' },
    { command: 'camera.snapshot', write: false, standard: 'camera.snapshot' },
    { command: 'camera.record', write: true, standard: 'camera.record' },
    { command: 'camera.getClip', write: false, standard: 'camera.getClip' },
];

/** A command that runs longer than this answers `{ok: true, pending: true}` at once and finishes in the background. */
const PENDING_AFTER_SECONDS = 15;

/** Seconds a clip needs beyond its own length: connecting, writing, copying. */
const RECORD_OVERHEAD_SECONDS = 5;

const CONTENT_TYPES = { jpg: 'image/jpeg', mp4: 'video/mp4', gif: 'image/gif' };

/**
 * @param {unknown} command - `obj.command` of a message
 * @returns {boolean} True for a command of the catalog this adapter answers
 */
function isStandardCommand(command) {
    return STANDARD_COMMANDS.some(c => c.command === command);
}

/**
 * Finds a camera by its id or name, case does not matter: an exact match wins over a partial one.
 *
 * @param {Camera[]} cameras - Active cameras
 * @param {unknown} name - What the caller gave
 * @returns {{camera: Camera} | {error: string, reason: string, candidates: string[]}} The camera, or why not
 */
function resolveCamera(cameras, name) {
    const all = cameras.map(c => c.name);
    const wanted = typeof name === 'string' || typeof name === 'number' ? String(name).trim() : '';
    if (!wanted) {
        if (cameras.length === 1) {
            return { camera: cameras[0] };
        }
        return { error: 'Name the camera (parameter "camera")', reason: 'BAD_REQUEST', candidates: all };
    }
    const lower = wanted.toLowerCase();
    const id = cameraId(wanted);
    const exact = cameras.filter(c => c.name.toLowerCase() === lower || c.id === lower || (id && c.id === id));
    if (exact.length === 1) {
        return { camera: exact[0] };
    }
    const partial = exact.length
        ? exact
        : cameras.filter(c => c.name.toLowerCase().includes(lower) || (id && c.id.includes(id)));
    if (partial.length === 1) {
        return { camera: partial[0] };
    }
    if (partial.length > 1) {
        return {
            error: `Several cameras fit "${wanted}": ${partial.map(c => c.name).join(', ')}`,
            reason: 'AMBIGUOUS',
            candidates: partial.map(c => c.name),
        };
    }
    return { error: `Unknown camera "${wanted}"`, reason: 'NOT_FOUND', candidates: all };
}

/**
 * A file name of the caller below the storage folder: only letters, digits, `.`, `_`, `-` and `/`, no `..`.
 *
 * @param {unknown} fileName - `fileName` of the message
 * @param {string} extension - Extension to add when there is none, without the dot
 * @returns {string | null} The safe name, null when it is not usable
 */
function safeFileName(fileName, extension) {
    const name = String(fileName ?? '')
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\/+/, '');
    if (!name || name.length > 200 || !/^[A-Za-z0-9._\-/]+$/.test(name)) {
        return null;
    }
    if (name.split('/').some(part => !part || part === '.' || part === '..')) {
        return null;
    }
    return path.posix.extname(name) ? name : `${name}.${extension}`;
}

/**
 * @param {unknown} value - A number of seconds from the message
 * @returns {number | undefined} The number, undefined when it is missing or not a number
 */
function seconds(value) {
    if (value === undefined || value === null || value === '') {
        return undefined;
    }
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
}

/**
 * @typedef {object} StandardDeps
 * @property {() => Camera[]} cameras - Active cameras
 * @property {(camera: Camera, kind: 'record' | 'snapshot', request: RecordRequest) => Promise<RecordResult>} take -
 *   Takes a picture or a clip without sending it anywhere
 * @property {(file: string) => Promise<Buffer>} readFile - Reads a file of the host
 * @property {(name: string, data: Buffer) => Promise<void>} writeFile - Writes below the storage folder
 * @property {() => string} storageId - Meta object of the storage folder, e.g. `cam-recorder.0.storage`; empty = none
 * @property {number} maxFileBytes - Larger files are not put into the file storage
 * @property {(camera: Camera) => Promise<boolean | undefined>} online - Online state of the camera, undefined = unknown
 * @property {(camera: Camera) => Promise<string | undefined>} room - Name of the room of the camera
 * @property {(camera: Camera) => Promise<RecordResult | null>} lastClip - Newest clip of the camera
 * @property {() => number} defaultDuration - Seconds of a clip when the caller gives none
 * @property {(text: string) => void} warn - Log line for a command that failed in the background
 */

/** Answers the commands of the catalog, family `camera`. */
class StandardCommands {
    /** @param {StandardDeps} deps - What the commands need of the adapter */
    constructor(deps) {
        this.deps = deps;
    }

    /**
     * Runs a command and answers it once; never throws.
     *
     * @param {string} command - Full name, e.g. `camera.snapshot`
     * @param {unknown} message - Parameters
     * @param {(answer: Record<string, unknown>) => void} reply - Sends the answer, if the caller waits for one
     */
    async handle(command, message, reply) {
        /** @type {Record<string, unknown>} */
        const params =
            typeof message === 'string'
                ? { camera: message }
                : message && typeof message === 'object'
                  ? /** @type {Record<string, unknown>} */ (message)
                  : {};
        try {
            switch (command) {
                case 'camera.getCameras':
                    reply(await this.getCameras());
                    return;
                case 'camera.snapshot':
                    reply(await this.snapshot(params));
                    return;
                case 'camera.record':
                    await this.record(params, reply);
                    return;
                case 'camera.getClip':
                    reply(await this.getClip(params));
                    return;
                default:
                    reply({ error: `Unknown command "${command}"`, reason: 'NOT_SUPPORTED' });
            }
        } catch (err) {
            reply({ error: err instanceof Error ? err.message : String(err) });
        }
    }

    /** @returns {Promise<{cameras: Array<{id: string, name: string, room?: string, online?: boolean}>}>} The list */
    async getCameras() {
        const cameras = [];
        for (const camera of this.deps.cameras()) {
            /** @type {{id: string, name: string, room?: string, online?: boolean}} */
            const entry = { id: camera.id, name: camera.name };
            const room = await this.deps.room(camera);
            if (room) {
                entry.room = room;
            }
            const online = await this.deps.online(camera);
            if (typeof online === 'boolean') {
                entry.online = online;
            }
            cameras.push(entry);
        }
        return { cameras };
    }

    /**
     * @param {Record<string, unknown>} params - `{camera, width?, height?, fileName?}`
     * @returns {Promise<Record<string, unknown>>} `{data, contentType}`, `{file, contentType}` or `{error, reason}`
     */
    async snapshot(params) {
        const found = await this._camera(params.camera);
        if ('error' in found) {
            return found;
        }
        let name = null;
        if (params.fileName !== undefined && params.fileName !== null && params.fileName !== '') {
            name = safeFileName(params.fileName, 'jpg');
            if (!name) {
                return { error: `Unusable file name "${params.fileName}"`, reason: 'BAD_REQUEST' };
            }
            if (!this.deps.storageId()) {
                return { error: 'The file storage of the adapter is not ready', reason: 'NOT_SUPPORTED' };
            }
        }
        /** @type {RecordRequest} */
        const request = {};
        const width = seconds(params.width);
        if (width !== undefined && width > 0) {
            request.width = Math.round(width);
        }
        const result = await this.deps.take(found.camera, 'snapshot', request);
        const data = await this.deps.readFile(result.file);
        const contentType = CONTENT_TYPES.jpg;
        if (name) {
            await this.deps.writeFile(name, data);
            return { file: `${this.deps.storageId()}/${name}`, contentType, time: result.time };
        }
        return { data: data.toString('base64'), contentType, time: result.time };
    }

    /**
     * Answers when the clip is done, or at once with `{ok: true, pending: true}` when it takes longer than about 15 s.
     *
     * @param {Record<string, unknown>} params - `{camera, seconds?, preSeconds?}`
     * @param {(answer: Record<string, unknown>) => void} reply - Sends the answer
     */
    async record(params, reply) {
        const found = await this._camera(params.camera);
        if ('error' in found) {
            reply(found);
            return;
        }
        if (!this.deps.storageId()) {
            reply({ error: 'The file storage of the adapter is not ready', reason: 'NOT_SUPPORTED' });
            return;
        }
        /** @type {RecordRequest} */
        const request = { format: 'mp4' };
        const after = seconds(params.seconds);
        if (after !== undefined) {
            if (after <= 0) {
                reply({ error: '"seconds" must be more than 0', reason: 'BAD_REQUEST' });
                return;
            }
            request.duration = after;
        }
        const pre = seconds(params.preSeconds);
        if (pre !== undefined) {
            request.pre = Math.max(0, pre);
        }
        const length = (request.duration ?? this.deps.defaultDuration()) + RECORD_OVERHEAD_SECONDS;
        const work = this.deps
            .take(found.camera, 'record', request)
            .then(result => this._clipAnswer(found.camera, result));
        if (length > PENDING_AFTER_SECONDS) {
            reply({ ok: true, pending: true });
            try {
                await work;
            } catch (err) {
                this.deps.warn(`camera.record of "${found.camera.name}": ${err instanceof Error ? err.message : err}`);
            }
            return;
        }
        reply(await work);
    }

    /**
     * @param {Record<string, unknown>} params - `{camera?, id?}`
     * @returns {Promise<Record<string, unknown>>} `{file, contentType, seconds, time}` or `{error, reason}`
     */
    async getClip(params) {
        if (params.id !== undefined && params.id !== null && params.id !== '') {
            return { error: 'Clips of single events are not kept; only the newest clip', reason: 'NOT_SUPPORTED' };
        }
        let cameras = this.deps.cameras();
        if (params.camera !== undefined && params.camera !== null && params.camera !== '') {
            const found = resolveCamera(cameras, params.camera);
            if ('error' in found) {
                return found;
            }
            cameras = [found.camera];
        }
        /** @type {{camera: Camera, clip: RecordResult} | null} */
        let newest = null;
        for (const camera of cameras) {
            const clip = await this.deps.lastClip(camera);
            if (clip && (!newest || clip.time > newest.clip.time)) {
                newest = { camera, clip };
            }
        }
        if (!newest) {
            return { error: 'No clip was recorded yet', reason: 'NOT_FOUND' };
        }
        if (!this.deps.storageId()) {
            return { error: 'The file storage of the adapter is not ready', reason: 'NOT_SUPPORTED' };
        }
        return this._clipAnswer(newest.camera, newest.clip);
    }

    /**
     * Puts the clip into the file storage (`<camera>.<format>`, the newest clip of each camera) and describes it.
     *
     * @param {Camera} camera - Camera
     * @param {RecordResult} clip - Finished clip
     * @returns {Promise<Record<string, unknown>>} `{file, contentType, seconds?, time, camera}` or `{error, reason}`
     */
    async _clipAnswer(camera, clip) {
        if (clip.size > this.deps.maxFileBytes) {
            return {
                error: `The clip is too large for the file storage (${Math.round(clip.size / 1048576)} MB)`,
                reason: 'TOO_LARGE',
            };
        }
        let data;
        try {
            data = await this.deps.readFile(clip.file);
        } catch {
            return { error: 'The clip is no longer on the disk', reason: 'NOT_FOUND' };
        }
        const name = `${camera.id}.${clip.format}`;
        await this.deps.writeFile(name, data);
        const length = clip.realDuration ?? clip.duration;
        /** @type {Record<string, unknown>} */
        const answer = {
            file: `${this.deps.storageId()}/${name}`,
            contentType: CONTENT_TYPES[clip.format] || 'application/octet-stream',
        };
        if (length > 0) {
            answer.seconds = Math.round(length * 10) / 10;
        }
        answer.time = clip.time;
        answer.camera = camera.name;
        return answer;
    }

    /**
     * @param {unknown} name - Camera of the message
     * @returns {Promise<{camera: Camera} | {error: string, reason: string, candidates?: string[]}>} An online camera
     */
    async _camera(name) {
        const found = resolveCamera(this.deps.cameras(), name);
        if ('error' in found) {
            return found;
        }
        if ((await this.deps.online(found.camera)) === false) {
            return { error: `Camera "${found.camera.name}" is offline`, reason: 'NOT_CONNECTED' };
        }
        return found;
    }
}

module.exports = {
    STANDARD_COMMANDS,
    PENDING_AFTER_SECONDS,
    StandardCommands,
    isStandardCommand,
    resolveCamera,
    safeFileName,
};
