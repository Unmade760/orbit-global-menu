// Shortcut menu bar buttons across focus changes (shortcutMenu.js). The
// shell's panel is replaced by a recording double so the tests can see
// whether a focus change adds or destroys actors.

import {test, run, assert} from './lib/testlib.js';
import {importWithStubs} from './lib/stubbed.js';

const MENU_BAR_BUTTON_STUB = `
export class MenuBarButton {
    constructor(label) {
        this.label = label;
        this.visible = true;
        this.destroyed = false;
        this.items = null;
        this.menu = {
            closed: 0,
            close() { this.closed++; },
        };
        globalThis.gmTest.buttons.push(this);
    }
    setLabel(label) { this.label = label; }
    setItems(items) { this.items = items; }
    show() { this.visible = true; }
    hide() { this.visible = false; }
    destroy() { this.destroyed = true; }
}
`;
const PANEL_BAR_STUB = `
export function addBarButton(role, button, rank) {
    globalThis.gmTest.added.push({role, button, rank});
}
`;
const KEY_SYNTH_STUB = `
export function activateActionAfterMenu() {}
export function sendShortcutAfterMenu() {}
`;

const {ShortcutMenu} = await importWithStubs('shortcutMenu.js', {
    locals: {
        'menuBarButton.js': MENU_BAR_BUTTON_STUB,
        'panelBar.js': PANEL_BAR_STUB,
        'keySynth.js': KEY_SYNTH_STUB,
    },
});

function reset() {
    globalThis.gmTest = {buttons: [], added: []};
    return globalThis.gmTest;
}

const mapping = (app, ...labels) => ({
    app,
    menus: labels.map(label => ({label, items: [{label: `${label} item`}]})),
});

test('a mapping allocates one button per menu', () => {
    const t = reset();
    const menu = new ShortcutMenu('uuid', () => {});
    menu.setMapping(mapping('a', 'File', 'Edit', 'View'), null, {});
    try {
        assert.deepEqual(t.buttons.map(btn => btn.label), ['File', 'Edit', 'View']);
        assert.ok(t.buttons.every(btn => btn.visible));
        assert.equal(menu.hasMenus(), true);
        assert.equal(t.added.length, 3);
    } finally {
        menu.destroy();
    }
});

test('switching to an app with no mapping parks the buttons instead of removing them', () => {
    const t = reset();
    const menu = new ShortcutMenu('uuid', () => {});
    menu.setMapping(mapping('a', 'File', 'Edit'), null, {});
    const parked = [...t.buttons];
    try {
        menu.setMapping(null, null, {});
        assert.equal(menu.hasMenus(), false);
        assert.ok(t.buttons.every(btn => !btn.visible));
        assert.ok(t.buttons.every(btn => !btn.destroyed));
        assert.deepEqual(t.buttons, parked);
        assert.equal(t.added.length, 2);
    } finally {
        menu.destroy();
    }
});

test('a larger mapping reuses the parked buttons and only adds what is missing', () => {
    const t = reset();
    const menu = new ShortcutMenu('uuid', () => {});
    menu.setMapping(mapping('a', 'File', 'Edit'), null, {});
    const [file, edit] = t.buttons;
    try {
        menu.setMapping(mapping('b', 'File', 'Edit', 'View', 'Help'), null, {});
        assert.equal(t.buttons.length, 4);
        assert.equal(t.buttons[0], file);
        assert.equal(t.buttons[1], edit);
        assert.deepEqual(t.buttons.map(btn => btn.label), ['File', 'Edit', 'View', 'Help']);
        assert.ok(t.buttons.every(btn => btn.visible));
        assert.equal(t.added.length, 4);
        assert.ok(!t.buttons.some(btn => btn.destroyed));
    } finally {
        menu.destroy();
    }
});

test('a smaller mapping hides and closes the surplus buttons', () => {
    const t = reset();
    const menu = new ShortcutMenu('uuid', () => {});
    menu.setMapping(mapping('a', 'File', 'Edit', 'View'), null, {});
    const view = t.buttons[2];
    try {
        menu.setMapping(mapping('b', 'File'), null, {});
        assert.equal(menu.hasMenus(), true);
        assert.equal(view.visible, false);
        assert.ok(view.menu.closed > 0, 'the parked menu is closed');
        assert.ok(!view.destroyed);

        menu.setMapping(mapping('c', 'File', 'Edit', 'View'), null, {});
        assert.equal(view.visible, true, 'the same button comes back');
        assert.equal(t.buttons.length, 3);
    } finally {
        menu.destroy();
    }
});

test('clear destroys parked buttons and forgets the app menu', () => {
    const t = reset();
    const menu = new ShortcutMenu('uuid', () => {});
    menu.setMapping(mapping('a', 'File', 'Edit'), null, {});
    menu.setMapping(null, null, {});
    menu.clear();
    assert.ok(t.buttons.every(btn => btn.destroyed));
    assert.equal(menu.hasMenus(), false);
    assert.equal(menu.appMenuSource(), null);
    menu.destroy();
});

test('a folded menu is exposed with the app name and leaves no bar button', () => {
    const t = reset();
    const menu = new ShortcutMenu('uuid', () => {});
    const folded = {
        app: 'a',
        menus: [{label: 'App', items: [{label: 'About'}]}],
    };
    try {
        menu.setMapping(folded, 'App', {});
        assert.equal(t.buttons.length, 0);
        assert.equal(menu.hasMenus(), false);
        assert.equal(typeof menu.appMenuSource(), 'function');
    } finally {
        menu.destroy();
    }
});

await run();
