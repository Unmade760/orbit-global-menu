
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {acceleratorLabel} from './accelerator.js';
import * as Appearance from './appearance.js';

// st has no css opacity so set the 55 percent colour
// on the actor
const ACCEL_OPACITY = 140;

const openButtons = new Set();
let menuOpenedHandler = null;

export function isAnyMenuOpen() {
	return openButtons.size > 0;
}

export function setMenuOpenedHandler(handler) {
	menuOpenedHandler = handler;
}

function addAccelLabel(item, text) {
	const label = new St.Label({
		text,
		style_class: 'global-menu-accel',
		x_expand: true,
		x_align: Clutter.ActorAlign.END,
		y_align: Clutter.ActorAlign.CENTER,
	});
	item.add_child(label);
	// a non reactive item gets the insensitive style
	// which greys label and shortcut together
	const sync = () => {
		label.opacity = item.reactive ? ACCEL_OPACITY : 255;
	};
	item.connect('notify::reactive', sync);
	sync();
}

export const MenuBarButton = GObject.registerClass(
class MenuBarButton extends PanelMenu.Button {
	_init(label, params = {}) {
		super._init(0.0, label);

		this._titleLabel = new St.Label({
			text: label,
			y_align: Clutter.ActorAlign.CENTER,
			style_class: 'panel-button-label',
		});
		this.add_child(this._titleLabel);

		this._globalMenuButton = true;
		this._globalMenuAppName = !!params.appName;
		this.menu.actor.add_style_class_name('global-menu-popup');

		this._itemsScroll = new St.ScrollView({
			hscrollbar_policy: St.PolicyType.NEVER,
			vscrollbar_policy: St.PolicyType.AUTOMATIC,
			overlay_scrollbars: true,
			clip_to_allocation: true,
		});
		this.itemsMenu = new PopupMenu.PopupMenuSection();
		this._itemsScroll.add_child(this.itemsMenu.box);
		this._itemsScroll._delegate = this.itemsMenu;
		this.itemsMenu.actor = this._itemsScroll;
		this.menu.addMenuItem(this.itemsMenu);

		this._itemsSource = null;
		if (this._globalMenuAppName) {
			const openMenu = this.menu.open.bind(this.menu);
			this.menu.open = (...args) => {
				if (this.menu.isOpen)
					return false;
				if (typeof this._itemsSource === 'function')
					this._rebuild(this._itemsSource());
				if (this.itemsMenu.isEmpty())
					return false;
				return openMenu(...args);
			};
		}
		// connected before the panel menu manager so the set is current when its grab moves focus
		this.menu.connect('open-state-changed', (menu, open) => {
			if (open) {
				openButtons.add(this);
				menuOpenedHandler?.();
				if (!this._globalMenuAppName && typeof this._itemsSource === 'function')
					this._rebuild(this._itemsSource());
				Appearance.onMenuOpened(this);
				params.onOpen?.(this);
			} else {
				openButtons.delete(this);
				params.onClose?.(this);
			}
		});

		Appearance.registerButton(this);
	}

	setLabel(text) {
		this._titleLabel.text = text;
		this.accessible_name = text;
	}

	setLabelStyle(style) {
		this._titleLabel.set_style(style);
	}

	setItems(items) {
		this._itemsSource = items;
		if (typeof items === 'function') {
			// popupmenu open refuses an empty menu
			// so keep a placeholder until the rebuild
			this.itemsMenu.removeAll();
			if (!this._globalMenuAppName)
				this.itemsMenu.addMenuItem(new PopupMenu.PopupMenuItem(''));
		} else {
			this._rebuild(items);
		}
	}

	_rebuild(specs) {
		this.itemsMenu.removeAll();
		this._buildInto(specs, this.itemsMenu);
	}

	_buildInto(specs, parentMenu) {
		for (const spec of specs) {
			if (spec.separator) {
				parentMenu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
			} else if (spec.children) {
				const subMenu = new PopupMenu.PopupSubMenuMenuItem(spec.label);
				if (spec.enabled === false)
					subMenu.setSensitive(false);
				if (spec.key)
					subMenu._globalMenuKey = spec.key;
				this._buildInto(spec.children, subMenu.menu);
				subMenu.connect('key-focus-in', () => this._scrollTo(subMenu));
				subMenu.menu.actor.connect('notify::height', () => {
					if (subMenu.menu.isOpen)
						this._scrollTo(subMenu.menu.actor);
				});
				parentMenu.addMenuItem(subMenu);
			} else {
				const item = new PopupMenu.PopupMenuItem(spec.label);
				const accel = acceleratorLabel(spec.accel);
				if (accel)
					addAccelLabel(item, accel);
				if (spec.enabled === false)
					item.setSensitive(false);
				if (spec.ornament !== undefined)
					item.setOrnament(spec.ornament);
				if (spec.key)
					item._globalMenuKey = spec.key;
				if (spec.onActivate)
					item.connect('activate', spec.onActivate);
				item.connect('key-focus-in', () => this._scrollTo(item));
				parentMenu.addMenuItem(item);
			}
		}
	}

	_scrollTo(actor) {
		if (actor.get_stage())
			ensureActorVisibleInScrollView(this._itemsScroll, actor);
	}
});
