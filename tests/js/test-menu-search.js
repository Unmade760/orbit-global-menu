import GLib from 'gi://GLib';

import {test, run, assert} from './lib/testlib.js';
import {EXT_DIR, importWithStubs} from './lib/stubbed.js';

const {buildIndex, search, MAX_RESULTS} = await import(`file://${EXT_DIR}/searchIndex.js`);

const act = () => {};

const MENUS = [
    {label: 'File', children: [
        {label: 'New', accel: '<Ctrl>n', onActivate: act},
        {separator: true},
        {label: 'Open Recent', children: [
            {label: 'blur-notes.txt', onActivate: act},
        ]},
        {label: 'Print', enabled: false, onActivate: act},
        {label: 'Header only'},
    ]},
    {label: 'Filters', children: [
        {label: 'Blur', children: [
            {label: 'Gaussian Blur', onActivate: act},
            {label: 'Motion Blur', accel: '<Shift><Ctrl>m', onActivate: act},
        ]},
        {label: 'Disabled', enabled: false, children: [
            {label: 'Hidden Blur', onActivate: act},
        ]},
        {label: 'Distorts', children: [
            {label: 'Ripple', onActivate: act},
        ]},
    ]},
];

const labels = results => results.map(e => e.label);

test('flattening keeps only enabled leaf items with an activation', () => {
    const entries = buildIndex(MENUS);
    assert.deepEqual(labels(entries), ['New', 'blur-notes.txt', 'Gaussian Blur', 'Motion Blur', 'Ripple']);
});

test('paths hold the display labels supplied by the provider', () => {
    const entries = buildIndex(MENUS);
    assert.deepEqual(entries[1].path, ['File', 'Open Recent']);
    assert.deepEqual(entries[2].path, ['Filters', 'Blur']);
    assert.equal(entries[0].accel, '<Ctrl>n');
    assert.equal(entries[2].accel, null);
});

test('an empty or blank query finds nothing', () => {
    const entries = buildIndex(MENUS);
    assert.deepEqual(search(entries, ''), []);
    assert.deepEqual(search(entries, '   '), []);
});

test('matching is case-insensitive across labels and paths', () => {
    const entries = buildIndex(MENUS);
    assert.deepEqual(labels(search(entries, 'GAUSS')), ['Gaussian Blur']);
    assert.deepEqual(labels(search(entries, 'n_ew')), []);
    assert.deepEqual(labels(search(entries, 'recent')), ['blur-notes.txt']);
});

test('disabled roots hide their whole branch and only actionable leaves enter the index', () => {
    const entries = buildIndex([
        {label: 'Disabled', enabled: false, children: [{label: 'Hidden', onActivate: act}]},
        {label: 'Root', children: [
            {label: 'Unloaded', submenu: true, onActivate: act},
            {label: 'Empty', children: [], onActivate: act},
            {label: 'Placeholder', action: false, onActivate: act},
            {label: 'Command', action: true, onActivate: act},
        ]},
        {label: 'Top-level action', action: true, onActivate: act},
    ]);
    assert.deepEqual(labels(entries), ['Command', 'Top-level action']);
    assert.equal(entries[0].onActivate, act);
    assert.deepEqual(entries[1].path, []);
});

test('literal single and double underscores survive in labels and paths', () => {
    const entries = buildIndex([
        {label: 'App__Name', children: [{label: 'Open_Recent', onActivate: act}]},
    ]);
    assert.deepEqual(entries[0].path, ['App__Name']);
    assert.deepEqual(labels(search(entries, 'APP__NAME OPEN_RECENT')), ['Open_Recent']);
    assert.deepEqual(search(entries, 'App_Name'), []);
    assert.deepEqual(search(entries, 'OpenRecent'), []);
});

test('matching uses Unicode case folding and canonical equivalence', () => {
    const entries = buildIndex([
        {label: 'Café', children: [{label: 'Straße ΟΣ', onActivate: act}]},
    ]);
    assert.deepEqual(labels(search(entries, 'CAFE\u0301 STRASSE οσ')), ['Straße ΟΣ']);
    assert.deepEqual(labels(search(entries, 'ος')), ['Straße ΟΣ']);
});

test('every word must appear in the label or the path', () => {
    const entries = buildIndex(MENUS);
    assert.deepEqual(labels(search(entries, 'filters ripple')), ['Ripple']);
    assert.deepEqual(labels(search(entries, 'blur ripple')), []);
    assert.deepEqual(labels(search(entries, 'motion blur')), ['Motion Blur']);
});

