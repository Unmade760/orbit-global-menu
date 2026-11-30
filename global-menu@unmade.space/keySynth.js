
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {parseAccelerator} from './accelerator.js';

let getInputSourceManager;
if (globalThis.global?.context) {
	const {default: Meta} = await import('gi://Meta');
	if (Meta.is_wayland_compositor?.() !== false)
		({getInputSourceManager} = await import('resource:///org/gnome/shell/ui/status/keyboard.js'));
}

const NON_LATIN_LAYOUTS = new Set([
	'af', 'am', 'ara', 'bd', 'bg', 'brai', 'bt', 'by', 'eg', 'et', 'ge', 'gn', 'gr', 'il',
	'in', 'iq', 'ir', 'kg', 'kh', 'kz', 'la', 'lk', 'ma', 'mk', 'mn', 'mv', 'my', 'np',
	'pk', 'rs', 'ru', 'sy', 'th', 'tj', 'tz', 'ua', 'uz',
]);
const LATIN_VARIANTS = new Set([
	'by+latin', 'in+eng', 'in+iipa', 'in+mara',
	'iq+ku', 'iq+ku_alt', 'iq+ku_ara', 'iq+ku_f', 'ir+ku', 'ir+ku_alt', 'ir+ku_ara', 'ir+ku_f',
	'kz+latin', 'lk+us', 'ma+french', 'ma+rif',
	'rs+latin', 'rs+latinalternatequotes', 'rs+latinunicode', 'rs+latinunicodeyz', 'rs+latinyz',
	'ru+cv_latin', 'ru+ruchey_en', 'sy+ku', 'sy+ku_alt', 'sy+ku_f',
	'ua+crh', 'ua+crh_alt', 'ua+crh_f', 'uz+latin',
]);
const NON_LATIN_VARIANTS = new Set([
	'az+cyrillic', 'br+rus', 'ca+ike', 'cn+mon_trad', 'cn+mon_trad_todo', 'cn+mon_trad_xibe',
	'cn+mon_trad_manchu', 'cn+mon_trad_galik', 'cn+mon_todo_galik', 'cn+mon_manchu_galik',
	'cn+tib', 'cn+tib_asciinum', 'cn+ug', 'de+ru', 'dz+ar', 'dz+ber', 'fr+geo',
	'ie+ogam', 'id+javanese', 'id+melayu-phonetic', 'id+melayu-phoneticx', 'id+pegon-phonetic',
	'it+geo', 'jp+kana', 'jp+mac', 'lv+modern-cyr', 'me+cyrillic', 'me+cyrillicyz', 'me+cyrillicalternatequotes',
	'mm+mnw-a1', 'mm+zawgyi', 'mm+zgt', 'ph+capewell-dvorak-bay', 'ph+capewell-qwerf2k6-bay',
	'ph+colemak-bay', 'ph+dvorak-bay', 'ph+qwerty-bay', 'pl+ru_phonetic_dvorak',
	'se+rus', 'se+swl', 'us+chr', 'us+rus',
]);

// apps read the keycode through the first latin source
// so us keycodes are only safe when its letters and digits sit where us puts them
const QWERTY_SOURCES = new Set([
	'al+plisi', 'au', 'ba+us', 'br', 'br+nodeadkeys', 'br+thinkpad', 'br+thinkpad_nodeadkeys',
	'bw', 'by+latin', 'ca', 'ca+eng', 'ca+fr-legacy', 'ca+multix', 'cm', 'cm+qwerty', 'cn',
	'cn+altgr-pinyin', 'de+dsb', 'de+qwerty', 'de+us', 'dk', 'dk+mac', 'dk+mac_nodeadkeys',
	'dk+nodeadkeys', 'dk+winkeys', 'dz+qwerty-gb-deadkeys', 'dz+qwerty-us-deadkeys', 'ee',
	'ee+nodeadkeys', 'ee+us', 'es', 'es+ast', 'es+cat', 'es+deadtilde', 'es+nodeadkeys',
	'es+winkeys', 'fi', 'fi+classic', 'fi+mac', 'fi+nodeadkeys', 'fi+winkeys', 'fo',
	'fo+nodeadkeys', 'fr+us', 'gb', 'gb+extd', 'gb+gla', 'gb+intl', 'gb+mac', 'gb+mac_intl',
	'gb+pl', 'gh', 'gh+generic', 'hr+us', 'id', 'ie', 'ie+CloGaelach', 'ie+UnicodeExpert',
	'ie+ogam_is434', 'in+eng', 'iq+ku', 'iq+ku_alt', 'ir+ku', 'ir+ku_alt', 'is', 'is+mac',
	'is+mac_legacy', 'it', 'it+fur', 'it+ibm', 'it+nodeadkeys', 'it+scn', 'it+us', 'it+winkeys',
	'jp', 'jp+OADG109A', 'ke', 'kr', 'kr+kr104', 'latam', 'latam+deadtilde', 'latam+nodeadkeys',
	'lt+us', 'lv', 'lv+apostrophe', 'lv+tilde', 'ma+rif', 'md', 'me+latinyz', 'ml+us-intl',
	'ml+us-mac', 'mt', 'mt+alt-gb', 'mt+alt-us', 'mt+us', 'ng', 'nl', 'nl+mac', 'nl+std', 'nl+us',
	'no', 'no+mac', 'no+mac_nodeadkeys', 'no+nodeadkeys', 'no+winkeys', 'nz', 'nz+mao', 'ph', 'pl',
	'pl+csb', 'pl+legacy', 'pl+szl', 'pt', 'pt+mac', 'pt+mac_nodeadkeys', 'pt+nodeadkeys', 'ro',
	'ro+std', 'rs+latinyz', 'ru+cv_latin', 'ru+ruchey_en', 'se', 'se+mac', 'se+nodeadkeys',
	'se+us', 'si+us', 'sy+ku', 'sy+ku_alt', 'tm+alt', 'tr+alt', 'tr+ku', 'tr+ku_alt', 'tw',
	'tw+indigenous', 'tw+saisiyat', 'ua+crh_alt', 'us', 'us+alt-intl', 'us+altgr-intl', 'us+euro',
	'us+haw', 'us+hbs', 'us+intl', 'us+mac', 'us+mac-iso', 'us+olpc2', 'us+symbolic', 'uz+latin',
	'vn+us', 'za',
]);

