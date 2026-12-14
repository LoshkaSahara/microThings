"""Chromium smoke: nine renderer entry pages, two themes, synthetic IPC only.
MicroRecord editor is markup-only (mediabunny/native video not loaded).
Run with Python playwright + Chromium; no network or user profile required.
"""
from pathlib import Path
import base64, json, os, re
from playwright.sync_api import sync_playwright
root = Path(__file__).resolve().parents[1]
modules = {}

def add(path):
    p, _, query = path.partition('?')
    key = 'mt/' + path
    if key in modules: return key
    modules[key] = ''
    text = (root / p).read_text()
    if query == 'raw': text = 'export default ' + json.dumps(text) + ';'
    else:
        def sub(m):
            target = m.group(2).split('?', 1)
            resolved = (root / p).parent.joinpath(target[0]).resolve().relative_to(root).as_posix()
            if len(target) == 2: resolved += '?' + target[1]
            return m.group(1) + add(resolved) + m.group(3)
        text = re.sub(r'((?:from\s+|import\s+)[\'"])(\.[^\'"]+)([\'"])', sub, text)
    modules[key] = 'data:text/javascript;base64,' + base64.b64encode(text.encode()).decode()
    return key

entries = {
    'index.html':'src/main.js', 'chat.html':'src/chat.js', 'micromeet.html':'src/micromeet.js',
    'micromeet-recorder.html':'src/micromeet-recorder.js', 'capture-controls.html':'src/capture-controls.js',
    'capture-overlay.html':'src/capture-overlay.js', 'dictate.html':'src/dictate.js',
    'micro-snap.html':'src/micro-snap.js', 'microcapture.html':None,
}
for entry in [*filter(None, entries.values()), 'src/ui-init.js']: add(entry)

def html(file, theme):
    text = (root / file).read_text()
    text = re.sub(r'<script\b[^>]*>.*?</script>', '', text, flags=re.S|re.I)
    def link(m):
        tag = m.group(0); href = re.search(r'href="([^"]+)"', tag)
        return '<style>' + (root / href.group(1)).read_text() + '</style>' if href and 'rel="stylesheet"' in tag else ''
    text = re.sub(r'<link\b[^>]*>', link, text).replace('<html ', f'<html data-theme="{theme}" ', 1)
    return text.replace('</head>', '<script type="importmap">'+json.dumps({'imports':modules})+'</script></head>')

# Test actual browser colors; use an opaque background for these states.
def contrast(locator, background=None, minimum=4.5):
    color = locator.evaluate('(e)=>getComputedStyle(e).color')
    bg = (background or locator).evaluate('(e)=>getComputedStyle(e).backgroundColor')
    def luminance(rgb):
        assert rgb.startswith(('rgb(', 'rgba(')), rgb
        values = [float(v) for v in re.findall(r'[\d.]+', rgb)]
        assert len(values)==3 or (len(values)==4 and values[3]==1), rgb
        channels = [v / 255 for v in values[:3]]
        return sum(k*(v/12.92 if v<=.04045 else ((v+.055)/1.055)**2.4) for k,v in zip([.2126,.7152,.0722],channels))
    a,b = luminance(color),luminance(bg)
    ratio=(max(a,b)+.05)/(min(a,b)+.05)
    assert ratio >= minimum, (locator, color, bg, ratio)

def hover(page, locator):
    locator.hover(); page.wait_for_timeout(160)

