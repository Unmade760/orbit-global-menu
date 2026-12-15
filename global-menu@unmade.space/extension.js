
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {joinSections} from './appMenuPartition.js';
import {AppNameMenu} from './appNameMenu.js';
import {createManager as createAppearanceManager} from './appearance.js';
import {DaemonManager} from './daemon.js';
import {FallbackMenu} from './fallbackMenu.js';
import {isAnyMenuOpen, setMenuOpenedHandler} from './menuBarButton.js';
import {MenuSearch} from './menuSearch.js';
import {NativeMenu, hasBarMenus} from './nativeMenu.js';
import {ShortcutMenu} from './shortcutMenu.js';
import {ShortcutStore} from './shortcutStore.js';
import {WindowActions, cancelPendingActions} from './windowActions.js';
import * as KeySynth from './keySynth.js';

const BUS_NAME = 'space.unmade.GlobalMenu';
const BUS_PATH = '/space/unmade/GlobalMenu';

// mutter refuses transient for loops so bound the walk
const MAX_TRANSIENT_STEPS = 8;

// x11 gives focus back a moment after the grab ends
const FOCUS_SETTLE_MS = 200;

// no public api reports the order of panel buttons
function openFirstMenu() {
	for (const child of Main.panel._leftBox.get_children()) {
		const button = child.first_child;
		if (!button?._globalMenuButton || !button.mapped || !button.reactive)
			continue;
		button.menu.toggle();
		if (button.menu.isOpen)
			return;
	}
}

class MenuTreeCache {
	constructor(size = 10) {
		this._size = size;
		this._entries = new Map();
	}

	// a window with no tree of its own shows the newest tree of its app until it answers
	get(appId, win, owner) {
		if (!owner)
			return undefined;
		const own = this._entries.get(win);
		if (own?.owner === owner)
			return own.items;
		return [...this._entries.values()].findLast(entry =>
			entry.appId === appId && entry.owner === owner)?.items;
	}

	store(win, appId, items, owner) {
		this.delete(win);
		this._entries.set(win, {appId, items, owner});
		win.connectObject('unmanaging', () => this.delete(win), this);

		if (this._entries.size > this._size)
			this.delete(this._entries.keys().next().value);
	}

	delete(win) {
		if (this._entries.delete(win))
			win.disconnectObject(this);
	}

	clear() {
		for (const win of [...this._entries.keys()])
			this.delete(win);
	}
}