const isNonLatin = id => NON_LATIN_VARIANTS.has(id) ||
	(NON_LATIN_LAYOUTS.has(id.split('+')[0]) && !LATIN_VARIANTS.has(id));

const US_KEYCODES = new Map();
for (const [firstCode, keys] of [
	[2, '1234567890'], [16, 'qwertyuiop'], [30, 'asdfghjkl'], [44, 'zxcvbnm'],
]) {
	for (let i = 0; i < keys.length; i++)
		US_KEYCODES.set(keys.charCodeAt(i), firstCode + i);
}

let debug = false;

export function setDebug(enabled) {
	debug = enabled;
}

function logDebug(msg) {
	if (debug)
		console.log(`[global-menu-keysynth] ${msg}`);
}

// space chords out or apps waiting on a prefix key
// cannot tell them apart
const CHORD_GAP_US = 1000;

// wait for the menu to release its grab
// or the shell gets the keystroke
const AFTER_MENU_DELAY_MS = 100;

const pendingSends = new Set();
const always = () => true;

export function sendShortcut(accel) {
	const chords = parseAccelerator(accel);
	if (!chords) {
		console.warn(`[global-menu-keysynth] Unparseable accelerator: ${accel}`);
		return false;
	}
	logDebug(`Synthesizing ${accel}`);
	try {
		synthesize(chords);
	} catch (e) {
		console.error(`[global-menu-keysynth] Synthesis failed for "${accel}": ${e}`);
		return false;
	}
	return true;
}

export function sendShortcutAfterMenu(accel, canActivate = always, dispatched) {
	const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, AFTER_MENU_DELAY_MS, () => {
		pendingSends.delete(id);
		if (canActivate() && sendShortcut(accel))
			dispatched?.();
		return GLib.SOURCE_REMOVE;
	});
	pendingSends.add(id);
}

// the shortcut stands in when the window has no gtk action bus
// or the app refuses the action
function activateAction(action, target, shortcut, canActivate, dispatched) {
	const win = global.display.get_focus_window();
	const bus = win?.gtk_unique_bus_name;
	const path = win?.gtk_application_object_path;
	const fallback = reason => {
		logDebug(`Action ${action} failed: ${reason}`);
		if (shortcut && canActivate() && sendShortcut(shortcut))
			dispatched?.();
	};
	if (!bus || !path) {
		fallback('window has no gtk action bus');
		return;
	}
	const parameter = target === undefined ? [] : [GLib.Variant.new_int32(target)];
	Gio.DBus.session.call(bus, path, 'org.gtk.Actions', 'Activate',
		new GLib.Variant('(sava{sv})', [action, parameter, {}]),
		null, Gio.DBusCallFlags.NONE, -1, null, (conn, res) => {
			try {
				conn.call_finish(res);
			} catch (e) {
				fallback(e.message);
				return;
			}
			dispatched?.();
		});
}

export function activateActionAfterMenu(action, target, shortcut, canActivate = always, dispatched) {
	const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, AFTER_MENU_DELAY_MS, () => {
		pendingSends.delete(id);
		if (canActivate())
			activateAction(action, target, shortcut, canActivate, dispatched);
		return GLib.SOURCE_REMOVE;
	});
	pendingSends.add(id);
}

export function cancelPendingShortcuts() {
	for (const id of pendingSends)
		GLib.source_remove(id);
	pendingSends.clear();
	// run_dispose frees the virtual keyboard and any held key now
	// instead of at garbage collection like keyboard.js does
	device?.run_dispose();
	device = null;
}

let device = null;

function synthesize(chords) {
	if (!device) {
		const seat = global.stage.context.get_backend().get_default_seat();
		device = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
	}
	const dev = device;
	const sources = getInputSourceManager?.();
	const xkbId = sources?.currentSource?.xkbId;
	const latinId = Object.values(sources?.inputSources ?? {})
		.map(source => source.xkbId).find(id => id && !isNonLatin(id));
	const useKeycodes = xkbId && isNonLatin(xkbId) && QWERTY_SOURCES.has(latinId);
	let t = GLib.get_monotonic_time();
	for (const {modifiers, keyval} of chords) {
		const keycode = useKeycodes && modifiers.length > 0 ? US_KEYCODES.get(keyval) : undefined;
		const notify = keycode === undefined ? dev.notify_keyval : dev.notify_key;
		for (const mod of modifiers)
			dev.notify_keyval(t += 10, mod, Clutter.KeyState.PRESSED);
		notify.call(dev, t += 10, keycode ?? keyval, Clutter.KeyState.PRESSED);
		notify.call(dev, t += 10, keycode ?? keyval, Clutter.KeyState.RELEASED);
		for (const mod of [...modifiers].reverse())
			dev.notify_keyval(t += 10, mod, Clutter.KeyState.RELEASED);
		t += CHORD_GAP_US;
	}
}
