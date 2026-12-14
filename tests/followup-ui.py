# Optional Chromium renderer smoke test; requires Python playwright and Chromium.
# All native calls use fixtures, no real provider or hardware is accessed.
from pathlib import Path
from playwright.sync_api import sync_playwright
import re, json, base64, os
root=Path(__file__).resolve().parents[1]
modules={}
def add(path):
    p,_,q=path.partition('?'); key='mt/'+path
    if key in modules:return key
    modules[key]=''
    text=(root/p).read_text()
    if q=='raw': text='export default '+json.dumps(text)+';'
    else:
        def sub(m):
            target=m.group(2); targetpath=target.partition('?')[0]; suffix='?'+target.partition('?')[2] if '?' in target else ''
            resolved=(root/p).parent.joinpath(targetpath).resolve().relative_to(root).as_posix()+suffix
            return m.group(1)+add(resolved)+m.group(3)
        text=re.sub(r'((?:from\s+|import\s+)[\'"])(\.[^\'"]+)([\'"])',sub,text)
    modules[key]='data:text/javascript;base64,'+base64.b64encode(text.encode()).decode()
    return key
for entry in ['src/main.js','src/micro-snap.js']:add(entry)
def content(file,theme):
    html=(root/file).read_text();html=re.sub(r'<script\b[^>]*>.*?</script>','',html,flags=re.S|re.I)
    def link(m):
        tag=m.group(0); href=re.search(r'href="([^"]+)"',tag)
        return '<style>'+ (root/href.group(1)).read_text()+'</style>' if href and 'rel="stylesheet"' in tag else ''
    html=re.sub(r'<link\b[^>]*>',link,html).replace('<html ',f'<html data-theme="{theme}" ',1)
    return html.replace('</head>','<script type="importmap">'+json.dumps({'imports':modules})+'</script></head>')
