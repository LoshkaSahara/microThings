// Serialized into a sandboxed renderer by ui-matrix. Only the test preload can delay replies.
export async function checkInteractions(label) {
  const fixture = window.uiFixture;
  const $ = selector => document.querySelector(selector);
  const click = selector => $(selector).click();
  const issues = [];
  const check = (ok, message) => { if (!ok) issues.push(message); };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(condition, message) {
    const end = Date.now()+2500;
    while (!condition()) {
      if (Date.now() > end) throw new Error([...issues, message].join(', '));
      await wait(15);
    }
  }
  async function release(fail) {
    await until(fixture.held, 'fixture request missing');
    fixture.release(fail);
    await wait(0); // drain the isolated world's promise callbacks
  }

  if (label === 'main') {
    click('.sidebar [data-page="settings"]');
    const general = '[data-settings-section="general"]';
    const group = id => '[data-group-id="general-'+id+'"] .setting-group-head';
    const expanded = id => $(group(id)).getAttribute('aria-expanded') === 'true';
    click(group('appearance'));
    click(general);
    check(expanded('system') && expanded('appearance') && expanded('ai'), 'untouched groups collapsed');
    for (const id of ['system','appearance','ai']) if (expanded(id)) click(group(id));
    click(general);
    check(!expanded('system') && !expanded('appearance') && !expanded('ai'), 'closed groups reopened');

    fixture.holdNext('micromeet_get_config');
    click('[data-settings-section="microMeet"]');
    click('[data-micromeet-settings-section="dictate"]');
    await until(() => $('#mm-setting-dictate-model').options[0].value === '', 'dictation not ready');
    await release();
    const before = fixture.saves();
    const toggle = $('#mm-setting-ppt');
    const checked = toggle.getAttribute('aria-checked');
    toggle.click();
    check(toggle.getAttribute('aria-checked') !== checked && fixture.saves() === before+1, 'dictation toggle handled more than once');
    click(general);
    check(expanded('system') && !expanded('appearance') && expanded('ai'), 'group defaults not restored');
    return issues;
  }

  const item = id => '.mm-meeting-item[data-id="'+id+'"]';
  const select = id => click(item(id));
  const title = () => $('#mm-title-input')?.value;
  const first = title();
  const second = $(item('second')).title;
  for (const fail of [false,true]) {
    fixture.holdNext('micromeet_get_meeting');
    select('second');
    check(!$('#mm-delete-btn'), 'previous actions during load');
    select('sample');
    await wait(0);
    await release(fail);
    check(title() === first && $(item('sample')).classList.contains('active'), 'stale meeting '+(fail?'failure':'success'));
    select('sample');
    await until(() => title() === first, 'cannot reselect first meeting');
  }
  fixture.holdNext('micromeet_get_meeting');
  select('second');
  await release(true);
  check(!$('.mm-meeting-item.active') && $('#mm-view-col').innerText.includes('Тестовый сбой'), 'failed meeting still selected');
  select('sample');
  await until(() => title() === first, 'retry after error');

  fixture.holdNext('micromeet_remove_meeting_tag');
  click('.mm-chip.tag .mm-chip-remove');
  select('second');
  await until(() => title() === second, 'second meeting not shown');
  await release();
  check($('.mm-chip.tag')?.innerText === 'План', 'unrelated meeting tags overwritten');
  check(!$(item('sample')+' .mm-mi-tag'), 'removed tag remains in list');

  for (const [button, selector] of [['#mm-tag-filter','.mm-filter-pop'], ['[data-add="tags"]','.mm-ac-pop']]) {
    click(button);
    const pop = $(selector);
    check(pop.scrollHeight > pop.clientHeight, 'expected scrollable '+selector);
    pop.lastElementChild.dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:150}));
    pop.scrollTop = pop.scrollHeight;
    pop.dispatchEvent(new Event('scroll'));
    check(pop.isConnected && pop.scrollTop > 0, 'scroll dismissed '+selector);
    document.body.dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:150}));
    check(!pop.isConnected, 'outside wheel did not dismiss '+selector);
  }

  const search = value => {
    const input = $('#mm-search');
    input.value = value;
    input.dispatchEvent(new Event('input',{bubbles:true}));
  };
  const ids = () => [...document.querySelectorAll('.mm-meeting-item')].map(el => el.dataset.id).join(',');
  search('В');
  await wait(350);
  check(ids() === 'sample,second', 'one letter hides all meetings');
  fixture.holdNext('micromeet_search');
  search('Обсуждение');
  await until(fixture.held, 'first search missing');
  check($('#mm-meeting-list').innerText.includes('Поиск'), 'pending search looks empty');
  search('Вторая');
  await until(() => ids() === 'second', 'second search missing');
  await release();
  check(ids() === 'second', 'stale search results');
  fixture.holdNext('micromeet_search');
  search('Ошибка');
  await release(true);
  check($('#mm-meeting-list').innerText.includes('Не удалось'), 'search error looks empty');
  search('Несуществующая');
  await until(() => $('#mm-meeting-list').innerText.includes('Ничего не найдено'), 'empty search');
  click('#mm-tag-filter');
  click('.mm-filter-pop [data-value="План"]');
  search('');
  await until(() => ids() === 'second', 'clear search lost filter');
  click('#mm-tag-filter');
  check(ids() === 'sample,second', 'clear filter lost meetings');

  fixture.holdNext('micromeet_add_meeting_tag');
  click('[data-add="tags"]');
  const field = $('.mm-chip-input');
  field.value = 'Пример';
  field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter', bubbles:true}));
  select('sample');
  await until(() => title() === first, 'cannot switch during tag save');
  select('second');
  await until(() => title() === second, 'cannot return during tag save');
  await release();
  check($('.mm-chip.tag [data-rm="Пример"]') && $(item('second')+' .mm-mi-tags').innerText.includes('Пример'),
    'saved tag absent on return');

  fixture.holdNext('micromeet_delete_meeting');
  click('#mm-delete-btn');
  const confirm = '[data-mm-action="confirm"]';
  await until(() => $(confirm), 'delete confirmation missing');
  click(confirm);
  await until(fixture.held, 'fixture delete missing');
  select('sample');
  await until(() => title() === first, 'cannot switch while deleting');
  await release();
  check(ids() === 'sample' && title() === first && $(item('sample')).classList.contains('active'),
    'deletion cleared unrelated selection');
  click('#mm-delete-btn');
  await until(() => $('.modal-backdrop:not(.is-closing) '+confirm), 'second confirmation missing');
  click(confirm);
  await until(() => !ids() && !title() && $('.mm-empty-state'), 'last deletion did not clear meeting');
  return issues;
}