class MenuBar {
	constructor(fallbackMenu, uuid, store, settings, onSearchInvalidated, isSearchOpen) {
		this._winTracker = Shell.WindowTracker.get_default();
		this._fallback = fallbackMenu ?? null;
		this._store = store;
		this._settings = settings;
		this._shortcutMapping = null;
		this._barMenusPresent = false;
		this._nativeMenusPossible = false;
		this._cache = new MenuTreeCache();
		// drop trees whose request id is stale
		this._request = null;
		this._requestApp = null;
		this._requestWindow = null;
		this._searchTree = null;
		this._searchVersion = 0;
		this._searchRevision = 0;
		this._onSearchInvalidated = onSearchInvalidated;
		this._isSearchOpen = isSearchOpen;
		this._focusHeld = false;
		this._settleId = 0;
		this._watchedWindows = new Set();
		this._unmanagingWindows = new WeakSet();

		this._proxy = new DaemonProxy({
			onMenuTree: (items, request, owner, json) => {
				if (request !== undefined && request !== this._request)
					return;
				if (this._request && request === this._request &&
					this._requestedFocus === this._menuFocus() && json !== this._searchTree?.json) {
					this._searchTree = {items, owner, json};
					this._invalidateSearch(true);
				}
				if (items.length > 0 && this._requestWindow)
					this._cache.store(this._requestWindow, this._requestApp, items, owner);
				this.setMenuTree(items);
			},
			// rows of an open popup belong to the old owner
			onOwnerChanged: owner => {
				this._native.invalidate();
				this._native.closeAllMenus();
				this._appName.closeAllMenus();
				this._cache.clear();
				if (!owner) {
					this._searchTree = null;
					this._invalidateSearch();
				}
				this.refresh();
			},
		});
		this._appName = new AppNameMenu(uuid, settings);
		this._native = new NativeMenu(this._proxy, uuid, () => this._syncAppItems());
		this._native.trackAppButton(this._appName.button);
		this._shortcuts = new ShortcutMenu(uuid, () => this._syncAppItems());

		setMenuOpenedHandler(() => this._cancelFocusSettle());
		global.stage.connectObject('notify::is-grabbed', () => this._onGrabChanged(), this);
		this._shellHandlers = [
			[global.display, global.display.connect('notify::focus-window', () => this._onFocusChanged())],
			[Main.overview, Main.overview.connect('showing', () => {
				this._invalidateSearch();
				this._closeAllMenus();
			})],
			[Main.sessionMode, Main.sessionMode.connect('updated', () => this._invalidateSearch())],
			[global.stage, global.stage.connect('notify::is-grabbed', () => {
				if (global.stage.is_grabbed && !this._isSearchOpen())
					this._searchVersion++;
			})],
			// at shell shutdown the panel dies before windows close
			// so run first
			[Main.panel, Main.panel.connect('destroy', () => this._disconnectInputs())],
		];
		if (Main.screenShield) {
			const shield = Main.screenShield;
			this._shellHandlers.push([shield, shield.connect('locked-changed', () => this._invalidateSearch())]);
		}

		this.refresh();
	}

	setFallback(fallbackMenu) {
		this._fallback = fallbackMenu;
		this._fallback?.setWindow(this._requestedFocus);
		this._fallback?.setBlank(this._blank);
		this._syncMenuVisibility(this._barMenusPresent);
	}

	setMenuTree(items) {
		if (this._blank)
			return;
		const nativeBar = hasBarMenus(items);
		const mapping = nativeBar ? null : this._shortcutMapping;
		const foldName = this._foldName();
		// shortcut buttons go before the native run
		// so drop native bar buttons before adding any
		if (mapping)
			this._native.clear();
		this._shortcuts.setMapping(mapping, foldName, this._requestedFocus);
		this._native.setItems(items, foldName);
		this._syncMenuVisibility(nativeBar || (mapping?.menus?.length ?? 0) > 0);
	}

	searchMenus(opening = false) {
		if (opening)
			this._searchVersion++;
		const focus = this._requestedFocus;
		if (this._blank || !focus || focus !== this._menuFocus() ||
			!this._isSearchApp(focus) ||
			Main.sessionMode.isLocked || Main.screenShield?.locked)
			return [];
		const version = this._searchVersion;
		const revision = this._searchRevision;
		const owner = this._proxy.nameOwner;
		// a chosen revision survives a tree refresh within the same session
		const canActivate = (chosenRevision = this._searchRevision) =>
			revision === chosenRevision && version === this._searchVersion &&
			focus === global.display.focus_window && owner === this._proxy.nameOwner &&
			this._isSearchApp(focus) &&
			Main.actionMode === Shell.ActionMode.NORMAL && !Main.sessionMode.isLocked &&
			!Main.screenShield?.locked && !global.stage.is_grabbed;
		const request = this._request;
		const tree = owner && this._searchTree?.owner === owner ? this._searchTree.items : [];
		const appName = this._searchApp?.get_name() ?? '';
		const native = this._native.searchMenus(tree, appName, (key, dispatched, chosenRevision) => {
			if (!canActivate(chosenRevision))
				return;
			this._proxy.ActivateSearchItem(owner, request, key, dispatched);
		});
		const mapping = hasBarMenus(tree) ? null : this._shortcutMapping;
		return [...native, ...this._shortcuts.searchMenus(mapping, canActivate)];
	}

	// the tracker can swap the app object for the same app so compare ids
	_isSearchApp(win) {
		return this._winTracker.get_window_app(win)?.get_id() === this._searchApp?.get_id();
	}

