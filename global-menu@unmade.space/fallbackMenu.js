
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import * as SystemActions from 'resource:///org/gnome/shell/misc/systemActions.js';
import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import {showScreenshotUI} from 'resource:///org/gnome/shell/ui/screenshot.js';

import {MenuBarButton} from './menuBarButton.js';
import {addBarButton} from './panelBar.js';
import {WindowActions, actionLabel} from './windowActions.js';
import {sendShortcutAfterMenu} from './keySynth.js';
import {_, N_} from './i18n.js';

// daemon reports no menus briefly while windows switch
// so wait before concluding an app has none
const SHOW_FALLBACK_DELAY_MS = 400;

const DIRECT_ACTIONS = {
	'open-files': () => openUri(`file://${GLib.get_home_dir()}`),
	'open-settings': () => launchDesktopApp('org.gnome.Settings.desktop', 'gnome-control-center.desktop'),
	'new-folder': () => makeDesktopFolder(),
	'empty-trash': () => emptyTrash(),
	'screenshot-area': () => showScreenshotUI(),
	'lock-screen': () => SystemActions.getDefault().activateLockScreen(),
	'suspend': () => SystemActions.getDefault().activateSuspend(),
	'log-out': () => SystemActions.getDefault().activateLogout(),
	'power-off': () => SystemActions.getDefault().activatePowerOff(),
	'close': origin => new WindowActions(origin).doAction('Close'),
	'show-desktop': () => minimizeEverything(),
	'hibernate': () => hibernate(),
};

// the shell has no hibernate call so use login1 like suspend
function hibernate() {
	Gio.DBus.system.call('org.freedesktop.login1', '/org/freedesktop/login1',
		'org.freedesktop.login1.Manager', 'Hibernate',
		new GLib.Variant('(b)', [true]), null, Gio.DBusCallFlags.NONE, -1, null,
		(bus, res) => {
			try {
				bus.call_finish(res);
			} catch (e) {
				console.error(`[global-menu-fallback] hibernate failed: ${e.message}`);
			}
		});
}

function openUri(uri) {
	Gio.AppInfo.launch_default_for_uri_async(uri, null, null, (_o, res) => {
		try {
			Gio.AppInfo.launch_default_for_uri_finish(res);
		} catch (e) {
			console.error(`[global-menu-fallback] could not open ${uri}: ${e.message}`);
		}
	});
}

function launchDesktopApp(id, fallbackId) {
	const system = Shell.AppSystem.get_default();
	const app = system.lookup_app(id) ?? system.lookup_app(fallbackId);
	if (app)
		app.activate();
	else
		console.warn(`[global-menu-fallback] ${id} is not installed`);
}

let fileCancellable = null;
let trashDialog = null;

const TRASH_BATCH_SIZE = 100;

function fileOperations() {
	fileCancellable ??= new Gio.Cancellable();
	return fileCancellable;
}

function cancelFileOperations() {
	fileCancellable?.cancel();
	fileCancellable = null;
	trashDialog?.close();
	trashDialog = null;
}

function logFileError(what, e) {
	if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
		return;
	console.error(`[global-menu-fallback] could not ${what}: ${e.message}`);
}

function makeDirectory(dir, cancellable, done) {
	dir.make_directory_async(GLib.PRIORITY_DEFAULT, cancellable, (_o, res) => {
		try {
			dir.make_directory_finish(res);
		} catch (e) {
			done(e);
			return;
		}
		done();
	});
}

function makeDesktopFolder() {
	const desktop = Gio.File.new_for_path(
		GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DESKTOP) ??
		GLib.build_filenamev([GLib.get_home_dir(), 'Desktop']));
	const cancellable = fileOperations();
	makeDirectory(desktop, cancellable, () => makeNumberedFolder(desktop, cancellable, 0));
}

function makeNumberedFolder(desktop, cancellable, n) {
	if (n >= 100)
		return;
	const name = n === 0 ? _('Untitled Folder') : _('Untitled Folder %d').replace('%d', n + 1);
	makeDirectory(desktop.get_child(name), cancellable, e => {
		if (!e)
			return;
		if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS))
			makeNumberedFolder(desktop, cancellable, n + 1);
		else
			logFileError(`create ${name}`, e);
	});
}

function emptyTrash() {
	if (trashDialog)
		return;
	const dialog = new ModalDialog.ModalDialog();
	trashDialog = dialog;
	dialog.connect('closed', () => {
		if (trashDialog === dialog)
			trashDialog = null;
	});
	dialog.contentLayout.add_child(new Dialog.MessageDialogContent({
		title: _('Empty all items from Trash?'),
		description: _('All items in the Trash will be permanently deleted.'),
	}));
	dialog.setButtons([
		{
			label: _('Cancel'),
			action: () => dialog.close(),
			key: Clutter.KEY_Escape,
		},
		{
			label: _('Empty Trash'),
			action: () => {
				dialog.close();
				deleteTrashItems();
			},
		},
	]);
	dialog.open();
}

