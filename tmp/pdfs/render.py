from pathlib import Path
from reportlab.pdfgen import canvas
from reportlab.lib.pagesizes import A4
from reportlab.pdfbase import pdfmetrics as fm
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import Paragraph,Table,TableStyle
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.colors import HexColor as C
from xml.sax.saxutils import escape
import re,mistune,math
p=Path('ARCHITECTURE.md')
doc=p.read_text(encoding='utf-8')
parts=re.split(r'(?m)^## \d\d ',doc)[1:]
titles=[s.split('\n')[0] for s in parts]
for name,filename in [('Body','calibri'),('Bold','calibrib'),('Display','georgiab'),('Mono','consola'),('It','calibrii')]:
 fm.registerFont(TTFont(name,'C:/Windows/Fonts/'+filename+'.ttf'))
fm.registerFontFamily('Body',normal='Body',bold='Bold',italic='It',boldItalic='Bold')
W,H=A4
M=39
wid=W-M*2
ink='#132F41';navy='#102C3E';teal='#006F68';mint='#B1F3D9';plain='#FFFFFF';muted='#476272';light='#EFF5F6';shade='#E5F5F0';edge='#D2E3E4';gold='#F6B863'
pdf=canvas.Canvas('output/pdf/resume-parser-architecture.pdf',pagesize=A4,pageCompression=1)
pdf.setTitle('Resume parser architecture and decisions | Skillscapital')
pdf.setAuthor('Skillscapital engineering')
def rect(x,y,w,h,c):
 pdf.setFillColor(C(c));pdf.rect(x,H-y-h,w,h,stroke=0,fill=1)
def label(x,y,t,size=10,font='Body',color=ink,right=False):
 pdf.setFont(font,size);pdf.setFillColor(C(color))
 (pdf.drawRightString if right else pdf.drawString)(x,H-y,t)
def line(x,y,x2,y2,c=edge,w=0.7):
 pdf.setStrokeColor(C(c));pdf.setLineWidth(w);pdf.line(x,H-y,x2,H-y2)
def para(t,size=11,font='Body',color=ink,leading=1.23):
 return Paragraph(t,ParagraphStyle('p',fontName=font,fontSize=size,leading=size*leading,textColor=C(color),spaceAfter=0,splitLongWords=True,allowWidows=0,allowOrphans=0))
def drawpara(t,x,y,width,size=11,font='Body',color=ink,leading=1.24):
 obj=para(t,size,font,color,leading)
 _,hh=obj.wrap(width,2000);obj.drawOn(pdf,x,H-y-hh);return y+hh
def anchor(ident,title):
 pdf.bookmarkPage(ident)
 pdf.addOutlineEntry(title,ident,0,False)
def footer(n):
 line(M,H-39,W-M,H-39)
 label(M,H-23,'SKILLSCAPITAL     /     ENGINEERING     +     25 DEC 2026',8.5,'Bold',muted)
 label(W-M,H-23,'CONTENTS     /     %02d'%n,8.5,'Bold',teal,True)
 pdf.linkRect('Contents','toc',(W-138,10,W-M,36),relative=0,thickness=0)
anchor('cover','Resume parser architecture and decisions')
rect(0,0,W,H,navy)
rect(M,48,27,4,mint)
label(M,80,'SKILLSCAPITAL     /     ENGINEERING GUIDE',11,'Bold',mint)
label(W-M,80,'25 DEC 2026',10,'Bold',plain,True)
label(M,180,'Resume parser',43,'Display',plain)
label(M,230,'architecture',43,'Display',plain)
label(M,280,'and decisions',43,'Display',plain)
drawpara('From a browser upload to a recoverable background job',M,315,wid,16,'Body',mint)
label(M,405,'THE CURRENT PATH',10,'Bold',mint)
stages=[('01','Accept','Express API'),('02','Queue','Job ID'),('03','Read','Python'),('04','Structure','GPT-6 Luna'),('05','Display','React')]
for i,(n,a,b) in enumerate(stages):
 x=M+i*105
 rect(x,430,96,96,teal if i==1 else '#203F52')
 label(x+10,450,n,9,'Bold',mint)
 label(x+10,483,a,14,'Bold',plain)
 label(x+10,505,b,10,'Body',plain)
 if i<4:line(x+96,478,x+105,478,mint,1.5)
