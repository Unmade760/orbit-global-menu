
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const BMS_UUID = 'blur-my-shell@aunetx';
const HOLD_CHECK_MS = 50;

const APPEARANCE_KEYS = [
	'blur-popups',
	'popup-blur-sigma',
	'popup-blur-brightness',
	'popup-opacity',
	'popup-corner-radius',
	'hide-popup-arrow',
	'hide-app-name',
	'app-name-width',
	'button-spacing',
	'menu-font-size',
	'bold-app-name',
	'hide-workspace-indicator',
	'shortcut-labels',
	'shortcut-hold-key',
];

const HOLD_KEYS = {
	alt: {keyvals: [Clutter.KEY_Alt_L, Clutter.KEY_Alt_R], mask: Clutter.ModifierType.MOD1_MASK},
	ctrl: {keyvals: [Clutter.KEY_Control_L, Clutter.KEY_Control_R], mask: Clutter.ModifierType.CONTROL_MASK},
	shift: {keyvals: [Clutter.KEY_Shift_L, Clutter.KEY_Shift_R], mask: Clutter.ModifierType.SHIFT_MASK},
	super: {keyvals: [Clutter.KEY_Super_L, Clutter.KEY_Super_R], mask: Clutter.ModifierType.MOD4_MASK},
};

const buttons = new Set();
let manager = null;

export function registerButton(btn) {
	buttons.add(btn);
	btn.connect('destroy', () => buttons.delete(btn));
	btn.menu.actor.connect('key-press-event', (_actor, event) => {
		manager?.onHoldKey(btn, event.get_key_symbol(), true);
		return Clutter.EVENT_PROPAGATE;
	});
	btn.menu.actor.connect('key-release-event', (_actor, event) => {
		manager?.onHoldKey(btn, event.get_key_symbol(), false);
		return Clutter.EVENT_PROPAGATE;
	});
	manager?.applyToButton(btn);
}

export function onMenuOpened(btn) {
	manager?.applyShortcutLabels(btn);
	manager?.applyPopupBackground(btn);
	manager?.alignPopupText(btn);
	manager?.applyBlur(btn);
}

export function onSearchOpened(box, layoutStyle) {
	manager?.trackSearchPopup(box, layoutStyle);
}

export function onSearchClosed(box) {
	manager?.releaseSearchPopup(box);
}

class WorkspaceIndicator {
	constructor(settings) {
		this._settings = settings;
		this._indicator = null;
		this._visibleId = 0;
		this._destroyId = 0;
		this._hiddenByUs = false;
		this._sessionModeId = Main.sessionMode.connect('updated', () => this.sync());
		this.sync();
	}

	sync() {
		this._track(Main.panel.statusArea.activities ?? null);
		const container = this._indicator?.container;
		if (!container)
			return;

		if (this._settings.get_boolean('hide-workspace-indicator')) {
			container.hide();
			this._hiddenByUs = true;
		} else if (this._hiddenByUs) {
			container.show();
			this._hiddenByUs = false;
		}
	}

	destroy() {
		Main.sessionMode.disconnect(this._sessionModeId);
		this._sessionModeId = 0;

		const container = this._indicator?.container;
		const restore = this._hiddenByUs;
		// show emits notify visible so disconnect first
		// or the handler hides it again
		this._untrack();
		if (restore)
			container?.show();

		this._hiddenByUs = false;
		this._settings = null;
	}

	_track(indicator) {
		if (indicator === this._indicator)
			return;
		this._untrack();
		this._indicator = indicator;
		if (!indicator)
			return;

		const container = indicator.container;
		this._visibleId = container.connect('notify::visible', () => {
			if (container.visible && this._settings.get_boolean('hide-workspace-indicator'))
				container.hide();
		});
		this._destroyId = container.connect('destroy', () => this._untrack());
	}

