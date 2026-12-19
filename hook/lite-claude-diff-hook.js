#!/usr/bin/env node
/*
 * Lite Claude Diff — Claude Code hook.
 *
 * Registered for PreToolUse, PostToolUse and PostToolUseFailure.
 *
 * File tools (Write|Edit|MultiEdit), which name the file they change:
 *  - PreToolUse: saves the file content as it is *before* Claude touches it
 *    (only if no baseline exists yet, so the oldest unreviewed state is kept).
 *  - PostToolUse: drops the baseline if the tool did not actually change anything.
 *
 * Shell tools (Bash|PowerShell), which can change any file:
 *  - PreToolUse: snapshots the files of the project (git's view of it when there is one).
 *    Contents are cached, so only files changed since the last command are read again.
 *  - PostToolUse(Failure): records a baseline for each file the command changed,
 *    created or deleted.
 *
 * Installed once in ~/.claude/settings.json, so it applies to every project.
 * Baselines go to a single global store (default ~/.lite-claude-diff), keyed by
 * absolute file path; each VS Code window shows the ones inside its workspace.
 *
 * Usage: node lite-claude-diff-hook.js [storeDir]
 * The hook never blocks Claude: it always exits 0 and stays silent.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { execFileSync } = require('child_process');

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 5000;
const SHELL_TOOLS = ['Bash', 'PowerShell'];
/** Only used outside git repositories, where there is no .gitignore to rely on. */
const SKIPPED_DIRS = new Set(
    '.git node_modules dist build out target vendor venv .venv __pycache__ .next .cache'.split(' '),
);
const DAY_MS = 24 * 60 * 60 * 1000;

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (input += chunk));
process.stdin.on('end', () => {
    try {
        run(JSON.parse(input));
    } catch (_) {
        // never interfere with Claude Code
    }
    process.exit(0);
});

function run(evt) {
    const store = path.resolve(process.argv[2] || path.join(os.homedir(), '.lite-claude-diff'));
    if (SHELL_TOOLS.includes(evt.tool_name)) {
        return shell(evt, store);
    }
    const toolInput = evt.tool_input || {};
    let filePath = toolInput.file_path;
    if (typeof filePath !== 'string' || !filePath) {
        return;
    }
    const cwd = evt.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
    filePath = path.normalize(path.resolve(cwd, filePath));

    if (isInside(store, filePath)) {
        return;
    }
    const recordPath = recordPathOf(store, filePath);

    if (evt.hook_event_name !== 'PreToolUse') {
        return post(recordPath, filePath);
    }
    if (fs.existsSync(recordPath)) {
        return; // keep the original baseline until the user reviews it
    }
    const current = readFile(filePath);
    if (!current) {
        return; // unreadable / binary / too big
    }
    writeRecord(recordPath, filePath, current, true, evt);
}

function sha1(data) {
    return crypto.createHash('sha1').update(data).digest('hex');
}

function isInside(dir, filePath) {
    return filePath === dir || filePath.startsWith(dir + path.sep);
}

function recordPathOf(store, filePath) {
    return path.join(store, 'baselines', sha1(filePath) + '.json');
}

function writeRecord(recordPath, filePath, before, pending, evt) {
    fs.mkdirSync(path.dirname(recordPath), { recursive: true });
    writeAtomic(recordPath, {
        version: 1,
        filePath,
        existed: before.existed,
        content: before.content,
        pending,
        createdAt: new Date().toISOString(),
        tool: evt.tool_name,
        sessionId: evt.session_id,
    });
}

function post(recordPath, filePath) {
    if (!fs.existsSync(recordPath)) {
        return;
    }
    const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    if (!record.pending) {
        return;
    }
    const current = readFile(filePath);
    const unchanged = current && (record.existed ? current.existed && current.content === record.content : !current.existed);
    if (unchanged) {
        fs.unlinkSync(recordPath);
    } else {
        record.pending = false;
        writeAtomic(recordPath, record);
    }
}

// ---- Shell commands ----------------------------------------------------------------

