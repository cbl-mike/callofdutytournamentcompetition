const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const ADMIN=process.env.ADMIN_PASSWORD||'freakyzaddy';
const FILE=path.join(process.env.DATA_DIR||__dirname,'data.json');
let db={teams:[],msgs:[],banned:[]};
if(fs.existsSync(FILE))db=JSON.parse(fs.readFileSync(FILE));
const save=()=>{fs.writeFileSync(FILE+'.tmp',JSON.stringify(db));fs.renameSync(FILE+'.tmp',FILE)};
const id=()=>crypto.randomBytes(6).toString('hex').toUpperCase();
const clean=(s,n=30)=>String(s||'').trim().slice(0,n);
const KEY=process.env.PAYSTACK_SECRET_KEY,SITE=process.env.SITE_URL||process.env.RENDER_EXTERNAL_URL||'http://localhost:3000',FEE=15000,HOLD=9e5;
async function paystack(p,body){
  if(!KEY)fail('Payments are not set up yet.',503);
  const r=await fetch('https://api.paystack.co/transaction/'+p,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+KEY,'Content-Type':'application/json'},body:body&&JSON.stringify(body)});
  const d=await r.json();if(!d.status)fail('Paystack: '+d.message);return d.data;
}
async function checkout(email,amount,ref){
  const d=await paystack('initialize',{email,amount,currency:'GHS',reference:ref,callback_url:SITE+'/',channels:['mobile_money','card']});
  return d.authorization_url;
}
const nextSlot=()=>{const used=db.teams.filter(t=>t.status==='approved').map(t=>t.slot);for(let s=1;s<=24;s++)if(!used.includes(s))return s};
const held=dev=>db.teams.filter(t=>t.status==='approved'||t.status==='pending'||(t.status==='unpaid'&&Date.now()-t.at<HOLD&&t.players[0].device!==dev)).length;
async function confirm(ref){
  const team=db.teams.find(t=>t.refs&&t.refs.includes(ref)),gift=(db.donations||[]).find(d=>d.ref===ref);
  if(!(team&&team.status==='unpaid')&&!(gift&&!gift.paid))return;
  const d=await paystack('verify/'+encodeURIComponent(ref));
  if(d.status!=='success'||d.currency!=='GHS'||d.amount<(team?FEE:gift.amount))return;
  if(gift){gift.paid=true;return save()}
  if(team.status!=='unpaid')return;
  team.paid=true;team.txn=ref;team.status='pending';
  const slot=nextSlot();if(db.auto!==false&&slot){team.status='approved';team.slot=slot}
  save();
}
const newRef=()=>'cod-'+id()+id();
const mail=v=>{const e=clean(v,80);if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))fail('Enter a valid email.');return e};
const low=s=>s.toLowerCase();
const fails={},seen={};
const fail=(m,c=400)=>{throw Object.assign(new Error(m),{c})};
const active=c=>Date.now()-(seen[c]||0)<15000;
const taken=()=>db.teams.filter(t=>t.status==='approved');

function who(req){
  const code=req.headers['x-code'],dev=req.headers['x-device'];
  for(const t of db.teams)for(const p of t.players)if(p.code===code){
    if(t.status==='kicked'||p.kicked)fail('You have been removed from this tournament.',403);
    if(!dev||(p.device&&p.device!==dev))fail('This code is locked to another device. Ask the admin to reset it.',403);
    if(!p.device){
      if(db.banned.includes(dev))fail('This device has been banned.',403);
      p.device=dev;save();
    }
    seen[code]=Date.now();return{t,p};
  }
  fail('Wrong login code.',401);
}
const isAdmin=req=>{
  const a=Buffer.from(String(req.headers['x-admin']||'')),b=Buffer.from(ADMIN);
  if(a.length!==b.length||!crypto.timingSafeEqual(a,b))fail('Wrong admin password.',401);
};

