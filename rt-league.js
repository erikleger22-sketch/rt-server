const fs = require('fs');
const path = require('path');
const DATA_FILE = path.join(__dirname, 'agents.json');
let agents = {};
try { if (fs.existsSync(DATA_FILE)) agents = JSON.parse(fs.readFileSync(DATA_FILE,'utf8')); } catch(e) {}
function save() { try { fs.writeFileSync(DATA_FILE, JSON.stringify(agents,null,2)); } catch(e) {} }
function getLeague(mmr){
  if(mmr>=2500) return 'GRAND MAITRE';
  if(mmr>=1800) return 'DIAMANT';
  if(mmr>=1200) return 'PLATINE';
  if(mmr>=700) return 'OR';
  if(mmr>=300) return 'ARGENT';
  return 'BRONZE';
}
function makeCode(){
  const c='ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s='RT-';
  for(let i=0;i<4;i++) s+=c[Math.floor(Math.random()*c.length)];
  return s;
}
function mountLeague(app){
  app.get('/api/health-league',(req,res)=>res.json({ok:true,count:Object.keys(agents).length}));
  app.post('/api/agent/upsert',(req,res)=>{
    let {code,name,mmr,games,victories,distance}=req.body||{};
    if(!code) code=makeCode();
    const old=agents[code]||{code,mmr:0,games:0,victories:0,distance:0};
    agents[code]={code,name:name||old.name||'Agent',mmr:mmr??old.mmr,games:games??old.games,victories:victories??old.victories,distance:distance??old.distance,league:getLeague(mmr??old.mmr),updatedAt:Date.now()};
    save(); res.json(agents[code]);
  });
  app.post('/api/agent/result',(req,res)=>{
    let {code,name,won,distanceKm}=req.body||{};
    if(!code) code=makeCode();
    const a=agents[code]||{code,name:name||'Agent',mmr:840,games:0,victories:0,distance:0};
    a.name=name||a.name; a.games=(a.games||0)+1; a.distance=(a.distance||0)+(distanceKm||0);
    if(won){ a.victories=(a.victories||0)+1; a.mmr=(a.mmr||0)+35; } else { if((a.mmr||0)>=300) a.mmr=Math.max(0,(a.mmr||0)-15); }
    a.league=getLeague(a.mmr); a.updatedAt=Date.now(); agents[code]=a; save(); res.json(a);
  });
  app.get('/api/leaderboard',(req,res)=>{
    const top=Object.values(agents).sort((a,b)=>b.mmr-a.mmr).slice(0,20);
    res.json({league:'GLOBAL',count:top.length,top});
  });
}
module.exports={mountLeague,getLeague};