with sync_playwright() as p:
 b=p.chromium.launch(executable_path=os.environ.get('CHROMIUM_BIN') or '/usr/bin/chromium',args=['--no-sandbox']);
 for theme in ['light','dark']:
  page=b.new_page(viewport={'width':1200,'height':850});page.set_default_timeout(4000)
  page.on('pageerror',lambda e:print('PAGE ERROR',e))
  page.set_content(content('index.html',theme),wait_until='domcontentloaded');
  page.evaluate('''theme=>{window.mockSettings={themeMode:theme,microRecord:{dimScreen:false},microSnap:{},providers:[]};window.mockCalls=[];window.microThings={invoke:async(c,a)=>{mockCalls.push([c,a]);if(c==='load_settings')return structuredClone(mockSettings);if(c==='save_settings')mockSettings=structuredClone(a.settings);if(c==='list_audio_devices')return [];if(c==='is_autostart_enabled')return false;if(c==='micromeet_get_config')return mockSettings.microMeet||{};return null;},listen:()=>()=>{},emit:async()=>{}}}''',theme)
  page.evaluate("import('mt/src/main.js')")
  page.locator('.nav-item[data-page=settings]').click();page.locator('[data-provider-type=ollama]').click();
  assert page.locator('#provider-base-url').input_value()=='http://localhost:11434/v1'
  page.locator('#provider-model-id').fill('fixture-ollama');page.locator('[data-action=add-provider-model]').click();page.locator('#save-provider-button').click();page.wait_for_function("()=>mockSettings.providers?.some(p=>p.type==='ollama')")
  page.locator('[data-provider-type=lm-studio]').click();assert page.locator('#provider-base-url').input_value()=='http://localhost:1234/v1'
  page.locator('#provider-model-id').fill('fixture-lm');page.locator('[data-action=add-provider-model]').click();page.locator('#save-provider-button').click();page.wait_for_function("()=>mockSettings.providers?.some(p=>p.type==='lm-studio')")
  page.locator('[data-settings-section=microMeet]').first.click();page.locator('[data-micromeet-settings-section=recording]').click();
  assert page.locator('#mm-setting-provider option').all_text_contents()==['Не выбран','Ollama','LM Studio']
  print(theme,'provider forms + keyless shared registry saved and exposed in MicroMeet OK')
  page.locator('[data-settings-section=microRecord]').first.click(); page.locator('[data-microrecord-settings-section=appearance]').click()
  slider=page.locator('[data-setting="microRecord.dimPercent"]'); assert slider.input_value()=='0';
  for v in [100,42,0]:
   slider.evaluate('(e,v)=>{e.value=v;e.dispatchEvent(new Event("input",{bubbles:true}));e.dispatchEvent(new Event("change",{bubbles:true}))}',v)
   page.wait_for_function('v=>mockSettings.microRecord.dimPercent===v',arg=v)
   assert page.locator('.microrecord-preview-shade').evaluate('(e)=>e.style.getPropertyValue("--dim-alpha")')==format(v/100,'g')
  print(theme,'MicroRecord 0/42/100 slider persistence + preview OK')
  page.locator('[data-settings-section=frameSnap]').first.click();page.locator('[data-microsnap-settings-section=appearance]').click();
  slider=page.locator('[data-setting="microSnap.dimPercent"]');assert slider.input_value()==('48' if theme=='dark' else '42')
  slider.evaluate('(e)=>{e.value=0;e.dispatchEvent(new Event("input",{bubbles:true}));e.dispatchEvent(new Event("change",{bubbles:true}))}')
  page.wait_for_function('()=>mockSettings.microSnap.dimPercent===0');print(theme,'MicroSnap slider persistence OK');page.close()
  page=b.new_page(viewport={'width':1200,'height':850});page.set_default_timeout(4000);page.on('pageerror',lambda e:print('PAGE ERROR',e));page.set_content(content('micro-snap.html',theme),wait_until='domcontentloaded')
  page.evaluate('''()=>{window.calls=[];window.events={};window.prefs={};window.microThings={listen:(n,f)=>{events[n]=f;return ()=>{}},invoke:async(c,a)=>{calls.push([c,a]);if(c==='micro_snap_frame')return new Uint8Array(1200*850*4).fill(255).buffer;if(c==='save_micro_snap_preferences')prefs[a.tool]={...prefs[a.tool],...a.patch};return null;}};window.__MICROSNAP_INIT__={mode:'editor',frame:true,frameWidth:1200,frameHeight:850,windowLabel:'micro-snap-overlay-display1',toolPreferences:{},dimPercent:0}}''')
  page.evaluate("import('mt/src/micro-snap.js')");page.locator('[data-tool=line]').wait_for(state='visible');page.keyboard.press('l');assert 'selected' in page.locator('[data-tool=line]').get_attribute('class')
  canvas=page.locator('#annotation-canvas');r=canvas.bounding_box();x=r['x']+200;y=r['y']+300
  page.mouse.move(x,y);page.mouse.down();page.mouse.move(x+160,y+70,steps=6);page.mouse.up();page.locator('#property-panel').wait_for(state='visible')
  width=page.locator('#annotation-border-width');width.evaluate('(e)=>{e.value=4;e.dispatchEvent(new Event("change",{bubbles:true}))}')
  page.wait_for_function('()=>prefs.line?.borderWidth===4');assert not page.locator('#annotation-arrow-start-cap-trigger').is_visible();
  # Native session fixture returns previously stored visual preferences.
  page.evaluate('''()=>events['snap-start']({...__MICROSNAP_INIT__,toolPreferences:structuredClone(prefs)})''');page.locator('[data-tool=line]').wait_for(state='visible');page.keyboard.press('l');page.mouse.move(x,y+100);page.mouse.down();page.mouse.move(x+160,y+150,steps=6);page.mouse.up();page.locator('#property-panel').wait_for(state='visible');assert width.input_value()=='4'
  print(theme,'line drag, independent inspector, save and next-session restoration OK');page.close()
 b.close()
