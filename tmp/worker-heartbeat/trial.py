from pathlib import Path
import json,subprocess,time,threading,datetime
from playwright.sync_api import sync_playwright
root=Path(__file__).resolve().parent
out=Path("output/queue-recovery-heartbeat")
out.mkdir(exist_ok=True,parents=True)
log=(out/"events.jsonl").open('x',encoding='utf8')
lock=threading.Lock()
def emit(event,**data):
 row={'ts':int(time.time()*1000),'event':event,**data}
 with lock:
  text=json.dumps(row,separators=(',',':'))
  print(text,flush=True)
  print(text,file=log,flush=True)
def docker(*args):
 return subprocess.run(['docker',*args],capture_output=True,check=True,text=True,timeout=20).stdout.strip()
def fromstamp(t):
 return round(datetime.datetime.fromisoformat(t.replace('Z','+00:00')).timestamp()*1000)
def snapshot(event):
 sql="""select coalesce(json_agg(row_to_json(t)), '[]') from (SELECT left(id::text,8) as job,status,attempt,extracted_text is not null as text, structured is not null as luna_json, resume is not null as result, published_at is not null as published,round(extract(epoch from lease_until-now()),1) as lease_seconds FROM resume_jobs ORDER BY available_at) t"""
 rows=json.loads(docker('exec','sc-hb-postgres','psql','-U','postgres','-Atc',sql))
 emit(event,rows=rows)
 return rows
pause=threading.Event()
def launch(phase):
 name='sc-hb-'+phase
 args='--network container:sc-hb-postgres -e QUEUE_MODE=vercel -e QUEUE_REGION=iad1 -e VERCEL_CLI_VERSION=69.10.0 -e VERCEL_QUEUE_BASE_URL=http://127.0.0.1:5793 -e VERCEL_QUEUE_TOKEN=vc-dev-token -e NODE_ENV=development -e DATABASE_URL=postgresql://postgres@127.0.0.1:5432/postgres -e WORKER_CONCURRENCY=1'.split()
 key=next(x.split('=',1)[1].strip().strip('"').strip("'") for x in Path('.env').read_text(encoding='utf-8-sig').splitlines() if x.startswith('OPENAI_API_KEY='))
 assert key and len(key)>20
 emit('worker start',phase=phase)
 proc=subprocess.Popen(['docker','run','-i','--name',name,*args,'-e','DEMO_PHASE='+phase,'--mount','type=bind,source='+str(root/'observe.mjs')+',target=/app/observe.mjs,readonly','resume-parser-worker:heartbeat','node','observe.mjs'],stdout=subprocess.PIPE,stdin=subprocess.PIPE,stderr=subprocess.STDOUT,text=True,encoding='utf8',errors='replace')
 proc.stdin.write(key);proc.stdin.close()
 def read():
  for line in proc.stdout:
   if line.startswith('{'):
    row=json.loads(line)
    emit(**row)
    if row['event']=='pause for forced stop':pause.set()
   else:print(line.strip()[:140],flush=True)
 threading.Thread(target=read,daemon=True).start()
 return proc
with sync_playwright() as pw:
 b=pw.chromium.launch()
 pages=[]
 assert snapshot('initial')==[]
 for file in sorted(Path('demo-resumes').glob('*.pdf'))[:3]:
  p=b.new_page(viewport={'width':1180,'height':800})
  p.goto('http://127.0.0.1:3012',wait_until='networkidle')
  p.locator('input[type=file]').set_input_files(str(file.resolve()))
  with p.expect_response(lambda r:r.request.method=='POST' and '/api/resumes' in r.url) as pick:
   p.get_by_role('button',name='Parse resume').click()
  res=pick.value
  assert res.status==202,res.status
  jid=res.json()['jobId'][:8]
  pages.append((file.stem,p,jid))
  emit('accepted',job=jid,pdf=file.name,http=res.status)
 rows=snapshot('before worker')
 assert len(rows)==3 and all(r['published'] for r in rows)
 first=launch('before')
 if not pause.wait(timeout=110):raise RuntimeError('No checkpoint reached')
 docker('kill','--signal','KILL','sc-hb-before')
 first.wait(timeout=10)
 state=json.loads(docker('inspect','--format','{{json .State}}','sc-hb-before'))
 assert state['ExitCode']==137
 stopped=fromstamp(state['FinishedAt'])
 emit('worker stopped',ts=stopped,signal='SIGKILL',exitCode=state['ExitCode'])
 snapshot('immediately after kill')
 time.sleep(max(0,5.7-(time.time()-stopped/1000)))
 snapshot('still offline')
 time.sleep(max(0,6-(time.time()-stopped/1000)))
 second=launch('after')
 start=time.monotonic()
 while time.monotonic()-start<110:
  if all(p.locator('.result h2').count() for _,p,_ in pages):break
  pages[0][1].wait_for_timeout(400)
 final=snapshot('final')
 for name,p,jid in pages:
  p.screenshot(path=str(out/(name+'.png')),full_page=True)
  print(jid,p.locator('.result h2').all_text_contents())
 assert all(r['status']=='ready' for r in final)
 b.close()
 docker('stop','-t','12','sc-hb-after')
 second.wait(timeout=10)
