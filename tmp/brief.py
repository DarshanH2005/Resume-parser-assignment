from reportlab.pdfgen import canvas
from reportlab.lib.pagesizes import A4
from reportlab.pdfbase import pdfmetrics as fm
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import Paragraph
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.colors import HexColor as C
import pymupdf as fitz
path='output/pdf/resume-parser-brief.pdf'
c=canvas.Canvas(path,pagesize=A4)
c.setTitle('Resume parser | Architecture, benchmarks and deployment')
W,H=A4
N='#102C3E'; T='#006F68'; D='#243D4C'; M='#46616F'; L='#E5F4EF'; G='#F1F5F6'; B='#FFFFFF'
for f,n in [('R','calibri'),('K','calibrib'),('S','georgiab')]:fm.registerFont(TTFont(f,'C:/Windows/Fonts/'+n+'.ttf'))
fm.registerFontFamily('R',normal='R',bold='K')
def box(x,y,w,h,color):
 c.setFillColor(C(color));c.rect(x,H-y-h,w,h,fill=1,stroke=0)
def txt(x,y,s,size=11,f='R',col=D):
 assert x+fm.stringWidth(s,f,size)<W-24,s
 c.setFont(f,size);c.setFillColor(C(col));c.drawString(x,H-y,s)
def para(x,y,w,s,z=11.7,col=D):
 p=Paragraph(s,ParagraphStyle('p',fontName='R',fontSize=z,leading=z*1.23,textColor=C(col)))
 h=p.wrap(w,900)[1];p.drawOn(c,x,H-y-h);return y+h
def head(i,tag,title,lead):
 c.bookmarkPage(str(i));c.addOutlineEntry(title,str(i))
 txt(39,37,'SKILLSCAPITAL    /    RESUME PARSER',10,'K',T);txt(402,37,'0'+str(i)+'    /    '+tag,10,'K',T)
 box(39,49,517,1,T);txt(39,89,title,24,'S',N)
 assert para(39,106,517,lead,13)<158
 txt(39,817,'ENGINEERING BRIEF     /     28 DEC 2026',9,'K',M);txt(520,817,f'0{i} / 03',9,'K',T)
def h(y,t):txt(39,y,t,15,'K',N)
def note(y,title,s):
 box(39,y,517,85,L);box(39,y,3,85,T);txt(53,y+21,title,12,'K',T);assert para(53,y+29,488,s,11.4)<y+83
def foot(s):
 box(39,770,517,1,'#CCDBDF');assert para(39,778,517,s,9.5,M)<805;c.showPage()
def row(y,number,title,s):
 txt(39,y+12,number,11,'K',T);txt(69,y+12,title,12,'K',N)
 end=para(186,y,370,s,11.4);print(title,round(end))
def table(y,widths,rows,heights,fs=11.2):
 for i,(r,ht) in enumerate(zip(rows,heights)):
  box(39,y,517,ht,N if not i else (L if i==1 else G if i%2==0 else B))
  x=39
  for j,(w,v) in enumerate(zip(widths,r)):
   end=para(x+8,y+6,w-15,('<b>'+v+'</b>') if not i or not j else v,fs,B if not i else T if i==1 else D)
   assert end<y+ht,(v,end,y+ht)
   x+=w
  y+=ht
 print('table bottom',y)
head(1,'SKILL PIPELINE','What happens to a resume','The parser reads a PDF or DOCX, asks GPT-6 Luna for structured facts and cleans up skill names. A listed skill tells us what the resume mentions. It cannot establish proficiency.')
for i,(a,b) in enumerate([('Read','Python'),('Structure','GPT-6 Luna'),('Normalize','JavaScript'),('Display','Next.js')]):
 x=39+i*130;box(x,161,127,58,T if i==2 else N);txt(x+10,182,'0'+str(i+1)+'   '+a,12,'K',B);txt(x+10,202,b,11,'R',B)
