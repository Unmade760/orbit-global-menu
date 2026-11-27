import GLib from 'gi://GLib';

// cjk labels append the mnemonic in brackets so strip it
export function stripMnemonic(label) {
	return (label ?? '')
		.replace(/\s*\([_&][^_&)]\)(…|\.\.\.)?$/u, '$1')
		.replace(/_(.?)/gu, '$1');
}

export function labelKey(label) {
	const normalized = (label ?? '').trim().normalize('NFC');
	return GLib.utf8_casefold(normalized, -1).normalize('NFC');
}
