'use strict';

/*
 * Created with @iobroker/create-adapter v3.1.5
 */

const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const utils = require('@iobroker/adapter-core');

const {
    normalizeCameras,
    normalizeTriggers,
    normalizeSettings,
    normalizeTimelapses,
    findCamera,
} = require('./lib/config');
const { protectCameras, revealPassword } = require('./lib/secrets');
const { FfmpegRunner, probeFfmpeg, resolveFfmpegPath } = require('./lib/ffmpeg-runner');
const { Recorder } = require('./lib/recorder');
const { Prebuffer } = require('./lib/prebuffer');
const { removePartials } = require('./lib/storage');
const { supportsDisplayMatrix } = require('./lib/orientation');
const { LivePicture } = require('./lib/live');
const { CHECK_INTERVAL_MS, probeTarget, isReachable } = require('./lib/reachability');
const { unifiStream, onlineValue, UnifiConsole } = require('./lib/unifi');
const { triggerDecision, formatCaption } = require('./lib/triggers');
const { maskSecrets } = require('./lib/mask');
const { NAMES } = require('./lib/names');
const { conditionMet, opSymbol } = require('./lib/conditions');
const { KNOWN, parseNames, buildMessage } = require('./lib/notify');
const {
    REPORT_INSTRUCTIONS,
    normalizeReport,
    reportDue,
    addEntry,
    parseJournal,
    reportEntries,
    plainReport,
    reportQuestion,
    reportTitle,
    reportText,
} = require('./lib/report');
const {
    pickProfiles,
    aiModeOf,
    planNotify,
    profileMessage,
    needsMigration,
    migrateNotify,
    profileProblems,
    silentTriggerHint,
} = require('./lib/profiles');
const { Timelapse } = require('./lib/timelapse');
const {
    INSTRUCTIONS,
    LANGUAGES,
    needsAgent,
    eventConditions,
    matchedStates,
    buildQuestion,
    parseVerdict,
    matchesOf,
    receiversOnMatch,
    receiversAfterCheck,
    matchText,
} = require('./lib/agent-check');
const { helpAnswer } = require('./lib/help');
const { StandardCommands, isStandardCommand } = require('./lib/standard');
const { CameraDeviceManagement } = require('./lib/device-manager');
const { Pulses } = require('./lib/pulse');
const { SCHEDULE_DEFAULTS, normalizeSchedule, runsAt, nextRun } = require('./lib/schedule');
const {
    copyFileToRemote,
    remoteSettingsProblems,
    settingsForConnectionTest,
    testRemoteConnection,
} = require('./lib/remote-copy');
const { connectSsh2 } = require('./lib/sftp-ssh2');

/**
 * @param {number} bytes - File size
 * @returns {string} Size for a log line, e.g. `850 kB` or `1.4 MB`
 */
function formatSize(bytes) {
    return bytes >= 1024 * 1024
        ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
        : `${Math.max(1, Math.round(bytes / 1024))} kB`;
}

/** Files larger than this are not copied into the ioBroker file storage. */
const MAX_COPY_BYTES = 25 * 1024 * 1024;

/**
 * @typedef {import('./lib/types').Camera} Camera
 * @typedef {import('./lib/types').Trigger} Trigger
 * @typedef {import('./lib/types').RecordRequest} RecordRequest
 * @typedef {import('./lib/types').RecordResult} RecordResult
 * @typedef {import('./lib/types').NotifyProfile} NotifyProfile
 * @typedef {import('./lib/agent-check').Verdict} Verdict
 */

/**
 * States of the channel `cameras.<camera>.schedule`; names in lib/names.js as `schedule_<id>`.
 *
 * @type {Array<{id: string, common: Partial<ioBroker.StateCommon>}>}
 */
const SCHEDULE_STATES = [
    { id: 'enabled', common: { type: 'boolean', role: 'switch.enable', read: true, write: true, def: false } },
    {
        id: 'interval',
        common: {
            type: 'number',
            role: 'level.timer',
            unit: 'min',
            min: 0,
            max: 1440,
            read: true,
            write: true,
            def: 0,
        },
    },
    { id: 'from', common: { type: 'string', role: 'text', read: true, write: true, def: '' } },
    { id: 'to', common: { type: 'string', role: 'text', read: true, write: true, def: '' } },
    { id: 'cron', common: { type: 'string', role: 'text', read: true, write: true, def: '' } },
    {
        id: 'action',
        common: {
            type: 'string',
            role: 'text',
            read: true,
            write: true,
            def: 'snapshot',
            states: { snapshot: 'snapshot', record: 'record', both: 'both' },
        },
    },
    { id: 'profiles', common: { type: 'string', role: 'text', read: true, write: true, def: '' } },
    { id: 'aiOnly', common: { type: 'boolean', role: 'switch.enable', read: true, write: true, def: false } },
    { id: 'onlyIfState', common: { type: 'string', role: 'text', read: true, write: true, def: '' } },
    {
        id: 'onlyIfOp',
        common: {
            type: 'string',
            role: 'text',
            read: true,
            write: true,
            def: 'eq',
            states: { eq: '=', ne: '≠', gt: '>', lt: '<' },
        },
    },
    { id: 'onlyIfValue', common: { type: 'string', role: 'text', read: true, write: true, def: '' } },
    { id: 'next', common: { type: 'number', role: 'date', read: true, write: false, def: 0 } },
];

/**
 * States of the channel `report`; names in lib/names.js as `report_<id>`.
 *
 * @type {Array<{id: string, common: Partial<ioBroker.StateCommon>}>}
 */
const REPORT_STATES = [
    { id: 'send', common: { type: 'boolean', role: 'button', read: false, write: true, def: false } },
    { id: 'text', common: { type: 'string', role: 'text', read: true, write: false, def: '' } },
    { id: 'lastTime', common: { type: 'number', role: 'value.time', read: true, write: false, def: 0 } },
];

/** @type {Array<{id: string, common: Partial<ioBroker.StateCommon>}>} */
const CAMERA_STATES = [
    { id: 'record', common: { type: 'boolean', role: 'button', read: false, write: true, def: false } },
    { id: 'snapshot', common: { type: 'boolean', role: 'button', read: false, write: true, def: false } },
    { id: 'lastVideo', common: { type: 'string', role: 'text', read: true, write: false, def: '' } },
    { id: 'lastVideoTime', common: { type: 'number', role: 'value.time', read: true, write: false, def: 0 } },
    { id: 'lastSnapshot', common: { type: 'string', role: 'text', read: true, write: false, def: '' } },
    { id: 'lastSnapshotTime', common: { type: 'number', role: 'value.time', read: true, write: false, def: 0 } },
    {
        id: 'status',
        common: {
            type: 'string',
            role: 'text',
            read: true,
            write: false,
            def: 'idle',
            states: { idle: 'idle', recording: 'recording', snapshot: 'snapshot', error: 'error' },
        },
    },
    { id: 'lastError', common: { type: 'string', role: 'text', read: true, write: false, def: '' } },
    { id: 'description', common: { type: 'string', role: 'text', read: true, write: false, def: '' } },
    { id: 'reachable', common: { type: 'boolean', role: 'indicator.reachable', read: true, write: false } },
    {
        id: 'unreachable',
        common: { type: 'boolean', role: 'indicator.maintenance.unreach', read: true, write: false },
    },
    {
        id: 'prebuffer',
        common: {
            type: 'string',
            role: 'text',
            read: true,
            write: false,
            def: 'off',
            states: { off: 'off', starting: 'starting', running: 'running', restarting: 'restarting' },
        },
    },
    { id: 'timelapse', common: { type: 'boolean', role: 'button', read: false, write: true, def: false } },
    { id: 'lastTimelapse', common: { type: 'string', role: 'text', read: true, write: false, def: '' } },
    { id: 'lastTimelapseTime', common: { type: 'number', role: 'value.time', read: true, write: false, def: 0 } },
    { id: 'timelapseFrames', common: { type: 'number', role: 'value', read: true, write: false, def: 0 } },
    { id: 'timelapseNextVideo', common: { type: 'number', role: 'value.time', read: true, write: false, def: 0 } },
];

