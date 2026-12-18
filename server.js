const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { Pool } = require("pg");

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false
});
const PORT = process.env.PORT || 3000;
const FAMILY_CODE = process.env.FAMILY_CODE || "";

app.use(express.json({limit:"10kb"}));
app.use(express.static("public"));
app.get("/health", (_req,res)=>res.json({ok:true,service:"Rakan Link"}));

const cleanName = v => String(v||"").trim().replace(/[<>]/g,"").slice(0,24);
function validUrlList(raw) {
  const matches = String(raw||"").slice(0,3000).match(/https?:\/\/[^\s<>"'`]+/gi) || [];
  return [...new Set(matches.map(x=>x.replace(/[),.!؟،؛]+$/g,"")))].filter(x=>{
    try { const u=new URL(x); return u.protocol==="https:" || u.protocol==="http:"; }
    catch { return false; }
  });
}
async function init(){
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGSERIAL PRIMARY KEY, name VARCHAR(24) NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS requests (
      id BIGSERIAL PRIMARY KEY, from_user BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      to_user BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      state VARCHAR(12) NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(from_user,to_user), CHECK(from_user <> to_user)
    );
    CREATE TABLE IF NOT EXISTS messages (
      id BIGSERIAL PRIMARY KEY, from_user BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      to_user BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      url TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS messages_pair_idx ON messages(from_user,to_user,id);
  `);

  const requireFamily = (req,res,next)=>{
    if(FAMILY_CODE && req.get("x-family-code") !== FAMILY_CODE)
      return res.status(403).json({error:"رمز العائلة غير صحيح."});
    next();
  };
  app.use("/api", requireFamily);

  app.post("/api/join", async (req,res)=>{
    try {
      const name=cleanName(req.body.name);
      if(!name) return res.status(400).json({error:"اكتب اسم مستخدم صالحاً."});
      const result=await pool.query(
        "INSERT INTO users(name) VALUES($1) ON CONFLICT(name) DO UPDATE SET name=EXCLUDED.name RETURNING id,name",
        [name]
      );
      res.json(result.rows[0]);
    } catch(e){ console.error(e); res.status(500).json({error:"تعذر الدخول."}); }
  });

  app.get("/api/users", async (req,res)=>{
    const q=cleanName(req.query.q);
    const me=Number(req.query.me);
    if(!q || !me) return res.json([]);
    const r=await pool.query("SELECT id,name FROM users WHERE id<>$1 AND name ILIKE $2 ORDER BY name LIMIT 30",[me,`%${q}%`]);
    res.json(r.rows);
  });

  app.get("/api/requests/:userId", async (req,res)=>{
    const id=Number(req.params.userId);
    const r=await pool.query(`SELECT r.id,r.state,r.created_at,
      f.id AS from_id,f.name AS from_name,t.id AS to_id,t.name AS to_name
      FROM requests r JOIN users f ON f.id=r.from_user JOIN users t ON t.id=r.to_user
      WHERE (r.to_user=$1 OR r.from_user=$1) ORDER BY r.id DESC`,[id]);
    res.json(r.rows);
  });

  app.post("/api/requests", async (req,res)=>{
    const from=Number(req.body.from), to=Number(req.body.to);
    if(!from || !to || from===to) return res.status(400).json({error:"طلب غير صالح."});
    try {
      const existing=await pool.query("SELECT * FROM requests WHERE (from_user=$1 AND to_user=$2) OR (from_user=$2 AND to_user=$1) ORDER BY id DESC LIMIT 1",[from,to]);
      if(existing.rows[0]?.state==="accepted") return res.json(existing.rows[0]);
      if(existing.rows[0]?.state==="pending") return res.json(existing.rows[0]);
      const r=await pool.query("INSERT INTO requests(from_user,to_user) VALUES($1,$2) RETURNING *",[from,to]);
      res.json(r.rows[0]);
    } catch(e){ console.error(e); res.status(500).json({error:"تعذر إرسال الطلب."}); }
  });

  app.post("/api/requests/:id/accept", async (req,res)=>{
    const id=Number(req.params.id), user=Number(req.body.user);
    const r=await pool.query("UPDATE requests SET state='accepted' WHERE id=$1 AND to_user=$2 AND state='pending' RETURNING *",[id,user]);
    if(!r.rowCount) return res.status(404).json({error:"الطلب غير موجود."});
    res.json(r.rows[0]);
  });

  app.get("/api/messages", async (req,res)=>{
    const a=Number(req.query.a), b=Number(req.query.b);
    if(!a || !b) return res.status(400).json({error:"محادثة غير صالحة."});
    const ok=await pool.query("SELECT 1 FROM requests WHERE state='accepted' AND ((from_user=$1 AND to_user=$2) OR (from_user=$2 AND to_user=$1))",[a,b]);
    if(!ok.rowCount) return res.status(403).json({error:"يجب قبول طلب المحادثة أولاً."});
    const r=await pool.query(`SELECT m.id,m.from_user,m.to_user,u.name AS sender,m.url,m.created_at
      FROM messages m JOIN users u ON u.id=m.from_user
      WHERE (m.from_user=$1 AND m.to_user=$2) OR (m.from_user=$2 AND m.to_user=$1)
      ORDER BY m.id ASC LIMIT 200`,[a,b]);
    res.json(r.rows);
  });

  app.post("/api/messages", async (req,res)=>{
    const from=Number(req.body.from), to=Number(req.body.to);
    const urls=validUrlList(req.body.text);
    if(!from || !to || !urls.length) return res.status(400).json({error:"أرسل رابطاً صالحاً."});
    const ok=await pool.query("SELECT 1 FROM requests WHERE state='accepted' AND ((from_user=$1 AND to_user=$2) OR (from_user=$2 AND to_user=$1))",[from,to]);
    if(!ok.rowCount) return res.status(403).json({error:"لا يمكن الإرسال قبل قبول الطلب."});
    const sent=[];
    for(const url of urls){
      const r=await pool.query("INSERT INTO messages(from_user,to_user,url) VALUES($1,$2,$3) RETURNING id,from_user,to_user,url,created_at",[from,to,url]);
      const item={...r.rows[0],sender:cleanName(req.body.name)||"مستخدم"};
      sent.push(item);
      io.to(`user:${to}`).emit("newMessage",item);
      io.to(`user:${from}`).emit("newMessage",item);
    }
    res.json(sent);
  });

  io.on("connection", socket=>{
    socket.on("identify", id=>{
      const userId=Number(id);
      if(userId>0){ socket.data.userId=userId; socket.join(`user:${userId}`); }
    });
  });

  server.listen(PORT,()=>console.log(`Rakan Link listening on ${PORT}`));
}
init().catch(e=>{console.error("Startup failed:",e);process.exit(1)});