line(M,551,W-M,551,'#436173')
label(M,583,'PERSISTENT STATE     /     POSTGRESQL',10,'Bold',mint)
drawpara('The worker saves extracted text and validated model output before it normalizes skills and commits the result. An interrupted job can reuse those checkpoints.',M,599,wid-18,13.5,'Body',plain)
label(M,718,'CAPACITY TARGET     /     UNVERIFIED',10,'Bold',gold)
label(M,757,'1,000 resumes in 10 minutes',23,'Display',plain)
label(M,792,'22 sections     /     Architecture, evidence, alternatives and rollout',10.5,'Body',mint)
pdf.linkRect('Open contents','toc',(0,0,W,H),relative=0,thickness=0)
pdf.showPage()
groups=[(1,4,'Architecture and API'),(5,8,'Extraction and skills'),(9,11,'Technology choices'),(12,14,'Durability and recovery'),(15,19,'Performance and cost'),(20,22,'Deployment and operations')]
anchor('toc','Contents')
label(M,48,'READING GUIDE',10,'Bold',teal);label(M,90,'Contents',31,'Display')
drawpara('Start with section 02 to follow an upload, section 10 to compare queues, or section 14 to see where the worker resumed. Each entry links to its chapter.',M,110,wid,12)
for k,(start,end,name) in enumerate(groups):
 x=M+(k//3)*268;y=178+[0,182,387][k%3]
 if k==2:y=542
 if k==4:y=336
 if k==5:y=558
 label(x,y,name,13,'Bold',teal)
 line(x,y+10,x+246,y+10)
 yy=y+21
 for j in range(start,end+1):
  label(x,yy+11,'%02d'%j,10,'Bold',muted)
  dest='s'+str(j)
  yy2=drawpara(escape(titles[j-1]),x+23,yy,197,11.4,'Body',ink,1.12)
  label(x+245,yy+11,str(j+2),10,'Bold',teal,True)
  pdf.linkRect(titles[j-1],dest,(x,H-yy2-4,x+248,H-yy+3),relative=0,thickness=0)
  yy=max(yy2+7,yy+25)
rect(M,709,wid,68,shade)
drawpara('<b>Evidence key</b>    Measured figures come from local trials. Estimates depend on the stated inputs. Proposed changes have no production result yet. Repository paths in this edition are relative to the project root. Open the Markdown edition for local file links.',M+13,720,wid-26,10.6,'Body',ink,1.22)
footer(2);pdf.showPage()
md=mistune.create_markdown(renderer='ast',plugins=['table'])
def inline(nodes):
 out=''
 for n in nodes:
  t=n['type'];val=escape(n.get('raw',''))
  if t=='text':out+=val
  elif t=='codespan':out+='<font name="Mono" size="-0.7">'+val+'</font>'
  elif t=='strong':out+='<b>'+inline(n['children'])+'</b>'
  elif t=='link':
   href=n['attrs']['url'];txt=inline(n['children'])
   out+=('<a href="'+escape(href)+'" color="'+teal+'"><u>'+txt+'</u></a>') if href.startswith('https:') else '<font color="'+teal+'">'+txt+'</font>'
  elif t in ['softbreak','linebreak']:out+=' '
  elif t=='emphasis':out+='<i>'+inline(n['children'])+'</i>'
  else:raise Exception(n)
 return out
widths={1:[.18,.38,.44],2:[.345,.655],3:[.305,.30,.395],4:[.275,.725],5:[.20,.396,.404],6:[.32,.68],7:[.225,.775],8:[[.374,.275,.351],[.31,.69]],9:[.225,.37,.405],10:[.215,.365,.42],11:[.226,.365,.409],12:[.385,.615],13:[.34,.66],14:[[.241,.759],[.212,.16,.165,.463]],15:[[.336,.175,.489],[.30,.21,.21,.28]],16:[[.31,.205,.24,.245],[.46,.17,.19,.18]],17:[.245,.236,.224,.295],18:[.216,.37,.414],19:[.202,.363,.435],20:[.235,.765],21:[.24,.38,.38],22:[.28,.72]}
def comparison(i,y,paint):
 if i==15:
  if paint:
   label(M,y+9,'SHARE OF TIME TO DISPLAY',9.2,'Bold',muted)
   rect(M,y+18,wid,12,edge);rect(M,y+18,wid*.9325,12,teal)
   rect(M+wid*.9325,y+18,wid*.0656,12,gold)
   label(M,y+45,'OpenAI and SDK   93.25%',10.3,'Bold',teal)
   label(W-M,y+45,'Document   6.56%      /      Other   0.19%',10.3,'Bold',muted,True)
  return 57
 if i in [16,17]:
  if i==16:
   vals=[('Terra, low',4.1812),('Terra, none',3.4026),('Luna, none',1.5722)]
   title='MEDIAN SECONDS TO DISPLAY';maximum=4.3
  else:
   vals=[('2 s per job',250),('4 s per job',500),('6 s per job',750),('10 s per job',1250)]
   title='ESTIMATED BATCH TIME WITH EIGHT SLOTS';maximum=1260
  if paint:
   label(M,y+9,title,9.3,'Bold',muted)
   x=M+97;length=wid-165
   for k,(name,v) in enumerate(vals):
    yt=y+18+16*k
    label(M,yt+8.5,name,10.3,'Bold',ink)
    rect(x,yt,length,9.4,light)
    rect(x,yt,length*v/maximum,9.4,teal if (v==1.5722 or i==17 and v<600) else '#516E85')
    label(W-M,yt+8.6,('%.3f s'%v if i==16 else '%s s'%v),10.1,'Bold',ink,True)
   if i==17:
    xpos=x+length*600/maximum
    line(xpos,y+14,xpos,y+78,'#AE5619',1.4)
    label(xpos+6,y+91,'600 s deadline',9.4,'Bold','#943F08')
  return 76 if i==16 else 103
 return 0
def layout(blocks,i,s,paint=False):
 y=111;tn=0;pn=0
 def add(obj,m=0,decor=None):
  nonlocal y
  _,h=obj.wrap(wid-m*2,2000)
  if paint:
   if decor:
    rect(M,y,wid,h+2*m,decor);rect(M,y,3,h+2*m,teal)
   obj.drawOn(pdf,M+m,H-y-m-h)
  y+=h+m*2
 for b in blocks:
  kind=b['type']
  if kind=='blank_line':continue
  if kind=='paragraph':
   add(para(inline(b['children']),s*(1.075 if pn==0 else 1),'Body',ink,1.22));pn+=1;y+=s*.78
  elif kind=='heading':
   y+=s*.4;add(para(inline(b['children']),s*1.205,'Bold',teal,1.14));y+=s*.44
  elif kind=='block_quote':
   add(para(inline(b['children'][0]['children']),s*.955,'Body',ink,1.21),9,shade);y+=s*.74
  elif kind=='block_code':
   rows=b['raw'].strip().splitlines()
   fs=min(s*.87,(wid-24)/max(fm.stringWidth(r,'Mono',1) for r in rows))
   if paint:
    rect(M,y,wid,len(rows)*fs*1.35+17,navy)
    for j,row in enumerate(rows):label(M+11,y+fs+6+fs*1.35*j,row,fs,'Mono',mint if '->' in row else plain)
   y+=len(rows)*fs*1.35+17+s*.84
  elif kind=='table':
   head,body=b['children'];raw=[head]+body['children']
   ws=widths[i];ws=ws[tn] if type(ws[0])==list else ws;tn+=1
   assert abs(sum(ws)-1)<.001
   cells=[]
   for ri,r in enumerate(raw):
    cells.append([para(inline(c['children']),s*(.88 if not ri else .925),'Bold' if not ri or ci==0 else 'Body',plain if not ri else ink,1.16) for ci,c in enumerate(r['children'])])
   t=Table(cells,colWidths=[wid*z for z in ws])
   t.setStyle(TableStyle([('BACKGROUND',(0,0),(-1,0),C(navy)),('ROWBACKGROUNDS',(0,1),(-1,-1),[C(light),C(plain)]),('LINEBELOW',(0,1),(-1,-1),.4,C(edge)),('VALIGN',(0,0),(-1,-1),'MIDDLE'),('TOPPADDING',(0,0),(-1,-1),s*.45),('BOTTOMPADDING',(0,0),(-1,-1),s*.45),('LEFTPADDING',(0,0),(-1,-1),6),('RIGHTPADDING',(0,0),(-1,-1),6)]))
   add(t);y+=s
   if tn==1:y+=comparison(i,y,paint)
  else: raise Exception(kind)
 return y
for i,part in enumerate(parts,1):
 title=part.splitlines()[0];blocks=md(part.split('\n',1)[1])
 anchor('s'+str(i),'%02d   '%i+title)
 grp=next(g for a,b,g in groups if a<=i<=b)
 label(M,38,'SKILLSCAPITAL     /     '+grp.upper(),9,'Bold',teal)
 label(W-M,38,'ARCHITECTURE     /     %02d'%i,9,'Bold',muted,True)
 line(M,52,W-M,52)
 label(M,89,title,min(24,wid/fm.stringWidth(title,'Display',1)),'Display')
 s=12.0
 while layout(blocks,i,s)>791:s=round(s-.1,1)
 bottom=layout(blocks,i,s,True)
 print(i,s,round(bottom))
 footer(i+2);pdf.showPage()
pdf.save()

