import GLib from 'gi://GLib';

import {test, run, assert} from './lib/testlib.js';
import {EXT_DIR, importWithStubs} from './lib/stubbed.js';

const state = globalThis.gmKeySynth = {meta: {is_wayland_compositor: () => true}};
const keys = [];
const device = {
    notify_keyval: (_time, key, action) => keys.push(['keysym', key, action]),
    notify_key: (_time, key, action) => keys.push(['keycode', key, action]),
};
const seat = {create_virtual_device: () => device};
const backend = {get_default_seat: () => seat};
globalThis.global = {
    context: {},
    stage: {context: {get_backend: () => backend}},
};

const [, bytes] = GLib.file_get_contents(`${EXT_DIR}/keySynth.js`);
const stubs = {
    locals: {
        'keySynth.js': new TextDecoder().decode(bytes)
            .replace("'gi://Clutter'", "'resource:///gm-test/Clutter.js'")
            .replace("'gi://Meta'", "'resource:///gm-test/Meta.js'"),
    },
    resources: {
        'resource:///gm-test/Clutter.js':
            'export default {InputDeviceType: {KEYBOARD_DEVICE: 0}, KeyState: {PRESSED: 1, RELEASED: 0}};',
        'resource:///gm-test/Meta.js': 'export default globalThis.gmKeySynth.meta;',
        'resource:///org/gnome/shell/ui/status/keyboard.js':
            'export function getInputSourceManager() { return globalThis.gmKeySynth; }',
    },
};
const {sendShortcut} = await importWithStubs('keySynth.js', stubs);

function send(xkbId, shortcut, sources = ['us', xkbId], dispatch = sendShortcut) {
    state.currentSource = xkbId ? {type: 'xkb', id: xkbId, xkbId} : null;
    state.inputSources = {...sources.map(id => ({type: 'xkb', id, xkbId: id}))};
    keys.length = 0;
    assert.ok(dispatch(shortcut));
    return keys;
}

function ctrlStroke(type, key) {
    return [['keysym', 0xffe3, 1], [type, key, 1], [type, key, 0], ['keysym', 0xffe3, 0]];
}

test('Russian Ctrl+O presses and releases the physical US O key', () => {
    assert.deepEqual(send('ru', '<Ctrl>o'), ctrlStroke('keycode', 24));
});

test('Russian Ctrl+0 uses the physical digit key', () => {
    assert.deepEqual(send('ru', '<Ctrl>0'), ctrlStroke('keycode', 11));
});

test('switching to a Latin source uses keysyms for the same shortcut', () => {
    for (const source of ['us', 'us+dvorak', 'fr', 'rs+latin', 'ru+cv_latin', null])
        assert.deepEqual(send(source, '<Ctrl>o'), ctrlStroke('keysym', 0x6f), source);
});

test('non-Latin variants and a second shortcut modifier use the physical key', () => {
    assert.deepEqual(send('us+rus', '<Ctrl><Shift>o'), [
        ['keysym', 0xffe3, 1], ['keysym', 0xffe1, 1], ['keycode', 24, 1], ['keycode', 24, 0],
        ['keysym', 0xffe1, 0], ['keysym', 0xffe3, 0],
    ]);
});

test('Russian Shift+O uses the physical US O key', () => {
    assert.deepEqual(send('ru', '<Shift>o'), [
        ['keysym', 0xffe1, 1], ['keycode', 24, 1], ['keycode', 24, 0], ['keysym', 0xffe1, 0],
    ]);
});

test('Russian plain text and named keys use keysyms', () => {
    assert.deepEqual(send('ru', 'o p'), [
        ['keysym', 0x6f, 1], ['keysym', 0x6f, 0], ['keysym', 0x70, 1], ['keysym', 0x70, 0],
    ]);
    assert.deepEqual(send('ru', '<Ctrl>Return'), ctrlStroke('keysym', 0xff0d));
});

test('gb before Russian uses the physical key', () => {
    assert.deepEqual(send('ru', '<Ctrl>o', ['gb', 'ru']), ctrlStroke('keycode', 24));
});

test('non-QWERTY Latin sources before Russian keep keysyms', () => {
    for (const latin of ['fr', 'de', 'us+dvorak']) {
        for (const key of ['a', 'o', 'w', 'y', 'z', '1'])
            assert.deepEqual(send('ru', `<Ctrl>${key}`, [latin, 'ru']), ctrlStroke('keysym', key.charCodeAt(0)), latin);
    }
});

test('only the first Latin source decides', () => {
    assert.deepEqual(send('ru', '<Ctrl>a', ['ru', 'fr', 'us']), ctrlStroke('keysym', 0x61));
    assert.deepEqual(send('ru', '<Ctrl>a', ['ru', 'us', 'fr']), ctrlStroke('keycode', 30));
});

test('Russian with no Latin source keeps keysyms', () => {
    assert.deepEqual(send('ru', '<Ctrl>o', ['ru']), ctrlStroke('keysym', 0x6f));
});

test('X11 keeps using keysyms with Russian active', async () => {
    state.meta = {is_wayland_compositor: () => false};
    const {sendShortcut: sendOnX11} = await importWithStubs('keySynth.js', stubs);
    assert.deepEqual(send('ru', '<Ctrl>o', undefined, sendOnX11), ctrlStroke('keysym', 0x6f));
});

test('a Wayland-only compositor uses the physical key without the backend check', async () => {
    state.meta = {};
    const {sendShortcut: sendOnWayland} = await importWithStubs('keySynth.js', stubs);
    assert.deepEqual(send('ru', '<Ctrl>o', undefined, sendOnWayland), ctrlStroke('keycode', 24));
});

await run();
