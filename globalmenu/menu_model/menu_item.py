#!/usr/bin/python3

import dbus


def format_label(parts):
	separator = u'\u0020\u0020\u00BB\u0020\u0020'
	return separator.join(parts)


class DbusGtkMenuItem(object):

	def __init__(self, item, path=[], enabled=True):
		self.path = path
		self.separator = False
		self.action = str(item.get('action', ''))
		self.submenu = ':submenu' in item
		self.target = item.get('target')
		self.accel = str(item.get('accel', ''))
		self.shortcut = str(item.get('shortcut', ''))
		self.label = item.get('label', '')
		self.text = format_label(self.path + [self.label])
		self.enabled = enabled
		self.toggle_type = ''
		self.toggle_state = False
		self.app_menu = False
		self.section = None

	def set_toggle(self, state):
		if not len(state):
			return
		state = state[0]
		if self.target is not None:
			self.toggle_type = 'radio'
			self.toggle_state = state == self.target
		elif isinstance(state, (bool, dbus.Boolean)):
			self.toggle_type = 'checkmark'
			self.toggle_state = bool(state)


class DbusAppMenuItem(object):

	def __init__(self, item, path=[]):
		self.path  = path
		self.action = int(item[0])
		self._props = {}
		self.update_props(item[1])
		self.text = format_label(self.path + [self.label])
		self.section = None
		self.children = []

	def get_shorcut(self, item):
		shortcut = item.get('shortcut', '')
		if len(shortcut) == 0:
			return shortcut

		shortcut = shortcut[0]
		ret = ''
		for i, v in enumerate(shortcut):
			ret += '<' + v + '>' if (i != len(shortcut) - 1) else v
		return ret

	def update_props(self, updated, removed=()):
		self._props.update(updated)
		for name in removed:
			self._props.pop(name, None)
		props = self._props
		self.submenu = props.get('children-display') == 'submenu'
		self.accel = self.get_shorcut(props)
		self.separator = props.get('type', 'standard') == 'separator'
		self.label = props.get('label', '')
		self.enabled = props.get('enabled', True)
		self.visible = props.get('visible', True)
		self.toggle_state = props.get('toggle-state', -1) == 1
		self.toggle_type = props.get('toggle-type', '')
		self.icon_data = props.get('icon-data', props.get('icon_data', bytearray()))