function shell(evt, store) {
    const root = path.resolve(process.env.CLAUDE_PROJECT_DIR || evt.cwd || process.cwd());
    if (root === os.homedir() || root === path.parse(root).root || isInside(store, root)) {
        return; // too broad to snapshot
    }
    const call = sha1(`${evt.session_id}\0${evt.tool_use_id || JSON.stringify(evt.tool_input)}`);
    const snapshotPath = path.join(store, 'snapshots', call + '.json');

    if (evt.hook_event_name === 'PreToolUse') {
        takeSnapshot(store, root, snapshotPath);
        prune(store);
        return;
    }
    const snapshot = readJson(snapshotPath);
    if (snapshot) {
        fs.rmSync(snapshotPath, { force: true });
        recordChanges(evt, store, snapshot);
    }
}

function takeSnapshot(store, root, snapshotPath) {
    const startedAt = Date.now();
    const indexPath = path.join(store, 'index', sha1(root) + '.json');
    const previous = new Map((readJson(indexPath) || {}).files || []);
    const { names, truncated } = listFiles(root, store);
    const files = [];
    for (const name of names) {
        const file = path.join(root, name);
        const stat = statOf(file);
        if (stat === null) {
            continue; // does not exist
        }
        if (!stat || !stat.isFile()) {
            files.push([name, {}]); // present but its content cannot be restored
            continue;
        }
        const known = previous.get(name);
        if (known && sameStat(known, stat) && (!known.h || fs.existsSync(blobPath(store, known.h)))) {
            files.push([name, known]);
            continue;
        }
        files.push([name, { m: stat.mtimeMs, c: stat.ctimeMs, s: stat.size, h: saveBlob(store, file) }]);
    }
    const snapshot = { root, files, truncated, startedAt, head: git(root, ['rev-parse', 'HEAD']) };
    for (const [target, data] of [
        [indexPath, { files }],
        [snapshotPath, snapshot],
    ]) {
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        writeAtomic(target, data);
    }
}

function recordChanges(evt, store, snapshot) {
    const { root } = snapshot;
    const before = new Map(snapshot.files);
    const { names } = listFiles(root, store);

    // A command that moves HEAD (commit, checkout, pull...) leaves files identical to the new
    // commit: those are git's doing or already committed, so there is nothing to review.
    let uncommitted;
    if (git(root, ['rev-parse', 'HEAD']) !== snapshot.head) {
        const changed = git(root, ['diff', '--name-only', '--relative', '-z', 'HEAD']) || '';
        const untracked = git(root, ['ls-files', '-o', '--exclude-standard', '-z']) || '';
        uncommitted = new Set((changed + '\0' + untracked).split('\0').filter(Boolean));
    }
    const record = (name, previous) => {
        const file = path.join(root, name);
        const recordPath = recordPathOf(store, file);
        if ((!uncommitted || uncommitted.has(name)) && !fs.existsSync(recordPath)) {
            writeRecord(recordPath, file, previous, false, evt);
        }
    };

    let ignoreRulesChanged = names.some((n) => path.basename(n) === '.gitignore' && !before.has(n));
    for (const [name, entry] of before) {
        const file = path.join(root, name);
        const stat = statOf(file);
        if (stat === undefined || (stat && sameStat(entry, stat))) {
            continue;
        }
        const current = stat ? readFile(file) : { existed: false, content: '' };
        const content = entry.h ? readBlob(store, entry.h) : null;
        if (!current || content === null || (current.existed && current.content === content)) {
            continue;
        }
        ignoreRulesChanged = ignoreRulesChanged || path.basename(name) === '.gitignore';
        record(name, { existed: true, content });
    }
    if (snapshot.truncated) {
        return; // files beyond the limit would look newly created
    }
    for (const name of names) {
        if (before.has(name)) {
            continue;
        }
        const file = path.join(root, name);
        const stat = statOf(file);
        // Un-ignoring a file makes it show up: do not mistake it for a new one, rejecting would delete it.
        if (!stat || !stat.isFile() || (ignoreRulesChanged && stat.ctimeMs < snapshot.startedAt - 2000)) {
            continue;
        }
        if (readFile(file)) {
            record(name, { existed: false, content: '' });
        }
    }
}