test('label matches rank above path-only matches, then menu order', () => {
    const entries = buildIndex(MENUS);
    assert.deepEqual(labels(search(entries, 'blur')),
        ['blur-notes.txt', 'Gaussian Blur', 'Motion Blur']);
    assert.deepEqual(labels(search(entries, 'filters')),
        ['Gaussian Blur', 'Motion Blur', 'Ripple']);
    const ranked = buildIndex([
        {label: 'Edit', children: [{label: 'Edit Paste', onActivate: act}]},
        {label: 'Paste', children: [{label: 'Special', onActivate: act}]},
        {label: 'View', children: [{label: 'Paste As', onActivate: act}]},
    ]);
    assert.deepEqual(labels(search(ranked, 'paste')), ['Edit Paste', 'Paste As', 'Special']);
});

test('results are capped', () => {
    const many = [{label: 'Big', children: Array.from({length: 3000}, (_v, i) => ({label: `Item ${i}`, onActivate: act}))}];
    const entries = buildIndex(many);
    assert.equal(entries.length, 3000);
    const results = search(entries, 'item');
    assert.equal(results.length, MAX_RESULTS);
    assert.equal(results[0].label, 'Item 0');
    assert.equal(search(entries, 'big', 5).length, 5);
});

test('a large tree builds and searches quickly', () => {
    const tree = Array.from({length: 20}, (_m, m) => ({
        label: `Menu ${m}`,
        children: Array.from({length: 10}, (_s, s) => ({
            label: `Sub ${s}`,
            children: Array.from({length: 20}, (_i, i) => ({label: `Command ${m} ${s} ${i}`, onActivate: act})),
        })),
    }));
    const start = Date.now();
    const entries = buildIndex(tree);
    for (const query of ['c', 'co', 'com', 'command 7', 'sub 3 command 1', 'zzz'])
        search(entries, query);
    assert.equal(entries.length, 4000);
    assert.ok(Date.now() - start < 500, 'index and six searches over 4000 items took too long');
});

test('delayed shortcut sends and action fallbacks recheck whether dispatch is safe', async () => {
    const [, bytes] = GLib.file_get_contents(`${EXT_DIR}/keySynth.js`);
    const keySynth = await importWithStubs('keySynth.js', {
        locals: {
            'keySynth.js': new TextDecoder().decode(bytes)
                .replace("'gi://Clutter'", "'resource:///gm-test/Clutter.js'")
                .replace("'gi://Gio'", "'resource:///gm-test/Gio.js'"),
        },
        resources: {
            'resource:///gm-test/Clutter.js':
                'export default {InputDeviceType: {KEYBOARD_DEVICE: 0}, KeyState: {PRESSED: 1, RELEASED: 0}};',
            'resource:///gm-test/Gio.js': `
export default {
    DBus: {session: {call: (...args) => globalThis.gmSearchCalls.push(args.at(-1))}},
    DBusCallFlags: {NONE: 0},
};
`,
        },
    });
    const calls = globalThis.gmSearchCalls = [];
    const keys = [];
    const window = {gtk_unique_bus_name: ':1.42', gtk_application_object_path: '/org/example/App'};
    const device = {
        notify_keyval: (_time, key, state) => keys.push([key, state]),
        run_dispose() {},
    };
    globalThis.global = {
        display: {get_focus_window: () => window},
        stage: {context: {get_backend: () => ({get_default_seat: () => ({create_virtual_device: () => device})})}},
    };
    const waitForDispatch = () => new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 130, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
    let allowed = true;
    const canActivate = () => allowed;
    keySynth.sendShortcutAfterMenu('space', canActivate);
    keySynth.activateActionAfterMenu('test', undefined, 'space', canActivate);
    allowed = false;
    await waitForDispatch();
    assert.deepEqual(keys, []);
    assert.equal(calls.length, 0);

    allowed = true;
    keySynth.activateActionAfterMenu('test', undefined, 'space', canActivate);
    keySynth.activateActionAfterMenu('test', undefined, 'space', canActivate);
    await waitForDispatch();
    assert.equal(calls.length, 2);
    const refused = {call_finish() { throw new Error('action refused'); }};
    allowed = false;
    calls[0](refused, null);
    assert.deepEqual(keys, []);
    allowed = true;
    calls[1](refused, null);
    assert.deepEqual(keys, [[32, 1], [32, 0]]);
    keySynth.cancelPendingShortcuts();
});

await run();