	_untrack() {
		const container = this._indicator?.container;
		if (container) {
			if (this._visibleId)
				container.disconnect(this._visibleId);
			if (this._destroyId)
				container.disconnect(this._destroyId);
		}
		this._visibleId = 0;
		this._destroyId = 0;
		this._indicator = null;
	}
}

export class AppearanceManager {
	_heldKeys = new Set();
	_holdButton = null;
	_holdCheckId = 0;

	constructor(settings) {
		this._settings = settings;
		this._settingsIds = APPEARANCE_KEYS.map(key =>
			settings.connect(`changed::${key}`, () => this.applyAll()));

		// blur my shell leaves effects on foreign actors
		// so detach them here
		this._extStateId = Main.extensionManager.connect(
			'extension-state-changed', (_mgr, extension) => {
				if (extension.uuid === BMS_UUID)
					this.applyAll();
			});

		this._workspaceIndicator = new WorkspaceIndicator(settings);
		this._searchPopup = null;
		this.applyAll();
	}

	applyAll() {
		for (const btn of buttons)
			this.applyToButton(btn);
		if (this._searchPopup)
			this._applySearchPopup();
		this._workspaceIndicator?.sync();
	}

	trackSearchPopup(box, layoutStyle) {
		this._searchPopup = {box, layoutStyle};
		this._applySearchPopup();
	}

	_applySearchPopup() {
		const {box, layoutStyle} = this._searchPopup;
		this._styleSurface(box, layoutStyle);
		this._safeBlur(() => this._applyBlur(box, true, null));
	}

	releaseSearchPopup(box) {
		if (this._searchPopup?.box === box)
			this._searchPopup = null;
		this._safeBlur(() => this._removeBlur(box, null));
	}

	applyToButton(btn) {
		const s = this._settings;

		const spacing = s.get_int('button-spacing');
		const fontSize = s.get_int('menu-font-size');
		const bold = btn._globalMenuAppName && s.get_boolean('bold-app-name');
		let style = `-natural-hpadding: ${spacing}px; ` +
			`-minimum-hpadding: ${Math.min(spacing, 6)}px; ` +
			`font-weight: ${bold ? 'bold' : 'normal'};`;
		if (fontSize > 0)
			style += ` font-size: ${fontSize}pt;`;
		btn.set_style(style);

		if (btn._globalMenuAppName) {
			const width = s.get_int('app-name-width');
			// st treats width as a lower bound on the natural size
			btn.setLabelStyle(width > 0 ? `width: ${width}px; min-width: 0; max-width: ${width}px;` : null);
		}

		if (s.get_boolean('hide-popup-arrow'))
			btn.menu.actor.add_style_class_name('global-menu-no-arrow');
		else
			btn.menu.actor.remove_style_class_name('global-menu-no-arrow');

		// hide the container because panelBar.js anchors on its slot
		if (btn._globalMenuAppName) {
			const hide = s.get_boolean('hide-app-name');
			const wasHidden = btn._globalMenuHidden;
			btn._globalMenuHidden = hide;
			if (hide || wasHidden)
				btn.container.visible = !hide;
			this._trackContainer(btn);
		}

		this.applyShortcutLabels(btn);
		this._trackDirection(btn);
		this._alignSource(btn);
		this.applyPopupBackground(btn);
		this.applyBlur(btn);
	}

	applyShortcutLabels(btn, held) {
		const mode = this._settings.get_string('shortcut-labels');
		if (held === undefined) {
			if (mode === 'hold' && btn.menu.isOpen) {
				this._trackHold(btn);
				this._heldKeys.clear();
			} else if (this._holdButton === btn) {
				this._stopTrackingHold();
			}
			held = mode === 'hold' && this._holdModifierDown();
		}
		if (!held && this._holdButton === btn)
			this._stopHoldCheck();

		const show = mode !== 'never';
		for (const label of accelLabels(btn.menu.box))
			label.visible = show;
		if (mode === 'hold' && !held)
			btn.menu.actor.add_style_class_name('global-menu-accels-held');
		else
			btn.menu.actor.remove_style_class_name('global-menu-accels-held');
	}

