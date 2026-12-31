/** Resolve a shortcut for one platform, including older dual-platform hints. */
export function formatShortcut(label, platform = '') {
  const text = String(label ?? '').replace(/⌘\s*\/\s*Ctrl|Ctrl\s*或\s*⌘/gu, '⌘');
  if (/mac|iphone|ipad|ipod/i.test(String(platform))) return text;
  return text.replaceAll('⌘', 'Ctrl').replaceAll('⇧', 'Shift').replaceAll('⌥', 'Alt').replaceAll('↵', 'Enter');
}

export function shortcutLabel(label) {
  const browser = globalThis.navigator;
  return formatShortcut(label, browser?.userAgentData?.platform || browser?.platform);
}
