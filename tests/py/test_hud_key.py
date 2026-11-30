# The HUD key is grabbed on X11 through libkeybinder, which fails when the
# shell already holds the chord. GNOME binds <Alt>space (activate-window-menu),
# <Super>space and <Shift><Super>space (switch-input-source).

import logging
import re
import time
from types import SimpleNamespace

import pytest

# Defaults of GNOME 48 that the rules for this project list, plus the three
# bindings on the space bar
GNOME_DEFAULT_BINDINGS = {
	'<Alt>space', '<Super>space', '<Shift><Super>space',
	'<Control><Alt>Left', '<Control><Alt>Right', '<Control><Alt>Up', '<Control><Alt>Down',
	'<Control><Shift><Alt>Left', '<Control><Shift><Alt>Right',
	'<Control><Shift><Alt>Up', '<Control><Shift><Alt>Down',
	'<Alt>F2', '<Shift><Alt>F6', 'Print', '<Shift>Print', '<Alt>Print',
	'<Ctrl><Shift><Alt>R', '<Control><Alt>Delete',
} | {'<Super>%d' % n for n in range(1, 10)}


def normalize_chord(chord):
	mods = re.findall(r'<(\w+)>', chord)
	key = re.sub(r'<\w+>', '', chord)
	alias = {'control': 'ctrl', 'primary': 'ctrl'}
	return (frozenset(alias.get(m.lower(), m.lower()) for m in mods), key.lower())


@pytest.fixture
def hud_bind(monkeypatch):
	import dbus
	from gi.repository import GLib
	from globalmenu import keybinder

	bound = []

	class FakeKeybinder:
		result = True

		@staticmethod
		def init():
			pass

		@staticmethod
		def bind(chord, callback, *args):
			bound.append(chord)
			return FakeKeybinder.result

	class Loop:
		def run(self):
			pass

	monkeypatch.setattr(keybinder, 'Keybinder', FakeKeybinder)
	monkeypatch.setattr(keybinder, 'DBusGMainLoop', lambda **kw: None)
	monkeypatch.setattr(keybinder, 'DbusMenu', lambda: None)
	monkeypatch.setattr(dbus, 'SessionBus', lambda: SimpleNamespace(name_has_owner=lambda name: True))
	monkeypatch.setattr(GLib, 'MainLoop', Loop)
	if hasattr(keybinder, 'Gtk'):
		monkeypatch.setattr(keybinder.Gtk, 'init', lambda: None)

	def run(bind_result=True):
		FakeKeybinder.result = bind_result
		keybinder.run_keybinder(lambda *a: None)
		return bound

	return run


def test_hud_chord_is_not_one_gnome_binds_by_default(hud_bind):
	(chord,) = hud_bind()
	taken = {normalize_chord(c) for c in GNOME_DEFAULT_BINDINGS}
	assert normalize_chord(chord) not in taken


def test_failed_hud_bind_is_logged(hud_bind, caplog):
	with caplog.at_level(logging.WARNING):
		(chord,) = hud_bind(bind_result=False)
	assert chord in caplog.text


def test_successful_hud_bind_logs_nothing(hud_bind, caplog):
	with caplog.at_level(logging.WARNING):
		hud_bind()
	assert caplog.text == ''


def test_the_reader_waits_for_the_service_before_reading_menus(hud_bind, monkeypatch):
	# command.py starts the service and the reader together
	import dbus
	from globalmenu import keybinder

	owned = iter([False, False, True])
	events = []

	class Bus:
		def name_has_owner(self, name):
			has = next(owned)
			events.append(('owner', name, has))
			return has

	monkeypatch.setattr(dbus, 'SessionBus', Bus)
	monkeypatch.setattr(time, 'sleep', lambda s: None)
	monkeypatch.setattr(keybinder, 'DbusMenu', lambda: events.append('reader'))
	hud_bind()
	assert events[-1] == 'reader'
	assert events[-2] == ('owner', 'space.unmade.GlobalMenu', True)


def test_hud_bind_initializes_gtk_and_keybinder_before_binding(monkeypatch):
	import dbus
	from gi.repository import GLib
	from globalmenu import keybinder

	events = []

	class FakeKeybinder:
		@staticmethod
		def init():
			events.append('keybinder.init')

		@staticmethod
		def bind(chord, callback, *args):
			events.append(('keybinder.bind', chord))
			return True

	class Loop:
		def run(self):
			pass

	monkeypatch.setattr(keybinder, 'Keybinder', FakeKeybinder)
	monkeypatch.setattr(keybinder, 'DBusGMainLoop', lambda **kw: None)
	monkeypatch.setattr(keybinder, 'DbusMenu', lambda: None)
	monkeypatch.setattr(dbus, 'SessionBus', lambda: SimpleNamespace(name_has_owner=lambda name: True))
	monkeypatch.setattr(GLib, 'MainLoop', Loop)
	if hasattr(keybinder, 'Gtk'):
		monkeypatch.setattr(keybinder.Gtk, 'init', lambda: events.append('gtk.init'))

	keybinder.run_keybinder(lambda *a: None)
	assert events == ['gtk.init', 'keybinder.init', ('keybinder.bind', '<Ctrl><Super>space')]
