const textType = /^(?:(?:pg_catalog\.)?(?:text|character(?: varying)?|varchar|char|bpchar)|tinytext|mediumtext|longtext)(?:\b|\()/i;

function temporalField(dataType, driver) {
  const type = dataType.replace(/\(\d+\)/g, '').trim().toLowerCase();
  if (type === 'date') return { inputType: 'date', current: 'CURRENT_DATE', label: '选择日期' };
  if (type === 'time' || type === 'time without time zone') return { inputType: 'time', current: driver === 'postgres' ? 'LOCALTIME' : 'CURRENT_TIME', label: '选择时间' };
  if (type === 'timetz' || type === 'time with time zone') {
    return { inputType: 'time', current: 'CURRENT_TIME', label: '选择时间（UTC）', offset: '+00:00' };
  }
  if (type === 'timestamptz' || type === 'timestamp with time zone') {
    return { inputType: 'datetime-local', current: 'CURRENT_TIMESTAMP', label: '选择日期时间（UTC）', offset: '+00:00' };
  }
  if (['datetime', 'timestamp', 'timestamp without time zone'].includes(type)) {
    return { inputType: 'datetime-local', current: driver === 'postgres' ? 'LOCALTIMESTAMP' : 'CURRENT_TIMESTAMP', label: '选择日期时间' };
  }
  return null;
}

function readFieldValue(input, dataType, original) {
  const mode = input.dataset.mutationValue;
  if (mode === 'null') return original === null ? undefined : null;
  if (mode === 'empty') return original === '' ? undefined : '';
  const text = input.value;
  if (!text || (!textType.test(dataType) && !text.trim())) return undefined;
  if (typeof original !== 'string') return text;
  // Textareas normalize CR and CRLF to LF. Never dirty a value just because
  // the browser displayed it, and retain the source separators during edits.
  if (text === original || text === original.replace(/\r\n?/g, '\n')) return undefined;
  if (!original.includes('\r') || !text.includes('\n')) return text;
  const separators = original.matchAll(/\r\n?|\n/g);
  const first = separators.next().value[0];
  let line = 0;
  return text.replace(/\n/g, () => line++ === 0 ? first : separators.next().value?.[0] ?? first);
}

export function readRowInput(input, dataType = '', driver, original) {
  const current = temporalField(dataType, driver)?.current;
  if (input.dataset.mutationValue === 'current' && current === input.value) return { expression: current, value: undefined };
  const value = readFieldValue(input, dataType, original);
  if (typeof value === 'string' && /^(?:bool(?:ean)?|tinyint\(1\))$/i.test(dataType)) {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === 'false') return { value: normalized === 'true' };
  }
  return { value };
}

export function mountRowInputShortcuts(input, field, driver, { primaryKey = false, original } = {}) {
  const dataType = field.dataType || '';
  const parent = input.parentElement;
  const editing = original !== undefined;
  const initial = original ?? '';
  if (textType.test(dataType) || /^jsonb?$/i.test(dataType) || /[\r\n\0]/.test(initial)) {
    const area = document.createElement('textarea');
    area.id = input.id;
    area.dataset.mutationColumn = input.dataset.mutationColumn;
    area.spellcheck = false;
    area.defaultValue = initial;
    area.rows = /[\r\n]/.test(initial) || initial.length > 96 ? 3 : 1;
    input.replaceWith(area);
    input = area;
  }
  const placeholder = original === null ? 'NULL' : original === '' ? '空字符串' : editing ? '留空不修改' : '';
  input.placeholder = placeholder;
  const baseline = input.value;
  const tools = document.createElement('div');
  tools.className = 'mutation-field-tools';
  let picker;
  const setValue = (value, mode = '', fromPicker = false) => {
    if (input.value !== value) input.value = value;
    if (picker && !fromPicker) picker.value = '';
    if (mode) input.dataset.mutationValue = mode;
    else delete input.dataset.mutationValue;
    input.placeholder = mode === 'empty' ? '空字符串' : placeholder;
    reset.hidden = !mode && value === baseline;
  };
  const button = (label, run) => {
    const control = document.createElement('button');
    control.className = 'quiet-btn';
    control.type = 'button';
    control.textContent = label;
    control.setAttribute('aria-label', `${field.name} · ${label}`);
    control.addEventListener('click', run);
    return control;
  };
  const reset = button(editing ? '还原' : '清空输入', () => {
    setValue(baseline);
    input.focus({ preventScroll: true });
  });
  reset.hidden = true;
  const temporal = temporalField(dataType, driver);
  if (temporal) {
    picker = document.createElement('input');
    picker.type = temporal.inputType;
    if (picker.type !== 'date') picker.step = '1';
    picker.required = false;
    picker.className = 'mutation-temporal-picker';
    picker.setAttribute('aria-label', `${field.name} · ${temporal.label}`);
    picker.addEventListener('change', () => {
      if (!picker.value) { setValue(''); return; }
      const selected = picker.value.replace('T', ' ');
      const seconds = /^(?:\d+-\d{2}-\d{2} )?\d{2}:\d{2}$/u.test(selected) ? ':00' : '';
      setValue(selected + seconds + (temporal.offset || ''), '', true);
    });
    // Only the text field is submitted. Keep the native picker available even
    // on WebKit versions that lack showPicker().
    const details = document.createElement('details');
    details.className = 'mutation-temporal-options';
    const trigger = document.createElement('summary');
    trigger.textContent = temporal.label;
    details.append(trigger, picker);
    tools.append(details);
    // Only insert and SQLite refresh the row to read back database expressions.
    if (!editing || driver === 'sqlite') tools.append(button(temporal.inputType === 'date' ? '今天' : '现在', () => setValue(temporal.current, 'current')));
  } else if (/^(?:bool(?:ean)?|tinyint\(1\))$/i.test(dataType)) {
    tools.append(button('True', () => setValue('true')), button('False', () => setValue('false')));
  } else if (/^jsonb?$/i.test(dataType)) {
    tools.append(button('{}', () => setValue('{}')), button('[]', () => setValue('[]')));
  } else if (dataType.toLowerCase() === 'uuid' && typeof globalThis.crypto?.randomUUID === 'function') {
    tools.append(button('生成 UUID', () => setValue(crypto.randomUUID())));
  }
  if (field.nullable && !primaryKey) tools.append(button('设为 NULL', () => setValue('NULL', 'null')));
  if (textType.test(dataType)) tools.append(button('空字符串', () => setValue('', 'empty')));
  if (!tools.childElementCount) return;
  input.addEventListener('input', () => setValue(input.value));
  tools.append(reset);
  parent.append(tools);
}