	searchApp() {
		return {id: this._searchApp?.get_id() ?? null, name: this._searchApp?.get_name() ?? ''};
	}

	get searchRevision() {
		return this._searchRevision;
	}

	searchLoading() {
		return !this._blank && !!this._request && !!this._proxy.nameOwner && !this._searchTree;
	}

	requestSearchTree() {
		if (this._request && this._proxy.nameOwner)
			this._proxy.RequestMenuTree();
	}

	// a new tree refreshes an open search and anything else closes it
	_invalidateSearch(refresh = false) {
		if (refresh)
			this._searchRevision++;
		else
			this._searchVersion++;
		this._onSearchInvalidated?.(refresh);
	}

	_menuFocus() {
		return global.display.focus_window ?? (this._focusHeld ? this._requestedFocus : null);
	}

	_hasOpenPopup() {
		return this._isSearchOpen() || isAnyMenuOpen();
	}

	// x11 drops focus to the stage while an own popup holds the grab
	_onFocusChanged() {
		const focus = global.display.focus_window;
		if (!focus && this._requestedFocus && this._hasOpenPopup() &&
			Meta.is_wayland_compositor && !Meta.is_wayland_compositor()) {
			this._focusHeld = true;
			this._cancelFocusSettle();
			return;
		}
		const wasHeld = this._focusHeld;
		this._focusHeld = false;
		this._cancelFocusSettle();
		if (focus !== this._requestedFocus || (!wasHeld && !this._isSearchOpen()))
			this.refresh();
	}

