import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { hookStatus, installHook } from '../hookSettings';

const HOOK = path.join(__dirname, '..', '..', 'hook', 'lite-claude-diff-hook.js');

type Baseline = [name: string, existed: boolean, content: string];

/** Runs `change` between the Pre and Post hooks of a Bash call, and returns the recorded baselines. */
function shellCall(root: string, store: string, change: () => void, post = 'PostToolUse'): Baseline[] {
    const fire = (hook_event_name: string) =>
        execFileSync(process.execPath, [HOOK, store], {
            input: JSON.stringify({ hook_event_name, tool_name: 'Bash', tool_use_id: 't', session_id: 's', cwd: root }),
            env: { ...process.env, CLAUDE_PROJECT_DIR: root },
        });
    fire('PreToolUse');
    change();
    fire(post);
    const dir = path.join(store, 'baselines');
    const records = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    const result = records.map((n): Baseline => {
        const r = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
        return [path.relative(root, r.filePath).replace(/\\/g, '/'), r.existed, r.content];
    });
    fs.rmSync(dir, { recursive: true, force: true });
    return result.sort((a, b) => a[0].localeCompare(b[0]));
}

function project(useGit: boolean) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lcd-'));
    const root = path.join(base, 'project');
    const store = path.join(base, 'store');
    const write = (name: string, content: string | Buffer) => {
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        fs.writeFileSync(path.join(root, name), content);
    };
    const git = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args], {
            cwd: root,
            stdio: 'ignore',
        });
    write('a.txt', 'a\n');
    write('src/b.txt', 'b\n');
    write('src/é c.txt', 'c\n');
    write('image.bin', Buffer.from([0, 1, 2]));
    write('.gitignore', 'ignored.txt\nnode_modules/\n');
    write('ignored.txt', 'secret\n');
    if (useGit) {
        git('init', '-q');
        git('add', '-A');
        git('commit', '-qm', 'init');
    }
    return { base, root, store, write, git };
}

for (const useGit of [true, false]) {
    test(`shell changes are recorded (${useGit ? 'git' : 'no git'})`, () => {
        const p = project(useGit);
        const changes = shellCall(p.root, p.store, () => {
            p.write('a.txt', 'changed\n');
            fs.rmSync(path.join(p.root, 'src'), { recursive: true });
            p.write('new/d.txt', 'd\n');
            p.write('image.bin', Buffer.from([0, 9]));
            p.write('node_modules/x.js', 'x\n');
        });
        assert.deepEqual(changes, [
            ['a.txt', true, 'a\n'],
            ['new/d.txt', false, ''],
            ['src/b.txt', true, 'b\n'],
            ['src/é c.txt', true, 'c\n'],
        ]);
        // Nothing changed: nothing to record. Then a second change diffs against the latest content.
        assert.deepEqual(shellCall(p.root, p.store, () => {}), []);
        assert.deepEqual(
            shellCall(p.root, p.store, () => p.write('a.txt', 'again\n'), 'PostToolUseFailure'),
            [['a.txt', true, 'changed\n']],
        );
        fs.rmSync(p.base, { recursive: true, force: true });
    });
}

test('git operations and un-ignored files are not reported', () => {
    const p = project(true);
    // Older than the hook's margin for telling a new file from a newly un-ignored one.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500);
    assert.deepEqual(
        shellCall(p.root, p.store, () => {
            p.write('a.txt', 'committed\n');
            p.git('commit', '-qam', 'change');
        }),
        [],
    );
    assert.deepEqual(shellCall(p.root, p.store, () => p.git('checkout', '-q', 'HEAD~1')), []);
    assert.deepEqual(shellCall(p.root, p.store, () => p.write('.gitignore', 'node_modules/\n')), [
        ['.gitignore', true, 'ignored.txt\nnode_modules/\n'],
    ]);
    fs.rmSync(p.base, { recursive: true, force: true });
});

test('a hook installed by an older version is detected as outdated', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcd-'));
    const file = path.join(dir, 'settings.json');
    const command = 'node lite-claude-diff-hook.js';
    const group = [{ matcher: 'Write|Edit|MultiEdit', hooks: [{ type: 'command', command }] }];
    fs.writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: group, PostToolUse: group } }));
    assert.equal(hookStatus(command, file), 'outdated');
    installHook(command, file);
    assert.equal(hookStatus(command, file), 'installed');
    fs.rmSync(dir, { recursive: true, force: true });
});