/** @returns {{names: string[], truncated: boolean}} paths relative to `root` */
function listFiles(root, store) {
    const names = new Set();
    let truncated = false;
    const add = (name) => {
        const file = path.join(root, name);
        if (names.size >= MAX_FILES) {
            truncated = true;
        } else if (!isInside(store, file)) {
            names.add(name);
        }
    };
    const walk = (dir) => {
        let entries = [];
        try {
            entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
        } catch (_) {
            return;
        }
        for (const entry of entries) {
            if (truncated) {
                return;
            }
            const name = dir ? `${dir}/${entry.name}` : entry.name;
            if (!entry.isDirectory()) {
                add(name);
            } else if (!SKIPPED_DIRS.has(entry.name)) {
                walk(name);
            }
        }
    };
    const listed = (git(root, ['ls-files', '-co', '--exclude-standard', '-z']) || '').split('\0').filter(Boolean);
    for (const name of listed) {
        if (name.endsWith('/')) {
            walk(name.slice(0, -1)); // nested repository
        } else {
            add(name);
        }
    }
    if (!listed.length) {
        walk('');
    }
    return { names: [...names], truncated };
}

/** @returns {string | null} */
function git(cwd, args) {
    try {
        return execFileSync('git', args, {
            cwd,
            encoding: 'utf8',
            maxBuffer: 64 * 1024 * 1024,
            stdio: ['ignore', 'pipe', 'ignore'],
            env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
            windowsHide: true,
        });
    } catch (_) {
        return null;
    }
}

/** @returns the stat, `null` if the file does not exist, `undefined` if it cannot be told. */
function statOf(file) {
    try {
        return fs.lstatSync(file);
    } catch (err) {
        return err.code === 'ENOENT' || err.code === 'ENOTDIR' ? null : undefined;
    }
}

function sameStat(entry, stat) {
    return entry.m === stat.mtimeMs && entry.c === stat.ctimeMs && entry.s === stat.size;
}

function blobPath(store, hash) {
    return path.join(store, 'blobs', hash);
}

/** Caches the content of a text file. @returns {string | null} its hash */
function saveBlob(store, file) {
    const current = readFile(file);
    if (!current || !current.existed) {
        return null;
    }
    const hash = sha1(current.content);
    const target = blobPath(store, hash);
    if (!fs.existsSync(target)) {
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        const tmp = `${target}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, current.content, { mode: 0o600 });
        fs.renameSync(tmp, target);
    }
    return hash;
}

function readBlob(store, hash) {
    try {
        return fs.readFileSync(blobPath(store, hash), 'utf8');
    } catch (_) {
        return null;
    }
}

function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (_) {
        return null;
    }
}

/** Once a day: drops leftover snapshots, stale project caches and the contents nothing refers to. */
function prune(store) {
    const marker = path.join(store, '.pruned');
    const age = (file) => {
        try {
            return Date.now() - fs.statSync(file).mtimeMs;
        } catch (_) {
            return Infinity;
        }
    };
    if (age(marker) < DAY_MS) {
        return;
    }
    fs.writeFileSync(marker, '');
    const used = new Set();
    for (const [dir, maxAge] of [
        ['snapshots', DAY_MS],
        ['index', 30 * DAY_MS],
    ]) {
        for (const name of list(path.join(store, dir))) {
            const file = path.join(store, dir, name);
            if (age(file) > maxAge) {
                fs.rmSync(file, { force: true });
            } else {
                ((readJson(file) || {}).files || []).forEach(([, entry]) => used.add(entry.h));
            }
        }
    }
    for (const name of list(path.join(store, 'blobs'))) {
        const file = blobPath(store, name);
        // Recent blobs may belong to a snapshot another session is still writing.
        if (!used.has(name) && age(file) > DAY_MS / 24) {
            fs.rmSync(file, { force: true });
        }
    }
}

function list(dir) {
    try {
        return fs.readdirSync(dir);
    } catch (_) {
        return [];
    }
}

// ---- Shared ------------------------------------------------------------------------

/** @returns {{existed: boolean, content: string} | null} */
function readFile(filePath) {
    try {
        const stat = fs.statSync(filePath);
        if (!stat.isFile() || stat.size > MAX_BYTES) {
            return null;
        }
        const bytes = fs.readFileSync(filePath);
        const content = bytes.toString('utf8');
        // Binary or not UTF-8: restoring it from text would corrupt it.
        if (content.includes('\u0000') || !Buffer.from(content).equals(bytes)) {
            return null;
        }
        return { existed: true, content };
    } catch (err) {
        return err && err.code === 'ENOENT' ? { existed: false, content: '' } : null;
    }
}

function writeAtomic(target, data) {
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, target);
}