const routes={
  'GET /api/board':()=>({free:24-taken().length,open:db.open!==false}),
  'POST /api/register':async(req,b)=>{
    if(db.open===false)fail('Registration is closed.');
    const dev=req.headers['x-device'],name=clean(b.name),phone=clean(b.phone,15).replace(/\s/g,''),email=mail(b.email);
    if(!dev||db.banned.includes(dev))fail('This device cannot register.',403);
    if(!KEY)fail('Payments are not set up yet.',503);
    if(!name||!phone)fail('Fill in the team name and contact number.');
    if(held(dev)>=24)fail('All 24 slots are taken or being paid for. Try again in 15 minutes.');
    const players=(Array.isArray(b.players)?b.players:[]).slice(0,4).map(p=>({real:clean(p.real),cod:clean(p.cod),code:id(),device:null,kicked:false}));
    if(players.length!==4||players.some(p=>!p.real||!p.cod))fail('All four players need a real name and COD username.');
    const cods=players.map(p=>low(p.cod));
    if(new Set(cods).size<4)fail('COD usernames must be different.');
    if(db.banned.includes(phone)||cods.some(c=>db.banned.includes(c)))fail('A banned player or phone is on this form.',403);
    const live=t=>t.status!=='unpaid'||(Date.now()-t.at<HOLD&&t.players[0].device!==dev);
    if(db.teams.filter(live).some(t=>low(t.name)===low(name)||(t.status!=='kicked'&&t.players.some(p=>cods.includes(low(p.cod))))))fail('Team name or a username is already used.');
    players[0].device=dev;
    const ref=newRef(),url=await checkout(email,FEE,ref);
    db.teams.push({id:id(),name,phone,email,txn:'',refs:[ref],at:Date.now(),status:'unpaid',slot:null,players});save();
    return{code:players[0].code,url};
  },
  'POST /api/pay':async req=>{
    const{t}=who(req);if(t.status!=='unpaid')fail('This team has already paid.');
    for(const r of t.refs)await confirm(r);
    if(t.status!=='unpaid')fail('Your payment was found. Refresh the page.');
    if(db.open===false||held(t.players[0].device)>=24)fail('No slot is available right now.');
    const ref=newRef(),url=await checkout(t.email,FEE,ref);t.refs.push(ref);t.at=Date.now();save();return{url};
  },
  'POST /api/donate':async(req,b)=>{
    const amount=Math.round(Number(b.amount)*100),email=mail(b.email);
    if(!(amount>=100&&amount<=1000000))fail('Choose between GHC 1 and GHC 10,000.');
    const ref=newRef(),url=await checkout(email,amount,ref);
    db.donations=[...(db.donations||[]),{ref,name:clean(b.name)||'Anonymous',amount,paid:false,at:Date.now()}];save();return{url};
  },
  'POST /api/confirm':async(req,b)=>{await confirm(clean(b.reference,60));return{}},
  'GET /api/me':req=>{
    const{t,p}=who(req),captain=p===t.players[0];
    return{notice:db.notice||'',marks:db.marks||[],team:t.name,status:t.status,slot:t.slot,you:p.cod,
      players:t.players.map(q=>({real:q.real,cod:q.cod,kicked:q.kicked,online:active(q.code),code:captain&&!q.device&&!q.kicked?q.code:null})),
      msgs:t.status==='approved'?db.msgs.filter(m=>m.room==='public'||m.room===t.id).slice(-100):[]};
  },
  'POST /api/chat':(req,b)=>{
    const{t,p}=who(req);if(t.status!=='approved')fail('Chat opens after approval.',403);
    if(t.muted)fail('The admin has muted your team.',403);
    const text=clean(b.text,b.private?1500:300);
    if(!text||(b.private&&!text.startsWith('e:')))fail('Message could not be sent.');
    db.msgs.push({room:b.private?t.id:'public',from:p.cod,team:t.name,text,at:Date.now()});db.msgs=db.msgs.slice(-3000);save();return{};
  },
  'GET /api/admin':req=>{isAdmin(req);return{auto:db.auto!==false,donations:(db.donations||[]).filter(d=>d.paid),open:db.open!==false,notice:db.notice||'',marks:db.marks||[],banned:db.banned,
    teams:db.teams.map(t=>({...t,players:t.players.map(p=>({...p,online:active(p.code)}))}))}},
  'POST /api/admin':(req,b)=>{
    isAdmin(req);const v=clean(b.value,120);
    const global={
      toggle:()=>db.open=db.open===false,
      auto:()=>db.auto=db.auto===false,
      notice:()=>db.notice=v,
      mark:()=>db.marks=[...(db.marks||[]),{x:+b.x||0,y:+b.y||0,label:v.slice(0,20)}].slice(-20),
      clearMarks:()=>db.marks=[],
      clearPublic:()=>db.msgs=db.msgs.filter(m=>m.room!=='public'),
      unban:()=>db.banned=db.banned.filter(x=>x!==v)
    };
    if(Object.hasOwn(global,b.action)){global[b.action]();save();return{}}
    const t=db.teams.find(t=>t.id===b.team);if(!t)fail('Team not found.');
    const p=t.players[b.player];
    const ban=q=>{q.kicked=true;db.banned.push(low(q.cod));if(q.device)db.banned.push(q.device)};
    if(b.action==='approve'&&(t.status==='pending'||t.status==='unpaid')){
      const used=taken().map(x=>x.slot);let s=1;while(used.includes(s))s++;
      if(s>24)fail('All 24 slots are full.');t.status='approved';t.slot=s;
    }else if(b.action==='reject'&&t.status==='pending')db.teams=db.teams.filter(x=>x!==t);
    else if(b.action==='kickTeam'){t.status='kicked';t.slot=null;t.players.forEach(ban);db.banned.push(t.phone)}
    else if(b.action==='kickPlayer'&&p)ban(p);
    else if(b.action==='reset'&&p)p.device=null;
    else if(b.action==='delete')db.teams=db.teams.filter(x=>x!==t);
    else if(b.action==='unapprove'&&t.status==='approved'){t.status='pending';t.slot=null}
    else if(b.action==='mute')t.muted=!t.muted;
    else if(b.action==='restore'){
      const gone=t.players.flatMap(q=>[low(q.cod),q.device]).concat(t.phone);
      db.banned=db.banned.filter(x=>!gone.includes(x));t.players.forEach(q=>q.kicked=false);if(t.status==='kicked')t.status='pending';
    }else if(b.action==='move'&&t.status==='approved'){
      const n=Number(v);if(!Number.isInteger(n)||n<1||n>24)fail('Pick a slot from 1 to 24.');
      const other=taken().find(x=>x.slot===n);if(other)other.slot=t.slot;t.slot=n;
    }else if(b.action==='rename'&&v)t.name=v.slice(0,30);
    else if(b.action==='editPlayer'&&p&&v){const[real,cod]=v.split(',').map(x=>clean(x));if(!real||!cod)fail('Type: real name, username');p.real=real;p.cod=cod}
    else fail('That action is not available.');
    save();return{};
  }
};