// gio has no empty trash call and deleting a top level
// trash item deletes its contents
function deleteTrashItems() {
	const trash = Gio.File.new_for_uri('trash:///');
	const cancellable = fileOperations();
	trash.enumerate_children_async(Gio.FILE_ATTRIBUTE_STANDARD_NAME,
		Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, GLib.PRIORITY_DEFAULT, cancellable,
		(_o, res) => {
			let entries;
			try {
				entries = trash.enumerate_children_finish(res);
			} catch (e) {
				logFileError('read the trash', e);
				return;
			}
			deleteNextBatch(entries, cancellable);
		});
}

function deleteNextBatch(entries, cancellable) {
	entries.next_files_async(TRASH_BATCH_SIZE, GLib.PRIORITY_DEFAULT, cancellable, (_o, res) => {
		let infos = [];
		try {
			infos = entries.next_files_finish(res);
		} catch (e) {
			logFileError('read the trash', e);
		}
		if (infos.length === 0) {
			closeEntries(entries);
			return;
		}
		let pending = infos.length;
		infos.forEach(info => {
			const child = entries.get_child(info);
			child.delete_async(GLib.PRIORITY_DEFAULT, cancellable, (_f, deleted) => {
				try {
					child.delete_finish(deleted);
				} catch (e) {
					logFileError(`delete ${info.get_name()}`, e);
				}
				pending--;
				if (pending === 0)
					deleteNextBatch(entries, cancellable);
			});
		});
	});
}

// not cancellable because a cancelled enumerator
// must still be closed
function closeEntries(entries) {
	entries.close_async(GLib.PRIORITY_DEFAULT, null, (_o, res) => {
		try {
			entries.close_finish(res);
		} catch (e) {
			logFileError('close the trash', e);
		}
	});
}

function minimizeEverything() {
	global.workspace_manager.get_active_workspace().list_windows()
		.filter(w => !w.minimized && !w.is_skip_taskbar())
		.forEach(w => w.minimize());
}

const WINDOW_SHORTCUTS = {
	'copy': '<Ctrl>C',
	'paste': '<Ctrl>V',
	'cut': '<Ctrl>X',
	'undo': '<Ctrl>Z',
	'redo': '<Ctrl>Y',
	'select-all': '<Ctrl>A',
	'new-tab': '<Ctrl>T',
	'go-back': '<Alt>Left',
	'go-forward': '<Alt>Right',
	'delete-item': 'Delete',
	'virtual-open': 'Return',
	'properties': '<Alt>Return',
	'screenshot-window': '<Alt>Print',
	'snap-left': '<Super>Left',
	'snap-right': '<Super>Right',
	'window-menu': '<Alt>space',
};

const SHELL_SHORTCUTS = {
	'screenshot-full': '<Shift>Print',
	'switch-applications': '<Super>Tab',
	'cycle-windows': '<Alt>Escape',
	'next-workspace': '<Super>Page_Down',
	'previous-workspace': '<Super>Page_Up',
	'first-workspace': '<Super>Home',
	'show-applications': '<Super>A',
	'show-notifications': '<Super>V',
};

function executeFallbackAction(action, origin) {
	const direct = DIRECT_ACTIONS[action];
	if (direct) {
		try {
			direct(origin);
		} catch (e) {
			console.error(`[global-menu-fallback] ${action} failed: ${e.message}`);
		}
		return true;
	}

	const windowAccel = WINDOW_SHORTCUTS[action];
	if (windowAccel) {
		sendShortcutAfterMenu(windowAccel, () => global.display.focus_window === origin);
		return true;
	}
	const shellAccel = SHELL_SHORTCUTS[action];
	if (shellAccel) {
		sendShortcutAfterMenu(shellAccel);
		return true;
	}

	return false;
}

function windowMenuSpecs(origin) {
	const windowActions = new WindowActions(origin);
	const actions = windowActions.getActions();
	const specs = actions.length === 0
		? [{label: _('No Window'), enabled: false}]
		: actions.map(action => ({
			label: actionLabel(action),
			onActivate: () => windowActions.doAction(action),
		}));
	specs.push(
		{separator: true},
		actionSpec('Snap Window Left', 'snap-left', origin),
		actionSpec('Snap Window Right', 'snap-right', origin),
		{separator: true},
		actionSpec('Switch Between Applications', 'switch-applications', origin),
		actionSpec('Cycle Through Windows', 'cycle-windows', origin),
		actionSpec('Window Menu', 'window-menu', origin)
	);
	return specs;
}

function actionSpec(label, action, origin) {
	return {
		label: _(label),
		accel: WINDOW_SHORTCUTS[action] ?? SHELL_SHORTCUTS[action],
		onActivate: () => executeFallbackAction(action, origin),
	};
}