class CamRecorder extends utils.Adapter {
    /**
     * @param {Partial<utils.AdapterOptions>} [options] - Adapter options
     */
    constructor(options) {
        super({
            ...options,
            name: 'cam-recorder',
        });
        /** @type {Camera[]} */
        this.cameras = [];
        /** @type {Map<string, Trigger[]>} */
        this.triggers = new Map();
        /** @type {Map<Trigger, number>} */
        this.lastFired = new Map();
        /** @type {Map<string, number>} */
        this.busy = new Map();
        /** @type {FfmpegRunner | null} */
        this.runner = null;
        /** @type {Recorder | null} */
        this.recorder = null;
        /** @type {Map<string, Prebuffer>} */
        this.prebuffers = new Map();
        /** @type {Map<string, Timelapse>} */
        this.timelapses = new Map();
        /** @type {ioBroker.Interval | undefined} check of the cameras on the network */
        this.reachTimer = undefined;
        this.reachRunning = false;
        /** @type {Map<string, Camera[]>} cameras whose online state comes from a foreign state, by state id */
        this.onlineStates = new Map();
        /** @type {Map<string, UnifiConsole>} UniFi Protect consoles by host */
        this.unifiConsoles = new Map();
        /** @type {Map<string, string>} last problem of the online check by camera or console, logged once */
        this.reachNotes = new Map();
        /** copies to the SFTP server run one after the other */
        this.remoteQueue = Promise.resolve();
        this.settings = normalizeSettings({});
        this.storageId = '';
        /** @type {Map<string, ReturnType<typeof normalizeSchedule>>} schedules of the cameras by id */
        this.schedules = new Map();
        /** @type {ioBroker.Timeout | undefined} */
        this.scheduleTimer = undefined;
        /** @type {LivePicture[]} */
        this.livePictures = [];
        /** @type {FfmpegRunner | null} */
        this.liveRunner = null;
        /** @type {import('./lib/report').ReportEntry[]} lines of the report since the last one */
        this.journal = [];
        this.journalFile = '';
        this.reportRunning = false;
        this.dateFormat = 'DD.MM.YYYY';
        this.systemLanguage = 'en';
        /** @type {(value?: unknown) => void} */
        this._resolveReady = () => undefined;
        this.ready = new Promise(resolve => {
            this._resolveReady = resolve;
        });

        /** newest clip of each camera since the start, for camera.getClip */
        /** @type {Map<string, RecordResult>} */
        this.lastClips = new Map();
        // commands of the shared catalog of ioBroker adapters, family camera (camera.snapshot …)
        this.standard = new StandardCommands({
            cameras: () => this.cameras,
            take: (camera, kind, request) => this._take(camera, kind, request, []),
            readFile: file => fs.readFile(file),
            writeFile: (name, data) => this.writeFileAsync(this.storageId, name, data),
            storageId: () => this.storageId,
            maxFileBytes: MAX_COPY_BYTES,
            online: camera => this._cameraOnline(camera),
            room: camera => this._cameraRoom(camera),
            lastClip: camera => this._lastClip(camera),
            defaultDuration: () => this.settings.recordDuration,
            warn: text => this.log.warn(text),
        });

        // one card per camera in the Device Manager; it answers the messages starting with "dm:"
        this.deviceManagement = new CameraDeviceManagement(this);
        /** states of the tab AI check that are true for a while after a match */
        this.pulses = new Pulses({
            timers: { setTimeout: (cb, ms) => this.setTimeout(cb, ms), clearTimeout: h => this.clearTimeout(h) },
            set: (id, value) => void this.setState(id, value, true),
        });

        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    /**
     * Is called when databases are connected and adapter received configuration.
     */
    async onReady() {
        try {
            await this.setState('info.connection', false, true);
            await this._protectStoredCameras();
            if (await this._migrateProfiles()) {
                return;
            }

            this.settings = normalizeSettings(this.config);
            const cams = normalizeCameras(this.config.cameras);
            this.cameras = cams.cameras;
            const trig = normalizeTriggers(this.config.triggers, this.cameras);
            this._checkProfiles();
            const feedsStates = !!this.settings.agentInstance && this.settings.agentChecks.some(c => c.state);
            for (const trigger of trig.triggers) {
                this._checkNames(`Trigger ${trigger.stateId}`, trigger.profiles);
                const hint = silentTriggerHint(trigger, feedsStates);
                if (hint) {
                    this.log.info(hint);
                }
            }
            for (const problem of [...cams.problems, ...trig.problems, ...profileProblems(this.config.profiles)]) {
                this.log.warn(problem);
            }
            for (const trigger of trig.triggers) {
                const list = this.triggers.get(trigger.stateId) || [];
                list.push(trigger);
                this.triggers.set(trigger.stateId, list);
            }

            await this._createObjects();
            await this._readDateFormat();
            await this._loadJournal();

            const outputDir = String(this.config.outputDir || '').trim()
                ? path.resolve(String(this.config.outputDir).trim())
                : path.join(utils.getAbsoluteInstanceDataDir(this), 'media');
            await fs.mkdir(outputDir, { recursive: true });
            const leftovers = await removePartials(outputDir);
            if (leftovers) {
                this.log.debug(`Removed ${leftovers} unfinished file(s) of an earlier run`);
            }

            const ffmpegPath = resolveFfmpegPath(String(this.config.ffmpegPath || ''));
            if (!ffmpegPath) {
                this.log.error(
                    'No ffmpeg binary found: the bundled ffmpeg is missing for this platform. Install ffmpeg and enter its path in the settings (Advanced).',
                );
                return;
            }
            let version;
            try {
                version = await probeFfmpeg(ffmpegPath);
            } catch (err) {
                this.log.error(`${err.message}. Check the ffmpeg path in the settings (Advanced).`);
                return;
            }
            await this.setState('info.ffmpegVersion', version, true);
            this.settings.displayMatrix = supportsDisplayMatrix(version);
            const turned = this.cameras.filter(c => c.orientation && c.orientation !== '0').map(c => c.name);
            if (!this.settings.displayMatrix && this.settings.videoMode === 'copy' && turned.length) {
                this.log.info(
                    `ffmpeg before 6.0 cannot mark a copied mp4 as turned: the clips of ${turned.join(', ')} are re-encoded`,
                );
            }

            this.runner = new FfmpegRunner({
                ffmpegPath,
                maxParallel: this.settings.maxParallel,
                timers: {
                    setTimeout: (cb, ms) => this.setTimeout(cb, ms),
                    clearTimeout: handle => this.clearTimeout(handle),
                },
            });
            this.recorder = new Recorder({
                runner: this.runner,
                outputDir,
                settings: this.settings,
                withPassword: camera => this._withPassword(camera),
                getPrebuffer: cameraId => this.prebuffers.get(cameraId),
                onWarning: message => this.log.warn(message),
            });
            await this._startPrebuffers(ffmpegPath);
            this._startLivePictures(ffmpegPath);
            await this._startTimelapses(outputDir);
            if (this.settings.remote.enabled) {
                for (const problem of remoteSettingsProblems(this.settings.remote)) {
                    this.log.warn(`Copy to the SFTP server: ${problem}`);
                }
            }

            await this.subscribeStatesAsync('cameras.*.record');
            await this.subscribeStatesAsync('cameras.*.snapshot');
            await this.subscribeStatesAsync('cameras.*.timelapse');
            await this.subscribeStatesAsync('cameras.*.schedule.*');
            await this.subscribeStatesAsync('report.send');
            this._scheduleTick();
            for (const stateId of this.triggers.keys()) {
                await this.subscribeForeignStatesAsync(stateId);
            }

            await this.setState('info.connection', true, true);
            this.log.info(
                `${version} ready: ${this.cameras.length} camera(s), ${trig.triggers.length} trigger(s), files in ${outputDir}`,
            );
        } catch (err) {
            this.log.error(`Start failed: ${maskSecrets(err.message)}`);
        } finally {
            this._resolveReady();
        }
    }

    /**
     * Turns the notification settings of the versions before 0.5 (Telegram instance, further
     * targets, columns Notify and Send to) into profiles of the tab Send, once. The js-controller
     * restarts the instance after the write.
     *
     * @returns {Promise<boolean>} True when the settings were written and the instance restarts
     */
    async _migrateProfiles() {
        const id = `system.adapter.${this.namespace}`;
        try {
            const obj = await this.getForeignObjectAsync(id);
            const native = obj?.native;
            if (!native || !needsMigration(native)) {
                return false;
            }
            const changes = migrateNotify(native);
            Object.assign(this.config, changes);
            await this.extendForeignObjectAsync(id, { native: changes });
            this.log.info(
                `Notifications are now profiles of the tab Send (${changes.profiles.length} profile(s): ${changes.profiles
                    .map(p => p.name)
                    .join(', ')}). The adapter restarts once.`,
            );
            return true;
        } catch (err) {
            this.log.warn(`Could not turn the notification settings into profiles: ${maskSecrets(err.message)}`);
            if (needsMigration(this.config)) {
                // run with the profiles in memory, the next start tries the write again
                Object.assign(this.config, migrateNotify(this.config));
            }
            return false;
        }
    }

    /**
     * Encrypts plain camera passwords in the instance object and moves a login typed into a
     * URL into the user and password fields. The js-controller restarts the instance after
     * the write; this run already uses the new values.
     */
    async _protectStoredCameras() {
        const id = `system.adapter.${this.namespace}`;
        try {
            const obj = await this.getForeignObjectAsync(id);
            const stored = obj?.native?.cameras;
            const result = protectCameras(stored, value => this.encrypt(value));
            if (!result.changed) {
                return;
            }
            this.config.cameras = result.cameras;
            await this.extendForeignObjectAsync(id, { native: { cameras: result.cameras } });
            this.log.info(
                'Camera passwords are now stored encrypted (a login in a URL was moved into the user and password fields). The adapter restarts once.',
            );
        } catch (err) {
            this.log.warn(`Could not store the camera passwords encrypted: ${maskSecrets(err.message)}`);
        }
    }

    /**
     * @param {Camera} camera - Camera as configured
     * @returns {Camera} The camera with the plain password, only for ffmpeg
     */
    _withPassword(camera) {
        return { ...camera, password: revealPassword(camera.password, value => this.decrypt(value)) };
    }

    /**
     * Online or offline of every camera, at once and every minute. A camera with an online state (column of the
     * cameras) follows that state; a camera behind UniFi Protect follows `isConnected` of the console when a login is
     * set; every other camera is checked with a TCP connection to the host and port of its URL, without login and
     * without ffmpeg. The result goes into `cameras.<camera>.reachable`.
     */
    async _checkReachable() {
        if (this.reachRunning) {
            return;
        }
        this.reachRunning = true;
        try {
            const byState = new Set([...this.onlineStates.values()].flat().map(c => c.id));
            /** @type {Map<string, Array<{camera: Camera, alias: string}>>} */
            const unifi = new Map();
            /** @type {Camera[]} */
            const tcp = [];
            for (const camera of this.cameras.filter(c => !byState.has(c.id))) {
                const stream = this.settings.unifi.username ? unifiStream(camera.url) : null;
                if (stream) {
                    const list = unifi.get(stream.host) || [];
                    list.push({ camera, alias: stream.alias });
                    unifi.set(stream.host, list);
                } else {
                    tcp.push(camera);
                }
            }
            for (const [host, list] of unifi) {
                tcp.push(...(await this._checkUnifi(host, list)));
            }
            await Promise.all(tcp.map(camera => this._checkTcp(camera)));
        } catch (err) {
            this.log.debug(`Check of the cameras failed: ${err.message}`);
        } finally {
            this.reachRunning = false;
        }
    }

    /**
     * @param {Camera} camera - Camera
     */
    async _checkTcp(camera) {
        const target = probeTarget(camera.url);
        if (!target) {
            return;
        }
        const ok = await isReachable(target, this.settings.rtspTimeout * 1000);
        await this._setReachable(camera, ok, `${target.host}:${target.port}`);
    }

    /**
     * Asks a UniFi Protect console which of its cameras are connected.
     *
     * @param {string} host - Console
     * @param {Array<{camera: Camera, alias: string}>} list - Cameras of the console with the alias of their URL
     * @returns {Promise<Camera[]>} The cameras to check by TCP instead, because the console did not answer
     */
    async _checkUnifi(host, list) {
        let nvr = this.unifiConsoles.get(host);
        if (!nvr) {
            nvr = new UnifiConsole({
                host,
                port: this.settings.unifi.port,
                username: this.settings.unifi.username,
                password: this.settings.unifi.password,
                timeoutMs: this.settings.rtspTimeout * 1000,
            });
            this.unifiConsoles.set(host, nvr);
        }
        const key = `unifi:${host}`;
        let states;
        try {
            states = await nvr.cameraStates();
        } catch (err) {
            this._note(key, `UniFi Protect ${host}: ${err.message}; its cameras are checked by TCP meanwhile`);
            return list.map(e => e.camera);
        }
        this._note(key, '', `UniFi Protect ${host}: the online state of its cameras comes from the console again`);
        for (const { camera, alias } of list) {
            const ok = states.get(alias);
            this._note(
                `alias:${camera.id}`,
                ok === undefined
                    ? `Camera "${camera.name}": UniFi Protect ${host} has no stream with the alias of its URL ` +
                          '(RTSP switched off for the camera, or the URL changed), shown as not reachable'
                    : '',
            );
            await this._setReachable(camera, ok === true, `UniFi Protect ${host}: not connected`);
        }
        return [];
    }

    /**
     * Logs a problem of the online check once, until it is gone.
     *
     * @param {string} key - Camera or console
     * @param {string} problem - Problem, empty when there is none
     * @param {string} [solved] - Info logged when a problem is gone
     */
    _note(key, problem, solved) {
        const before = this.reachNotes.get(key) || '';
        if (problem === before) {
            return;
        }
        if (problem) {
            this.log.warn(problem);
            this.reachNotes.set(key, problem);
        } else {
            this.reachNotes.delete(key);
            if (solved) {
                this.log.info(solved);
            }
        }
    }

    /**
     * @param {Camera} camera - Camera
     * @param {boolean} ok - Online
     * @param {string} where - What was checked, for the log
     */
    async _setReachable(camera, ok, where) {
        const id = `cameras.${camera.id}.reachable`;
        const before = await this.getStateAsync(id);
        if (before?.val !== ok) {
            if (before && before.val !== null) {
                const how = ok ? 'is reachable again' : `is not reachable (${where})`;
                this.log[ok ? 'info' : 'warn'](`Camera "${camera.name}" ${how}`);
            }
            await this.setState(id, ok, true);
        }
        // indicator.reachable is deprecated, the type detector reads indicator.maintenance.unreach (always inverted)
        const unreachId = `cameras.${camera.id}.unreachable`;
        if ((await this.getStateAsync(unreachId))?.val !== !ok) {
            await this.setState(unreachId, !ok, true);
        }
    }

    /**
     * Cameras with an online state (column of the cameras): subscribes the states and takes their values. A state
     * that does not exist is reported once, and the camera is checked as before instead.
     */
    async _startOnlineStates() {
        for (const camera of this.cameras) {
            const stateId = camera.onlineState;
            if (!stateId) {
                continue;
            }
            const obj = await this.getForeignObjectAsync(stateId).catch(() => null);
            if (!obj || obj.type !== 'state') {
                this.log.warn(
                    `Camera "${camera.name}": the online state ${stateId} does not exist, the camera is checked as before`,
                );
                continue;
            }
            const list = this.onlineStates.get(stateId) || [];
            list.push(camera);
            this.onlineStates.set(stateId, list);
        }
        for (const [stateId, list] of this.onlineStates) {
            await this.subscribeForeignStatesAsync(stateId);
            const state = await this.getForeignStateAsync(stateId).catch(() => null);
            await this._takeOnlineState(stateId, list, state);
        }
    }

    /**
     * @param {string} stateId - Online state
     * @param {Camera[]} list - Its cameras
     * @param {ioBroker.State | null | undefined} state - Its value
     */
    async _takeOnlineState(stateId, list, state) {
        const ok = onlineValue(state?.val);
        if (ok === null) {
            return;
        }
        for (const camera of list) {
            await this._setReachable(camera, ok, `${stateId} = ${String(state?.val)}`);
        }
    }

    /**
     * Starts the pre-recording of every camera that has seconds set, if the main switch is on.
     *
     * @param {string} ffmpegPath - Path of ffmpeg
     */
    async _startPrebuffers(ffmpegPath) {
        const wanted = this.cameras.filter(c => c.prebuffer > 0);
        if (!wanted.length) {
            return;
        }
        if (!this.settings.prebufferEnabled) {
            this.log.info(
                `Pre-recording is set for ${wanted.length} camera(s) but switched off (tab Recording), clips start at the event`,
            );
            return;
        }
        const base = this.settings.prebufferDir
            ? path.resolve(this.settings.prebufferDir)
            : path.join(os.tmpdir(), `iobroker-${this.namespace}-prebuffer`);
        for (const camera of wanted) {
            const buffer = new Prebuffer({
                camera: this._withPassword(camera),
                settings: this.settings,
                seconds: camera.prebuffer,
                dir: path.join(base, camera.id),
                ffmpegPath,
                timers: {
                    setTimeout: (cb, ms) => this.setTimeout(cb, ms),
                    clearTimeout: handle => this.clearTimeout(handle),
                },
                onStatus: status => void this.setState(`cameras.${camera.id}.prebuffer`, status, true),
                onWarning: message => this.log.warn(message),
            });
            this.prebuffers.set(camera.id, buffer);
            try {
                await buffer.start();
                this.log.info(
                    `Pre-recording of camera "${camera.name}": ${camera.prebuffer} s, segments in ${buffer.dir}`,
                );
            } catch (err) {
                this.log.warn(`Pre-recording of camera "${camera.name}" could not start: ${err.message}`);
            }
        }
    }

    /**
     * Starts the live pictures of the cameras with a running pre-recording (column Live of the tab Cameras). They have
     * a runner of their own, so they never wait for or delay a recording. A camera without pre-recording has the
     * column greyed out in the admin; a value from before is ignored with a hint.
     *
     * @param {string} ffmpegPath - Path of ffmpeg
     */
    _startLivePictures(ffmpegPath) {
        for (const camera of this.cameras.filter(c => c.live)) {
            const buffer = this.prebuffers.get(camera.id);
            if (!buffer || !this.storageId) {
                this.log.info(`Camera "${camera.name}": the live picture needs the pre-recording, it is off`);
                continue;
            }
            this.liveRunner ??= new FfmpegRunner({ ffmpegPath, maxParallel: 1, timers: this._ownTimers() });
            const live = new LivePicture({
                camera,
                buffer,
                runner: this.liveRunner,
                seconds: Number(camera.live),
                width: this.settings.snapshotWidth,
                timers: this._ownTimers(),
                write: data => this.writeFileAsync(this.storageId, `${camera.id}_live.jpg`, data),
                onError: message => this.log.debug(message),
                passthrough: this.settings.displayMatrix,
            });
            this.livePictures.push(live);
            live.start();
            this.log.info(
                `Live picture of camera "${camera.name}" every ${camera.live} s: ${this.storageId}/${camera.id}_live.jpg`,
            );
        }
    }

    /** @returns {import('./lib/types').Timers} Timers of the adapter, cleared at the stop */
    _ownTimers() {
        return {
            setTimeout: (cb, ms) => this.setTimeout(cb, ms),
            clearTimeout: handle => this.clearTimeout(handle),
        };
    }

    /**
     * Starts the timelapses of the settings.
     *
     * @param {string} outputDir - Media folder
     */
    async _startTimelapses(outputDir) {
        const { jobs, problems } = normalizeTimelapses(this.config.timelapses, this.cameras);
        for (const problem of problems) {
            this.log.warn(problem);
        }
        if (!this.recorder) {
            return;
        }
        for (const job of jobs) {
            this._checkNames(`Timelapse of camera "${job.camera.name}"`, job.profiles);
            const timelapse = new Timelapse({
                camera: job.camera,
                job,
                settings: this.settings,
                outputDir,
                recorder: this.recorder,
                timers: this._ownTimers(),
                onVideo: result => void this._deliverTimelapse(job.camera, result, job.profiles),
                onWarning: message => this.log.warn(message),
                onProgress: ({ frames, nextVideo }) => {
                    void this.setState(`cameras.${job.camera.id}.timelapseFrames`, frames, true);
                    void this.setState(`cameras.${job.camera.id}.timelapseNextVideo`, nextVideo, true);
                },
            });
            this.timelapses.set(job.camera.id, timelapse);
            await timelapse.start();
            const at = `${String(job.at.hour).padStart(2, '0')}:${String(job.at.minute).padStart(2, '0')}`;
            this.log.info(
                `Timelapse of camera "${job.camera.name}": a picture every ${job.interval} min, video daily at ${at}`,
            );
        }
    }

    /**
     * Builds the timelapse video of a camera now.
     *
     * @param {Camera} camera - Camera
     * @returns {Promise<RecordResult | null>} The video, null when fewer than two frames wait
     */
    async _buildTimelapse(camera) {
        const timelapse = this.timelapses.get(camera.id);
        if (!timelapse) {
            this.log.warn(`Camera "${camera.name}" has no timelapse in the settings`);
            return null;
        }
        try {
            const result = await timelapse.build();
            if (!result) {
                this.log.info(`Timelapse of camera "${camera.name}": fewer than two frames, no video`);
            }
            return result;
        } catch (err) {
            this.log.warn(`Timelapse of camera "${camera.name}": ${maskSecrets(err.message)}`);
            throw err;
        }
    }

    /**
     * Publishes a finished timelapse video: states, log, SFTP copy and notifications.
     *
     * @param {Camera} camera - Camera
     * @param {RecordResult} result - Video
     * @param {string[]} notify - Names of the profiles to send to, empty = none
     */
    async _deliverTimelapse(camera, result, notify) {
        const base = `cameras.${camera.id}`;
        await this.setState(`${base}.lastTimelapse`, result.file, true);
        await this.setState(`${base}.lastTimelapseTime`, Date.now(), true);
        this.log.info(
            `Camera "${camera.name}": timelapse saved, ${result.duration} s, ${formatSize(result.size)}: ${path.basename(result.file)}`,
        );
        this._queueRemote(camera, result);
        await this._notify(result, notify);
    }

    /**
     * Copies a finished file to the SFTP server in the background, one copy after the other.
     *
     * @param {Camera} camera - Camera
     * @param {RecordResult} result - Finished file
     */
    _queueRemote(camera, result) {
        const remote = this.settings.remote;
        if (!remote.enabled) {
            return;
        }
        this.remoteQueue = this.remoteQueue
            .then(async () => {
                const copy = await copyFileToRemote(
                    connectSsh2,
                    remote,
                    { file: result.file, cameraId: camera.id, time: result.time },
                    this.log,
                    this._ownTimers(),
                );
                if (copy.ok) {
                    await this.setState('info.lastRemoteCopy', Date.now(), true);
                    await this.setState('info.remoteError', '', true);
                    this.log.debug(`Copied ${path.basename(result.file)} to the SFTP server: ${copy.remoteFile}`);
                } else {
                    const message = maskSecrets(copy.message, [remote.password]);
                    await this.setState('info.remoteError', message, true);
                    this.log.warn(`Could not copy ${path.basename(result.file)} to the SFTP server: ${message}`);
                }
            })
            .catch(() => undefined);
    }

    /** Reads the date format of the system settings for `{date}` in captions. */
    async _readDateFormat() {
        try {
            const config = await this.getForeignObjectAsync('system.config');
            const format = config?.common?.dateFormat;
            if (typeof format === 'string' && format.trim()) {
                this.dateFormat = format.trim();
            }
            const language = config?.common?.language;
            if (typeof language === 'string' && language) {
                this.systemLanguage = language;
            }
        } catch {
            // keep the default
        }
    }

    /** Creates the objects of the active cameras and removes those of deleted cameras. */
    async _createObjects() {
        await this.extendObjectAsync('cameras', { type: 'folder', common: { name: NAMES.cameras }, native: {} });
        const wanted = new Set(this.cameras.map(c => `${this.namespace}.cameras.${c.id}`));
        const existing = await this.getObjectViewAsync('system', 'channel', {
            startkey: `${this.namespace}.cameras.`,
            endkey: `${this.namespace}.cameras.\u9999`,
        });
        for (const row of existing.rows) {
            // only the channels of the cameras themselves; their channels ai and schedule stay
            const camera = row.id.slice(`${this.namespace}.cameras.`.length);
            if (!camera.includes('.') && !wanted.has(row.id)) {
                await this.delForeignObjectAsync(row.id, { recursive: true });
                this.log.info(`Removed the objects of the deleted camera ${row.id}`);
            }
        }
        for (const camera of this.cameras) {
            await this.extendObjectAsync(`cameras.${camera.id}`, {
                type: 'channel',
                common: { name: camera.name },
                native: {},
            });
            for (const state of CAMERA_STATES) {
                await this.extendObjectAsync(`cameras.${camera.id}.${state.id}`, {
                    type: 'state',
                    common: { name: NAMES[state.id], ...state.common },
                    native: {},
                });
            }
            await this.setState(`cameras.${camera.id}.status`, 'idle', true);
            await this.setState(`cameras.${camera.id}.prebuffer`, 'off', true);
            await this._createAiStates(camera);
            await this._createScheduleStates(camera);
        }
        // online or offline on the cards: online state, UniFi Protect or a TCP connection, at once and every minute
        await this._startOnlineStates();
        await this._checkReachable();
        this.reachTimer = this.setInterval(() => void this._checkReachable(), CHECK_INTERVAL_MS);
        await this.extendObjectAsync('report', { type: 'channel', common: { name: NAMES.report }, native: {} });
        for (const state of REPORT_STATES) {
            await this.extendObjectAsync(`report.${state.id}`, {
                type: 'state',
                common: { name: NAMES[`report_${state.id}`], ...state.common },
                native: {},
            });
        }
        const live = this.settings.prebufferEnabled && this.cameras.some(c => c.live && c.prebuffer > 0);
        if (this.settings.copyToFiles || live) {
            this.storageId = `${this.namespace}.storage`;
            await this.setForeignObjectNotExistsAsync(this.storageId, {
                type: 'meta',
                common: { name: NAMES.storage, type: 'meta.folder' },
                native: {},
            });
        }
    }

    /**
     * The schedule of a camera, `cameras.<camera>.schedule.*`: written by the card of the Device Manager, scripts,
     * scenes and AI agents, kept over restarts (and in backups). Only created when missing, so the values stay.
     *
     * @param {Camera} camera - Camera
     */
    async _createScheduleStates(camera) {
        const channel = `cameras.${camera.id}.schedule`;
        await this.extendObjectAsync(channel, { type: 'channel', common: { name: NAMES.schedule }, native: {} });
        for (const state of SCHEDULE_STATES) {
            await this.extendObjectAsync(`${channel}.${state.id}`, {
                type: 'state',
                common: { name: NAMES[`schedule_${state.id}`], ...state.common },
                native: {},
            });
            const current = await this.getStateAsync(`${channel}.${state.id}`);
            if (!current || current.val === null || current.val === undefined) {
                await this.setState(`${channel}.${state.id}`, state.common.def, true);
            }
        }
        await this._loadSchedule(camera, false);
    }

    /**
     * Reads the schedule states of a camera, checks them, writes `next` and keeps the schedule for the minute timer.
     *
     * @param {Camera} camera - Camera
     * @param {boolean} [report] - Log the result (after a change)
     * @returns {Promise<string[]>} Problems of the values, empty when all are fine
     */
    async _loadSchedule(camera, report = true) {
        const channel = `cameras.${camera.id}.schedule`;
        /** @type {Record<string, unknown>} */
        const raw = {};
        for (const key of Object.keys(SCHEDULE_DEFAULTS)) {
            raw[key] = (await this.getStateAsync(`${channel}.${key}`).catch(() => null))?.val;
        }
        const checked = normalizeSchedule(raw);
        this.schedules.set(camera.id, checked);
        for (const problem of checked.problems) {
            this.log.warn(`Schedule of camera "${camera.name}": ${problem}`);
        }
        const { chosen, unknown } = pickProfiles(parseNames(checked.schedule.profiles), this.settings.profiles);
        if (unknown.length) {
            this.log.warn(`Schedule of camera "${camera.name}": unknown profile(s) ${unknown.join(', ')} (tab Send)`);
        }
        const aiProblems = [];
        if (checked.schedule.aiOnly && checked.schedule.enabled) {
            if (!this.settings.agentInstance) {
                aiProblems.push('"only on an AI match" needs a pi-agent instance (tab AI check), nothing is sent');
            } else if (!chosen.some(p => p.conditions.length)) {
                aiProblems.push(
                    '"only on an AI match": none of its profiles has a criterion (tab AI check), nothing is sent',
                );
            }
        }
        for (const problem of aiProblems) {
            this.log.warn(`Schedule of camera "${camera.name}": ${problem}`);
        }
        const next = nextRun(checked.schedule, checked.cron);
        await this.setState(`${channel}.next`, next, true);
        if (report) {
            this.log.info(
                `Schedule of camera "${camera.name}": ${
                    next
                        ? `next ${checked.schedule.action} at ${formatCaption('{date} {time}', '', new Date(next), this.dateFormat)}`
                        : 'off'
                }`,
            );
        }
        return [...checked.problems, ...unknown.map(name => `unknown profile ${name}`), ...aiProblems];
    }

    /**
     * Writes the schedule of a camera (card of the Device Manager) and applies it.
     *
     * @param {Camera} camera - Camera
     * @param {Record<string, unknown>} values - New values of the schedule states
     * @returns {Promise<string[]>} Problems of the values
     */
    async _setSchedule(camera, values) {
        for (const key of Object.keys(SCHEDULE_DEFAULTS)) {
            if (values[key] !== undefined) {
                await this.setState(
                    `cameras.${camera.id}.schedule.${key}`,
                    /** @type {ioBroker.StateValue} */ (values[key]),
                    true,
                );
            }
        }
        return this._loadSchedule(camera);
    }

    /** Wakes at every full minute and runs the schedules of the cameras that are due. */
    _scheduleTick() {
        const untilNextMinute = 60_000 - (Date.now() % 60_000) + 200;
        this.scheduleTimer = this.setTimeout(() => {
            this.scheduleTimer = undefined;
            const now = new Date();
            for (const camera of this.cameras) {
                const entry = this.schedules.get(camera.id);
                if (entry && runsAt(entry.schedule, entry.cron, now)) {
                    void this._runSchedule(camera, entry.schedule);
                }
            }
            if (reportDue(this.settings.report, now)) {
                void this._makeReport().catch(err => this.log.warn(`Report: ${err.message}`));
            }
            this._scheduleTick();
        }, untilNextMinute);
    }

    /**
     * One run of a schedule: the same path as a trigger (profiles, AI check), then the time of the next run.
     *
     * @param {Camera} camera - Camera
     * @param {import('./lib/schedule').Schedule} schedule - Its schedule
     */
    async _runSchedule(camera, schedule) {
        /** @type {Trigger} */
        const trigger = {
            stateId: `${this.namespace}.cameras.${camera.id}.schedule`,
            camera,
            action: schedule.action,
            duration: 0,
            format: '',
            condition: 'truthy',
            cooldown: 0,
            profiles: parseNames(schedule.profiles),
            onlyIf: schedule.onlyIfState
                ? { stateId: schedule.onlyIfState, op: schedule.onlyIfOp, value: schedule.onlyIfValue }
                : null,
        };
        try {
            if (!(await this._conditionHolds(trigger, true))) {
                // not an error: e.g. "only while away"; the next run asks again
            } else if (schedule.aiOnly) {
                await this._fireOnMatch(trigger);
            } else {
                await this._fire(trigger, true);
            }
        } catch (err) {
            this.log.warn(`Schedule of camera "${camera.name}": ${err.message}`);
        }
        const entry = this.schedules.get(camera.id);
        if (entry) {
            await this.setState(`cameras.${camera.id}.schedule.next`, nextRun(entry.schedule, entry.cron), true);
        }
    }

    /**
     * The states of the tab AI check of one camera, `cameras.<camera>.ai.<criterion>`: one per row with State, false
     * at the start; states of rows that are gone or have State off are removed.
     *
     * @param {Camera} camera - Camera
     */
    async _createAiStates(camera) {
        const channel = `cameras.${camera.id}.ai`;
        const checks = this.settings.agentChecks.filter(c => c.state);
        const wanted = new Set(checks.map(c => `${this.namespace}.${channel}.${c.id}`));
        const existing = await this.getObjectViewAsync('system', 'state', {
            startkey: `${this.namespace}.${channel}.`,
            endkey: `${this.namespace}.${channel}.\u9999`,
        });
        for (const row of existing.rows) {
            if (!wanted.has(row.id)) {
                await this.delForeignObjectAsync(row.id);
                this.log.info(`Removed the state ${row.id} of a criterion that is gone (tab AI check)`);
            }
        }
        if (!checks.length) {
            await this.delObjectAsync(channel).catch(() => undefined);
            return;
        }
        await this.extendObjectAsync(channel, { type: 'channel', common: { name: NAMES.ai }, native: {} });
        for (const check of checks) {
            await this.extendObjectAsync(`${channel}.${check.id}`, {
                type: 'state',
                common: {
                    name: check.criterion,
                    desc: `true for ${check.hold} s after pi-agent saw this in a snapshot of a trigger`,
                    type: 'boolean',
                    role: 'indicator',
                    read: true,
                    write: false,
                    def: false,
                },
                native: { criterion: check.criterion, hold: check.hold },
            });
            await this.setState(`${channel}.${check.id}`, false, true);
        }
    }

    /**
     * @param {Camera} camera - Camera
     * @param {'record' | 'snapshot'} kind - What to take
     * @param {RecordRequest} request - Options
     * @param {string[]} notify - Names of the profiles to send the result to, empty = none
     * @returns {Promise<RecordResult>} The finished file
     */
    async _take(camera, kind, request, notify) {
        if (!this.recorder) {
            throw new Error('ffmpeg is not available, see the log of the adapter start');
        }
        const base = `cameras.${camera.id}`;
        const began = Date.now();
        this.busy.set(camera.id, (this.busy.get(camera.id) || 0) + 1);
        await this.setState(`${base}.status`, kind === 'record' ? 'recording' : 'snapshot', true);
        let failed = false;
        try {
            const result =
                kind === 'record'
                    ? await this.recorder.record(camera, request)
                    : await this.recorder.snapshot(camera, request);
            const prefix = kind === 'record' ? 'lastVideo' : 'lastSnapshot';
            if (kind === 'record') {
                this.lastClips.set(camera.id, result);
            }
            await this.setState(`${base}.${prefix}`, result.file, true);
            await this.setState(`${base}.${prefix}Time`, result.time, true);
            await this.setState(`${base}.lastError`, '', true);
            const seconds = result.pre
                ? `${result.pre} s before + ${Math.round((result.duration - result.pre) * 10) / 10} s`
                : `${result.duration} s`;
            const real = result.realDuration === null ? '' : `, file ${result.realDuration.toFixed(1)} s`;
            const extended = result.extended ? `, extended ${result.extended}x` : '';
            const what =
                kind === 'record'
                    ? `${result.format} clip (${seconds}${real}${extended})`
                    : `snapshot${result.fromBuffer ? ' from the pre-recording' : ''}`;
            const took = ((Date.now() - began) / 1000).toFixed(1);
            this.log.info(
                `Camera "${camera.name}": ${what} saved, ${formatSize(result.size)} in ${took} s: ${path.basename(result.file)}`,
            );
            this.log.debug(`Camera "${camera.name}": full path ${result.file}`);
            await this._copyToFiles(camera, result);
            this._queueRemote(camera, result);
            await this._notify(result, notify);
            return result;
        } catch (err) {
            failed = true;
            const message = maskSecrets(err.message, [camera.username]);
            await this.setState(`${base}.lastError`, message, true);
            this.log.warn(
                `Camera "${camera.name}": ${kind === 'record' ? 'recording' : 'snapshot'} failed: ${message}`,
            );
            throw new Error(message);
        } finally {
            const left = (this.busy.get(camera.id) || 1) - 1;
            this.busy.set(camera.id, left);
            if (left === 0) {
                await this.setState(`${base}.status`, failed ? 'error' : 'idle', true);
            }
        }
    }

    /**
     * Puts the newest file of each kind into the ioBroker file storage, where the admin
     * (tab Files) and a web instance can hand it out.
     *
     * @param {Camera} camera - Camera
     * @param {RecordResult} result - Finished file
     */
    async _copyToFiles(camera, result) {
        if (!this.storageId || !this.settings.copyToFiles || result.size > MAX_COPY_BYTES) {
            return;
        }
        try {
            const data = await fs.readFile(result.file);
            await this.writeFileAsync(this.storageId, `${camera.id}.${result.format}`, data);
        } catch (err) {
            this.log.warn(`Could not copy ${path.basename(result.file)} into the file storage: ${err.message}`);
        }
    }

    /**
     * Sends the file through the named profiles of the tab Send. A profile sends only the kinds
     * of files of its column Attachment; a profile "Text only" sends the caption without file.
     *
     * @param {RecordResult} result - Finished file
     * @param {string[]} names - Names of the profiles, empty = none
     */
    async _notify(result, names) {
        const time = new Date(result.time);
        await Promise.all(
            planNotify(names, this.settings.profiles, result).map(send =>
                this._sendProfile(send.profile, send.result, result.camera, time),
            ),
        );
    }

    /**
     * After the check of the AI agent: each profile whose criteria the picture meets gets an extra message with what
     * was found. The files of the event do not wait for it and go out anyway.
     *
     * @param {Camera} camera - Camera
     * @param {NotifyProfile[]} profiles - Profiles of the event
     * @param {Promise<Verdict | null> | null} verdict - Check of the AI agent, null = none
     */
    async _sendMatches(camera, profiles, verdict) {
        const checked = verdict ? await verdict : null;
        if (!checked) {
            return;
        }
        await Promise.all(
            profiles.map(async profile => {
                const matched = matchesOf(profile, checked);
                if (!matched.length) {
                    return;
                }
                const text = matchText(camera.name, matched, checked.description);
                try {
                    const { command, message } = buildMessage(profile, null, text, camera.name);
                    await this.sendToAsync(profile.instance, command, message, { timeout: 60_000 });
                    this.log.info(
                        `Camera "${camera.name}": match for profile "${profile.name}": ${matched.join(', ')}`,
                    );
                } catch (err) {
                    this.log.warn(
                        `Could not send the match of "${camera.name}" through profile "${profile.name}": ${err.message}`,
                    );
                }
            }),
        );
    }

    /**
     * Asks the AI agent (ioBroker.pi-agent) about a snapshot of the event: what it shows and which criteria of the
     * profiles it meets. A failed check only costs the extra messages, the files go out anyway.
     *
     * @param {Camera} camera - Camera
     * @param {NotifyProfile[]} profiles - Profiles of the event
     * @param {boolean} [trigger] - The event is a trigger: the criteria with a state are asked too, also without a profile
     * @returns {Promise<Verdict | null> | null} The verdict, null when there is nothing to ask
     */
    _checkPicture(camera, profiles, trigger = false) {
        const agent = this.settings.agentInstance;
        const conditions = eventConditions(profiles, this.settings.agentChecks, trigger);
        if (!agent || !conditions.length) {
            return null;
        }
        const check = async () => {
            const began = Date.now();
            try {
                if (!this.recorder) {
                    throw new Error('ffmpeg is not available');
                }
                const snapshot = await this.recorder.snapshot(camera, {});
                const data = (await fs.readFile(snapshot.file)).toString('base64');
                const answer = /** @type {{answer?: unknown, error?: unknown} | undefined} */ (
                    await this.sendToAsync(
                        agent,
                        'ask',
                        {
                            text: buildQuestion(
                                camera.name,
                                conditions,
                                this.systemLanguage,
                                formatCaption('{date} {time}', '', new Date(snapshot.time), this.dateFormat),
                            ),
                            images: [{ data, mimeType: 'image/jpeg' }],
                            conversation: `cam-recorder-${camera.id}`,
                            instructions: INSTRUCTIONS,
                        },
                        { timeout: this.settings.agentTimeout * 1000 },
                    )
                );
                if (answer?.error) {
                    throw new Error(String(answer.error));
                }
                const verdict = parseVerdict(answer?.answer, conditions);
                const took = ((Date.now() - began) / 1000).toFixed(1);
                const decided = conditions
                    .filter(c => verdict.matches.has(c))
                    .map(c => `"${c}" ${verdict.matches.get(c) ? 'yes' : 'no'}`);
                this.log.info(
                    `Camera "${camera.name}": ${agent} in ${took} s: ${verdict.description || '(no description)'}${decided.length ? ` (${decided.join(', ')})` : ''}`,
                );
                if (verdict.error) {
                    this.log.warn(`Camera "${camera.name}": ${agent}: ${verdict.error}, no match for it`);
                }
                await this.setState(`cameras.${camera.id}.description`, verdict.description, true);
                if (verdict.description) {
                    await this._remember(camera, verdict, snapshot.time);
                }
                for (const check of trigger ? matchedStates(this.settings.agentChecks, verdict) : []) {
                    this.pulses.fire(`cameras.${camera.id}.ai.${check.id}`, check.hold * 1000);
                }
                return verdict;
            } catch (err) {
                this.log.warn(
                    `Camera "${camera.name}": the check by ${agent} failed (${maskSecrets(err.message, [camera.username])}), no match messages`,
                );
                return null;
            }
        };
        return check();
    }

    /** Reads the lines of the report that were not sent yet (they survive a restart) and names problems of it. */
    async _loadJournal() {
        const report = this.settings.report;
        for (const problem of normalizeReport(this.config).problems) {
            this.log.warn(problem);
        }
        this.journalFile = path.join(utils.getAbsoluteInstanceDataDir(this), 'report.json');
        try {
            this.journal = parseJournal(JSON.parse(await fs.readFile(this.journalFile, 'utf8')));
        } catch {
            this.journal = [];
        }
        if (!report.enabled) {
            return;
        }
        if (!this.settings.agentInstance) {
            this.log.warn('Report: no pi-agent instance is chosen (tab AI check), so there is nothing to report');
        } else if (!this.settings.profiles.some(needsAgent) && !this.settings.agentChecks.some(c => c.state)) {
            this.log.warn('Report: no criterion has a profile or a state (tab AI check), so no picture is checked');
        }
        this._checkNames('Report', report.profiles);
        const to = report.profiles.length ? ` to ${report.profiles.join(', ')}` : ', no profile (only report.text)';
        this.log.info(`Report daily at ${report.time}${to}, ${this.journal.length} event(s) waiting`);
    }

    /**
     * Keeps what the AI check saw for the report.
     *
     * @param {Camera} camera - Camera
     * @param {Verdict} verdict - Verdict of the check
     * @param {number} time - Time of the picture
     */
    async _remember(camera, verdict, time) {
        if (!this.settings.report.enabled || !this.journalFile) {
            return;
        }
        const matches = [...verdict.matches].filter(([, yes]) => yes).map(([criterion]) => criterion);
        this.journal = addEntry(this.journal, {
            time,
            camera: camera.name,
            cameraId: camera.id,
            description: verdict.description,
            matches,
        });
        await this._saveJournal();
    }

    /** Writes the journal of the report, through a temporary file. */
    async _saveJournal() {
        try {
            await fs.mkdir(path.dirname(this.journalFile), { recursive: true });
            await fs.writeFile(`${this.journalFile}.part`, JSON.stringify(this.journal));
            await fs.rename(`${this.journalFile}.part`, this.journalFile);
        } catch (err) {
            this.log.warn(`Report: could not save the events: ${err.message}`);
        }
    }

    /**
     * The report of the checks since the last report: pi-agent writes it, without an answer the plain lines are used.
     * It goes into `report.text` and, with `send`, through the profiles of the report; a sent report starts the next.
     *
     * @param {{send?: boolean}} [options] - `send: false` only builds the text (a question of a script or agent)
     * @returns {Promise<string>} The text, empty when there was nothing to report
     */
    async _makeReport({ send = true } = {}) {
        const report = this.settings.report;
        if (this.reportRunning) {
            throw new Error('a report is being written');
        }
        this.reportRunning = true;
        try {
            const now = new Date();
            const entries = reportEntries(this.journal, report);
            if (!entries.length) {
                this.log.info('Report: no checked event since the last report, nothing to send');
                return '';
            }
            let body = '';
            const agent = this.settings.agentInstance;
            if (agent) {
                try {
                    const language =
                        LANGUAGES[/** @type {keyof typeof LANGUAGES} */ (this.systemLanguage)] || 'English';
                    const answer = /** @type {{answer?: unknown, error?: unknown} | undefined} */ (
                        await this.sendToAsync(
                            agent,
                            'ask',
                            {
                                text: reportQuestion(entries, language, report.instructions, now, this.dateFormat),
                                conversation: 'cam-recorder-report',
                                instructions: REPORT_INSTRUCTIONS,
                            },
                            { timeout: Math.max(60, this.settings.agentTimeout) * 1000 },
                        )
                    );
                    if (answer?.error) {
                        throw new Error(String(answer.error));
                    }
                    body = typeof answer?.answer === 'string' ? answer.answer.trim() : '';
                } catch (err) {
                    this.log.warn(`Report: ${agent} did not write it (${err.message}), the plain list is used`);
                }
            }
            const title = reportTitle(this.systemLanguage, now, this.dateFormat);
            const text = reportText(title, body || plainReport(entries, now, this.dateFormat));
            await this.setState('report.text', text, true);
            if (!send) {
                return text;
            }
            const { chosen } = pickProfiles(report.profiles, this.settings.profiles);
            await Promise.all(chosen.map(profile => this._sendText(profile, text, 'the report')));
            this.journal = this.journal.filter(e => e.time > now.getTime());
            await this._saveJournal();
            await this.setState('report.lastTime', now.getTime(), true);
            this.log.info(
                `Report of ${entries.length} event(s) written${chosen.length ? '' : ', no profile to send it'}`,
            );
            return text;
        } finally {
            this.reportRunning = false;
        }
    }

    /**
     * Sends a text through a profile, without the text and the file of the profile (the report).
     *
     * @param {NotifyProfile} profile - Profile
     * @param {string} text - Text
     * @param {string} what - For the log
     */
    async _sendText(profile, text, what) {
        try {
            const { command, message } = buildMessage(profile, null, text, '');
            await this.sendToAsync(profile.instance, command, message, { timeout: 60_000 });
            this.log.info(`Sent ${what} through profile "${profile.name}" to ${profile.instance}`);
        } catch (err) {
            this.log.warn(
                `Could not send ${what} through profile "${profile.name}" to ${profile.instance}: ${err.message}`,
            );
        }
    }

    /**
     * @param {NotifyProfile} profile - Profile
     * @param {RecordResult | null} result - Finished file, null for a text without file
     * @param {string} camera - Camera name
     * @param {Date} time - Time of the event
     * @param {{description?: string, matches?: string}} [extra] - What the AI check found, for the caption
     */
    async _sendProfile(profile, result, camera, time, extra = {}) {
        const what = result ? path.basename(result.file) : `the text of "${camera}"`;
        try {
            const { command, message } = profileMessage(profile, result, camera, time, this.dateFormat, extra);
            await this.sendToAsync(profile.instance, command, message, { timeout: 60_000 });
            this.log.info(
                `Sent ${what} through profile "${profile.name}" to ${profile.instance}${profile.recipient ? ` (${profile.recipient})` : ''}`,
            );
        } catch (err) {
            this.log.warn(
                `Could not send ${what} through profile "${profile.name}" to ${profile.instance}: ${err.message}`,
            );
        }
    }

    /**
     * Warns about profile names that match no profile.
     *
     * @param {string} where - Trigger or timelapse, for the message
     * @param {string[]} names - Names it sends to
     */
    _checkNames(where, names) {
        const { unknown } = pickProfiles(names, this.settings.profiles);
        if (unknown.length) {
            this.log.warn(
                `${where}: no active profile is named ${unknown.map(n => `"${n}"`).join(', ')} (tab Send, column Name)`,
            );
        }
    }

    /** Names problems of the profiles once at the start. */
    _checkProfiles() {
        const needing = this.settings.profiles.filter(needsAgent).map(p => `"${p.name}"`);
        if (needing.length && !this.settings.agentInstance) {
            this.log.warn(
                `Profiles ${needing.join(', ')} have criteria, but no pi-agent instance is chosen (tab AI check): no snapshot is checked`,
            );
        }
        const withState = this.settings.agentChecks.filter(c => c.state).map(c => `"${c.criterion}"`);
        if (withState.length && !this.settings.agentInstance) {
            this.log.warn(
                `Criteria ${withState.join(', ')} have a state, but no pi-agent instance is chosen (tab AI check): the states stay false`,
            );
        }
        for (const check of this.settings.agentChecks) {
            this._checkNames(`AI check "${check.criterion}"`, check.profiles);
        }
        for (const profile of this.settings.profiles) {
            const adapter = profile.instance.split('.')[0];
            if (profile.template) {
                try {
                    JSON.parse(profile.template);
                } catch (err) {
                    this.log.warn(`Profile "${profile.name}": the template is no valid JSON (${err.message})`);
                }
            } else if (!KNOWN.includes(adapter)) {
                this.log.warn(
                    `Profile "${profile.name}": no built-in message format for "${adapter}", enter a template`,
                );
            }
        }
    }

    /**
     * The condition "Only if" of a trigger or a schedule.
     *
     * @param {Trigger} trigger - Trigger, or the stand-in trigger of a schedule
     * @param {boolean} [quiet] - Log a skip only at debug level (a schedule may skip every few minutes)
     * @returns {Promise<boolean>} True when there is no condition or it holds
     */
    async _conditionHolds(trigger, quiet = false) {
        if (!trigger.onlyIf) {
            return true;
        }
        const { stateId, op, value } = trigger.onlyIf;
        const current = await this.getForeignStateAsync(stateId).catch(() => null);
        if (conditionMet(op, value, current?.val)) {
            return true;
        }
        const line = `Trigger ${trigger.stateId}: skipped, ${stateId} is ${JSON.stringify(current?.val ?? null)} (needs ${opSymbol(op)} ${value})`;
        if (quiet) {
            this.log.debug(line);
        } else {
            this.log.info(line);
        }
        return false;
    }

    /**
     * A run of a schedule with "only on an AI match": the files are saved as always, but sent only to the profiles
     * whose criteria the AI agent finds in the snapshot, together with the match message. No agent answer = nothing
     * sent; a schedule would otherwise send the same empty picture every few minutes.
     *
     * @param {Trigger} trigger - Stand-in trigger of the schedule
     */
    async _fireOnMatch(trigger) {
        const { camera } = trigger;
        const { chosen } = pickProfiles(trigger.profiles, this.settings.profiles);
        this.log.debug(
            `Trigger ${trigger.stateId}: ${trigger.action} on camera "${camera.name}", sent only on a match`,
        );
        const verdict = this._checkPicture(camera, chosen, true);
        /** @type {Promise<RecordResult>[]} */
        const files = [];
        if (trigger.action !== 'record') {
            files.push(this._take(camera, 'snapshot', {}, []));
        }
        if (trigger.action !== 'snapshot') {
            files.push(this._take(camera, 'record', {}, []));
        }
        const [checked, ...taken] = await Promise.allSettled([verdict ?? Promise.resolve(null), ...files]);
        const result = checked.status === 'fulfilled' ? checked.value : null;
        const { matched, fileNames, textOnly } = receiversOnMatch(chosen, result);
        if (!matched.length) {
            this.log.debug(`Trigger ${trigger.stateId}: no AI match, nothing sent`);
            return;
        }
        /** @type {Promise<unknown>[]} */
        const jobs = textOnly.map(p => this._sendProfile(p, null, camera.name, new Date()));
        for (const file of taken) {
            if (file.status === 'fulfilled') {
                jobs.push(this._notify(file.value, fileNames));
            }
        }
        jobs.push(this._sendMatches(camera, matched, Promise.resolve(result)));
        await Promise.allSettled(jobs);
    }

    /**
     * @param {Trigger} trigger - Trigger that fired
     * @param {boolean} [checked] - The condition "Only if" was checked already
     * @returns {Promise<boolean>} False when the condition of the trigger was not met
     */
    async _fire(trigger, checked = false) {
        const { camera } = trigger;
        if (!checked && !(await this._conditionHolds(trigger))) {
            return false;
        }
        this.log.info(`Trigger ${trigger.stateId}: ${trigger.action} on camera "${camera.name}"`);
        /** @type {RecordRequest} */
        const request = {};
        if (trigger.duration) {
            request.duration = trigger.duration;
        }
        if (trigger.format) {
            request.format = trigger.format;
        }
        const { chosen } = pickProfiles(trigger.profiles, this.settings.profiles);
        // one check of the AI agent for the whole event
        const verdict = this._checkPicture(camera, chosen, true);
        /** @type {{kind: 'snapshot' | 'record', request: RecordRequest}[]} */
        const takes = [];
        if (trigger.action !== 'record') {
            takes.push({ kind: 'snapshot', request: {} });
        }
        if (trigger.action !== 'snapshot') {
            takes.push({ kind: 'record', request });
        }
        await this._deliver(camera, takes, chosen, verdict);
        return true;
    }

    /**
     * Takes the files of an event and sends them through the chosen profiles, each in its mode of the column AI (tab
     * Send): "parallel" and profiles without criteria get the files at once and an extra message on a match; "match"
     * gets them only when the check finds one of its criteria, "describe" after the check with the description in the
     * caption. Profiles "Text only" send their text instead of the files, at the same moment.
     *
     * @param {Camera} camera - Camera
     * @param {{kind: 'snapshot' | 'record', request: RecordRequest}[]} takes - What to take
     * @param {NotifyProfile[]} chosen - Profiles of the event
     * @param {Promise<Verdict | null> | null} verdict - Check of the AI agent, null = none
     * @returns {Promise<PromiseSettledResult<RecordResult>[]>} The outcome of each take, in order
     */
    async _deliver(camera, takes, chosen, verdict) {
        const later = chosen.filter(p => aiModeOf(p) !== 'parallel');
        const now = chosen.filter(p => !later.includes(p));
        const time = new Date();
        /** @type {Promise<unknown>[]} */
        const jobs = now.filter(p => p.attach === 'none').map(p => this._sendProfile(p, null, camera.name, time));
        const fileNames = now.filter(p => p.attach !== 'none').map(p => p.name);
        const files = takes.map(t => this._take(camera, t.kind, t.request, fileNames));
        const laterFiles = later.filter(p => p.attach !== 'none');
        for (const file of files) {
            if (laterFiles.length) {
                jobs.push(file.then(result => this._sendAfterCheck(camera, result, laterFiles, verdict, time)));
            }
        }
        const laterText = later.filter(p => p.attach === 'none');
        if (laterText.length) {
            jobs.push(this._sendAfterCheck(camera, null, laterText, verdict, time));
        }
        jobs.push(this._sendMatches(camera, now, verdict));
        const results = await Promise.allSettled(files);
        await Promise.allSettled(jobs);
        return results;
    }

    /**
     * Sends a file (or the text) to the profiles that waited for the AI check, with what was found in the caption.
     *
     * @param {Camera} camera - Camera
     * @param {RecordResult | null} result - Finished file, null = the text of profiles "Text only"
     * @param {NotifyProfile[]} profiles - Profiles in mode "match" or "describe"
     * @param {Promise<Verdict | null> | null} verdict - Check of the AI agent
     * @param {Date} time - Time of the event
     */
    async _sendAfterCheck(camera, result, profiles, verdict, time) {
        const checked = verdict ? await verdict : null;
        const receivers = receiversAfterCheck(profiles, checked);
        const skipped = profiles.filter(p => !receivers.some(r => r.profile === p)).map(p => p.name);
        if (skipped.length) {
            this.log.debug(`Camera "${camera.name}": no AI match for profile(s) ${skipped.join(', ')}, not sent`);
        }
        const description = checked?.description ?? '';
        await Promise.all(
            receivers.map(({ profile, matches }) => {
                const extra = { description, matches: matches.join(', ') };
                if (!result) {
                    return this._sendProfile(profile, null, camera.name, time, extra);
                }
                return Promise.all(
                    planNotify([profile.name], [profile], result).map(send =>
                        this._sendProfile(send.profile, send.result, result.camera, new Date(result.time), extra),
                    ),
                );
            }),
        );
    }

    /**
     * Is called if a subscribed state changes
     *
     * @param {string} id - State ID
     * @param {ioBroker.State | null | undefined} state - State object
     */
    onStateChange(id, state) {
        const online = this.onlineStates.get(id);
        if (online) {
            void this._takeOnlineState(id, online, state);
        }
        const triggers = this.triggers.get(id);
        if (triggers) {
            const now = Date.now();
            for (const trigger of triggers) {
                const decision = triggerDecision(trigger, state, this.lastFired.get(trigger) || 0, now);
                if (decision === 'fire') {
                    const before = this.lastFired.get(trigger) || 0;
                    this.lastFired.set(trigger, now);
                    // a trigger whose condition is not met starts no cooldown
                    void this._fire(trigger).then(fired => {
                        if (fired === false && this.lastFired.get(trigger) === now) {
                            this.lastFired.set(trigger, before);
                        }
                    });
                } else if (decision === 'cooldown' && trigger.action !== 'snapshot') {
                    // a further ring while the clip is still being cut makes the clip longer
                    const seconds = trigger.duration || this.settings.recordDuration;
                    if (this.recorder?.extend(trigger.camera.id, seconds)) {
                        this.log.info(`Trigger ${trigger.stateId}: clip of camera "${trigger.camera.name}" extended`);
                    }
                }
            }
        }
        if (state && !state.ack && state.val && id === `${this.namespace}.report.send`) {
            void this.setState(id, false, true);
            if (!this.settings.report.enabled) {
                this.log.warn('Report: switched off in the settings (tab AI check)');
                return;
            }
            void this._makeReport().catch(err => this.log.warn(`Report: ${err.message}`));
            return;
        }
        if (!state || state.ack || !id.startsWith(`${this.namespace}.cameras.`)) {
            return;
        }
        const scheduled = /\.cameras\.([^.]+)\.schedule\.([a-z]+)$/.exec(id);
        if (scheduled) {
            const camera = this.cameras.find(c => c.id === scheduled[1]);
            if (camera && scheduled[2] in SCHEDULE_DEFAULTS) {
                // confirm the value, then check and apply the whole schedule
                void this.setState(id, state.val, true).then(() => this._loadSchedule(camera));
            }
            return;
        }
        const match = /\.cameras\.([^.]+)\.(record|snapshot|timelapse)$/.exec(id);
        const camera = match && this.cameras.find(c => c.id === match[1]);
        if (!match || !camera || !state.val) {
            return;
        }
        void this.setState(id, false, true);
        if (match[2] === 'timelapse') {
            void this._buildTimelapse(camera).catch(() => undefined);
            return;
        }
        this._take(camera, match[2] === 'record' ? 'record' : 'snapshot', {}, []).catch(() => undefined);
    }

    /**
     * Commands: `record` and `snapshot` with `{camera, duration, format, width, fps, profiles}`
     * (`telegram: true` with `recipients` of the versions before 0.5 still works), `listCameras` and
     * `listProfiles` for the tables of the admin.
     *
     * @param {ioBroker.Message} obj - Message
     */
    async onMessage(obj) {
        if (!obj || typeof obj !== 'object' || String(obj.command).startsWith('dm:')) {
            // messages of the Device Manager are answered by this.deviceManagement
            return;
        }
        /** @param {ioBroker.MessagePayload} answer - Answer for the caller */
        const reply = answer => {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, answer, obj.callback);
            }
        };
        await this.ready;
        try {
            if (obj.command === 'help') {
                reply(helpAnswer());
                return;
            }
            if (obj.command === 'listCameras') {
                reply(this.cameras.map(c => ({ value: c.name, label: c.name })));
                return;
            }
            if (obj.command === 'listProfiles') {
                reply(this.settings.profiles.map(p => ({ value: p.name, label: p.name })));
                return;
            }
            if (obj.command === 'testRemote') {
                // an empty password field means the saved password, but only for the saved server
                const form = obj.message && typeof obj.message === 'object' ? obj.message : {};
                const settings = settingsForConnectionTest(form, this.settings.remote);
                const result = await testRemoteConnection(connectSsh2, settings, this._ownTimers());
                const hint =
                    result.ok && !settings.hostKey && result.fingerprint
                        ? ` Fingerprint of the server (enter it to trust only this server): ${result.fingerprint}`
                        : '';
                reply(result.ok ? { result: `OK: ${result.message}.${hint}` } : { error: result.message });
                return;
            }
            if (obj.command === 'report') {
                if (!this.settings.report.enabled) {
                    reply({ error: 'the report is switched off (tab AI check)' });
                    return;
                }
                const send = !(obj.message && typeof obj.message === 'object' && obj.message.send === false);
                reply({ text: await this._makeReport({ send }) });
                return;
            }
            if (obj.command === 'timelapse') {
                const name = typeof obj.message === 'string' ? obj.message : obj.message?.camera;
                const camera = findCamera(this.cameras, name);
                if (!camera) {
                    reply({ error: `Unknown camera "${name ?? ''}"` });
                    return;
                }
                const result = await this._buildTimelapse(camera);
                reply(result || { error: 'fewer than two frames are waiting' });
                return;
            }
            if (isStandardCommand(obj.command)) {
                await this.standard.handle(String(obj.command), obj.message, reply);
                return;
            }
            if (obj.command !== 'record' && obj.command !== 'snapshot') {
                reply({ error: `Unknown command "${obj.command}"`, reason: 'NOT_SUPPORTED' });
                return;
            }
            /** @type {RecordRequest & {camera?: string, profiles?: string | string[], telegram?: boolean, recipients?: string | string[]}} */
            const message =
                typeof obj.message === 'string'
                    ? { camera: obj.message }
                    : obj.message && typeof obj.message === 'object'
                      ? obj.message
                      : {};
            const camera = findCamera(this.cameras, message.camera);
            if (!camera) {
                reply({ error: `Unknown camera "${message.camera ?? ''}"` });
                return;
            }
            const names = this._scriptProfiles(message);
            const { chosen } = pickProfiles(names, this.settings.profiles);
            const verdict = this._checkPicture(camera, chosen);
            const [outcome] = await this._deliver(camera, [{ kind: obj.command, request: message }], chosen, verdict);
            if (outcome.status === 'rejected') {
                throw outcome.reason;
            }
            const result = outcome.value;
            const checked = verdict ? await verdict : null;
            reply(checked ? { ...result, description: checked.description } : result);
        } catch (err) {
            reply({ error: err.message });
        }
    }

    /**
     * @param {Camera} camera - Camera
     * @returns {Promise<boolean | undefined>} Value of `cameras.<camera>.reachable`, undefined when unknown
     */
    async _cameraOnline(camera) {
        try {
            const state = await this.getStateAsync(`cameras.${camera.id}.reachable`);
            return typeof state?.val === 'boolean' ? state.val : undefined;
        } catch {
            return undefined;
        }
    }

    /**
     * @param {Camera} camera - Camera
     * @returns {Promise<string | undefined>} Name of the ioBroker room the camera (its channel or a state) belongs to
     */
    async _cameraRoom(camera) {
        try {
            const base = `${this.namespace}.cameras.${camera.id}`;
            const rooms = await this.getForeignObjectsAsync('enum.rooms.*', 'enum');
            for (const room of Object.values(rooms || {})) {
                const members = room?.common?.members || [];
                if (members.some(id => id === base || id.startsWith(`${base}.`))) {
                    const name = room.common.name;
                    return typeof name === 'object' ? name[this.systemLanguage] || name.en : name;
                }
            }
        } catch {
            // no room then
        }
        return undefined;
    }

    /**
     * @param {Camera} camera - Camera
     * @returns {Promise<RecordResult | null>} Newest clip since the start, else the one of `lastVideo`
     */
    async _lastClip(camera) {
        const known = this.lastClips.get(camera.id);
        if (known) {
            return known;
        }
        const file = (await this.getStateAsync(`cameras.${camera.id}.lastVideo`))?.val;
        if (typeof file !== 'string' || !file) {
            return null;
        }
        const time = Number((await this.getStateAsync(`cameras.${camera.id}.lastVideoTime`))?.val) || 0;
        try {
            const stat = await fs.stat(file);
            const format = path.extname(file).slice(1) === 'gif' ? 'gif' : 'mp4';
            return {
                file,
                size: stat.size,
                format,
                duration: 0,
                pre: 0,
                extended: 0,
                fromBuffer: false,
                realDuration: null,
                camera: camera.name,
                time: time || stat.mtimeMs,
            };
        } catch {
            return null;
        }
    }

    /**
     * Profiles a script asks for: `profiles: 'Alex, Father'`, or the way of the versions before
     * 0.5, `telegram: true` with `recipients` (empty = every active profile).
     *
     * @param {{profiles?: unknown, telegram?: unknown, recipients?: unknown}} message - Message of the script
     * @returns {string[]} Names of the profiles, empty = none
     */
    _scriptProfiles(message) {
        if (message.profiles !== undefined) {
            return parseNames(message.profiles);
        }
        if (message.telegram !== true) {
            return [];
        }
        const names = parseNames(message.recipients);
        return names.length ? names : this.settings.profiles.map(p => p.name);
    }

    /**
     * Is called when adapter shuts down - callback has to be called under any circumstances!
     *
     * @param {() => void} callback - Callback function
     */
    onUnload(callback) {
        try {
            if (this.reachTimer) {
                this.clearInterval(this.reachTimer);
                this.reachTimer = undefined;
            }
            this.pulses.stop();
            if (this.scheduleTimer) {
                this.clearTimeout(this.scheduleTimer);
                this.scheduleTimer = undefined;
            }
            for (const live of this.livePictures) {
                live.stop();
            }
            this.livePictures = [];
            this.liveRunner?.stopAll();
            this.liveRunner = null;
            this.runner?.stopAll();
            for (const buffer of this.prebuffers.values()) {
                void buffer.stop();
            }
            this.prebuffers.clear();
            for (const timelapse of this.timelapses.values()) {
                timelapse.stop();
            }
            this.timelapses.clear();
            this.runner = null;
            this.recorder = null;
            void this.setState('info.connection', false, true);
        } catch (error) {
            this.log.error(`Error during unloading: ${error.message}`);
        } finally {
            callback();
        }
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    /**
     * @param {Partial<utils.AdapterOptions>} [options] - Adapter options
     */
    module.exports = options => new CamRecorder(options);
} else {
    // otherwise start the instance directly
    new CamRecorder();
}
