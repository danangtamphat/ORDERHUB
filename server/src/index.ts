Warning: truncated output (original token count: 46285)
Total output lines: 965

import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import session from 'express-session';
import connectPgSimple from 'connect-pg-simple';
import cors from 'cors';
import helmet from 'helmet';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { pool } from './db/pool.js';

const app = express();
const PgStore = connectPgSimple(session);
const prod = process.env.NODE_ENV === 'production';
if (prod) app.set('trust proxy', 1);
if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) throw new Error('SESSION_SECRET must contain at least 32 characters');
app.disable('x-powered-by');
app.use(helmet());
app.use(cors({ origin: process.env.CLIENT_ORIGIN || 'http://localhost:5173', credentials: true }));
app.use(express.json({ limit: '2mb' }));
app.use(session({
  store: new PgStore({ pool, createTableIfMissing: true }),
  name: 'orderhub.sid', secret: process.env.SESSION_SECRET!, resave: false, saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: prod, maxAge: 8 * 60 * 60 * 1000 }
}));
const asyncRoute = (fn: (req: Request,res: Response,next: NextFunction)=>Promise<unknown>) => (req: Request,res: Response,next: NextFunction) => { void fn(req,res,next).catch(next); };
const roles = (...allowed: string[]) => (req: Request,res: Response,next: NextFunction) => {
  if (!req.session.user) return res.status(401).json({ error: 'Vui lòng đăng nhập.' });
  if (!allowed.includes(req.session.user.role)) return res.status(403).json({ error: 'Bạn không có quyền thực hiện thao tác này.' });
  next();
};
app.use(async(req,res,next)=>{const user=req.session.user;if(!user||req.path==='/api/auth/login')return next();try{const {rows}=await pool.query('SELECT active FROM users WHERE id=$1',[user.id]);if(rows[0]?.active)return next();req.session.destroy(()=>{});res.clearCookie('orderhub.sid');return res.status(401).json({error:'Tài khoản đã bị vô hiệu hóa.'})}catch(e){next(e)}});
const orderSchema = z.object({
  trackingCode: z.string().trim().min(5).max(30).regex(/^[a-zA-Z0-9-]+$/),
  amountVnd: z.number().int().min(10000).max(50000000),
  status: z.enum(['pending','delivered','returned']),
  invoiceStatus: z.enum(['not_issued','issued']),
  ownerUserId: z.string().uuid().optional(),
  shareUserIds: z.array(z.string().uuid()).max(50).optional()
});
app.get('/api/health', (_req,res)=>res.json({ ok:true }));
const siteThemeKeys=['default','tet','women_day','liberation','children_day','national_day','sale_99','sale_1010','vietnam_women','sale_1111','black_friday','sale_1212','christmas','new_year'] as const;
const siteThemeSchema=z.object({mode:z.enum(['auto','manual']),themeKey:z.enum(siteThemeKeys)});
app.get('/api/site-theme',roles('admin','manager','staff'),asyncRoute(async(_req,res)=>{
  const {rows}=await pool.query(`SELECT mode,theme_key AS "themeKey" FROM site_theme_settings WHERE id=1`);
  res.set('Cache-Control','no-store, max-age=0');res.json(rows[0]||{mode:'auto',themeKey:'default'});
}));
app.put('/api/site-theme',roles('admin'),asyncRoute(async(req,res)=>{
  const body=siteThemeSchema.safeParse(req.body);if(!body.success)return res.status(400).json({error:'Cấu hình giao diện sự kiện không hợp lệ.'});
  const {rows}=await pool.query(`INSERT INTO site_theme_settings(id,mode,theme_key,updated_by) VALUES(1,$1,$2,$3) ON CONFLICT(id) DO UPDATE SET mode=EXCLUDED.mode,theme_key=EXCLUDED.theme_key,updated_by=EXCLUDED.updated_by,updated_at=now() RETURNING mode,theme_key AS "themeKey"`,[body.data.mode,body.data.themeKey,req.session.user!.id]);
  res.json(rows[0]);
}));
const webOrderSchema=z.object({sourceOrderId:z.string().uuid(),customer:z.object({name:z.string().trim().min(1).max(100),phone:z.string().regex(/^0\d{9}$/),address:z.string().trim().min(8).max(500)}),items:z.array(z.object({id:z.number().int().positive(),sku:z.string().trim().max(80).optional(),imageUrl:z.string().url().max(2048).refine(value=>value.startsWith('https://')).optional(),name:z.string().trim().min(1).max(180),gifts:z.array(z.string().trim().min(1).max(180)).max(10).optional(),price:z.number().int().nonnegative().max(1000000000),qty:z.number().int().min(1).max(20)})).min(1).max(30),paymentMethod:z.enum(['cod','bank_transfer']).default('cod'),subtotalVnd:z.number().int().nonnegative().max(1000000000).optional(),shippingVnd:z.number().int().nonnegative().max(1000000000).optional(),shippingDiscountVnd:z.number().int().nonnegative().max(1000000000).optional(),discountVnd:z.number().int().nonnegative().max(1000000000).optional(),totalVnd:z.number().int().nonnegative().max(1000000000)});
app.post('/api/web-orders',asyncRoute(async(req,res)=>{
  const expected=process.env.CAMERA_WEB_ORDER_TOKEN||'',supplied=req.get('authorization')||'',expectedHeader='Bearer '+expected;
  if(!expected||Buffer.byteLength(supplied)!==Buffer.byteLength(expectedHeader)||!timingSafeEqual(Buffer.from(supplied),Buffer.from(expectedHeader)))return res.status(401).json({error:'Không có quyền gửi yêu cầu.'});
  const parsed=webOrderSchema.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'Thông tin yêu cầu đặt hàng không hợp lệ.'});
  const d=parsed.data,itemsSubtotal=d.items.reduce((sum,item)=>sum+item.price*item.qty,0),subtotal=d.subtotalVnd??itemsSubtotal,shipping=d.shippingVnd??0,shippingDiscount=d.shippingDiscountVnd??0,discount=d.discountVnd??0,expectedTotal=subtotal-discount+shipping-shippingDiscount,finalTotalOnly=d.items.every(item=>item.price===0)&&subtotal===d.totalVnd&&shipping===0&&shippingDiscount===0&&discount===0;if((itemsSubtotal!==subtotal&&!finalTotalOnly)||discount>subtotal||shippingDiscount>shipping||expectedTotal<0||expectedTotal!==d.totalVnd)return res.status(400).json({error:'Tổng tiền đơn hàng không khớp.'});
  const client=await pool.connect();let rows:Array<{id:string}>=[];try{await client.query('BEGIN');const inserted=await client.query(`INSERT INTO camera_web_orders(source_order_id,customer_name,customer_phone,shipping_address,items,total_vnd,payment_method) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7) ON CONFLICT(source_order_id) DO NOTHING RETURNING id`,[d.sourceOrderId,d.customer.name,d.customer.phone,d.customer.address,JSON.stringify(d.items),d.totalVnd,d.paymentMethod]);rows=inserted.rows;await client.query('COMMIT')}catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}
  res.status(rows.length?201:200).json({ok:true,duplicate:!rows.length});
}));
app.get('/api/web-orders',roles('admin','manager','staff'),asyncRoute(async(_req,res)=>{
  delete _req.headers['if-none-match'];delete _req.headers['if-modified-since'];res.set('Cache-Control','no-store, max-age=0');
  const {rows}=await pool.query(`SELECT id,source_order_id AS "sourceOrderId",customer_name AS "customerName",customer_phone AS "customerPhone",shipping_address AS "shippingAddress",items,total_vnd AS "totalVnd",payment_method AS "paymentMethod",status,tracking_code AS "trackingCode",created_at AS "createdAt",((created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::time >= TIME '20:30' OR (created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::time < TIME '08:00') AS "outsideBusinessHours" FROM camera_web_orders ORDER BY CASE status WHEN 'new' THEN 0 WHEN 'contacted' THEN 1 ELSE 2 END,created_at DESC LIMIT 500`);res.json({orders:rows});
}));
app.patch('/api/web-orders/:id/link-order',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
  const body=z.object({trackingCode:z.string().trim().regex(/^PKE[A-Z0-9-]{2,27}$/i),ownerUserId:z.string().uuid().optional(),shareUserIds:z.array(z.string().uuid()).max(50).optional()}).safeParse(req.body);
  if(!body.success)return res.status(400).json({error:'Nhập mã đơn PKE hợp lệ và chọn nhân viên chia doanh thu.'});
  const actor=req.session.user!;const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const website=await client.query(`SELECT id,total_vnd AS "totalVnd",status,tracking_code AS "trackingCode",created_at AS "createdAt",((created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::time >= TIME '20:30' OR (created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::time < TIME '08:00') AS "outsideBusinessHours" FROM camera_web_orders WHERE id=$1 FOR UPDATE`,[req.params.id]);
    if(!website.rows.length){await client.query('ROLLBACK');return res.status(404).json({error:'Không tìm thấy yêu cầu đặt hàng.'});}
    if(website.rows[0].status==='cancelled'){await client.query('ROLLBACK');return res.status(409).json({error:'Yêu cầu này đã bị hủy, không thể ghi nhận doanh thu.'});}
    if(website.rows[0].trackingCode){await client.query('ROLLBACK');return res.status(409).json({error:`Yêu cầu đã gắn mã ${website.rows[0].trackingCode}.`});}
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended(lower($1),0))',[body.data.trackingCode]);
    const existing=await client.query(`SELECT id,owner_user_id AS "ownerUserId",amount_vnd AS "amountVnd",status,invoice_status AS "invoiceStatus",share_group_id AS "shareGroupId",created_by AS "createdBy",created_at AS "createdAt",delivered_at AS "deliveredAt",admin_status AS "adminStatus",admin_reconciled AS "adminReconciled",admin_cod_amount_vnd AS "adminCodAmountVnd",reconciled_by AS "reconciledBy",reconciled_at AS "reconciledAt" FROM orders WHERE lower(tracking_code)=lower($1) ORDER BY created_at,id FOR UPDATE`,[body.data.trackingCode]);
    let grossAmountVnd=0;let createdOrder=false;const outsideBusinessHours=Boolean(website.rows[0].outsideBusinessHours);
    if(outsideBusinessHours){
      grossAmountVnd=existing.rows.reduce((sum,row)=>sum+Number(row.amountVnd),0);
      if(existing.rows.length)await client.query("UPDATE orders SET commission_excluded=true,updated_at=now() WHERE lower(tracking_code)=lower($1)",[body.data.trackingCode]);
    }else{
      const ownerUserId=actor.role==='staff'?actor.id:(body.data.ownerUserId||existing.rows[0]?.ownerUserId);
      if(!ownerUserId){await client.query('ROLLBACK');return res.status(400).json({error:'Chọn nhân viên nhận doanh thu.'});}
      const owner=await client.query('SELECT id,role,resignation_pending AS pending FROM users WHERE id=$1 AND active=true',[ownerUserId]);
      if(!owner.rows[0]||owner.rows[0].role!=='staff'||owner.rows[0].pending){await client.query('ROLLBACK');return res.status(400).json({error:'Nhân viên phụ trách phải là tài khoản Staff đang hoạt động.'});}
      const recipients=[...new Set((body.data.shareUserIds||[]).filter(id=>id!==ownerUserId))];
      if(recipients.length){const people=await client.query("SELECT id,role,resignation_pending AS pending FROM users WHERE id=ANY($1::uuid[]) AND active=true",[recipients]);if(people.rows.length!==recipients.length||people.rows.some(person=>!['staff','manager'].includes(person.role)||person.pending)){await client.query('ROLLBACK');return res.status(400).json({error:'Chỉ được chia doanh thu cho nhân viên hoặc quản lý đang hoạt động.'});}}
      const desired=[ownerUserId,...recipients];
      if(!existing.rows.length){
        grossAmountVnd=Number(website.rows[0].totalVnd);
        if(!Number.isSafeInteger(grossAmountVnd)||grossAmountVnd<10000||grossAmountVnd>50000000){await client.query('ROLLBACK');return res.status(400).json({error:'Giá trị đơn website phải từ 10.000 đến 50.000.000 VNĐ để ghi nhận doanh thu.'});}
        const each=Math.floor(grossAmountVnd/desired.length);let remainder=grossAmountVnd-each*desired.length;
        if(each<10000){await client.query('ROLLBACK');return res.status(400).json({error:'Giá trị đơn quá thấp để chia cho số nhân viên đã chọn.'});}
        const group=desired.length>1?crypto.randomUUID():null;
        for(const id of desired){const assigned=each+(remainder>0?1:0);if(remainder>0)remainder--;await client.query(`INSERT INTO orders(tracking_code,owner_user_id,amount_vnd,status,invoice_status,share_group_id,created_by,delivered_at) VALUES($1,$2,$3,'pending','not_issued',$4,$5,NULL)`,[body.data.trackingCode,id,assigned,group,actor.id]);}
        createdOrder=true;
      }else{
        const rows=existing.rows as Array<{id:string;ownerUserId:string;amountVnd:number|string;status:string;invoiceStatus:string;shareGroupId:string|null;createdBy:string;createdAt:Date|string;deliveredAt:Date|string|null;adminStatus:string|null;adminReconciled:boolean;adminCodAmountVnd:number|null;reconciledBy:string|null;reconciledAt:Date|string|null}>;
        grossAmountVnd=rows.reduce((sum,row)=>sum+Number(row.amountVnd),0);
        const currentIds=[...new Set(rows.map(row=>row.ownerUserId))];
        const groups=[...new Set(rows.map(row=>row.shareGroupId).filter((id):id is string=>Boolean(id)))];
        if(rows.length>1&&(groups.length!==1||rows.some(row=>row.shareGroupId!==groups[0]))){await client.query('ROLLBACK');return res.status(409).json({error:'Cách chia doanh thu của mã này chưa đồng nhất. Vui lòng nhờ admin kiểm tra đơn trong OrderHub.'});}
        const alreadyShared=rows.length>1||Boolean(rows[0].shareGroupId);
        if(alreadyShared){
          const exact=currentIds.length===desired.length&&currentIds.every(id=>desired.includes(id));
          if(!exact){await client.query('ROLLBACK');return res.status(409).json({error:'Mã PKE này đã được chia doanh thu trong OrderHub. Hãy chọn đúng các nhân viên đang chia đơn rồi thử lại.'});}
        }else{
          const unchanged=currentIds.length===1&&currentIds[0]===ownerUserId&&recipients.length===0;
          if(!unchanged&&rows.some(row=>row.adminReconciled)){await client.query('ROLLBACK');return res.status(409).json({error:'Đơn đã được admin đối soát; không thể đổi người nhận hoặc chia lại doanh thu.'});}
          if(!unchanged){
            const each=Math.floor(grossAmountVnd/desired.length);let remainder=grossAmountVnd-each*desired.length;
            if(each<10000){await client.query('ROLLBACK');return res.status(400).json({error:'Giá trị đơn quá thấp để chia cho số nhân viên đã chọn.'});}
            const group=desired.length>1?(rows[0].shareGroupId||crypto.randomUUID()):null;
            await client.query('UPDATE orders SET tracking_code=$2 WHERE id=$1',[rows[0].id,`TMP${crypto.randomUUID().replaceAll('-','')}`]);
            const firstAmount=each+(remainder>0?1:0);if(remainder>0)remainder--;
            await client.query(`UPDATE orders SET tracking_code=$1,owner_user_id=$2,amount_vnd=$3,share_group_id=$4,updated_at=now() WHERE id=$5`,[body.data.trackingCode,ownerUserId,firstAmount,group,rows[0].id]);
            for(let index=1;index<desired.length;index++){const assigned=each+(remainder>0?1:0);if(remainder>0)remainder--;await client.query(`INSERT INTO orders(tracking_code,owner_user_id,amount_vnd,status,invoice_status,share_group_id,created_by,delivered_at,created_at,admin_status,admin_reconciled,admin_cod_amount_vnd,reconciled_by,reconciled_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,[body.data.trackingCode,desired[index],assigned,rows[0].status,rows[0].invoiceStatus,group,rows[0].createdBy,rows[0].deliveredAt,rows[0].createdAt,rows[0].adminStatus,rows[0].adminReconciled,rows[0].adminCodAmountVnd,rows[0].reconciledBy,rows[0].reconciledAt]);}
          }
        }
      }
  
    }
    const linked=await client.query(`UPDATE camera_web_orders SET tracking_code=$1,status='confirmed',updated_at=now() WHERE id=$2 AND tracking_code IS NULL RETURNING id`,[body.data.trackingCode,req.params.id]);
    if(!linked.rowCount){await client.query('ROLLBACK');return res.status(409).json({error:'Yêu cầu đã được xử lý hoặc gắn mã khác.'});}
    await client.query(`DELETE FROM employee_order_notifications WHERE source_type='website' AND source_id=$1`,[req.params.id]);
    await client.query('COMMIT');res.json({ok:true,trackingCode:body.data.trackingCode,createdOrder,grossAmountVnd,outsideBusinessHours});
  }catch(e){await client.query('ROLLBACK');const err=e as Error&{code?:string;status?:number};if(err.code==='23505')return res.status(409).json({error:'Mã PKE này đã được gắn với yêu cầu website khác hoặc trùng mã đơn của nhân viên.'});throw e}finally{client.release()}
}));
app.delete('/api/web-orders/:id',roles('admin'),asyncRoute(async(req,res)=>{const client=await pool.connect();try{await client.query('BEGIN');const deleted=await client.query('DELETE FROM camera_web_orders WHERE id=$1 RETURNING id',[req.params.id]);if(!deleted.rows.length){await client.query('ROLLBACK');return res.status(404).json({error:'Không tìm thấy yêu cầu đặt hàng.'});}await client.query(`DELETE FROM employee_order_notifications WHERE source_type='website' AND source_id=$1`,[req.params.id]);await client.query('COMMIT');res.json({ok:true})}catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}}));
app.patch('/api/web-orders/:id/status',roles('admin','staff'),asyncRoute(async(req,res)=>{
  const body=z.object({status:z.enum(['new','contacted','confirmed','cancelled'])}).safeParse(req.body);if(!body.success)return res.status(400).json({error:'Trạng thái không hợp lệ.'});
  const {rows}=await pool.query('UPDATE camera_web_orders SET status=$1,updated_at=now() WHERE id=$2 RETURNING id',[body.data.status,req.params.id]);if(!rows.length)return res.status(404).json({error:'Không tìm thấy yêu cầu đặt hàng.'});res.json({ok:true});
}));
app.get('/api/auth/me', (req,res)=>res.json({ user: req.session.user || null }));
app.post('/api/auth/login', asyncRoute(async(req,res)=>{
  const body=z.object({username:z.string().min(1),password:z.string().min(1)}).safeParse(req.body);
  if(!body.success) return res.status(400).json({error:'Vui lòng nhập tên đăng nhập và mật khẩu.'});
  const result=await pool.query('SELECT id,username,display_name,password_hash,role,must_change_password FROM users WHERE username=$1 AND active=true',[body.data.username.trim()]);
  const row=result.rows[0];
  if(!row || !(await bcrypt.compare(body.data.password,row.password_hash))) return res.status(401).json({error:'Tên đăng nhập hoặc mật khẩu không đúng.'});
  await new Promise<void>((resolve,reject)=>req.session.regenerate(err=>err?reject(err):resolve()));
  req.session.user={id:row.id,username:row.username,displayName:row.display_name,role:row.role,mustChangePassword:row.must_change_password};
  let attendance:{checkedIn?:boolean;noSchedule?:boolean;alreadyCheckedIn?:boolean;outsideShift?:boolean;shift?:string;firstLoginToday?:boolean}|undefined;
  if(row.role==='staff'||row.role==='manager'){
    const client=await pool.connect();try{await client.query('BEGIN');const first=await client.query("INSERT INTO daily_login_notices(user_id,login_date) VALUES($1,(now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) ON CONFLICT(user_id,login_date) DO NOTHING RETURNING user_id",[row.id]);const schedule=(await client.query("SELECT shift,to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh','HH24:MI:SS') AS local_time FROM work_schedules WHERE user_id=$1 AND work_date=(now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date",[row.id])).rows[0];if(!schedule)attendance={noSchedule:true,firstLoginToday:Boolean(first.rowCount)};else{const start=schedule.shift==='morning'?'08:00:00':'12:00:00',end=schedule.shift==='morning'?'16:30:00':'20:00:00';if(schedule.local_time<start||schedule.local_time>end)attendance={outsideShift:true,shift:schedule.shift,firstLoginToday:Boolean(first.rowCount)};else{const checked=await client.query("INSERT INTO attendance(user_id,work_date,shift) VALUES($1,(now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,$2) ON CONFLICT(user_id,work_date) DO NOTHING RETURNING id",[row.id,schedule.shift]);if(checked.rowCount){await client.query("UPDATE payroll_adjustments SET work_shifts_override=work_shifts_override+1,updated_at=now() WHERE user_id=$1 AND period_start=date_trunc('month',(now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::date AND work_shifts_override IS NOT NULL",[row.id]);await client.query('INSERT INTO pet_settings(user_id,food_count) VALUES($1,1) ON CONFLICT(user_id) DO UPDATE SET food_count=pet_settings.food_count+1,updated_at=now()',[row.id]);}attendance={checkedIn:Boolean(checked.rowCount),alreadyCheckedIn:!checked.rowCount,shift:schedule.shift,firstLoginToday:Boolean(first.rowCount)}}}await client.query('COMMIT')}catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}
  }
  res.json({user:req.session.user,attendance});
}));
app.post('/api/auth/forgot-password',asyncRoute(async(req,res)=>{
  const b=z.object({username:z.string().trim().min(1).max(40),email:z.string().email().max(254)}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Vui lòng nhập tên đăng nhập và email hợp lệ.'});
  if(!process.env.RESEND_API_KEY||!process.env.RESEND_FROM_EMAIL)return res.status(503).json({error:'Chưa cấu hình dịch vụ email khôi phục. Quản trị viên cần thêm RESEND_API_KEY và RESEND_FROM_EMAIL.'});
  const user=(await pool.query('SELECT id,recovery_email FROM users WHERE username=$1 AND active=true',[b.data.username])).rows[0];if(!user||String(user.recovery_email||'').toLowerCase()!==b.data.email.toLowerCase())return res.json({message:'Nếu tên đăng nhập và email khớp tài khoản, mã xác minh sẽ được gửi đến email đó.'});
  const recent=await pool.query("SELECT count(*)::int AS n FROM password_reset_codes WHERE user_id=$1 AND created_at>now()-interval '1 hour'",[user.id]);if(Number(recent.rows[0].n)>=3)return res.status(429).json({error:'Bạn đã yêu cầu quá nhiều mã. Vui lòng thử lại sau một giờ.'});
  const otp=String(randomInt(100000,1000000)),otpHash=createHash('sha256').update(otp).digest('hex');const code=(await pool.query("INSERT INTO password_reset_codes(user_id,otp_hash,expires_at) VALUES($1,$2,now()+interval '10 minutes') RETURNING id",[user.id,otpHash])).rows[0];
  try{const response=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:`Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type':'application/json'},body:JSON.stringify({from:process.env.RESEND_FROM_EMAIL,to:[b.data.email],subject:'Mã OTP đặt lại mật khẩu OrderHub',text:`Mã xác minh OrderHub của bạn là ${otp}. Mã có hiệu lực trong 10 phút và chỉ dùng một lần. Nếu bạn không yêu cầu, hãy bỏ qua email này.`}),signal:AbortSignal.timeout(10000)});if(!response.ok)throw new Error('email delivery failed')}catch{await pool.query('DELETE FROM password_reset_codes WHERE id=$1',[code.id]);return res.status(502).json({error:'Không gửi được email xác minh. Vui lòng thử lại hoặc liên hệ Admin.'})}
  res.json({message:'Nếu thông tin khớp tài khoản, mã xác minh sẽ được gửi đến email khôi phục và có hiệu lực 10 phút.'});
}));
app.post('/api/auth/reset-password',asyncRoute(async(req,res)=>{
  const b=z.object({username:z.string().trim().min(1).max(40),email:z.string().email().max(254),otp:z.string().regex(/^\d{6}$/),newPassword:z.string().min(8).max(128)}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Thông tin đặt lại mật khẩu không hợp lệ.'});
  const {rows}=await pool.query(`SELECT c.id,c.user_id AS "userId",c.otp_hash AS "otpHash",u.password_hash AS "passwordHash" FROM password_reset_codes c JOIN users u ON u.id=c.user_id WHERE u.username=$1 AND lower(u.recovery_email)=lower($2) AND c.expires_at>now() AND c.used_at IS NULL AND c.attempts<5 ORDER BY c.created_at DESC LIMIT 1`,[b.data.username,b.data.email]);const code=rows[0];if(!code)return res.status(400).json({error:'Mã OTP không đúng, đã hết hạn hoặc đã được sử dụng.'});
  const submitted=Buffer.from(createHash('sha256').update(b.data.otp).digest('hex'),'hex'),expected=Buffer.from(code.otpHash,'hex');if(submitted.length!==expected.length||!timingSafeEqual(submitted,expected)){await pool.query('UPDATE password_reset_codes SET attempts=attempts+1 WHERE id=$1',[code.id]);return res.status(400).json({error:'Mã OTP không đúng hoặc đã hết hạn.'})}
  const client=await pool.connect();try{await client.query('BEGIN');await client.query('UPDATE users SET password_hash=$1,must_change_password=false WHERE id=$2',[await bcrypt.hash(b.data.newPassword,12),code.userId]);await client.query('UPDATE password_reset_codes SET used_at=now() WHERE id=$1',[code.id]);await client.query('DELETE FROM password_reset_codes WHERE user_id=$1 AND id<>$2',[code.userId,code.id]);await client.query('COMMIT')}catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}res.json({ok:true});
}));
app.post('/api/auth/logout',(req,res)=>req.session.destroy(()=>{res.clearCookie('orderhub.sid');res.status(204).end();}));
app.post('/api/auth/password',asyncRoute(async(req,res)=>{
  if(!req.session.user) return res.status(401).json({error:'Vui lòng đăng nhập.'});
  const body=z.object({currentPassword:z.string(),newPassword:z.string().min(8).max(128)}).safeParse(req.body);
  if(!body.success) return res.status(400).json({error:'Mật khẩu mới cần ít nhất 8 ký tự.'});
  const row=(await pool.query('SELECT password_hash FROM users WHERE id=$1',[req.session.user.id])).rows[0];
  if(!await bcrypt.compare(body.data.currentPassword,row.password_hash)) return res.status(400).json({error:'Mật khẩu hiện tại không đúng.'});
  await pool.query('UPDATE users SET password_hash=$1,must_change_password=false WHERE id=$2',[await bcrypt.hash(body.data.newPassword,12),req.session.user.id]);
  req.session.user.mustChangePassword=false; res.json({ok:true});
}));
app.get('/api/users/me/final-salary',asyncRoute(async(req,res)=>{
  if(!req.session.user)return res.status(401).json({error:'Vui lòng đăng nhập.'});
  const {rows}=await pool.query("SELECT resignation_pending AS \"pending\",resignation_period_start AS \"periodStart\",resignation_period_end AS \"periodEnd\",resignation_final_salary_vnd AS \"amountVnd\",resignation_salary_confirmed_at AS \"confirmedAt\" FROM users WHERE id=$1",[req.session.user.id]);
  res.json({finalSalary:rows[0]?.pending?rows[0]:null});
}));
app.post('/api/users/me/final-salary/acknowledge',asyncRoute(async(req,res)=>{
  if(!req.session.user)return res.status(401).json({error:'Vui lòng đăng nhập.'});
  if(!['staff','manager'].includes(req.session.user.role))return res.status(403).json({error:'Chỉ nhân viên đang nghỉ việc mới xác nhận kỳ lương cuối.'});
  const {rows}=await pool.query("UPDATE users SET active=false,resignation_pending=false,resignation_salary_confirmed_at=now() WHERE id=$1 AND active=true AND resignation_pending=true AND resignation_final_salary_vnd IS NOT NULL RETURNING id",[req.session.user.id]);
  if(!rows.length)return res.status(409).json({error:'Không có kỳ lương cuối đang chờ xác nhận.'});
  await new Promise<void>((resolve,reject)=>req.session.destroy(error=>error?reject(error):resolve()));
  res.clearCookie('orderhub.sid');res.json({ok:true});
}));
app.get('/api/users',roles('admin','manager'),asyncRoute(async(_req,res)=>{
  const actor=_req.session.user!;const {rows}=actor.role==='admin'?await pool.query("SELECT u.id,u.username,u.display_name AS \"displayName\",u.role,u.active,u.recovery_email AS \"recoveryEmail\",u.employee_grade AS \"employeeGrade\",u.hourly_rate_override_vnd AS \"hourlyRateOverrideVnd\",u.resignation_pending AS \"resignationPending\",u.resignation_period_start AS \"resignationPeriodStart\",u.resignation_period_end AS \"resignationPeriodEnd\",u.resignation_final_salary_vnd AS \"resignationFinalSalaryVnd\",u.resignation_salary_confirmed_at AS \"resignationSalaryConfirmedAt\",u.created_at AS \"createdAt\",COALESCE(p.pet_type,'cat') AS \"petType\" FROM users u LEFT JOIN pet_settings p ON p.user_id=u.id ORDER BY u.display_name"):await pool.query("SELECT u.id,u.username,u.display_name AS \"displayName\",u.role,u.active,u.resignation_pending AS \"resignationPending\",COALESCE(p.pet_type,'cat') AS \"petType\" FROM users u LEFT JOIN pet_settings p ON p.user_id=u.id WHERE (u.active=true AND u.resignation_pending=false AND u.role='staff') OR u.id=$1 ORDER BY u.display_name",[actor.id]);res.json({users:rows});
}));
app.get('/api/users/share-recipients',roles('staff'),asyncRoute(async(_req,res)=>{
  const {rows}=await pool.query("SELECT u.id,u.username,u.display_name AS \"displayName\",u.role,u.active,COALESCE(p.pet_type,'cat') AS \"petType\" FROM users u LEFT JOIN pet_settings p ON p.user_id=u.id WHERE u.active=true AND u.resignation_pending=false AND u.role IN ('staff','manager') ORDER BY u.display_name");res.json({users:rows});
}));
app.post('/api/users',roles('admin'),asyncRoute(async(req,res)=>{
  const b=z.object({username:z.string().trim().min(3).max(40),displayName:z.string().trim().min(1).max(100),password:z.string().min(8).max(128),role:z.enum(['manager','staff']),employeeGrade:z.number().int().min(1).max(3).default(2)}).safeParse(req.body);
  if(!b.success)return res.status(400).json({error:'Thông tin không hợp lệ. Mật khẩu cần ít nhất 8 ký tự.'});
  const {username,displayName,password,role,employeeGrade}=b.data;
  const result=await pool.query(`INSERT INTO users(username,display_name,password_hash,role,must_change_password,employee_grade) VALUES($1,$2,$3,$4,true,$5) RETURNING id,username,display_name AS "displayName",role,active,recovery_email AS "recoveryEmail",employee_grade AS "employeeGrade"`,[username,displayName,await bcrypt.has…31285 tokens truncated…at IS NULL RETURNING id`,[req.session.user!.id,image,mime,fileName,photoSha256,id.data]));}catch(error){if((error as {code?:string}).code==='23505')return res.status(409).json({error:'Ảnh này đã được dùng cho một đơn khác. Vui lòng chọn ảnh khác.'});throw error}
 if(!rows.length){const exists=await pool.query('SELECT confirmed_at FROM return_reconciliation_orders WHERE id=$1',[id.data]);return res.status(exists.rowCount?409:404).json({error:exists.rowCount?'Đơn này đã được xác nhận trước đó.':'Không tìm thấy đơn hoàn.'});}
 res.json({ok:true});
}));
app.get('/api/return-reconciliation/orders/:id/photo',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
 const id=z.string().uuid().safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Mã đơn không hợp lệ.'});
 const {rows}=await pool.query('SELECT photo_data,photo_content_type,photo_file_name FROM return_reconciliation_orders WHERE id=$1 AND confirmed_at IS NOT NULL',[id.data]);if(!rows.length)return res.status(404).json({error:'Chưa có ảnh xác nhận.'});
 const mime=String(rows[0].photo_content_type);const extension=mime==='image/png'?'png':mime==='image/webp'?'webp':'jpg';
 res.setHeader('Cache-Control','private, no-store');res.setHeader('Content-Disposition',`inline; filename="anh-xac-nhan.${extension}"`);res.type(rows[0].photo_content_type).send(rows[0].photo_data);
}));
app.get('/api/warranties',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
  const {rows}=await pool.query(`SELECT w.id,w.created_by AS "createdBy",u.display_name AS "employeeName",w.product_code AS "productCode",w.issue,w.customer_phone AS "customerPhone",w.warranty_valid AS "warrantyValid",w.dealer,to_char(w.received_at AT TIME ZONE 'Asia/Ho_Chi_Minh','YYYY-MM-DD HH24:MI:SS') AS "receivedAt",to_char((w.received_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date+10,'YYYY-MM-DD') AS deadline,w.customer_return_tracking_code AS "customerReturnTrackingCode",to_char(w.customer_returned_at,'YYYY-MM-DD') AS "customerReturnedAt",EXISTS(SELECT 1 FROM warranty_case_dispatches d WHERE d.case_id=w.id) AS "sentToDealer" FROM warranty_cases w JOIN users u ON u.id=w.created_by ORDER BY w.received_at DESC`);
  res.json({cases:rows});
}));
app.post('/api/warranties',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
  const b=z.object({productCode:z.string().trim().min(1).max(80),issue:z.string().trim().min(1).max(1000),customerPhone:z.string().trim().min(6).max(30),purchaseDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),warrantyValid:z.boolean().optional(),dealer:z.enum(warrantyDealers)}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Vui lòng nhập mã hàng, ngày mua, lỗi, điện thoại và đại lý.'});
  const inventory=await resolveInventorySkus([b.data.productCode]);const product=inventory.get(b.data.productCode.toLocaleLowerCase());if(!product)return res.status(400).json({error:'Chỉ được chọn mã hàng đã có trong danh mục tồn kho.'});
  const {rows:dateRows}=await pool.query(`SELECT $1::date <= (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS not_future,$1::date >= ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '1 year')::date AS in_warranty`,[b.data.purchaseDate]);if(!dateRows[0].not_future)return res.status(400).json({error:'Ngày mua không thể ở tương lai.'});if(!dateRows[0].in_warranty)return res.status(400).json({error:'Sản phẩm đã quá 1 năm bảo hành. Vui lòng gửi trả lại khách, không thể ghi nhận.'});
  const {rows}=await pool.query(`INSERT INTO warranty_cases(created_by,product_code,product_name,issue,customer_phone,sale_date,warranty_valid,dealer) VALUES($1,$2,$3,$4,$5,$6::date,true,$7) RETURNING id`,[req.session.user!.id,product.sku,product.name,b.data.issue,b.data.customerPhone,b.data.purchaseDate,b.data.dealer]);res.status(201).json({id:rows[0].id});
}));
app.patch('/api/warranties/:id/customer-return',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
  const b=z.object({trackingCode:z.string().trim().min(1).max(100),returnedAt:z.string().regex(/^\d{4}-\d{2}-\d{2}$/)}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Mã đơn trả khách và ngày gửi trả là bắt buộc.'});const u=req.session.user!;const args=[req.params.id,b.data.trackingCode,b.data.returnedAt];const own=u.role==='staff'?(args.push(u.id),' AND created_by=$4'):'';const {rowCount}=await pool.query(`UPDATE warranty_cases SET customer_return_tracking_code=$2,customer_returned_at=$3::date WHERE id=$1${own}`,args);if(!rowCount)return res.status(404).json({error:'Không tìm thấy hồ sơ bảo hành hoặc bạn không có quyền sửa.'});res.json({ok:true});
}));
app.delete('/api/warranties/dealer-reconciliation',roles('admin'),asyncRoute(async(req,res)=>{
  const b=z.object({dealer:z.enum(warrantyDealers),productCode:z.string().trim().min(1).max(80)}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Đại lý và mã hàng đối chiếu không hợp lệ.'});
  const client=await pool.connect();try{await client.query('BEGIN');const cases=await client.query(`DELETE FROM warranty_cases WHERE dealer=$1 AND lower(btrim(product_code))=lower(btrim($2)) RETURNING id`,[b.data.dealer,b.data.productCode]);const movements=await client.query(`DELETE FROM warranty_dealer_movements WHERE dealer=$1 AND lower(btrim(product_code))=lower(btrim($2)) RETURNING id`,[b.data.dealer,b.data.productCode]);await client.query('COMMIT');if(!cases.rowCount&&!movements.rowCount)return res.status(404).json({error:'Không còn dữ liệu đối chiếu cho mã hàng này.'});res.json({deletedCases:cases.rowCount||0,deletedMovements:movements.rowCount||0});}catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
}));
app.delete('/api/warranties/:id',roles('admin'),asyncRoute(async(req,res)=>{
  const {rowCount}=await pool.query('DELETE FROM warranty_cases WHERE id=$1',[req.params.id]);
  if(!rowCount)return res.status(404).json({error:'Không tìm thấy hồ sơ bảo hành.'});
  res.status(204).end();
}));
app.get('/api/warranties/dealer-movements',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
  const {rows}=await pool.query(`SELECT m.id,m.dealer,m.direction,to_char(m.movement_date,'YYYY-MM-DD') AS "movementDate",m.product_code AS "productCode",m.product_name AS "productName",m.quantity,m.note,u.display_name AS "employeeName" FROM warranty_dealer_movements m JOIN users u ON u.id=m.created_by ORDER BY m.movement_date DESC,m.created_at DESC`);res.json({movements:rows});
}));
app.post('/api/warranties/dealer-movements',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
  const b=z.object({dealer:z.enum(warrantyDealers),direction:z.enum(['sent','received']),movementDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),productCode:z.string().trim().min(1).max(80),productName:z.string().trim().min(1).max(200),quantity:z.number().int().min(1).max(1000000),note:z.string().max(300).default('')}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Vui lòng nhập đầy đủ đại lý, ngày, mã hàng, tên hàng và số lượng nguyên dương.'});const product=(await resolveInventorySkus([b.data.productCode])).get(b.data.productCode.toLocaleLowerCase());if(!product&&b.data.direction!=='sent')return res.status(400).json({error:'Chỉ được chọn mã hàng đã có trong danh mục tồn kho khi ghi nhận nhận hàng.'});const code=product?.sku||b.data.productCode,name=product?.name||b.data.productName;const {rows}=await pool.query(`INSERT INTO warranty_dealer_movements(dealer,direction,movement_date,product_code,product_name,quantity,note,created_by) VALUES($1,$2,$3::date,$4,$5,$6,$7,$8) RETURNING id`,[b.data.dealer,b.data.direction,b.data.movementDate,code,name,b.data.quantity,b.data.note,req.session.user!.id]);res.status(201).json({id:rows[0].id});
}));
app.post('/api/warranties/dealer-movements/batch',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
  const b=z.object({dealer:z.enum(warrantyDealers),movementDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),direction:z.literal('received'),items:z.array(z.object({productCode:z.string().trim().min(1).max(80),quantity:z.number().int().min(1).max(1000000)})).min(1).max(200),note:z.string().max(300).default('')}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Vui lòng nhập đại lý, ngày nhận, mã hàng và số lượng nguyên dương.'});
  const merged=new Map<string,{code:string;quantity:number}>();for(const item of b.data.items){const key=item.productCode.toLocaleLowerCase();const row=merged.get(key)||{code:item.productCode,quantity:0};row.quantity+=item.quantity;if(row.quantity>1000000)return res.status(400).json({error:`Số lượng mã ${item.productCode} vượt giới hạn.`});merged.set(key,row)}
  const inventory=await resolveInventorySkus([...merged.values()].map(item=>item.code));const unknown=[...merged.values()].filter(item=>!inventory.has(item.code.toLocaleLowerCase()));if(unknown.length)return res.status(400).json({error:`Mã hàng chưa có trong danh mục tồn kho: ${unknown.map(item=>item.code).join(', ')}.`});
  const client=await pool.connect();try{await client.query('BEGIN');for(const item of merged.values()){const product=inventory.get(item.code.toLocaleLowerCase())!;await client.query(`INSERT INTO warranty_dealer_movements(dealer,direction,movement_date,product_code,product_name,quantity,note,created_by) VALUES($1,'received',$2::date,$3,$4,$5,$6,$7)`,[b.data.dealer,b.data.movementDate,product.sku,product.name,item.quantity,b.data.note,req.session.user!.id])}await client.query('COMMIT');res.status(201).json({count:merged.size})}catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
}));
app.post('/api/warranties/dealer-movements/historical-batch',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
  const b=z.object({dealer:z.enum(warrantyDealers),movementDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),items:z.array(z.object({productCode:z.string().trim().min(1).max(80),productName:z.string().trim().min(1).max(200),quantity:z.number().int().min(1).max(1000000)})).min(1).max(200),note:z.string().max(300).default('')}).safeParse(req.body);
  if(!b.success)return res.status(400).json({error:'Vui lòng nhập đại lý, ngày gửi, từng mã hàng, tên hàng và số lượng nguyên dương.'});
  const merged=new Map<string,{code:string;name:string;quantity:number}>();for(const item of b.data.items){const key=item.productCode.toLocaleLowerCase();const row=merged.get(key)||{code:item.productCode,name:item.productName,quantity:0};row.quantity+=item.quantity;if(row.quantity>1000000)return res.status(400).json({error:`Số lượng mã ${item.productCode} vượt giới hạn.`});merged.set(key,row)}
  const client=await pool.connect();try{await client.query('BEGIN');for(const item of merged.values())await client.query(`INSERT INTO warranty_dealer_movements(dealer,direction,movement_date,product_code,product_name,quantity,note,created_by) VALUES($1,'sent',$2::date,$3,$4,$5,$6,$7)`,[b.data.dealer,b.data.movementDate,item.code,item.name,item.quantity,b.data.note,req.session.user!.id]);await client.query('COMMIT');res.status(201).json({count:merged.size})}catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
}));
app.post('/api/warranties/dealer-movements/dispatch-open',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
  const b=z.object({dealer:z.enum(warrantyDealers).optional(),movementDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/)}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Thông tin gửi bảo hành không hợp lệ.'});
  const client=await pool.connect();try{await client.query('BEGIN');await client.query("SELECT pg_advisory_xact_lock(hashtext('warranty_dispatch_open'))");const {rows}=await client.query(`SELECT c.dealer,min(c.product_code) AS product_code,i.name AS product_name,count(*)::int AS quantity,array_agg(c.id) AS case_ids FROM warranty_cases c JOIN inventory_items i ON lower(btrim(i.sku))=lower(btrim(c.product_code)) WHERE c.customer_returned_at IS NULL AND c.dealer<>'Mai Linh' AND ($1::text IS NULL OR c.dealer=$1) AND NOT EXISTS(SELECT 1 FROM warranty_case_dispatches d WHERE d.case_id=c.id) GROUP BY c.dealer,lower(btrim(c.product_code)),i.name ORDER BY c.dealer,min(c.product_code)`,[b.data.dealer||null]);for(const item of rows){const sent=await client.query(`INSERT INTO warranty_dealer_movements(dealer,direction,movement_date,product_code,product_name,quantity,note,created_by) VALUES($1,'sent',$2::date,$3,$4,$5,'Gộp tự động từ hồ sơ bảo hành khách',$6) RETURNING id`,[item.dealer,b.data.movementDate,item.product_code,item.product_name,item.quantity,req.session.user!.id]);await client.query('INSERT INTO warranty_case_dispatches(case_id,movement_id) SELECT unnest($1::uuid[]),$2',[item.case_ids,sent.rows[0].id])}await client.query('COMMIT');res.status(201).json({count:rows.length})}catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
}));
app.get('/api/sims',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
  const q=String(req.query.q||'').trim(),carrier=String(req.query.carrier||''),status=String(req.query.status||'');
  const values:unknown[]=[];const where:string[]=[];
  if(q){values.push(`%${q}%`);where.push(`(serial ILIKE $${values.length} OR COALESCE(order_code,'') ILIKE $${values.length})`)}
  if(carrier){values.push(carrier);where.push(`carrier=$${values.length}`)}
  if(status){values.push(status);where.push(`status=$${values.length}`)}else if(!q){where.push("status<>'sold'")}
  const simOrder=status==='sold'?'sold_at DESC NULLS LAST,created_at DESC,serial':'created_at DESC,serial';
  const [list,summary]=await Promise.all([
    pool.query(`SELECT id,carrier,serial,status,order_code AS "orderCode",note,to_char(sold_at AT TIME ZONE 'Asia/Ho_Chi_Minh','YYYY-MM-DD HH24:MI') AS "soldAt",created_at AS "createdAt" FROM sim_cards ${where.length?`WHERE ${where.join(' AND ')}`:''} ORDER BY ${simOrder}`,values),
    pool.query(`SELECT carrier,count(*) FILTER(WHERE status IN ('in_stock','returned'))::int AS remaining,count(*) FILTER(WHERE status='in_stock')::int AS in_stock,count(*) FILTER(WHERE status='returned')::int AS returned,count(*) FILTER(WHERE status='sold')::int AS sold FROM sim_cards GROUP BY carrier ORDER BY carrier`)
  ]);
  res.json({sims:list.rows,summary:summary.rows});
}));
app.post('/api/sims',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Ho_Chi_Minh',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  const b=z.object({carrier:z.enum(['Viettel','Mobile','Vina']),serial:z.string().trim().min(5).max(40),status:z.enum(['in_stock','sold','returned']).default('in_stock'),orderCode:z.string().trim().max(80).default(''),note:z.string().trim().max(300).default(''),entryDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).default(today)}).safeParse(req.body);
  if(!b.success)return res.status(400).json({error:'Nhập nhà mạng và số seri hợp lệ.'});
  if(b.data.status==='sold'&&!b.data.orderCode)return res.status(400).json({error:'SIM đã bán cần có mã đơn hàng.'});
  try{const {rows}=await pool.query(`INSERT INTO sim_cards(carrier,serial,status,order_code,note,sold_at,created_at) VALUES($1,$2,$3,$4,$5,CASE WHEN $3='sold' THEN now() ELSE NULL END,$6::date::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh') RETURNING id`,[b.data.carrier,b.data.serial,b.data.status,b.data.orderCode,b.data.note,b.data.entryDate]);res.status(201).json({id:rows[0].id})}catch(e){if((e as {code?:string}).code==='23505')return res.status(409).json({error:'Số seri SIM này đã tồn tại.'});throw e}
}));
app.patch('/api/sims/:id',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
  const b=z.object({carrier:z.enum(['Viettel','Mobile','Vina']),serial:z.string().trim().min(5).max(40),status:z.enum(['in_stock','sold','returned']),orderCode:z.string().trim().max(80).default(''),note:z.string().trim().max(300).default('')}).safeParse(req.body);
  if(!b.success)return res.status(400).json({error:'Thông tin SIM không hợp lệ.'});
  if(b.data.status==='sold'&&!b.data.orderCode)return res.status(400).json({error:'SIM đã bán cần có mã đơn hàng.'});
  try{const result=await pool.query(`UPDATE sim_cards SET carrier=$2,serial=$3,status=$4,order_code=$5,note=$6,sold_at=CASE WHEN $4='sold' THEN COALESCE(sold_at,now()) ELSE NULL END,updated_at=now() WHERE id=$1`,[req.params.id,b.data.carrier,b.data.serial,b.data.status,b.data.orderCode,b.data.note]);if(!result.rowCount)return res.status(404).json({error:'Không tìm thấy SIM.'});res.json({ok:true})}catch(e){if((e as {code?:string}).code==='23505')return res.status(409).json({error:'Số seri SIM này đã tồn tại.'});throw e}
}));
app.delete('/api/sims/:id',roles('admin'),asyncRoute(async(req,res)=>{const result=await pool.query('DELETE FROM sim_cards WHERE id=$1',[req.params.id]);if(!result.rowCount)return res.status(404).json({error:'Không tìm thấy SIM.'});res.status(204).end()}));

app.get('/api/inventory',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
  const week=String(req.query.weekStart||'');const weekStart=/^\d{4}-\d{2}-\d{2}$/.test(week)?week:null;const admin=req.session.user!.role==='admin';
  const {rows}=await pool.query(`SELECT i.id,i.sku,btrim(i.name) AS name,i.brand,i.unit,i.sale_price_vnd AS "salePriceVnd",w.quantity AS "quantity",(w.id IS NOT NULL) AS "weekCounted",COALESCE(m."soldLast30Days",0) AS "soldLast30Days"${admin?',i.unit_cost_vnd AS "unitCostVnd",CASE WHEN w.id IS NOT NULL THEN w.quantity*i.unit_cost_vnd ELSE NULL END AS "weeklyValueVnd"':''} FROM inventory_items i LEFT JOIN inventory_weekly_counts w ON w.item_id=i.id AND w.week_start=$1::date LEFT JOIN LATERAL (SELECT sum(quantity) FILTER(WHERE movement_type='sold' AND created_at>=now()-interval '30 days') AS "soldLast30Days" FROM inventory_movements WHERE item_id=i.id) m ON true ORDER BY i.name`,[weekStart||new Date().toISOString().slice(0,10)]);
  const total=(await pool.query('SELECT COALESCE(sum(w.quantity*i.unit_cost_vnd),0)::bigint AS total FROM inventory_weekly_counts w JOIN inventory_items i ON i.id=w.item_id WHERE w.week_start=$1::date',[weekStart||new Date().toISOString().slice(0,10)])).rows[0].total;
  const {rows:weeks}=await pool.query("SELECT DISTINCT to_char(week_start,'YYYY-MM-DD') AS \"weekStart\" FROM inventory_weekly_counts ORDER BY \"weekStart\" DESC");
  res.json({items:rows,weeks:weeks.map((row:{weekStart:string})=>row.weekStart),totalValueVnd:admin?total:undefined});
}));
app.get('/api/inventory/history',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
  const [{rows:weeks},{rows:items}]=await Promise.all([
    pool.query("SELECT DISTINCT to_char(week_start,'YYYY-MM-DD') AS \"weekStart\" FROM inventory_weekly_counts ORDER BY \"weekStart\" DESC"),
    pool.query("SELECT w.item_id AS \"itemId\",i.sku,to_char(w.week_start,'YYYY-MM-DD') AS \"weekStart\",w.quantity FROM inventory_weekly_counts w JOIN inventory_items i ON i.id=w.item_id ORDER BY w.week_start DESC,i.sku")
  ]);
  res.json({weeks:weeks.map((row:{weekStart:string})=>row.weekStart),items});
}));
app.post('/api/inventory/items',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
  const b=z.object({sku:z.string().trim().min(1).max(48).regex(/^[a-zA-Z0-9._-]+$/),name:z.string().trim().min(1).max(160),brand:z.string().trim().min(1).max(64).default('OEM'),unit:z.string().trim().min(1).max(24).default('bộ'),unitCostVnd:z.number().int().min(0).max(1e12).optional(),salePriceVnd:z.number().int().min(0).max(1e12).optional()}).safeParse(req.body);
  if(!b.success)return res.status(400).json({error:'Vui lòng kiểm tra mã hàng, tên hàng và giá bán.'});
  try{const admin=req.session.user!.role==='admin';const {rows}=await pool.query('INSERT INTO inventory_items(sku,name,brand,unit,unit_cost_vnd,sale_price_vnd) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',[b.data.sku,b.data.name,b.data.brand,b.data.unit,admin?(b.data.unitCostVnd??0):0,(b.data.salePriceVnd??0)]);res.status(201).json({ok:true,id:rows[0].id})}catch(error){const e=error as {code?:string};if(e.code==='23505')return res.status(409).json({error:'Mã hàng hóa đã tồn tại.'});throw error}
}));
app.patch('/api/inventory/items/:id',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
  const b=z.object({sku:z.string().trim().min(1).max(48).regex(/^[a-zA-Z0-9._-]+$/),name:z.string().trim().min(1).max(160),brand:z.string().trim().min(1).max(64).default('OEM'),unit:z.string().trim().min(1).max(24),unitCostVnd:z.number().int().min(0).max(1e12).optional(),salePriceVnd:z.number().int().min(0).max(1e12).optional()}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Thông tin mã hàng không hợp lệ.'});
  try{const values:unknown[]=[b.data.sku,b.data.name,b.data.brand,b.data.unit,req.params.id];const admin=req.session.user!.role==='admin';const cost=admin&&b.data.unitCostVnd!==undefined;const sale=b.data.salePriceVnd!==undefined;const assignments=[cost?'unit_cost_vnd=$6':'',sale?`sale_price_vnd=$${cost?7:6}`:''].filter(Boolean).join(',');const extras=[...(cost?[b.data.unitCostVnd]:[]),...(sale?[b.data.salePriceVnd]:[])];const {rowCount}=await pool.query(`UPDATE inventory_items SET sku=$1,name=$2,brand=$3,unit=$4${assignments?','+assignments:''},updated_at=now() WHERE id=$5`,[...values,...extras]);if(!rowCount)return res.status(404).json({error:'Không tìm thấy mã hàng.'});res.json({ok:true})}catch(error){const e=error as {code?:string};if(e.code==='23505')return res.status(409).json({error:'Mã hàng hóa đã tồn tại.'});throw error}
}));
app.delete('/api/inventory/items/:id',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{const {rowCount}=await pool.query('DELETE FROM inventory_items WHERE id=$1',[req.params.id]);if(!rowCount)return res.status(404).json({error:'Không tìm thấy mã hàng.'});res.status(204).end()}));
app.get('/api/quotes/catalog',roles('admin','manager','staff'),asyncRoute(async(_req,res)=>{const [{rows:items},{rows:settings}]=await Promise.all([pool.query('SELECT id,sku,btrim(name) AS name,brand,unit,sale_price_vnd AS "salePriceVnd" FROM inventory_items ORDER BY brand,name'),pool.query('SELECT wholesale_discount_percent AS "wholesaleDiscountPercent" FROM quote_settings WHERE id=1')]);res.json({items,wholesaleDiscountPercent:Number(settings[0]?.wholesaleDiscountPercent||0)})}));
app.get('/api/quotes',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{const q=String(req.query.q||'').trim();const args:unknown[]=[];const where:string[]=[];if(req.session.user!.role==='staff'){args.push(req.session.user!.id);where.push(`created_by=$${args.length}`)}if(q){args.push(`%${q}%`);where.push(`(customer_name ILIKE $${args.length} OR customer_phone ILIKE $${args.length})`)}const {rows}=await pool.query(`SELECT id,customer_type AS "customerType",customer_name AS "customerName",customer_address AS "customerAddress",recipient,customer_phone AS "customerPhone",quote_date AS "quoteDate",items,subtotal_vnd AS "subtotalVnd",shipping_vnd AS "shippingVnd",total_vnd AS "totalVnd",created_at AS "createdAt" FROM saved_quotes ${where.length?'WHERE '+where.join(' AND '):''} ORDER BY created_at DESC LIMIT 100`,args);res.json({quotes:rows})}));
app.delete('/api/quotes/:id',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{const user=req.session.user!;const args:unknown[]=[req.params.id];const scope=user.role==='staff'?' AND created_by=$2':'';if(user.role==='staff')args.push(user.id);const result=await pool.query(`DELETE FROM saved_quotes WHERE id=$1${scope}`,args);if(!result.rowCount)return res.status(404).json({error:'Không tìm thấy báo giá hoặc bạn không có quyền xóa.'});res.status(204).end()}));
app.post('/api/quotes',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{const b=z.object({customerType:z.enum(['retail','wholesale']),customerName:z.string().trim().min(1).max(160),customerAddress:z.string().max(300).default(''),recipient:z.string().max(160).default(''),customerPhone:z.string().max(40).default(''),quoteDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),shippingVnd:z.number().int().min(0).max(1e12),items:z.array(z.object({sku:z.string().trim().min(1).max(48),name:z.string().trim().min(1).max(200),brand:z.string().max(80),unit:z.string().max(30),quantity:z.number().int().min(1).max(1e6),unitPriceVnd:z.number().int().min(0).max(1e12)})).min(1).max(100)}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Kiểm tra tên khách hàng và ít nhất một sản phẩm hợp lệ.'});const subtotal=b.data.items.reduce((sum,item)=>sum+Math.round(item.quantity*item.unitPriceVnd),0);const total=subtotal+b.data.shippingVnd;const {rows}=await pool.query(`INSERT INTO saved_quotes(created_by,customer_type,customer_name,customer_address,recipient,customer_phone,quote_date,items,subtotal_vnd,shipping_vnd,total_vnd) VALUES($1,$2,$3,$4,$5,$6,$7::date,$8::jsonb,$9,$10,$11) RETURNING id`,[req.session.user!.id,b.data.customerType,b.data.customerName,b.data.customerAddress,b.data.recipient,b.data.customerPhone,b.data.quoteDate,JSON.stringify(b.data.items),subtotal,b.data.shippingVnd,total]);res.status(201).json({id:rows[0].id,subtotalVnd:subtotal,totalVnd:total})}));
app.put('/api/quotes/settings',roles('admin'),asyncRoute(async(req,res)=>{const b=z.object({wholesaleDiscountPercent:z.number().min(0).max(100)}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Chiết khấu sỉ phải từ 0% đến 100%.'});await pool.query('INSERT INTO quote_settings(id,wholesale_discount_percent,updated_by,updated_at) VALUES(1,$1,$2,now()) ON CONFLICT(id) DO UPDATE SET wholesale_discount_percent=EXCLUDED.wholesale_discount_percent,updated_by=EXCLUDED.updated_by,updated_at=now()',[b.data.wholesaleDiscountPercent,req.session.user!.id]);res.json({wholesaleDiscountPercent:b.data.wholesaleDiscountPercent})}));
app.put('/api/inventory/weekly-counts',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
  const b=z.object({weekStart:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),counts:z.array(z.object({itemId:z.string().uuid(),quantity:z.number().int().min(0).max(1e9)})).max(1000)}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Tuần hoặc số lượng tồn kho không hợp lệ. Chỉ chấp nhận số nguyên không âm.'});
  const client=await pool.connect();try{await client.query('BEGIN');for(const row of b.data.counts){const exists=await client.query('SELECT id FROM inventory_items WHERE id=$1',[row.itemId]);if(!exists.rowCount)continue;await client.query('INSERT INTO inventory_weekly_counts(item_id,week_start,quantity,entered_by) VALUES($1,$2,$3,$4) ON CONFLICT(item_id,week_start) DO UPDATE SET quantity=EXCLUDED.quantity,entered_by=EXCLUDED.entered_by,updated_at=now()',[row.itemId,b.data.weekStart,row.quantity,req.session.user!.id]);await client.query('UPDATE inventory_items SET quantity=$1,updated_at=now() WHERE id=$2',[row.quantity,row.itemId]);}await client.query('COMMIT');res.json({ok:true,count:b.data.counts.length})}catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}
}));
app.get('/api/reports/orders.csv',asyncRoute(async(req,res)=>{
  if(!req.session.user)return res.status(401).json({error:'Vui lòng đăng nhập.'});const u=req.session.user;const args:unknown[]=[];const clauses:string[]=[];
  if(u.role==='staff'){args.push(u.id);clauses.push(`o.owner_user_id=$${args.length}`)}
  const {from='',to='',status='',userId=''}=req.query as Record<string,string>;
  if(from){args.push(from);clauses.push(`o.created_at >= $${args.length}::date`)}if(to){args.push(to);clauses.push(`o.created_at < ($${args.length}::date + interval '1 day')`)}if(status){args.push(status);clauses.push(`o.status=$${args.length}`)}if(userId&&u.role!=='staff'){args.push(userId);clauses.push(`o.owner_user_id=$${args.length}`)}
  const {rows}=await pool.query(`SELECT usr.display_name AS name,o.tracking_code,o.amount_vnd,o.status,o.invoice_status,o.commission_excluded,o.created_at FROM orders o JOIN users usr ON usr.id=o.owner_user_id ${clauses.length?'WHERE '+clauses.join(' AND '):''} ORDER BY o.created_at`,args);
  const esc=(s:unknown)=>`"${String(s??'').replaceAll('"','""')}"`;const csv=['Tên nhân viên,Mã vận đơn,Giá trị (VNĐ),Trạng thái,Trạng thái hóa đơn,Ngày tạo,Ghi chú',...rows.map(r=>[r.name,r.tracking_code,r.amount_vnd,r.status,r.invoice_status,new Date(r.created_at).toLocaleDateString('sv-SE'),r.commission_excluded?'Đơn website ngoài giờ · không tính doanh thu nhân viên':''].map(esc).join(','))].join('\r\n');
  res.setHeader('Content-Type','text/csv; charset=utf-8');res.setHeader('Content-Disposition',`attachment; filename="OrderHub-${new Date().toISOString().slice(0,10)}.csv"`);res.send('\uFEFF'+csv);
}));
const clientDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../client/dist');
app.use(express.static(clientDist));
app.get('*',(req,res,next)=>{
  if (req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(clientDist, 'index.html'), err => { if (err) next(err); });
});
app.use((err:Error&{status?:number},_req:Request,res:Response,_next:NextFunction)=>{console.error(err);res.status(err.status||500).json({error:prod?'Đã xảy ra lỗi hệ thống.':err.message});});
const port=Number(process.env.PORT||4000);const host=process.env.HOST||'0.0.0.0';app.listen(port,host,()=>console.log(`OrderHub listening on ${host}:${port}`));