	_onGrabChanged() {
		if (!this._focusHeld || global.stage.is_grabbed || this._hasOpenPopup() || this._settleId)
			return;
		this._settleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FOCUS_SETTLE_MS, () => {
			this._settleId = 0;
			if (!global.stage.is_grabbed && !this._hasOpenPopup())
				this._onFocusChanged();
			return GLib.SOURCE_REMOVE;
		});
	}

	_cancelFocusSettle() {
		if (this._settleId)
			GLib.source_remove(this._settleId);
		this._settleId = 0;
	}

	_watchWindows(focus, source) {
		const windows = new Set([focus, source].filter(Boolean));
		for (const win of this._watchedWindows) {
			if (!windows.has(win))
				win.disconnectObject(this);
		}
		for (const win of windows) {
			if (!this._watchedWindows.has(win))
				win.connectObject('unmanaging', () => this._onUnmanaging(win), this);
		}
		this._watchedWindows = windows;
	}

	_onUnmanaging(win) {
		this._unmanagingWindows.add(win);
		this._cache.delete(win);
		this._focusHeld = false;
		this._cancelFocusSettle();
		this._closeAllMenus();
		this.refresh();
	}

	refresh() {
		this._request = null;
		this._requestApp = null;
		this._requestWindow = null;
		const liveFocus = global.display.focus_window;
		let focus = this._menuFocus();
		if (this._unmanagingWindows.has(focus))
			focus = null;
		if (focus !== this._requestedFocus) {
			this._native.invalidate();
			this._native.closeAllMenus();
			this._shortcuts.closeAllMenus();
			this._fallback?.closeAllMenus();
		}
		this._requestedFocus = focus;
		this._fallback?.setWindow(focus);
		this._searchTree = null;
		this._invalidateSearch();
		this._shortcutMapping = null;
		this._blank = false;

		let focusApp = null;
		if (focus)
			focusApp = focus === liveFocus ? this._winTracker.focus_app : this._winTracker.get_window_app(focus);
		this._searchApp = focusApp;
		this._appName.setApp(focusApp, focus);
		if (this._settings.get_boolean('hide-app-name'))
			this._appName.closeAllMenus();
		const win = focusApp ? this._menuWindow(focusApp, focus) : null;
		this._nativeMenusPossible = this._canExportMenus(win);
		this._watchWindows(focus, win);
		if (!win) {
			this._fallback?.setBlank(false);
			this._showNothing();
			return;
		}

		const candidates = this._shortcutCandidates(focusApp, win);
		const mapping = this._store.resolveMapping(candidates);
		this._shortcutMapping = mapping && this._shortcutsEnabledForApp(mapping) ? mapping : null;
		this._blank = this._shortcutMapping?.blank === true;
		this._fallback?.setBlank(this._blank);
		if (this._blank) {
			this._showNothing();
			return;
		}
		if (this._settings.get_boolean('debug-shortcut-menus')) {
			console.log(`[global-menu-shortcuts] resolution: candidates=[${candidates}] ` +
				`matched ${this._shortcutMapping?.app ?? 'nothing'}`);
		}

		const appId = focusApp.get_id();
		const cached = this._cache.get(appId, win, this._proxy.nameOwner);
		if (cached) {
			this.setMenuTree(cached);
		} else if (this._shortcutMapping) {
			// the shortcut run goes before any native buttons
			// so clear those before a new shortcut button is placed
			this._native.clear();
			this._shortcuts.setMapping(this._shortcutMapping, this._foldName(), focus);
			this._syncMenuVisibility((this._shortcutMapping.menus?.length ?? 0) > 0);
		} else {
			this._showNothing();
		}

		this._request = GLib.uuid_string_random();
		this._requestApp = appId;
		this._requestWindow = win;
		this._proxy.WindowSwitched({...this._windowData(win), request: this._request});
	}

	destroy() {
		this._disconnectInputs();
		this._shortcuts.destroy();
		this._native.destroy();
		this._appName.destroy();
		this._shortcuts = null;
		this._native = null;
		this._appName = null;
		this._proxy = null;
		this._shortcutMapping = null;
		this._store = null;
		this._settings = null;
		this._winTracker = null;
	}

	_disconnectInputs() {
		this._invalidateSearch();
		this._onSearchInvalidated = null;
		global.stage.disconnectObject(this);
		setMenuOpenedHandler(null);
		this._cancelFocusSettle();
		this._focusHeld = false;
		this._watchWindows(null, null);
		this._requestedFocus = null;
		this._fallback?.setWindow(null);
		this._searchTree = null;
		this._cache.clear();
		for (const [source, id] of this._shellHandlers)
			source.disconnect(id);
		this._shellHandlers = [];
		this._proxy.destroy();
	}

	_closeAllMenus() {
		this._native.closeAllMenus();
		this._shortcuts.closeAllMenus();
		this._fallback?.closeAllMenus();
		this._appName.closeAllMenus();
	}

	_showNothing() {
		this._native.clear();
		this._shortcuts.setMapping(null);
		this._syncMenuVisibility(false);
	}

	_syncMenuVisibility(barMenusPresent) {
		this._barMenusPresent = barMenusPresent;
		this._fallback?.setNativeMenusPresent(barMenusPresent,
			!barMenusPresent && !this._nativeMenusPossible);
		this._syncAppNameVisibility();
	}

	_syncAppNameVisibility() {
		this._appName.setVisible(!this._blank && (this._fallback !== null ||
			this._native.hasMenus() || this._native.appMenuSource() !== null ||
			this._shortcuts.hasMenus() || this._shortcuts.appMenuSource() !== null));
	}

	_syncAppItems() {
		const sources = [this._native.appMenuSource(), this._shortcuts.appMenuSource()].filter(Boolean);
		this._appName.setAppItems(sources.length > 0
			? () => joinSections(sources.map(source => source())) : null);
		this._syncAppNameVisibility();
	}

	// a hidden name button must not swallow the app menu
	_foldName() {
		if (this._settings.get_boolean('hide-app-name'))
			return null;
		const app = this._focusHeld
			? this._winTracker.get_window_app(this._requestedFocus) : this._winTracker.focus_app;
		return app?.get_name() ?? null;
	}

	_menuWindow(app, win) {
		const appId = app.get_id();
		for (let step = 0; win && step < MAX_TRANSIENT_STEPS; step++) {
			const parent = win.get_transient_for();
			if (!parent || this._unmanagingWindows.has(parent) || this._winTracker.get_window_app(parent)?.get_id() !== appId)
				break;
			win = parent;
		}
		return win;
	}

	// only the daemon sends menubars and it finds them for wayland windows
	// with no gtk properties too so any window may still get one
	_canExportMenus(win) {
		return !!win && this._proxy.nameOwner !== null;
	}

	_shortcutsEnabledForApp(mapping) {
		return this._settings.get_boolean('shortcut-menus-enabled') &&
			!this._settings.get_strv('shortcut-disabled-apps').includes(mapping.app);
	}

	_shortcutCandidates(focusApp, win) {
		const candidates = new Set();
		const add = value => {
			if (value)
				candidates.add(String(value).toLowerCase());
		};
		const appId = focusApp.get_id();
		add(appId);
		if (appId?.endsWith('.desktop'))
			add(appId.slice(0, -'.desktop'.length));
		add(win.get_wm_class());
		add(win.get_wm_class_instance());
		add(focusApp.get_name());
		return [...candidates];
	}

	// x11 id comes from the hex prefix of the mutter description
	_windowData(win) {
		const data = {xid: '0'};
		if (win.get_client_type() === Meta.WindowClientType.X11) {
			const xid = win.get_description()?.match(/^0x[0-9a-f]+/);
			if (xid)
				data.xid = String(parseInt(xid[0]));
		}

		// a native wayland window has no xid so the daemon
		// finds its menu bar through the owner process
		const pid = win.get_pid();
		if (pid > 0)
			data.pid = String(pid);

		const gtkProps = [
			'gtk_unique_bus_name',
			'gtk_application_id',
			'gtk_application_object_path',
			'gtk_window_object_path',
			'gtk_app_menu_object_path',
			'gtk_menubar_object_path',
		];
		for (const prop of gtkProps) {
			if (win[prop] != null)
				data[prop] = win[prop];
		}
		const appName = this._winTracker.get_window_app(win)?.get_name();
		if (appName)
			data.appName = appName;
		return data;
	}
}