function toSpecs(items, origin) {
	return items.map(item => {
		if (item.separator)
			return {separator: true};
		const spec = actionSpec(item.label, item.action, origin);
		if (item.requires && !SystemActions.getDefault()[item.requires])
			spec.enabled = false;
		return spec;
	});
}

const MENU_DATA = [
	{
		label: N_('File'),
		items: [
			{label: N_('New Folder on Desktop'), action: 'new-folder'},
			{label: N_('New Tab'), action: 'new-tab'},
			{label: N_('Open'), action: 'virtual-open'},
			{separator: true},
			{label: N_('Properties'), action: 'properties'},
			{separator: true},
			{label: N_('Show Desktop'), action: 'show-desktop'},
			{separator: true},
			{label: N_('Close Window'), action: 'close'},
		],
	},
	{
		label: N_('Edit'),
		items: [
			{label: N_('Undo'), action: 'undo'},
			{label: N_('Redo'), action: 'redo'},
			{separator: true},
			{label: N_('Cut'), action: 'cut'},
			{label: N_('Copy'), action: 'copy'},
			{label: N_('Paste'), action: 'paste'},
			{label: N_('Delete'), action: 'delete-item'},
			{separator: true},
			{label: N_('Select All'), action: 'select-all'},
			{separator: true},
			{label: N_('Take Screenshot'), action: 'screenshot-full'},
			{label: N_('Screenshot of Window'), action: 'screenshot-window'},
			{label: N_('Screenshot of Area'), action: 'screenshot-area'},
		],
	},
	{
		label: N_('Go'),
		items: [
			{label: N_('Back'), action: 'go-back'},
			{label: N_('Forward'), action: 'go-forward'},
			{separator: true},
			{label: N_('Next Workspace'), action: 'next-workspace'},
			{label: N_('Previous Workspace'), action: 'previous-workspace'},
			{label: N_('First Workspace'), action: 'first-workspace'},
		],
	},
	{
		label: N_('Window'),
		windowActions: true,
	},
	{
		label: N_('System'),
		items: [
			{label: N_('Show Applications'), action: 'show-applications'},
			{label: N_('Show Notifications'), action: 'show-notifications'},
			{separator: true},
			{label: N_('Open Files'), action: 'open-files'},
			{label: N_('Settings'), action: 'open-settings'},
			{separator: true},
			{label: N_('Empty Trash…'), action: 'empty-trash'},
			{separator: true},
			{label: N_('Lock Screen'), action: 'lock-screen', requires: 'canLockScreen'},
			{label: N_('Suspend'), action: 'suspend', requires: 'canSuspend'},
			{label: N_('Hibernate'), action: 'hibernate'},
			{separator: true},
			{label: N_('Log Out'), action: 'log-out', requires: 'canLogout'},
			{label: N_('Power Off / Restart'), action: 'power-off', requires: 'canPowerOff'},
		],
	},
];

export class FallbackMenu {
	constructor(uuid) {
		this._buttons = [];
		this._window = null;
		this._showTimeoutId = 0;
		this._blank = false;

		MENU_DATA.forEach((entry, index) => {
			const btn = new MenuBarButton(_(entry.label));
			if (entry.windowActions)
				btn.setItems(() => windowMenuSpecs(this._window));
			else
				btn.setItems(() => toSpecs(entry.items, this._window));
			btn.hide();
			addBarButton(`${uuid}-fallback-${index + 1}`, btn, index + 1, {afterMenus: true});
			this._buttons.push(btn);
		});
	}

	setWindow(win) {
		this._window = win;
	}

	setBlank(blank) {
		if (blank === this._blank)
			return;
		this._blank = blank;
		this._cancelPendingShow();
		if (blank)
			this._buttons.forEach(btn => btn.hide());
	}

	setNativeMenusPresent(present, immediate = false) {
		if (this._blank)
			return;
		this._cancelPendingShow();
		if (present) {
			this._buttons.forEach(btn => btn.hide());
			return;
		}
		// an empty daemon reply must not start the wait again
		if (this._buttons.every(btn => btn.visible))
			return;
		if (immediate) {
			this._buttons.forEach(btn => btn.show());
			return;
		}
		this._showTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SHOW_FALLBACK_DELAY_MS, () => {
			this._buttons.forEach(btn => btn.show());
			this._showTimeoutId = 0;
			return GLib.SOURCE_REMOVE;
		});
	}

	closeAllMenus() {
		this._buttons.forEach(btn => btn.menu.close());
	}

	destroy() {
		this._cancelPendingShow();
		cancelFileOperations();
		this._buttons.forEach(btn => btn.destroy());
		this._buttons = [];
		this._window = null;
	}

	_cancelPendingShow() {
		if (!this._showTimeoutId)
			return;
		GLib.source_remove(this._showTimeoutId);
		this._showTimeoutId = 0;
	}
}
