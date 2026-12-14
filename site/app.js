// Progressive enhancement for the SoloSteward v2 architecture diagram.
// Plain JS, no frameworks, no network requests, no stored state.
(() => {
  'use strict';

  const arch = document.querySelector('[data-arch]');
  if (!arch) return;
  const panel = document.getElementById('module-panel');
  const dock = document.getElementById('panel-slot');
  const live = document.getElementById('arch-live');
  const index = document.getElementById('component-index');
  const buttons = Array.from(arch.querySelectorAll('button.mod'));
  const wide = window.matchMedia('(min-width: 64rem)');
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let current = null;

  const cell = (row, label) => row.querySelector(`[data-label="${label}"]`);

  function element(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function fact(label, content) {
    const wrap = element('div');
    wrap.append(element('dt', '', label));
    const dd = element('dd');
    dd.append(content);
    wrap.append(dd);
    return wrap;
  }

  function build(button) {
    const row = document.querySelector(`tr[data-module="${button.dataset.module}"]`);
    if (!row) return null;
    const name = row.querySelector('th').textContent;
    const layer = cell(row, 'Layer').firstElementChild.cloneNode(true);
    const description = cell(row, 'What it does').textContent;
    const contract = cell(row, 'Contract').textContent;
    const source = cell(row, 'Source').textContent;

    const heading = element('h4', '', name);
    const meta = element('p', 'panel-meaning');
    meta.append(layer);

    const body = element('div', 'panel-body');
    body.append(element('p', '', description));

    const facts = element('dl');
    facts.append(fact('Contract', document.createTextNode(contract)));
    facts.append(fact('Source', element('code', '', source)));
    body.append(facts);

    panel.replaceChildren(heading, meta, body);
    return { name, layer: layer.textContent.trim(), description };
  }

  function place(button) {
    if (wide.matches || !button) dock.append(panel);
    else button.closest('li').append(panel);
  }

  function close() {
    if (current) current.setAttribute('aria-expanded', 'false');
    current = null;
    panel.hidden = true;
    dock.append(panel);
  }

  function open(button) {
    if (current) current.setAttribute('aria-expanded', 'false');
    const info = build(button);
    if (!info) return;
    current = button;
    button.setAttribute('aria-expanded', 'true');
    place(button);
    panel.hidden = false;
    live.textContent = `${info.name} (${info.layer}): ${info.description}`;
    panel.scrollIntoView({ block: 'nearest', behavior: motion.matches ? 'auto' : 'smooth' });
  }

  for (const button of buttons) {
    button.addEventListener('click', () => {
      if (button === current) close();
      else open(button);
    });
  }

  arch.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !current) return;
    const back = current;
    close();
    back.focus();
  });

  if (index) index.open = false;

  const rehome = () => { if (current) place(current); };
  if (typeof wide.addEventListener === 'function') wide.addEventListener('change', rehome);
  else if (typeof wide.addListener === 'function') wide.addListener(rehome);
})();