const ifaceXml = `
<node>
  <interface name="space.unmade.GlobalMenu">
	<method name="WindowSwitched">
	  <arg name="win_data" type="a{ss}" direction="in"/>
	</method>

	<signal name="MenuTreeRequest">
	  <arg name="request" type="s"/>
	</signal>
	<signal name="SendMenuTree">
	  <arg name="tree_json" type="s"/>
	</signal>
	<method name="ActivateMenuItem">
	  <arg name="item_path" type="s" direction="in"/>
	</method>
	<method name="RequestMenuTree"/>

	<signal name="RequestWindowActionsSignal"/>
	<method name="ListWindowActions">
	  <arg name="actions" type="as" direction="in"/>
	</method>
	<signal name="ActivateWindowActionSignal">
	  <arg name="action" type="s"/>
	</signal>
  </interface>
</node>`;

const MenuProxy = Gio.DBusProxy.makeProxyWrapper(ifaceXml);

const DAEMON_GONE_ERRORS = [
	Gio.DBusError.SERVICE_UNKNOWN,
	Gio.DBusError.NAME_HAS_NO_OWNER,
	Gio.DBusError.NO_REPLY,
];

class DaemonProxy {
	constructor({onMenuTree, onOwnerChanged}) {
		this._onMenuTree = onMenuTree;
		this._onOwnerChanged = onOwnerChanged;
		this._signalIds = [];
		this._ownerChangedId = 0;
		this._currentWindow = null;
		this._treeRequest = undefined;
		this._cancellable = new Gio.Cancellable();
		this._proxy = new MenuProxy(Gio.DBus.session, BUS_NAME, BUS_PATH,
			(proxy, error) => this._onProxyReady(error), this._cancellable);
	}

