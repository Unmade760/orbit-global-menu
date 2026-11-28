import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {test, run, assert} from './lib/testlib.js';
import {importWithStubs, EXT_DIR} from './lib/stubbed.js';

function makeFakeWidget(init = {}) {
    const classes = new Set();
    const signals = new Map();
    let text = init?.text ?? '';
    const obj = {
        add_css_class: c => classes.add(c),
        remove_css_class: c => classes.delete(c),
        has_css_class: c => classes.has(c),
        get_text: () => text,
        set_text: t => {
            text = t;
            (signals.get('changed') ?? []).forEach(fn => fn());
        },
        connect: (sig, fn) => {
            if (!signals.has(sig))
                signals.set(sig, []);
            signals.get(sig).push(fn);
        },
        add: () => {},
        remove: () => {},
        add_row: () => {},
        add_suffix: () => {},
        set_child: () => {},
        set_sensitive: () => {},
        set_description: () => {},
        set_title: () => {},
        add_toast: t => {
            obj.toasts = obj.toasts || [];
            obj.toasts.push(t);
        },
        ...init,
    };
    return new Proxy(obj, {
        get: (target, prop) => (prop in target ? target[prop] : () => makeFakeWidget()),
    });
}

const stubSource = `
const makeFakeWidget = ${makeFakeWidget.toString()};
const Adw = new Proxy({
    ResponseAppearance: {SUGGESTED: 1},
}, {
    get: (target, prop) => {
        if (prop in target)
            return target[prop];
        return function (init) { return makeFakeWidget(init); };
    },
});
`;

const source = new TextDecoder().decode(
    GLib.file_get_contents(`${EXT_DIR}/prefsPages/editorPage.js`)[1])
    .replace("import Adw from 'gi://Adw';", stubSource);
const {EditorPage, buildRawMapping} = await importWithStubs('prefsPages/editorPage.js', {
    locals: {
        'prefsPages/editorPage.js': source,
        'prefsPages/shortcutCapture.js': 'export function captureShortcut() {}\n',
        'i18n.js': 'export const _ = s => `[${s}]`;\nexport const N_ = s => s;\nexport const ngettext = (a, b, n) => (n === 1 ? a : b);\n',
    },
});

const parts = {appId: 'vicinae', name: 'Vicinae', identifiers: ['vicinae'], menus: []};

test('a blank mapping keeps its blank flag when saved', () => {
    assert.deepEqual(buildRawMapping({...parts, blank: true}),
        {format: 1, app: 'vicinae', name: 'Vicinae', identifiers: ['vicinae'], menus: [], blank: true});
});

test('a mapping that was not blank gets no blank key', () => {
    assert.deepEqual(buildRawMapping({...parts, blank: false}),
        {format: 1, app: 'vicinae', name: 'Vicinae', identifiers: ['vicinae'], menus: []});
});

test('saving after clearing identifiers refuses write and keeps existing file', () => {
    const tmpDir = Gio.File.new_for_path(GLib.dir_make_tmp('gm-editor-test-XXXXXX'));
    const file = tmpDir.get_child('vicinae.json');
    const initial = JSON.stringify(buildRawMapping({...parts, blank: false}), null, 2);
    file.replace_contents(new TextEncoder().encode(initial), null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);

    let bumped = 0;
    let changed = 0;
    const editor = new EditorPage({
        window: {},
        appId: 'vicinae',
        mapping: {...parts},
        hasBuiltin: false,
        hasUserFile: true,
        userAppsDir: tmpDir,
        bumpRevision: () => { bumped++; },
        onChanged: () => { changed++; },
    });

    editor._identifiersRow.set_text('');
    editor._save();

    const [ok, contents] = file.load_contents(null);
    assert.ok(ok);
    assert.equal(new TextDecoder().decode(contents), initial);
    assert.equal(bumped, 0);
    assert.equal(changed, 0);
    assert.ok(editor._identifiersRow.has_css_class('error'));
    assert.equal(editor._toastOverlay.toasts?.length, 1);
    assert.ok(editor._toastOverlay.toasts[0].title.includes('[No usable identifiers]'));
});

test('saving with valid identifiers clears error and writes file', () => {
    const tmpDir = Gio.File.new_for_path(GLib.dir_make_tmp('gm-editor-test-XXXXXX'));
    let bumped = 0;
    let changed = 0;
    const editor = new EditorPage({
        window: {},
        appId: 'vicinae',
        mapping: {...parts},
        hasBuiltin: false,
        hasUserFile: false,
        userAppsDir: tmpDir,
        bumpRevision: () => { bumped++; },
        onChanged: () => { changed++; },
    });

    editor._identifiersRow.set_text('vicinae, custom-id');
    editor._save();

    const file = tmpDir.get_child('vicinae.json');
    assert.ok(file.query_exists(null));
    const [ok, contents] = file.load_contents(null);
    assert.ok(ok);
    const saved = JSON.parse(new TextDecoder().decode(contents));
    assert.deepEqual(saved.identifiers, ['vicinae', 'custom-id']);
    assert.equal(bumped, 1);
    assert.equal(changed, 1);
    assert.equal(editor._identifiersRow.has_css_class('error'), false);
});

await run();