	_holdKey() {
		return HOLD_KEYS[this._settings.get_string('shortcut-hold-key')] ?? HOLD_KEYS.alt;
	}

	_holdModifierDown(hold = this._holdKey()) {
		return (global.get_pointer()[2] & hold.mask) !== 0;
	}

	_trackHold(btn) {
		if (this._holdButton === btn)
			return;
		this._stopTrackingHold();
		this._holdButton = btn;
		btn.menu.connectObject('open-state-changed', (_menu, open) => {
			if (!open) {
				this._stopTrackingHold();
				this.applyShortcutLabels(btn, false);
			}
		}, this);
		global.stage.connectObject('notify::key-focus', stage => {
			const focus = stage.get_key_focus();
			if (!stage.is_active() || !focus || !btn.menu.actor.contains(focus))
				this._onHoldFocusLost(btn);
		}, 'deactivate', () => this._onHoldFocusLost(btn), this);
		global.display.connectObject('notify::focus-window', () => this._onHoldFocusLost(btn), this);
	}

	_onHoldFocusLost(btn) {
		this._heldKeys.clear();
		const held = this._holdModifierDown();
		this.applyShortcutLabels(btn, held);
		if (held)
			this._checkHoldUntilUp(btn);
	}

	_checkHoldUntilUp(btn) {
		if (this._holdCheckId)
			return;
		// the final release may go elsewhere or the mask may lag the event
		this._holdCheckId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HOLD_CHECK_MS, () => {
			if (this._holdModifierDown())
				return GLib.SOURCE_CONTINUE;
			this._holdCheckId = 0;
			this._heldKeys.clear();
			this.applyShortcutLabels(btn, false);
			return GLib.SOURCE_REMOVE;
		});
	}

	_stopHoldCheck() {
		if (this._holdCheckId)
			GLib.source_remove(this._holdCheckId);
		this._holdCheckId = 0;
	}

	_stopTrackingHold() {
		if (!this._holdButton)
			return;
		this._holdButton.menu.disconnectObject(this);
		global.stage.disconnectObject(this);
		global.display.disconnectObject(this);
		this._holdButton = null;
		this._heldKeys.clear();
		this._stopHoldCheck();
	}

	onHoldKey(btn, keyval, pressed) {
		if (this._holdButton !== btn || !btn.menu.isOpen)
			return;
		const hold = this._holdKey();
		if (!hold.keyvals.includes(keyval))
			return;
		if (pressed)
			this._heldKeys.add(keyval);
		else
			this._heldKeys.delete(keyval);
		const tracked = hold.keyvals.some(k => this._heldKeys.has(k));
		const held = tracked || this._holdModifierDown(hold);
		this.applyShortcutLabels(btn, held);
		if (held && !tracked)
			this._checkHoldUntilUp(btn);
	}

	applyPopupBackground(btn) {
		this._styleSurface(btn.menu.box);
		this._styleWells(btn, this._settings.get_int('popup-corner-radius'));
	}

	_styleSurface(box, layoutStyle = '') {
		const s = this._settings;
		const radius = s.get_int('popup-corner-radius');
		const opacity = s.get_int('popup-opacity');
		const fontSize = s.get_int('menu-font-size');

		let style = `border-radius: ${radius}px;`;
		if (fontSize > 0)
			style += ` font-size: ${fontSize}pt;`;
		// the theme node reports our own style back unless it is cleared first
		box.set_style(layoutStyle || null);
		const base = this._popupBaseColor(box);
		if (base !== null) {
			const alpha = (opacity / 100).toFixed(2);
			style += ` background-color: rgba(${base.red}, ${base.green}, ${base.blue}, ${alpha});`;
		}
		box.set_style(layoutStyle ? `${layoutStyle} ${style}` : style);
	}

	alignPopupText(btn) {
		const shift = this._textShift(btn);
		const actor = btn.menu.actor;
		if (shift === null)
			return;
		let style = this._maxHeightStyle(btn);
		if (shift > 0) {
			const node = actor.get_theme_node();
			const fixed = node.get_length('-arrow-border-width') + node.get_length('-arrow-base');
			const radius = Math.max(0, (2 * shift - fixed) / 4) / this._scale();
			style += ` -arrow-border-radius: ${radius.toFixed(2)}px;`;
		}
		actor.set_style(style);
	}

	_maxHeightStyle(btn) {
		const layout = Main.layoutManager;
		let monitor = layout.findIndexForActor(btn);
		if (monitor < 0)
			monitor = layout.primaryIndex;
		const workArea = layout.getWorkAreaForMonitor(monitor);
		const actor = btn.menu.actor;
		const margins = actor.margin_top + actor.margin_bottom;
		return `max-height: ${Math.round((workArea.height - margins) / this._scale())}px;`;
	}

	applyBlur(btn) {
		this._safeBlur(() => this._applyBlur(btn.menu.box, btn.menu.isOpen, btn.menu.actor));
	}

	_safeBlur(run) {
		try {
			run();
		} catch (error) {
			console.warn(`[global-menu] popup blur failed: ${error}`);
		}
	}

	_applyBlur(box, open, boxPointer) {
		const s = this._settings;
		const effects = this._bmsEffects();
		const createBlur = this._bmsBlurFactory(effects);
		const wanted = s.get_boolean('blur-popups') && createBlur !== null;

		if (!wanted) {
			this._removeBlur(box, boxPointer);
			return;
		}

		const radius = 2 * s.get_int('popup-blur-sigma');
		const brightness = s.get_double('popup-blur-brightness');
		const cornerRadius = s.get_int('popup-corner-radius');

		if (box._globalMenuBlur) {
			box._globalMenuBlur.unscaled_radius = radius;
			box._globalMenuBlur.brightness = brightness;
			if (box._globalMenuBlur.corner_radius !== undefined)
				box._globalMenuBlur.corner_radius = cornerRadius;
			return;
		}

		if (!open)
			return;

		box._globalMenuBlur = createBlur({
			unscaled_radius: radius,
			brightness,
			corner_radius: cornerRadius,
		});
		box.add_effect(box._globalMenuBlur);

		// boxpointer forces offscreen redirect so a background blur
		// samples an empty buffer
		boxPointer?.set_offscreen_redirect(Clutter.OffscreenRedirect.AUTOMATIC_FOR_OPACITY);
	}

	destroy() {
		this._stopTrackingHold();
		for (const id of this._settingsIds)
			this._settings.disconnect(id);
		this._settingsIds = [];
		Main.extensionManager.disconnect(this._extStateId);
		this._extStateId = 0;
		this._workspaceIndicator.destroy();
		this._workspaceIndicator = null;
		for (const btn of buttons)
			this._resetButton(btn);
		buttons.clear();
		if (this._searchPopup)
			this.releaseSearchPopup(this._searchPopup.box);
		this._settings = null;
		manager = null;
	}

	_scale() {
		return St.ThemeContext.get_for_stage(global.stage).scale_factor;
	}

	_isRtl(btn) {
		return btn.get_text_direction() === Clutter.TextDirection.RTL;
	}

	// boxpointer does not mirror alignment in rtl
	_alignSource(btn) {
		btn.menu.setSourceAlignment(this._isRtl(btn) ? 1.0 : 0.0);
	}

	_trackDirection(btn) {
		if (btn._globalMenuDirectionId)
			return;
		btn._globalMenuDirectionId = btn.connect('notify::text-direction',
			() => this._alignSource(btn));
	}

	_trackContainer(btn) {
		if (btn._globalMenuVisibleId)
			return;
		btn._globalMenuVisibleId = btn.container.connect('notify::visible', () => {
			if (btn._globalMenuHidden && btn.container.visible)
				btn.container.visible = false;
		});
	}

	_textShift(btn) {
		const box = btn.menu.box;
		const item = btn.itemsMenu.firstMenuItem;
		if (!item || !box.get_stage())
			return null;

		const side = this._isRtl(btn) ? St.Side.RIGHT : St.Side.LEFT;
		const inset = node => node.get_padding(side) + node.get_border_width(side);
		const bar = btn.get_theme_node();
		const title = bar.get_length('-natural-hpadding') - inset(bar);
		return inset(box.get_theme_node()) + inset(item.get_theme_node()) - title;
	}

	_styleWells(btn, radius) {
		const box = btn.menu.box;
		if (!box.get_stage())
			return;
		const node = box.get_theme_node();
		const inner = (node.get_padding(St.Side.TOP) + node.get_border_width(St.Side.TOP)) / this._scale();
		const well = Math.max(0, radius - inner);
		this._eachWell(btn.itemsMenu, `border-radius: 0 0 ${well}px ${well}px;`);
	}

	_eachWell(menu, style) {
		for (const child of menu.box.get_children()) {
			if (!child.menu)
				continue;
			child.menu.actor.set_style(style);
			this._eachWell(child.menu, style);
		}
	}

	_bmsEffects() {
		return global.blur_my_shell?._effects_manager ??
			global.blur_my_shell?.effects_manager ?? null;
	}

	_bmsBlurFactory(effects) {
		if (typeof effects?.new_native_dynamic_gaussian_blur_effect === 'function')
			return params => effects.new_native_dynamic_gaussian_blur_effect(params);
		if (typeof effects?.new_dual_kawase_blur_effect === 'function')
			return params => effects.new_dual_kawase_blur_effect(params);
		return null;
	}

	// the theme can change after login so this is read on every open
	// off stage the theme background reads as bogus
	_popupBaseColor(box) {
		if (!box.get_stage())
			return null;
		try {
			const color = box.get_theme_node().get_background_color();
			return {red: color.red, green: color.green, blue: color.blue};
		} catch {
			return null;
		}
	}

	_removeBlur(box, boxPointer) {
		boxPointer?.set_offscreen_redirect(Clutter.OffscreenRedirect.ALWAYS);
		if (!box._globalMenuBlur)
			return;
		const effects = this._bmsEffects();
		if (typeof effects?.remove === 'function')
			effects.remove(box._globalMenuBlur);
		else
			box.remove_effect?.(box._globalMenuBlur);
		box._globalMenuBlur = null;
	}

	_resetButton(btn) {
		btn.set_style(null);
		if (btn._globalMenuAppName)
			btn.setLabelStyle(null);
		btn.menu.actor.remove_style_class_name('global-menu-no-arrow');
		btn.menu.actor.remove_style_class_name('global-menu-accels-held');
		btn.menu.actor.set_style(null);
		btn.menu.box.set_style(null);
		this._eachWell(btn.itemsMenu, null);
		if (btn._globalMenuDirectionId) {
			btn.disconnect(btn._globalMenuDirectionId);
			btn._globalMenuDirectionId = 0;
		}
		if (btn._globalMenuVisibleId) {
			btn.container.disconnect(btn._globalMenuVisibleId);
			btn._globalMenuVisibleId = 0;
		}
		if (btn._globalMenuHidden) {
			btn.container.visible = true;
			btn._globalMenuHidden = false;
		}
		this._removeBlur(btn.menu.box, btn.menu.actor);
	}
}

function* accelLabels(actor) {
	for (const child of actor.get_children()) {
		if (child.has_style_class_name?.('global-menu-accel'))
			yield child;
		else
			yield* accelLabels(child);
	}
}

export function createManager(settings) {
	manager = new AppearanceManager(settings);
	return manager;
}