h(250,'Why the assessment branch was removed')
print(para(39,262,517,'The earlier assessment collected skill claims, checked quotes against the source and combined overlapping experience. Longer resumes could require up to eight parallel batches plus a verification call. This made latency variable and could leave an assessment incomplete.'))
print(para(39,316,517,'The immediate need was simpler. A reviewer wanted one entry for each distinct skill. Exact aliases solve that problem without another model call. Semantic search and a knowledge graph can wait until reviewers need to find related technologies across candidates.'))
h(390,'The final skill pipeline')
row(404,'01','Read the file','Python extracts selectable text. An image-only scan fails. A mixed PDF may lose scanned sections because the reader has no OCR.')
row(452,'02','Extract facts','One successful first attempt uses one OpenAI request. Luna returns a structured resume with skills, work history, projects and education. The worker validates and saves that JSON.')
row(508,'03','Clean labels','JavaScript trims whitespace, matches complete labels against 14 alias groups and removes duplicates in first-seen order. Unknown labels keep their first cleaned spelling.')
row(565,'04','Show the result','The browser displays the saved resume and JSON. The current interface has no separate assessment switch, proficiency score or verified years per skill.')
note(640,'Example  /  ReactJS, React.js, NextJS, React Native','The result is <b>React, Next.js, React Native</b>. The first two spellings refer to one skill. Next.js and React Native remain distinct. If only Next.js appears, the parser does not add React.')
txt(39,751,'Evidence boundary   /   “Our team migrated to AWS” supports a mention of AWS. It leaves individual ownership open.',10,'K',M)
foot('Sources   /   Architecture guide §§ 5–8   •   parser/extract.py   •   apps/api/src/parse.js and skills.js')
head(2,'DESIGN DECISIONS','Why Luna and Vercel Queues','The model choice addressed the slowest step. The queue let the API accept new uploads while workers finished earlier ones. Each decision solved a different problem.')
h(173,'Where the time went')
print(para(39,184,517,'In one synchronous Terra medium run, OpenAI and network time accounted for <b>5.925 of 6.354 seconds (93.25%)</b>. Python took 417 ms. Validation and normalization took 0.22 ms. The team tested model settings first, using the same PDF and three live requests per setting.'))
table(240,[211,143,163],[['Model and reasoning','Median model time','Median submit to display'],['GPT-6 Luna  /  none','1.179 s','1.572 s'],['GPT-6.1 Terra  /  none','3.011 s','3.403 s'],['GPT-6.1 Terra  /  low','3.818 s','4.181 s']],[26,26,26,26])
print(para(39,355,517,'<b>Luna cut median display time by 53.8% against Terra with reasoning off.</b> All nine responses captured the five skills. Luna preserved team ownership of the AWS work in two of three trials. The prompt now asks for exact wording on scope, dates and attribution. These pre-queue trials cannot establish equal quality across resumes.',11.4))
h(440,'Why the team chose a queue')
print(para(39,451,517,'REST remains the browser interface. A synchronous request ties completion to an open connection. The queue holds pending work through a worker restart and lets each worker take a job when a slot opens. The team compared operational trade-offs without a head-to-head speed or cost test.',11.4))
table(506,[131,386],[['Option','Decision and trade-off'],['Vercel Queues','Selected for managed delivery and retries on Vercel. PostgreSQL holds checkpoints. The team owns polling and recovery if publication fails.'],['pg-boss','Strong alternative when PostgreSQL has capacity. Jobs and data can share a transaction, but queue traffic adds database load.'],['Vercel Workflows','Recorded steps could reuse completed outputs. Revisit if evidence checks and notifications need independent retries.'],['Temporal','Durable history suits long reviews and approvals across services. The current single model step gives little reason to operate another platform.']],[25,43,43,43,43],10.9)
print(para(39,714,517,'Redis with BullMQ and RabbitMQ would add a broker to operate. A periodic database scan can delay pickup, and local SQLite would tie shared job state to one host.',11.1))
foot('Sources   /   Architecture guide §§ 9–11 and 15–18   •   output/benchmarks/model-comparison-20261225-002417.json')
head(3,'LIVE DEPLOYMENT','How the deployed system recovers','The protected Vercel deployment processed a sample PDF end to end. Maya Rao’s job moved from queued to processing to ready, and the result contained five skills.')
h(173,'From upload to result')
row(186,'01','Accept','Next.js sends the file to POST /api/resumes. Express saves it in Neon PostgreSQL, publishes only the job ID to Vercel Queues and returns HTTP 202 with the ID.')
row(240,'02','Process','The Docker worker claims the job, saves extracted text, then saves validated Luna JSON. It normalizes skills, commits the result and acknowledges delivery.')
row(294,'03','Retrieve','The browser polls GET /api/resumes/:jobId with the upload token. Completion clears the file and checkpoints. The final result expires after 24 hours.')
h(366,'How we deployed it')
print(para(39,378,517,'Vercel routes the site to Next.js and /api to Express. We connected Neon Free, stored the OpenAI key as a production secret and redeployed. Vercel built the Dockerfile and started one 1 GiB worker in iad1 with two job slots. We verified the upload and removed the temporary test credential. Vercel sign-in remains required.',11.4))
h(458,'What changed after a worker crash')
print(para(39,470,517,'The queue hides a delivery for 30 seconds. PostgreSQL grants a separate 30-second claim. The SDK renews visibility while the worker renews its claim every 10 seconds and before calling Luna. After a crash, both timers must clear before a replacement can resume.',11.4))
table(524,[253,126,138],[['Local crash test','Earlier settings','With heartbeat'],['Kill to result saved','90.659 s','28.301 s'],['Restart to result saved','84.588 s','22.301 s'],['Live OpenAI calls for three PDFs','3','3']],[25,24,24,24],11)
print(para(39,631,517,'<b>Recovery took 68.8% less time.</b> In both runs we killed the worker after Jordan’s JSON was saved. The replacement reused it. A crash before that save can still cause another paid request. These two local runs used a local broker and live model calls.',11.2))
note(681,'Capacity target  /  1,000 resumes in 10 minutes','That requires 100 successful completions per minute. The hosted test verified one job. Burst capacity remains untested. Hobby quotas limit continuous operation, and OpenAI requests are billed separately. The hosted picker accepts up to 4 MiB per file.')
foot('Sources   /   vercel.json   •   output/queue-recovery-heartbeat/events.jsonl   •   Production verification on 28 December 2026')
c.save()
doc=fitz.open(path)
assert len(doc)==3
for i,page in enumerate(doc):
 page.get_pixmap(matrix=fitz.Matrix(.67,.67)).save(f'tmp/brief{i}.png')
 print(len(page.get_text().split()))