	WindowSwitched(windowData) {
		this._call('WindowSwitched', windowData);
	}

	ActivateMenuItem(itemPath) {
		this._call('ActivateMenuItem', itemPath);
	}

	get nameOwner() {
		return this._proxy?.g_name_owner ?? null;
	}

	ActivateSearchItem(owner, request, itemPath, dispatched) {
		Gio.DBus.session.call(owner, BUS_PATH, BUS_NAME, 'ActivateSearchItem',
			new GLib.Variant('(ss)', [request, itemPath]), null, Gio.DBusCallFlags.NONE, -1,
			this._cancellable, (connection, result) => {
				try {
					connection.call_finish(result);
				} catch (error) {
					if (!this._cancellable.is_cancelled())
						this._reportCallError('ActivateSearchItem', error);
					return;
				}
				dispatched?.();
			});
	}

	RequestMenuTree() {
		this._call('RequestMenuTree');
	}

	destroy() {
		this._cancellable.cancel();
		for (const id of this._signalIds)
			this._proxy.disconnectSignal(id);
		this._signalIds = [];
		if (this._ownerChangedId)
			this._proxy.disconnect(this._ownerChangedId);
		this._ownerChangedId = 0;
		this._proxy = null;
		this._currentWindow = null;
	}

	// gjs logs every failed call made without a callback
	_call(method, ...args) {
		if (!this._proxy.g_name_owner)
			return;
		this._proxy[`${method}Remote`](...args, (result, error) => {
			if (error)
				this._reportCallError(method, error);
		});
	}

	_reportCallError(method, error) {
		if (!DAEMON_GONE_ERRORS.some(code => error.matches(Gio.DBusError, code)))
			console.warn(`[global-menu] ${method} failed: ${error.message}`);
	}

	_onProxyReady(error) {
		// destroy cancels the async constructor
		// a late proxy would leave signals connected
		if (this._cancellable.is_cancelled())
			return;
		if (error) {
			console.warn(`[global-menu] no proxy for ${BUS_NAME}: ${error.message}`);
			return;
		}

		this._signalIds.push(
			this._proxy.connectSignal('MenuTreeRequest', (proxy, nameOwner, [request]) => {
				if (nameOwner === this.nameOwner)
					this._treeRequest = request;
			}),
			this._proxy.connectSignal('SendMenuTree', this._onSendMenuTree.bind(this)),
			this._proxy.connectSignal('RequestWindowActionsSignal', this._onRequestWindowActions.bind(this)),
			this._proxy.connectSignal('ActivateWindowActionSignal', this._onActivateWindowAction.bind(this))
		);
		this._ownerChangedId = this._proxy.connect('notify::g-name-owner', () => {
			this._treeRequest = undefined;
			this._onOwnerChanged(this.nameOwner);
		});
		if (this.nameOwner)
			this._onOwnerChanged(this.nameOwner);
	}

	_onSendMenuTree(proxy, nameOwner, [json]) {
		if (nameOwner !== this.nameOwner)
			return;
		let items = [];
		try {
			items = JSON.parse(json);
			if (!Array.isArray(items))
				throw new Error('expected an array');
		} catch (e) {
			console.warn(`[global-menu] daemon sent an unreadable menu tree: ${e.message}`);
			items = [];
		}
		const request = this._treeRequest;
		this._treeRequest = undefined;
		this._onMenuTree(items, request, nameOwner, json);
	}

	_onRequestWindowActions() {
		this._currentWindow = new WindowActions();
		this._call('ListWindowActions', this._currentWindow.getActions());
	}

	_onActivateWindowAction(proxy, nameOwner, args) {
		this._currentWindow?.doAction(args[0]);
	}
}

