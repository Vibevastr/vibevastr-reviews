require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const Database = require('better-sqlite3');
const { Resend } = require('resend');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const ORIGIN = (process.env.SHOPIFY_ORIGIN || '').split(',').map(x=>x.trim()).filter(Boolean);
const DB_PATH = process.env.DB_PATH || './data/reviews.sqlite';
fs.mkdirSync(path.dirname(DB_PATH), {recursive:true});
fs.mkdirSync('./uploads', {recursive:true});
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS product_reviews (
 id TEXT PRIMARY KEY, product_id TEXT NOT NULL, product_title TEXT, product_handle TEXT,
 customer_name TEXT NOT NULL, email TEXT NOT NULL, rating INTEGER NOT NULL,
 title TEXT NOT NULL, body TEXT NOT NULL, photos TEXT DEFAULT '[]',
 status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS store_reviews (
 id TEXT PRIMARY KEY, customer_name TEXT NOT NULL, rating INTEGER NOT NULL,
 title TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL
);
`);
const upload = multer({
 dest:'./uploads/',
 limits:{fileSize:5*1024*1024,files:3},
 fileFilter:(req,file,cb)=>cb(null,/^image\/(jpeg|png|webp|gif)$/.test(file.mimetype))
});
app.use(cors({origin:(origin,cb)=>{if(!origin||!ORIGIN.length||ORIGIN.includes(origin))return cb(null,true);cb(new Error('Origin not allowed'))}}));
app.use(express.json({limit:'1mb'}));
app.use((req,res,next)=>{
  if(req.method==='POST' && req.path.startsWith('/admin/api/')){
    console.log('ADMIN POST:',req.path);
  }
  next();
});
app.use('/uploads',express.static(path.resolve('./uploads')));
app.use(express.static(path.join(__dirname,'public')));
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
const adminAuth=(req,res,next)=>{
 const h=req.headers.authorization||'';
 const token=h.startsWith('Bearer ')?h.slice(7):'';
 if(!process.env.ADMIN_TOKEN || token!==process.env.ADMIN_TOKEN) return res.status(401).json({error:'Unauthorized'});
 next();
};
const iso=()=>new Date().toISOString();
const id=()=>crypto.randomUUID();

app.get('/health',(req,res)=>res.json({ok:true}));
app.get('/api/reviews',(req,res)=>{
 const productId=String(req.query.productId||'');
 if(!productId)return res.status(400).json({error:'productId is required'});
 const reviews=db.prepare("SELECT id,product_id AS productId,customer_name AS customerName,rating,title,body,photos,created_at AS createdAt FROM product_reviews WHERE product_id=? AND status='approved' ORDER BY created_at DESC").all(productId);
 res.json({reviews:reviews.map(r=>({...r,photos:JSON.parse(r.photos||'[]')}))});
});
app.get('/api/store-reviews',(req,res)=>{
 const reviews=db.prepare('SELECT id,customer_name AS customerName,rating,title,body,created_at AS createdAt FROM store_reviews ORDER BY created_at DESC LIMIT 15').all();
 res.json({reviews});
});
app.post('/api/reviews',upload.array('photos',3),async(req,res)=>{
 try{
  const {productId,productTitle,productHandle,customerName,email,rating,title,body}=req.body;
  if(!productId||!customerName||!email||!rating||!title||!body)return res.status(400).json({error:'Please complete all required fields.'});
  if(!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email))return res.status(400).json({error:'Enter a valid email address.'});
  const n=Number(rating);if(!Number.isInteger(n)||n<1||n>5)return res.status(400).json({error:'Rating must be between 1 and 5.'});
  const photos=(req.files||[]).map(f=>({url:`${process.env.PUBLIC_BASE_URL||''}/uploads/${path.basename(f.filename)}`,mime:f.mimetype}));
  const reviewId=id(),created=iso();
  db.prepare('INSERT INTO product_reviews(id,product_id,product_title,product_handle,customer_name,email,rating,title,body,photos,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
   .run(reviewId,String(productId),String(productTitle||''),String(productHandle||''),String(customerName).slice(0,80),String(email).slice(0,200),n,String(title).slice(0,120),String(body).slice(0,3000),JSON.stringify(photos),'pending',created);
  if(resend && process.env.REVIEW_TO_EMAIL && process.env.RESEND_FROM){
   const html=`<h2>New product review — approval required</h2><p><b>Product:</b> ${escapeHtml(productTitle||productId)}</p><p><b>Customer:</b> ${escapeHtml(customerName)} (${escapeHtml(email)})</p><p><b>Rating:</b> ${n}/5</p><p><b>Title:</b> ${escapeHtml(title)}</p><p>${escapeHtml(body)}</p><p>Review ID: ${reviewId}</p><p>Open your VibeVastr review admin panel to approve or reject.</p>`;
   await resend.emails.send({from:process.env.RESEND_FROM,to:[process.env.REVIEW_TO_EMAIL],subject:`New VibeVastr product review: ${productTitle||productId}`,html});
  }
  res.status(201).json({ok:true,message:'Review submitted for approval.',id:reviewId});
 }catch(e){console.error(e);res.status(500).json({error:'Review could not be submitted.'})}
});
function escapeHtml(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}

// Admin APIs: use Authorization: Bearer ADMIN_TOKEN.
app.get('/admin/api/product-reviews',adminAuth,(req,res)=>{
 const rows=db.prepare('SELECT * FROM product_reviews ORDER BY created_at DESC').all();
 res.json({reviews:rows.map(r=>({...r,photos:JSON.parse(r.photos||'[]')}))});
});
app.post('/admin/api/product-reviews',adminAuth,(req,res)=>{
 const {productId,productTitle,productHandle,customerName,email,rating,title,body,status='approved'}=req.body||{};
 if(!productId||!customerName||!rating||!title||!body)return res.status(400).json({error:'Missing required fields'});
 const n=Number(rating);if(!Number.isInteger(n)||n<1||n>5)return res.status(400).json({error:'Invalid rating'});
 const reviewId=id();db.prepare('INSERT INTO product_reviews(id,product_id,product_title,product_handle,customer_name,email,rating,title,body,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
 .run(reviewId,String(productId),String(productTitle||''),String(productHandle||''),String(customerName),String(email||''),n,String(title),String(body),status==='pending'?'pending':'approved',iso());
 res.status(201).json({ok:true,id:reviewId});
});
app.patch('/admin/api/product-reviews/:id',adminAuth,(req,res)=>{
 const allowed=['customer_name','email','rating','title','body','status','product_id','product_title','product_handle'];
 const updates=Object.entries(req.body||{}).filter(([k])=>allowed.includes(k));
 if(!updates.length)return res.status(400).json({error:'No editable fields provided'});
 if(updates.some(([k,v])=>k==='status'&&!['pending','approved','rejected'].includes(v)))return res.status(400).json({error:'Invalid status'});
 const sql=`UPDATE product_reviews SET ${updates.map(([k])=>k+'=?').join(',')} WHERE id=?`;
 const result=db.prepare(sql).run(...updates.map(([,v])=>v),req.params.id);
 res.json({ok:result.changes>0});
});
app.delete('/admin/api/product-reviews/:id',adminAuth,(req,res)=>{const r=db.prepare('DELETE FROM product_reviews WHERE id=?').run(req.params.id);res.json({ok:r.changes>0})});
app.get('/admin/api/store-reviews',adminAuth,(req,res)=>{
 const reviews=db.prepare(
  'SELECT * FROM store_reviews ORDER BY created_at DESC LIMIT 15'
 ).all();
 res.json({reviews});
});
app.post('/admin/api/store-reviews',adminAuth,(req,res)=>{
 const {customerName,rating,title,body,createdAt}=req.body||{};
 if(!customerName||!rating||!title||!body)return res.status(400).json({error:'Missing required fields'});
 if(db.prepare('SELECT COUNT(*) n FROM store_reviews').get().n>=15)return res.status(400).json({error:'Maximum 15 store reviews allowed'});
 const n=Number(rating);if(!Number.isInteger(n)||n<1||n>5)return res.status(400).json({error:'Invalid rating'});
 const reviewId=id();db.prepare('INSERT INTO store_reviews(id,customer_name,rating,title,body,created_at) VALUES(?,?,?,?,?,?)').run(reviewId,String(customerName),n,String(title),String(body),createdAt||iso());
 res.status(201).json({ok:true,id:reviewId});
});
app.patch('/admin/api/store-reviews/:id',adminAuth,(req,res)=>{
 const map={customerName:'customer_name',rating:'rating',title:'title',body:'body',createdAt:'created_at'};
 const updates=Object.entries(req.body||{}).filter(([k])=>map[k]);
 if(!updates.length)return res.status(400).json({error:'No editable fields'});
 db.prepare(`UPDATE store_reviews SET ${updates.map(([k])=>map[k]+'=?').join(',')} WHERE id=?`).run(...updates.map(([,v])=>v),req.params.id);
 res.json({ok:true});
});
app.delete('/admin/api/store-reviews/:id',adminAuth,(req,res)=>{const r=db.prepare('DELETE FROM store_reviews WHERE id=?').run(req.params.id);res.json({ok:r.changes>0})});

app.listen(PORT,()=>console.log(`VibeVastr reviews backend listening on ${PORT}`));
