// Run against the built pages and isolated preload. No real files, devices or providers.
export async function checkMiniApp(wc, label) {
  wc.debugger.attach();
  try {
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {enabled:true});
    if (label === 'micro-snap-editor') return await checkSnap(wc);
    return await wc.executeJavaScript(`(${checkControls})(${JSON.stringify(label)})`);
  } finally {
    wc.debugger.detach();
  }
}

async function checkSnap(wc) {
  const issues = [];
  const run = script => wc.executeJavaScript(script);
  const tool = name => run(`document.querySelector('[data-tool="${name}"]').click()`);
  const active = name => run(`Boolean(document.querySelector('.snap-tool-button.selected[data-tool="${name}"][aria-pressed=true]'))`);
  const rect = await run("document.querySelector('#annotation-canvas').getBoundingClientRect().toJSON()");
  // A real pointer sequence is needed for setPointerCapture and release.
  const mouse = (type,x,y) => wc.debugger.sendCommand('Input.dispatchMouseEvent', {
    type, x:rect.left+x*rect.width, y:rect.top+y*rect.height, button:'left',
    buttons:type === 'mouseReleased' ? 0 : 1, clickCount:1,
  });
  async function draw(y) {
    await mouse('mousePressed',.25,y);
    await mouse('mouseMoved',.7,y);
    await mouse('mouseReleased',.7,y);
  }
  const painted = y => run(`(() => {
    const canvas = document.querySelector('#annotation-canvas');
    const pixels = canvas.getContext('2d').getImageData(canvas.width*.4,canvas.height*${y}-6,24,12);
    return pixels.data.some((value, i) => i%4 === 3 && value > 0);
  })()`);
  await tool('arrow');
  await draw(.56);
  if (!await painted(.56)) throw new Error('first arrow not drawn');
  if (!await active('arrow')) issues.push('arrow mode reset after drawing');
  await draw(.8);
  if (!await painted(.56) || !await painted(.8)) issues.push('second arrow missing');
  await run("document.querySelector('#snap-root').dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true}))");
  if (!await painted(.56) || await painted(.8)) issues.push('undo did not keep only the first arrow');
  await tool('arrow');
  if (!await active('select')) issues.push('repeat click did not restore select');

  for (const name of ['line','shape','highlight','blur','step','cursor']) {
    await tool(name);
    await mouse('mousePressed',.3,.57);
    await mouse('mouseMoved',.45,.76);
    await mouse('mouseReleased',.45,.76);
    if (!await active(name) || !await run("!document.querySelector('#property-panel').hidden")) {
      issues.push(name+' did not keep its tool and properties');
    }
  }

  await tool('text');
  await mouse('mousePressed',.35,.67);
  await mouse('mouseReleased',.35,.67);
  const menuIssues = await run(`(() => {
    const errors = [];
    const input = document.querySelector('#text-entry');
    if (input.closest('[hidden]')) return ['text input did not open'];
    input.value = 'Пример';
    input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
    const trigger = document.querySelector('#annotation-font-family-trigger');
    trigger.click();
    if (trigger.getAttribute('aria-expanded') !== 'true') errors.push('font list did not open');
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
    if (trigger.getAttribute('aria-expanded') !== 'false' || document.activeElement !== trigger ||
        document.querySelector('#property-panel').hidden) errors.push('Escape closed more than the font list');
    return errors;
  })()`);
  if (!await active('text')) issues.push('text mode reset');
  return issues.concat(menuIssues);
}

// Serialized into the test renderer. Keep this function self-contained.
async function checkControls(label) {
  const $ = selector => document.querySelector(selector);
  const issues = [];
  const check = (ok, message) => { if (!ok) issues.push(message); };
  const key = (target,key,options={}) => target.dispatchEvent(new KeyboardEvent('keydown',
    {key,bubbles:true,cancelable:true,...options}));
  if (label === 'quick-chat') {
    const field = $('#user-message');
    field.value = 'Черновик';
    for (const [buttonId, menuId] of [['#command-menu-button','#command-menu'],['#thinking-mode-button','#thinking-mode-menu']]) {
      const button = $(buttonId), menu = $(menuId);
      button.focus();
      button.click();
      const options = [...menu.querySelectorAll('button:enabled')];
      check(!menu.hidden && document.activeElement === options[0], menuId+' initial focus');
      key(document.activeElement,'ArrowDown');
      check(document.activeElement === options[1], menuId+' ArrowDown');
      key(document.activeElement,'End');
      check(document.activeElement === options.at(-1), menuId+' End');
      key(document.activeElement,'ArrowUp');
      check(document.activeElement === options.at(-2), menuId+' ArrowUp skips disabled');
      key(document.activeElement,'Escape');
      check(menu.hidden && button.getAttribute('aria-expanded') === 'false' && document.activeElement === button,
        menuId+' Escape and focus');
      if (!menu.hidden) button.click();
    }
    $('#command-menu-button').click();
    $('[data-command-id="sample"]').click();
    $('#command-prompt-form').requestSubmit();
    check(!$('#active-command-row').hidden && $('#command-select').value === 'sample','command selection');
    $('#command-menu-button').click();
    check(document.activeElement.dataset.commandId === 'sample','selected command not focused on reopen');
    $('#thinking-mode-button').click();
    check($('#command-menu').hidden && !$('#thinking-mode-menu').hidden,'both menus open');
    field.focus();
    check($('#thinking-mode-menu').hidden,'menu remained open outside composer controls');
    $('#clear-command-selection').click();
    check($('#active-command-row').hidden && field.value === 'Черновик','draft after clearing command');
  }
  if (label === 'micro-capture') {
    const selected = name => Boolean($('.timeline-tool.is-active[data-timeline-tool="'+name+'"][aria-pressed=true]'));
    for (const name of ['marker','razor']) {
      const button = $('[data-timeline-tool="'+name+'"]');
      button.click();
      check(selected(name) && $('#timeline-stage').dataset.mode === name, name+' state');
      button.click();
      check(selected('select') && $('#timeline-stage').dataset.mode === 'select', name+' not cancelled');
    }
    key(document.body,'5',{code:'Digit5'});
    key(document.body,'5',{code:'Digit5',repeat:true});
    check($('[data-tool=arrow]').getAttribute('aria-pressed') === 'true','holding shortcut clears tool');
    $('#preview-expand-toggle').click();
    check($('.preview-focus-tools [data-tool=arrow]').getAttribute('aria-pressed') === 'true','expanded preview tool mismatch');
    $('#preview-expand-toggle').click();
  }
  if (label === 'micro-dictate') {
    const emit = window.uiFixture.dictate;
    const widget = $('#widget');
    emit({kind:'recording', startedAtMs:Date.now()-65000});
    check($('#w-time').textContent === '1:05','initial elapsed time');
    for (const [kind,part] of [['processing','proc'],['done','done'],['error','err']]) {
      emit({kind,message:'Не удалось распознать речь. Проверь подключение к серверу и повтори попытку. '.repeat(3)});
      const visible = [...widget.querySelectorAll('.w-part')].filter(el => el.offsetHeight);
      check(visible.length === 1 && visible[0].dataset.part === part && widget.classList.contains(kind),kind+' state');
      const box = widget.getBoundingClientRect();
      check(box.right <= innerWidth && box.bottom <= innerHeight && box.top >= 0,kind+' widget clipped');
    }
    emit({kind:'hidden'});
    emit({kind:'recording',startedAtMs:Date.now()});
    check(widget.classList.contains('recording') && !widget.classList.contains('leaving') &&
      $('#w-time').textContent === '0:00','recording restart');
  }
  return issues;
}