export default class GlobalMenuExtension extends Extension {
	enable() {
		this._settings = this.getSettings();

		// start before the menu bar proxy so the name is claimed
		// when the proxy binds
		this._daemon = new DaemonManager();
		this._daemon.start();

		KeySynth.setDebug(this._settings.get_boolean('debug-shortcut-menus'));
		this._store = new ShortcutStore(
			this.dir.get_child('shortcuts'),
			Gio.File.new_for_path(GLib.build_filenamev(
				[GLib.get_user_config_dir(), 'global-menu', 'shortcuts']))
		);
		this._reloadStore();

		this._fallback = this._settings.get_boolean('enable-fallback-menu')
			? new FallbackMenu(this.uuid) : null;
		this._menubar = new MenuBar(this._fallback, this.uuid, this._store, this._settings,
			refresh => refresh ? this._search?.refresh() : this._search?.close(),
			() => this._search?.isOpen ?? false);
		this._appearance = createAppearanceManager(this._settings);
		const action = Main.wm.addKeybinding('search-menus-key', this._settings,
			Meta.KeyBindingFlags.IGNORE_AUTOREPEAT, Shell.ActionMode.NORMAL,
			() => this._search?.toggle());
		this._search = new MenuSearch(opening => this._menubar.searchMenus(opening), action, {
			getApp: () => this._menubar.searchApp(),
			isLoading: () => this._menubar.searchLoading(),
			requestMenus: () => this._menubar.requestSearchTree(),
			getMenuRevision: () => this._menubar.searchRevision,
		});
		Main.wm.addKeybinding('open-menu-key', this._settings,
			Meta.KeyBindingFlags.IGNORE_AUTOREPEAT, Shell.ActionMode.NORMAL, openFirstMenu);

		this._watch('enable-fallback-menu', () => this._toggleFallback());
		this._watch('shortcuts-revision', () => this._reloadStore());
		this._watch('shortcut-menus-enabled', () => this._menubar.refresh());
		this._watch('shortcut-disabled-apps', () => this._menubar.refresh());
		this._watch('hide-app-name', () => this._menubar.refresh());
		this._watch('debug-shortcut-menus',
			() => KeySynth.setDebug(this._settings.get_boolean('debug-shortcut-menus')));
	}

	disable() {
		this._settings.disconnectObject(this);
		Main.wm.removeKeybinding('search-menus-key');
		Main.wm.removeKeybinding('open-menu-key');
		this._search?.destroy();
		this._search = null;
		cancelPendingActions();
		KeySynth.cancelPendingShortcuts();
		// appearance manager goes first so blur my shell
		// gets its effects back before the actors die
		this._appearance?.destroy();
		this._appearance = null;
		this._menubar?.destroy();
		this._menubar = null;
		this._fallback?.destroy();
		this._fallback = null;
		this._storeLoad?.cancel();
		this._storeLoad = null;
		this._store = null;
		KeySynth.setDebug(false);
		this._daemon?.destroy();
		this._daemon = null;
		this._settings = null;
	}

	_watch(key, callback) {
		this._settings.connectObject(`changed::${key}`, callback, this);
	}

	_reloadStore() {
		this._storeLoad?.cancel();
		const cancellable = new Gio.Cancellable();
		this._storeLoad = cancellable;
		this._store.loadAsync(cancellable).then(() => {
			this._logStoreWarnings();
			this._menubar.refresh();
		}).catch(e => {
			if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
				console.error(`[global-menu-shortcuts] could not read the mappings: ${e.message}`);
		});
	}

	_logStoreWarnings() {
		const debug = this._settings.get_boolean('debug-shortcut-menus');
		for (const {file, message, level} of this._store.warnings) {
			if (level !== 'info')
				console.warn(`[global-menu-shortcuts] ${file}: ${message}`);
			else if (debug)
				console.log(`[global-menu-shortcuts] ${file}: ${message}`);
		}
	}

	_toggleFallback() {
		const enabled = this._settings.get_boolean('enable-fallback-menu');
		if (enabled && !this._fallback) {
			this._fallback = new FallbackMenu(this.uuid);
		} else if (!enabled && this._fallback) {
			this._fallback.destroy();
			this._fallback = null;
		}
		this._menubar.setFallback(this._fallback);
	}
}
