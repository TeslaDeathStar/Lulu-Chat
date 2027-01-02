"""Production public entrypoint + disposable accounts and local metadata; no external provider requests."""
import os,pathlib,tempfile,subprocess,socket,time,urllib.request,secrets,json,shutil,threading,http.server
from playwright.sync_api import sync_playwright,expect
root=pathlib.Path(tempfile.mkdtemp(prefix='lulu-public-settings-layout-qa-'));data=root/'data';data.mkdir(mode=0o700)
shots=pathlib.Path(os.environ.get('LULU_SETTINGS_QA_SCREENSHOTS','/tmp/lulu-public-settings-layout-preview'));shots.mkdir(exist_ok=True)
with socket.socket() as s:s.bind(('127.0.0.1',0));port=s.getsockname()[1]
origin=f'http://127.0.0.1:{port}';token=secrets.token_hex(32);password='Synthetic QA password!9'
class MetadataHandler(http.server.BaseHTTPRequestHandler):
 def do_GET(self):
  if self.path!='/api/tags':self.send_error(404);return
  payload=json.dumps({'models':[{'name':'fixture-local:qa'}]}).encode();self.send_response(200);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(payload)));self.end_headers();self.wfile.write(payload)
 def log_message(self,*args):return
fixture=http.server.ThreadingHTTPServer(('127.0.0.1',0),MetadataHandler);threading.Thread(target=fixture.serve_forever,daemon=True).start();fixture_origin='http://127.0.0.1:'+str(fixture.server_address[1])
env=dict(os.environ,NODE_ENV='production',PORT=str(port),LULU_DATA_DIR=str(data),LULU_BOOTSTRAP_TOKEN=token,LULU_MCP_HEADER_KEY=secrets.token_hex(32),LULU_PUBLIC_ORIGIN=origin,LULU_PROVIDER_ORIGINS=fixture_origin,LULU_GEMINI_ADULT_PROFESSIONAL_ENABLED='false',GEMINI_API_KEY='',OPENAI_API_KEY='',MCP_SERVERS_JSON='',LULU_TRUST_PROXY='',SANDBOX_ROOT=str(root))
log=(root/'server.log').open('w+');proc=subprocess.Popen(['node','--import','tsx','server.ts'],env=env,stdout=log,stderr=log)
headers={'X-Requested-With':'LuluChat','Origin':origin}
def await_ready():
 for _ in range(300):
  if proc.poll() is not None:raise RuntimeError('Server exited')
  try:
   with urllib.request.urlopen(origin+'/api/auth/status',timeout=.5) as r:
    if r.status==200:return
  except Exception:time.sleep(.10)
 raise RuntimeError('Server not ready')
def shot(page,name):page.screenshot(path=str(shots/name))
def open_settings(page):
 if page.get_by_role('button',name='Expand sidebar').is_visible():page.get_by_role('button',name='Expand sidebar').click()
 page.get_by_role('button',name='Settings',exact=True).click();expect(page.locator('#settings-page-heading')).to_be_visible(timeout=20000)
def layout(page):
 return page.evaluate("""()=>{const a=document.querySelector('#settings-navigation'),m=document.querySelector('.lulu-settings-main'),s=document.querySelector('.lulu-settings-scroll'),n=document.querySelector('.lulu-settings-nav-scroll');const rect=e=>({left:e.getBoundingClientRect().left,right:e.getBoundingClientRect().right,width:e.getBoundingClientRect().width});return {desktop:matchMedia('(min-width: 640px), (min-width: 480px) and (pointer: fine)').matches,nav:rect(a),main:rect(m),overlay:!!document.querySelector('[aria-label=\"Dismiss sidebar\"]'),overflow:document.documentElement.scrollWidth>innerWidth,mainOverflow:s.scrollWidth>s.clientWidth+2,clipped:Array.from(s.querySelectorAll('*')).filter(e=>e.getBoundingClientRect().right>s.getBoundingClientRect().right+2).slice(0,8).map(e=>({tag:e.tagName,class:e.className?.baseVal??e.className,text:e.textContent?.slice(0,100)})),navScroll:n.scrollHeight,navClient:n.clientHeight};}""")
