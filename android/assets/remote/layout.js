// One WebView, one remote document. React keeps all original controls, drafts and work.
(() => {
  const root = document.documentElement;
  if (window.top !== window || location.pathname !== '/' || root.dataset.kRemote !== 'true' ||
      !CSS.supports('selector(:has(*))') || !CSS.supports('selector(:popover-open)') || !window.HTMLDialogElement) return false;
  if (window.__kRemoteClose) return true;

  const media = matchMedia('(max-width: 700px)');
  const style = document.createElement('link');
  style.rel = 'stylesheet';
  style.href = '/__k_android/remote-layout-v1.css';
  let channel, styled = false, compact = false, header, options, composer;
  const button = (name, label) => {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = name;
    el.setAttribute('aria-label', label);
    return el;
  };

  // Static icons only. Text from K is assigned as text, never parsed as markup.
  const icon = (path, size = 20) =>
    '<svg aria-hidden="true" width="' + size + '" height="' + size +
    '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="' +
    path + '"/></svg>';
  const room = button('kr-room', '對話設定');
  room.setAttribute('aria-haspopup', 'dialog');
  room.innerHTML = '<span class="kr-title"></span><span class="kr-meta"><span class="kr-model"></span><span class="kr-effort"></span></span>';
  const title = room.querySelector('.kr-title');
  const model = room.querySelector('.kr-model');
  const effort = room.querySelector('.kr-effort');
  const more = button('kr-more', '更多電腦工具與狀態');
  more.innerHTML = icon('M5 12h.1M12 12h.1M19 12h.1', 24);
  more.querySelector('svg').setAttribute('stroke-width', '3.4');
  const place = button('kr-place', '工作位置，目前在電腦');
  place.setAttribute('aria-haspopup', 'dialog');
  place.innerHTML = '<span>電腦' + icon('M6 9l6 6 6-6', 15) + '</span>';

  const sheet = document.createElement('dialog');
  sheet.className = 'kr-places';
  sheet.setAttribute('aria-label', '工作位置');
  sheet.innerHTML =
    '<div class="modal-head"><h2>工作位置</h2><button type="button" aria-label="關閉">' + icon('M6 6l12 12M6 18L18 6') + '</button></div>' +
    '<a href="/__k_android/back-to-phone">' + icon('M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2M11 18h2', 22) +
    '<span><strong>手機</strong><small>在這支手機上工作</small></span>' + icon('M9 6l6 6-6 6', 18) + '</a>' +
    '<button type="button" aria-current="true">' + icon('M4 3h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2M12 17v4M8 21h8', 22) +
    '<span><strong>電腦</strong><small>連到電腦上的 K</small></span>' + icon('M5 12l4 4L19 6') + '</button>' +
    '<p></p>';
  sheet.addEventListener('click', e => {
    if (e.target.closest('button, a') || (e.target === sheet && e.clientY < sheet.getBoundingClientRect().top)) sheet.close();
  });
  place.onclick = () => {
    if (!sheet.isConnected) document.body.append(sheet);
    sheet.querySelector('p').textContent = document.querySelector('.voice-call-button.active, .voice-waveform')
      ? '切換前請先結束通話或聽寫。切到背景可能會掛斷或停止收音。'
      : '切換不會停止電腦上的工作。草稿和附件會留在原處。';
    sheet.showModal();
  };

  const expand = value => {
    root.classList.toggle('kr-expanded', value);
    more.setAttribute('aria-expanded', String(value));
  };
  more.onclick = () => expand(!root.classList.contains('kr-expanded'));
  room.onclick = () => {
    if (options?.isConnected && !options.disabled) options.click();
  };
  window.__kRemoteClose = () => {
    if (sheet.open) {
      sheet.close();
      return true;
    }
    const menu = document.querySelector('[popover="auto"]:popover-open');
    if (menu) {
      menu.hidePopover();
      return true;
    }
    if (!root.classList.contains('kr-expanded') || header?.closest('[inert]') ||
        document.querySelector('dialog[open], .mobile-backdrop')) return false;
    expand(false);
    return true;
  };

  function describe() {
    const name = header.querySelector('.header-breadcrumb h1')?.textContent || '通用工作台';
    // Dictation temporarily replaces the original settings button with a waveform.
    if (!options && composer?.isConnected) {
      title.textContent = name;
      room.setAttribute('aria-label', name + '，聽寫中');
      room.disabled = true;
      return;
    }
    const modelName = options?.querySelector('.mobile-model-name')?.textContent || '';
    const level = (options?.querySelector('.mobile-model-effort')?.textContent || '').replace(/^推理：/, '');
    const full = !!options?.querySelector('.mobile-access-warning');
    title.textContent = name;
    model.textContent = options ? (modelName || '電腦模式') : '聽寫中';
    effort.textContent = level ? '· ' + level.split(/[（(]/)[0].trim() : '';
    const shield = room.querySelector('.kr-shield');
    if (!full) shield?.remove();
    else if (!shield) {
      const glyph = options.querySelector('.mobile-access-warning').cloneNode(true);
      glyph.setAttribute('class', 'kr-shield');
      effort.after(glyph);
    }
    room.disabled = !options || options.disabled;
    room.setAttribute('aria-label', [name, modelName, level, full && '完整存取權', '對話設定'].filter(Boolean).join('，'));
  }

  // Observe only the original caption and settings for model/effort changes.
  const info = new MutationObserver(describe);
  function signal(value) {
    if (compact === value) return;
    compact = value;
    channel.postMessage(value ? 'compact' : 'regular');
  }
  function restore() {
    info.disconnect();
    if (sheet.open) sheet.close();
    root.classList.remove('kr-compact');
    expand(false);
    room.remove();
    more.remove();
    place.remove();
    header = options = composer = null;
    // Removing our own controls must not trigger an endless remount on a broken stylesheet.
    structure.takeRecords();
    signal(false);
  }
  function refresh() {
    if (!channel || !styled) return;
    if (document.hidden) return;
    const main = media.matches && document.querySelector('#root .app > main');
    const bar = main && main.querySelector(':scope > header');
    const card = main && main.querySelector('.composer-area .composer-card');
    const settings = card && card.querySelector('.composer-options > button.mobile-composer-options');
    const caption = bar && bar.querySelector('.header-title .header-breadcrumb');
    const valid = caption && !main.querySelector(':scope > .schedule-page') &&
      bar.querySelector('.header-status .remote-connection') &&
      card && card.querySelector('.composer-input') && (settings || card.querySelector('.voice-waveform'));
    if (!valid) return restore();
    if (bar === header && composer === card && options === settings && place.parentElement === bar && room.parentElement === bar &&
        more.parentElement === bar && compact) return;
    info.disconnect();
    if (header !== bar) expand(false);
    header = bar;
    options = settings;
    if (place.parentElement !== bar || room.parentElement !== bar || more.parentElement !== bar) bar.append(room, more, place);
    describe();
    composer = card;
    info.observe(caption, {childList: true, characterData: true, subtree: true});
    if (settings) info.observe(settings, {childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['disabled']});
    root.classList.add('kr-compact');
    // The Android fallback stays until a usable replacement has actually laid out.
    if (place.offsetWidth < 44 || place.offsetHeight < 44 || getComputedStyle(place).visibility !== 'visible') return restore();
    signal(true);
  }

  // A room change remounts the composer. Ignore all text streaming through the transcript.
  const structure = new MutationObserver(records => {
    for (const change of records) {
      if (!change.target.closest?.('.viewport, .kr-room, .kr-more, .kr-place')) {
        refresh();
        break;
      }
    }
  });
  window.addEventListener('message', event => {
    if (channel || event.data !== 'k-remote-layout-v1' || event.ports.length !== 1 || event.source !== null) return;
    channel = event.ports[0];
    refresh();
  });
  style.onload = () => {
    if (!document.getElementById('root')) return;
    styled = true;
    structure.observe(document.getElementById('root'), {childList: true, subtree: true});
    media.addEventListener('change', refresh);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('resize', refresh);
    refresh();
  };
  document.head.append(style);
  return true;
})()