setInterval(async()=>{
  const recent=x=>Date.now()-x.at<864e5;
  const refs=db.teams.filter(t=>t.status==='unpaid'&&recent(t)).flatMap(t=>t.refs).concat((db.donations||[]).filter(d=>!d.paid&&recent(d)).map(d=>d.ref));
  for(const r of refs)await confirm(r).catch(()=>{});
},120000);
function webhook(req,res){
  let raw=[],n=0;
  req.on('data',d=>{n+=d.length;if(n>1e5)return req.destroy();raw.push(d)});
  req.on('end',async()=>{
    try{
      const body=Buffer.concat(raw),sig=crypto.createHmac('sha512',KEY||'').update(body).digest('hex');
      if(!KEY||sig!==req.headers['x-paystack-signature']){res.writeHead(401);return res.end()}
      const e=JSON.parse(body);if(e.event==='charge.success')await confirm(e.data.reference);
      res.writeHead(200);res.end();
    }catch{res.writeHead(500);res.end()}
  });
}

http.createServer((req,res)=>{
  if(req.method==='POST'&&req.url==='/api/webhook')return webhook(req,res);
  const send=(c,o)=>{res.writeHead(c,{'Content-Type':'application/json'});res.end(JSON.stringify(o))};
  if(req.method==='GET'&&req.url.split('?')[0]==='/'){res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'});return fs.createReadStream(path.join(__dirname,'index.html')).pipe(res)}
  const img=req.method==='GET'&&['/hero.jpg','/banner.jpg','/map.jpg'].find(f=>f===req.url);
  if(img){res.writeHead(200,{'Content-Type':'image/jpeg','Cache-Control':'max-age=86400'});return fs.createReadStream(path.join(__dirname,img)).pipe(res)}
  const fn=routes[req.method+' '+req.url];if(!fn)return send(404,{error:'Not found'});
  let body='';
  req.on('data',d=>{body+=d;if(body.length>1e4)req.destroy()});
  req.on('end',async()=>{
    const ip=String(req.headers['x-forwarded-for']||req.socket.remoteAddress).split(',').pop().trim();
    try{
      if(fails[ip]>=20)fail('Too many wrong attempts. Wait 10 minutes.',429);
      send(200,await fn(req,body?JSON.parse(body):{}));
    }catch(e){
      if(e.c===401)fails[ip]=(fails[ip]||0)+1;
      send(e.c||400,{error:e.message});
    }
  });
}).listen(process.env.PORT||3000,()=>console.log('Running'));
setInterval(()=>{for(const k in fails)delete fails[k]},600000);
