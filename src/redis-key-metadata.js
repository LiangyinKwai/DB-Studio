// Keep SCAN names compatible with existing consumers; type metadata is scoped
// to the same connection/DB/page and never inferred from a key's spelling.
export function mergeRedisKeyPage(current, response, reset = false) {
  const incoming = (response.keys || []).filter(key => typeof key === 'string');
  const keys = [...new Set([...(reset ? [] : current.keys || []), ...incoming])];
  const keyTypes = new Map(reset ? [] : current.keyTypes instanceof Map ? current.keyTypes : []);
  const types = response.keyTypes && typeof response.keyTypes === 'object' ? response.keyTypes : {};
  for (const key of incoming) {
    keyTypes.delete(key);
    if (Object.hasOwn(types, key) && typeof types[key] === 'string' && types[key]) keyTypes.set(key, types[key]);
  }
  return { keys, keyTypes };
}

export function redisPageKeyType(page, key) {
  if (page?.keyTypes instanceof Map) return page.keyTypes.get(key);
  return page?.keyTypes && Object.hasOwn(page.keyTypes, key) ? page.keyTypes[key] : undefined;
}

// A label is never the identity sent to Redis. SCAN can return an empty
// name, leading/trailing spaces or control characters in an existing key.
export function redisKeyLabel(key) {
  if (key === '') return '（空键名）';
  return /[\u0000-\u001f\u007f]|^\s|\s$/u.test(key) ? JSON.stringify(key) : key;
}