def split(page,width,height):
 page.set_viewport_size({'width':width,'height':height});expect(page.locator('#settings-navigation')).to_be_visible();expect(page.locator('.lulu-settings-main')).to_be_visible();d=layout(page);assert d['desktop'] and not d['overlay'] and not d['overflow'] and not d['mainOverflow'],d;assert d['nav']['right']<=d['main']['left']+1 and d['main']['width']>=300,d;return d
cats=['Model Profiles','Appearance','Model Providers & Gateways','MCP Tool Connector','Shield & Security']
try:
 await_ready()
 with sync_playwright() as pw:
  b=pw.chromium.launch(executable_path=os.environ.get('CHROMIUM_BIN','/tmp/chromium'),headless=True,args=['--no-sandbox','--disable-dev-shm-usage','--disable-background-networking'])
  admin=b.new_context(viewport={'width':1440,'height':900});page=admin.new_page();errors=[];page.on('pageerror',lambda e:errors.append(str(e)))
  page.goto(origin);expect(page.get_by_role('heading',name='Enroll Lulu Chat')).to_be_visible(timeout=20000);assert page.locator('#settings-navigation').count()==0;shot(page,'Lulu-public-setup-desktop.png')
  page.locator('#lulu-bootstrap').fill(token);page.locator('#lulu-auth-username').fill('QA-Administrator');page.locator('#lulu-auth-password').fill(password);page.locator('#lulu-auth-confirm').fill(password);page.get_by_role('button',name='Complete enrollment').click()
  expect(page.get_by_role('button',name='Settings',exact=True)).to_be_visible(timeout=20000)
  # Existing published beta.7 provider behavior remains unchanged; choose a disposable tested loopback model, not an unconfigured cloud API key.
  response=admin.request.put(origin+'/api/profiles/profile-local-ollama',headers=headers,data={'localServiceUrl':fixture_origin,'model':'fixture-local:qa'});assert response.ok,response.text()
  page.evaluate("sessionStorage.setItem('lulu.workspace.location.v1:qa-administrator',JSON.stringify({nav:'settings',settingsTab:'profiles',conversationId:null,profileId:'profile-local-ollama'}))");page.reload();expect(page.locator('#settings-page-heading')).to_have_text('Model Profiles',timeout=20000)
  nav=page.locator('#settings-navigation');assert nav.locator('nav button').count()==5
  for width,height in [(1440,900),(768,850),(640,850),(520,760)]:
   split(page,width,height)
   for item in cats:
    nav.get_by_role('button',name=item,exact=True).click();expect(page.locator('#settings-page-heading')).to_have_text(item);expect(nav).to_be_visible();expect(nav.get_by_role('button',name=item,exact=True)).to_have_attribute('aria-current','page');d=layout(page);assert d['desktop'] and not d['overlay'] and not d['overflow'] and not d['mainOverflow'],(width,item,d)
   print(f'PASS {width}px / all 5 real categories; independent layout and selection state.')
   shot(page,f'Lulu-public-settings-shield-{width}.png')
  # Independent scroll with short fine-pointer window; fixed search/back and selected panel remain stable.
  split(page,520,430);nav.get_by_role('button',name='Shield & Security').click();sc=nav.locator('nav');d=layout(page);assert d['navScroll']>d['navClient'],d
  search=nav.get_by_role('searchbox',name='Search settings');before=search.bounding_box();sc.evaluate('(e)=>e.scrollTop=e.scrollHeight');assert sc.evaluate('(e)=>e.scrollTop')>0;assert search.bounding_box()==before
  content=page.locator('.lulu-settings-scroll');content.evaluate('(e)=>e.scrollTop=e.scrollHeight');assert content.evaluate('(e)=>e.scrollTop')>0;assert search.bounding_box()==before
  search.fill('provider');expect(nav.get_by_role('button',name='Model Providers & Gateways')).to_be_visible();expect(nav.get_by_role('button',name='Appearance')).to_have_count(0);search.fill('no-matching-value');expect(nav.get_by_role('status')).to_have_text('No matching settings.');search.fill('')
  # Selected provider category remains open after reload and profile selection remains separate.
  split(page,1440,900);nav.get_by_role('button',name='Model Providers & Gateways').click();expect(page.get_by_role('button',name='Add connection')).to_be_visible();page.reload();expect(page.locator('#settings-page-heading')).to_have_text('Model Providers & Gateways',timeout=20000);expect(nav).to_be_visible();shot(page,'Lulu-public-settings-providers-desktop.png')
  nav.get_by_role('button',name='Appearance').click();expect(page.locator('#settings-page-heading')).to_have_text('Appearance');shot(page,'Lulu-public-settings-appearance-desktop.png')
  nav.get_by_role('button',name='Back to app').click();expect(page.get_by_role('button',name='Collapse sidebar')).to_be_visible();open_settings(page);nav.get_by_role('button',name='Back to app').click();expect(page.get_by_role('button',name='Collapse sidebar')).to_be_visible();page.get_by_role('button',name='Collapse sidebar').click();expect(page.get_by_role('button',name='Expand sidebar')).to_be_visible();page.get_by_role('button',name='Settings',exact=True).click();nav.get_by_role('button',name='Back to app').click();expect(page.get_by_role('button',name='Expand sidebar')).to_be_visible()
  # Mobile touch has one panel only, focus returns after dismiss and transfers to selected heading.
  mobile=b.new_context(viewport={'width':390,'height':844},is_mobile=True,has_touch=True,storage_state=admin.storage_state());mp=mobile.new_page();mp.goto(origin);open_settings(mp);trigger=mp.get_by_role('button',name='Open settings navigation');expect(trigger).to_be_visible();mnav=mp.locator('#settings-navigation');expect(mnav).to_be_hidden();shot(mp,'Lulu-public-settings-mobile-content.png')
  trigger.click();expect(mnav).to_be_visible();expect(mp.locator('.lulu-settings-main')).to_be_hidden();expect(mnav.get_by_role('button',name='Back to app')).to_be_focused();shot(mp,'Lulu-public-settings-mobile-navigation.png')
  mp.keyboard.press('Escape');expect(mnav).to_be_hidden();expect(trigger).to_be_focused();trigger.click();mnav.get_by_role('button',name='Model Providers & Gateways').click();expect(mp.locator('#settings-page-heading')).to_have_text('Model Providers & Gateways');expect(mp.locator('#settings-page-heading')).to_be_focused();expect(mnav).to_be_hidden();shot(mp,'Lulu-public-settings-providers-mobile.png')
  trigger.click();mnav.get_by_role('button',name='Close settings navigation').click();expect(trigger).to_be_focused();trigger.click();mnav.get_by_role('button',name='Back to app').click();expect(mp.locator('textarea.lulu-composer-input')).to_be_visible();assert mp.get_by_role('button',name='Dismiss sidebar').count()==0
  # Existing public member cannot access admin provider/tool/shield routes or controls.
  member_data={'username':'QA-Member','password':password,'confirmPassword':password,'role':'member'};response=admin.request.post(origin+'/api/auth/users',headers=headers,data=member_data);assert response.status==201,response.text()
  member=b.new_context(viewport={'width':650,'height':850});response=member.request.post(origin+'/api/auth/login',headers=headers,data=member_data);assert response.status==200,response.text();m=member.new_page();member_calls=[];m.on('request',lambda r:member_calls.append(r.url));m.goto(origin);open_settings(m);mnav2=m.locator('#settings-navigation');expect(mnav2).to_be_visible();assert mnav2.locator('nav button').count()==2;expect(mnav2.get_by_role('button',name='Model Profiles')).to_be_visible();expect(mnav2.get_by_role('button',name='Appearance')).to_be_visible();split(m,650,850);shot(m,'Lulu-public-settings-member-split.png')
  m.evaluate("sessionStorage.setItem('lulu.workspace.location.v1:qa-member',JSON.stringify({nav:'settings',settingsTab:'providers',conversationId:null,profileId:null}))");m.reload();expect(m.locator('#settings-page-heading')).to_have_text('Model Profiles',timeout=20000);assert not any('/api/model-providers' in u or '/api/mcp/' in u or '/api/auth/users' in u for u in member_calls),member_calls
  assert member.request.get(origin+'/api/model-providers',headers=headers).status==403
  assert not errors,errors;b.close()
 print('PASS actual production entrypoint: enrollment, 5 admin/2 member categories, persistent desktop/split, independent scrolling, search, reload, mobile one panel and focus return, member clamp/denial. No paid-provider requests.')
finally:
 proc.terminate()
 try:proc.wait(10)
 except subprocess.TimeoutExpired:proc.kill();proc.wait()
 fixture.shutdown();fixture.server_close();log.close();shutil.rmtree(root)