def no_tip(page, locator):
    assert locator.get_attribute('title') is None
    hover(page, locator); page.wait_for_timeout(440)
    assert not page.locator('.ui-tooltip').count()

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get('CHROMIUM_BIN','/usr/bin/chromium'), args=['--no-sandbox'])
    for theme in ['light','dark']:
        for file, entry in entries.items():
            sizes={'micromeet-recorder.html':(370,76),'capture-controls.html':(560,100),'dictate.html':(380,140)}
            w,h=sizes.get(file,(1200,850));page = browser.new_page(viewport={'width':w,'height':h}); page.set_default_timeout(3500)
            page.set_content(html(file,theme),wait_until='domcontentloaded')
            page.evaluate('''theme=>{
              window.__MICROCAPTURE_THEME_MODE__=theme;
              window.events={}; window.acks=[];
              window.__MICROSNAP_INIT__={mode:'prewarm'};
              window.__MICROCAPTURE_OVERLAY_INIT__={overlayLabel:'capture-overlay',monitorName:'fixture',showHud:true,dimPercent:42,sessionId:1};
              window.microThings={listen:(n,f)=>{events[n]=f;return ()=>{}},emit:async()=>{},setSize:async()=>{},invoke:async(c,a)=>{
                if(c==='load_settings')return {themeMode:theme,providers:[{id:'fixture-ai',name:'Fixture AI',type:'claude',models:['claude-sonnet-4']}],quickChat:{theme:'system',defaultModel:'fixture-ai::claude-sonnet-4'}};
                if(c==='list_audio_devices')return {capture:[],render:[]};
                if(c==='list_capture_monitors')return [{name:'fixture',scaleFactor:1,size:{width:1200,height:850}}];
                if(c==='capture_overlay_webview_ready'){events['capture-selection-reset']?.(__MICROCAPTURE_OVERLAY_INIT__);return;}
                if(c==='micromeet_list_meetings')return [{id:'fixture',title:'Тестовая встреча',status:'ready',hasSummary:true,startedAtMs:Date.now(),durationSec:60,tags:['QA'],people:['Иван']}];
                if(c==='micromeet_list_registries')return {tags:[{value:'QA',count:1}],people:[{value:'Иван',count:1}]};
                if(c==='micromeet_get_config')return {hasProvider:true,hasConnection:true,providers:[]};
                if(c==='micromeet_recording_status')return {recording:document.body.classList.contains('mm-rw-page'),meetingId:'fixture',startedAtMs:Date.now()};
                if(c==='micro_snap_frame')return new Uint8Array(1200*850*4).fill(255).buffer;
                if(c==='micro_snap_session_ready') {const root=document.querySelector('#snap-root'),shade=document.querySelector('#screen-shade');const s=getComputedStyle(shade);acks.push({visibility:getComputedStyle(root).visibility,background:s.backgroundColor,animation:s.animationName,transition:s.transitionDuration});}
                return null;
              }};
            }''',theme)
            if entry: page.evaluate(f"import('mt/{entry}')")
            page.evaluate("import('mt/src/ui-init.js')")
            if file=='index.html':
                page.locator('.nav-item[data-page=settings]').click()
                for section in ['general','quick','microRecord','microMeet','frameSnap']:
                    button=page.locator(f'.settings-menu [data-settings-section={section}]'); hover(page,button); contrast(button)
                page.locator('.settings-menu [data-settings-section=quick]').click()
                no_tip(page,page.locator('[data-chat-settings-section=commands]'))
            elif file=='chat.html':
                menu=page.locator('#thinking-mode-menu');page.locator('#thinking-mode-button').click();assert menu.is_visible()
                for option in menu.locator('button').all():
                    if option.is_disabled(): continue
                    hover(page,option);contrast(option.locator('small'),option);contrast(option.locator('span'),option)
                selected=menu.locator('[aria-checked=true]').first;page.mouse.move(0,0);page.wait_for_timeout(160);contrast(selected.locator('small'),selected)
                page.locator('#thinking-mode-button').click(); icon=page.locator('#command-menu-button');hover(page,icon);page.wait_for_timeout(440);assert page.locator('.ui-tooltip').inner_text()=='Команды'
            elif file=='micromeet.html':
                item=page.locator('.mm-meeting-item');hover(page,item);contrast(item.locator('.mm-mi-title'),item);contrast(item.locator('.mm-mi-meta'),item);contrast(item.locator('.mm-mi-tag'),item);contrast(item.locator('.mm-mi-status'));contrast(item.locator('.mm-avatar-mini'))
                btn=page.locator('#mm-tag-filter');btn.click();opt=page.locator('.mm-filter-pop .pop-item').first;hover(page,opt);contrast(opt.locator('.cnt'),opt);opt.click();contrast(btn)
                model=page.locator('#mm-model-toggle');hover(page,model);contrast(model,minimum=3)
            elif file=='micromeet-recorder.html':
                btn=page.locator('#mm-rw-stop');hover(page,btn);contrast(btn,minimum=3);assert btn.evaluate('(e)=>getComputedStyle(e).backgroundColor')==('rgb(243, 139, 168)' if theme=='dark' else 'rgb(210, 15, 57)'), btn.evaluate('(e)=>[getComputedStyle(e).backgroundColor,e.disabled,e.outerHTML]')
            elif file=='capture-controls.html':
                pause=page.locator('#pause-recording');no_tip(page,pause);contrast(pause);pause.click();assert pause.inner_text().strip()=='Продолжить';assert pause.get_attribute('title') is None;contrast(page.locator('#recording-status'),page.locator('.recording-controls'))
                finish=page.locator('#finish-recording');hover(page,finish);contrast(finish)
            elif file=='capture-overlay.html':
                cancel=page.locator('#cancel-selection');hover(page,cancel);contrast(cancel)
            elif file=='dictate.html':
                page.evaluate("events['microdictate-event']({kind:'error',message:'Расшифровка не настроена: выбери провайдера'})"); page.wait_for_timeout(180)
                contrast(page.locator('.w-label.err'),page.locator('.widget'))
            elif file=='micro-snap.html':
                for dim in [42,0,100]:
                    page.evaluate("dim=>events['snap-start']({mode:'select',frame:true,frameWidth:1200,frameHeight:850,windowLabel:'micro-snap-overlay',dimPercent:dim})",dim)
                    page.wait_for_function('n=>acks.length===n',arg=[42,0,100].index(dim)+1)
                    ack=page.evaluate('acks.at(-1)');assert ack['visibility']=='visible' and ack['animation']=='none' and ack['transition']=='0s',ack
                    assert (ack['background'].endswith(', 0.42)') if dim==42 else ack['background'].endswith(', 0)') if dim==0 else ack['background'].startswith('rgb(')),ack
                page.evaluate("events['snap-start']({mode:'editor',frame:true,frameWidth:1200,frameHeight:850,windowLabel:'micro-snap-overlay'})")
                tool=page.locator('[data-tool=shape]');tool.wait_for(state='visible');page.keyboard.press('4');page.mouse.move(0,0);page.wait_for_timeout(160);contrast(tool.locator('kbd'),tool);hover(page,tool);page.wait_for_timeout(440);assert 'Фигура' in page.locator('.ui-tooltip').inner_text()
            elif file=='microcapture.html':
                for tool in page.locator('.tool-card[data-tool]').all():
                    hover(page,tool);contrast(tool.locator('strong'),tool);contrast(tool.locator('small'),tool);assert tool.get_attribute('title') is None
                tool=page.locator('.timeline-tool.is-active');contrast(tool);contrast(tool.locator('kbd'),tool)
            assert page.locator('html').get_attribute('data-theme')==theme
            print(theme,file,'OK',flush=True)
            page.close()
    browser.close()
