'use strict';

const { STANDARD_COMMANDS } = require('./standard');

/**
 * Answer to the message `help`: what an AI agent such as ioBroker.pi-agent needs to
 * use the commands of this adapter. English on purpose: it is read by a language model, which answers the user in the
 * user's language.
 */
const HELP = `cam-recorder records clips (mp4 or gif) and snapshots (jpg) of IP cameras (RTSP/HTTP) with ffmpeg and sends them through the profiles of its tab Send (Telegram, email, Pushover …).

Commands (sendTo cam-recorder.<n>, the answer comes in the callback):
- help: this text.
- listCameras: [{value, label}] with the names of the active cameras. Reads only.
- listProfiles: [{value, label}] with the names of the active send profiles. Reads only.
- snapshot {camera, width?, live?, profiles?}: takes a picture now. camera = name as in listCameras (also a plain string message). width in pixels (0 = original); live: true takes it from the camera and not from the pre-recording. Answer: {file, size, format: "jpg", time, …} or {error}.
- record {camera, duration?, pre?, format?, width?, fps?, profiles?}: records a clip now and answers when it is finished (duration seconds after now, 1-60, default from the settings; pre = seconds before now from the pre-recording; format "mp4" or "gif"). Answer: {file, size, format, duration, time, …} or {error}. It takes as long as the clip, plus a few seconds.
- report {send?}: the daily report of the AI checks since the last report, written by pi-agent (only when the report is on, tab AI check). send: false only builds the text, nothing is sent or removed; without it the report goes out through its profiles now, like at its set time. Answer: {text}, empty when no checked event waits.
- timelapse {camera} (or the camera name as message): builds the timelapse video of the camera from the frames gathered so far. Answer: {file, …}, or {error} when fewer than two frames wait.

Shared commands of ioBroker adapters (catalog of ioBroker.assistant, family camera); they never send anything, a picture comes back as base64 and a video only as a file of the ioBroker file storage (a messenger sends it as iobfile://<file>):
- camera.getCameras: {cameras: [{id, name, room?, online?}]}. Reads only.
- camera.snapshot {camera, width?, height?, fileName?}: the current picture as {data (base64 jpg), contentType, time}; with fileName it is stored below cam-recorder.<n>.storage and the answer is {file: "cam-recorder.<n>.storage/<fileName>", contentType}. height is ignored, the picture keeps its proportions. Does not wake anything, the camera must be online.
- camera.record {camera, seconds?, preSeconds?}: records an mp4 clip now (seconds after now, preSeconds from the pre-recording). Answer when done: {file: "cam-recorder.<n>.storage/<camera>.mp4", contentType, seconds, time}; a clip longer than about 10 s answers {ok: true, pending: true} at once, fetch it later with camera.getClip.
- camera.getClip {camera?}: the newest clip (of the camera, or of all), as with camera.record. Clips of single events (id) are not kept.
Errors: {error, reason} with NOT_FOUND or AMBIGUOUS (plus candidates), NOT_CONNECTED (camera offline), BAD_REQUEST, NOT_SUPPORTED. camera = id or name, case does not matter.

profiles = names of send profiles ("Alex, Family" or an array); without it nothing is sent, the file only lands in the storage folder. A profile with criteria of the tab AI check ("a person") follows its AI mode (tab Send): by default it gets the files as always and an extra message when an AI agent finds a criterion in a snapshot; set to "only on a match" it gets the files only then, set to "wait" it gets one message with the description after the check. When a check ran, the answer has "description" with what the agent saw.

States per camera (cam-recorder.<n>.cameras.<id>.): record, snapshot, timelapse (buttons, write true), lastVideo, lastSnapshot, lastTimelapse (paths), status (idle, recording, snapshot, error), lastError, reachable (camera online: its online state, UniFi Protect, or it answers on the network), description (last text of the AI check), prebuffer.

Schedule per camera (cam-recorder.<n>.cameras.<id>.schedule.), write the states (ack false), the adapter checks and applies them at once: enabled (true/false, the main switch), interval (every N minutes counted from midnight, 0 = off, 30 = at :00 and :30), from and to ("HH:MM", the interval runs only between them, also over midnight like 22:00 to 06:00; both empty = all day), cron (five fields "minute hour day month weekday", e.g. "0 7,19 * * *" = 7:00 and 19:00, "*/15 * * * 1-5" = every 15 min on weekdays; empty = off), action (snapshot, record or both), profiles (names of send profiles, empty = only saved), aiOnly (true = the files are always saved but sent only to profiles whose criterion of the AI check the agent finds in the snapshot, with the match message; good against a message every few minutes), onlyIfState, onlyIfOp (eq, ne, gt, lt) and onlyIfValue (run only while that state meets the condition, e.g. 0_userdata.0.away eq true; empty state = always). next (read only) is the time of the next run in ms, 0 = none; check it after a change. A wrong value is reported in the log and that part does not run. Each run works like a trigger: files, profiles and the AI check.

Report: cam-recorder.<n>.report.send (button) sends it now, report.text is the last one, report.lastTime when it went out.

How to talk to the user:
- If the user did not name a camera and there are several, call listCameras and ask which one; never guess.
- Send a file only through profiles the user named; if unsure, call listProfiles and ask.
- record and snapshot write files and can send messages: say what you will do before, and tell the user the file name or what was sent after.
- A reachable false camera cannot record; tell the user instead of retrying.
- Before switching a schedule on, tell the user how often it will send messages.`;

/**
 * Every command of onMessage for the help standard of ioBroker (`common.supportedMessages.help`): write = it changes
 * something or sends something (files, messages), false = it only reads.
 *
 * Commands of the shared catalog carry `standard` (`camera.snapshot` …).
 *
 * @type {Array<{command: string, write: boolean, standard?: string}>}
 */
const COMMANDS = [
    { command: 'help', write: false },
    { command: 'listCameras', write: false },
    { command: 'listProfiles', write: false },
    { command: 'testRemote', write: false },
    { command: 'snapshot', write: true },
    { command: 'record', write: true },
    { command: 'report', write: true },
    { command: 'timelapse', write: true },
    ...STANDARD_COMMANDS,
];

/**
 * @returns {{help: string, commands: Array<{command: string, write: boolean, standard?: string}>}} Answer to the message `help`
 */
function helpAnswer() {
    return { help: HELP, commands: COMMANDS.map(c => ({ ...c })) };
}

module.exports = { HELP, COMMANDS, helpAnswer };
