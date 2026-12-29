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
  const result=await pool.query(`INSERT INTO users(username,display_name,password_hash,role,must_change_password,employee_grade) VALUES($1,$2,$3,$4,true,$5) RETURNING id,username,display_name AS "displayName",role,active,recovery_email AS "recoveryEmail",employee_grade AS "employeeGrade"`,[username,displayName,await bcrypt.hash(password,12),role,role==='staff'?employeeGrade:2]);res.status(201).json({user:result.rows[0]});
}));
app.post('/api/users/:id/resignation',roles('admin'),asyncRoute(async(req,res)=>{
  const b=z.object({periodStart:z.string().regex(/^\d{4}-\d{2}-01$/),periodEnd:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),finalSalaryVnd:z.number().int().min(-1000000000).max(1000000000)}).safeParse(req.body);
  if(!b.success)return res.status(400).json({error:'Kỳ lương cuối hoặc số tiền thực nhận không hợp lệ.'});
  if(b.data.periodEnd<b.data.periodStart)return res.status(400).json({error:'Ngày kết thúc kỳ lương không hợp lệ.'});
  const client=await pool.connect();try{await client.query('BEGIN');
    const target=(await client.query("SELECT id,display_name AS \"displayName\",role,active,resignation_pending AS \"resignationPending\" FROM users WHERE id=$1 FOR UPDATE",[req.params.id])).rows[0];
    if(!target||!target.active||!['staff','manager'].includes(target.role)){await client.query('ROLLBACK');return res.status(404).json({error:'Không tìm thấy tài khoản nhân viên đang hoạt động.'});}
    if(target.resignationPending){await client.query('ROLLBACK');return res.status(409).json({error:'Quy trình nghỉ việc của nhân viên này đã bắt đầu.'});}
    await client.query("UPDATE users SET resignation_pending=true,resignation_period_start=$1::date,resignation_period_end=$2::date,resignation_final_salary_vnd=$3,resignation_started_at=now(),resignation_salary_confirmed_at=NULL WHERE id=$4",[b.data.periodStart,b.data.periodEnd,b.data.finalSalaryVnd,target.id]);
    const removed=await client.query("DELETE FROM work_schedules s WHERE s.user_id=$1 AND NOT EXISTS(SELECT 1 FROM attendance a WHERE a.user_id=s.user_id AND a.work_date=s.work_date) RETURNING s.id",[target.id]);
    await client.query('COMMIT');res.json({ok:true,removedSchedules:removed.rowCount||0,displayName:target.displayName});
  }catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}
}));
app.delete('/api/users/:id/resignation',roles('admin'),asyncRoute(async(req,res)=>{
  const {rows}=await pool.query("UPDATE users SET resignation_pending=false,resignation_period_start=NULL,resignation_period_end=NULL,resignation_final_salary_vnd=NULL,resignation_started_at=NULL WHERE id=$1 AND active=true AND resignation_pending=true RETURNING id",[req.params.id]);
  if(!rows.length)return res.status(404).json({error:'Không tìm thấy quy trình nghỉ việc đang chờ.'});res.json({ok:true});
}));
app.patch('/api/users/:id/role',roles('admin'),asyncRoute(async(req,res)=>{
  const b=z.object({role:z.enum(['manager','staff']),adminPassword:z.string().min(1),keepCurrentGradeSalary:z.boolean().default(false)}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Thông tin không hợp lệ.'});
  const admin=(await pool.query('SELECT password_hash FROM users WHERE id=$1',[req.session.user!.id])).rows[0];if(!await bcrypt.compare(b.data.adminPassword,admin.password_hash))return res.status(403).json({error:'Mật khẩu xác nhận không đúng.'});
  if(req.params.id===req.session.user!.id)return res.status(400).json({error:'Không thể thay đổi vai trò tài khoản đang sử dụng.'});
  const {rows}=await pool.query("UPDATE users SET hourly_rate_override_vnd=CASE WHEN $1='manager' AND $3 THEN CASE employee_grade WHEN 1 THEN 20000 WHEN 2 THEN 25000 WHEN 3 THEN 30000 END WHEN $1='manager' THEN hourly_rate_override_vnd ELSE NULL END,role=$1 WHERE id=$2 AND role<>'admin' AND resignation_pending=false RETURNING id,username,role,employee_grade AS \"employeeGrade\",hourly_rate_override_vnd AS \"hourlyRateOverrideVnd\"",[b.data.role,req.params.id,b.data.keepCurrentGradeSalary]);if(!rows[0])return res.status(404).json({error:'Không tìm thấy tài khoản.'});res.json({user:rows[0]});
}));
app.patch('/api/users/:id/settings',roles('admin'),asyncRoute(async(req,res)=>{
  const b=z.object({employeeGrade:z.number().int().min(1).max(3)}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Bậc nhân viên không hợp lệ.'});
  const {rows}=await pool.query(`UPDATE users SET employee_grade=CASE WHEN role='staff' THEN $1 ELSE employee_grade END WHERE id=$2 AND resignation_pending=false AND (role<>'admin' OR id=$3) RETURNING id,username,employee_grade AS "employeeGrade",recovery_email AS "recoveryEmail"`,[b.data.employeeGrade,req.params.id,req.session.user!.id]);if(!rows[0])return res.status(404).json({error:'Không tìm thấy tài khoản.'});res.json({user:rows[0]});
}));
app.post('/api/users/:id/reset-password',roles('admin'),asyncRoute(async(req,res)=>{
  const b=z.object({adminPassword:z.string().min(1)}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Nhập mật khẩu Admin để xác nhận.'});
  const admin=(await pool.query('SELECT password_hash FROM users WHERE id=$1',[req.session.user!.id])).rows[0];if(!admin||!await bcrypt.compare(b.data.adminPassword,admin.password_hash))return res.status(403).json({error:'Mật khẩu Admin không đúng.'});
  const target=(await pool.query("SELECT id,username,display_name AS \"displayName\" FROM users WHERE id=$1 AND role<>'admin' AND active=true",[req.params.id])).rows[0];if(!target)return res.status(404).json({error:'Không tìm thấy tài khoản nhân viên đang hoạt động.'});
  const temporaryPassword='123456a@';
  await pool.query('UPDATE users SET password_hash=$1,must_change_password=true WHERE id=$2',[await bcrypt.hash(temporaryPassword,12),target.id]);await pool.query('DELETE FROM password_reset_codes WHERE user_id=$1',[target.id]);res.json({ok:true,displayName:target.displayName,password:temporaryPassword,message:`Đã đặt lại mật khẩu cho ${target.displayName}. Mật khẩu khởi tạo được hiển thị trên màn hình Admin.`});
}));
const profileKey=()=>{const key=process.env.PROFILE_ENCRYPTION_KEY;if(key&&key.length>=32)return key;const sessionSecret=process.env.SESSION_SECRET;if(!sessionSecret||sessionSecret.length<32)throw Object.assign(new Error('Máy chủ chưa cấu hình khóa mã hóa hồ sơ nhân viên.'),{status:503});return createHash('sha256').update(`OrderHub employee profile encryption v1:${sessionSecret}`).digest('hex');};
app.get('/api/profile',asyncRoute(async(req,res)=>{
  if(!req.session.user)return res.status(401).json({error:'Vui lòng đăng nhập.'});
  const requested=(req.query.userId as string|undefined)||req.session.user.id;
  if(requested!==req.session.user.id&&req.session.user.role!=='admin')return res.status(403).json({error:'Chỉ Admin mới được xem hồ sơ nhân viên khác.'});
  const key=profileKey();
  const {rows}=await pool.query(`SELECT u.id AS "userId",u.username,u.display_name AS "displayName",u.role,u.employee_grade AS "employeeGrade",u.hourly_rate_override_vnd AS "hourlyRateOverrideVnd",u.recovery_email AS "recoveryEmail",p.full_name AS "fullName",to_char(p.birth_date,'YYYY-MM-DD') AS "birthDate",p.hometown,pgp_sym_decrypt(p.national_id_ciphertext,$2) AS "nationalId",p.position,to_char(p.start_date,'YYYY-MM-DD') AS "startDate",p.phone,p.address,p.updated_at AS "updatedAt" FROM users u LEFT JOIN employee_profiles p ON p.user_id=u.id WHERE u.id=$1`,[requested,key]);
  if(!rows[0])return res.status(404).json({error:'Không tìm thấy tài khoản.'});res.json({profile:rows[0]});
}));
app.put('/api/profile',asyncRoute(async(req,res)=>{
  if(!req.session.user)return res.status(401).json({error:'Vui lòng đăng nhập.'});
  const b=z.object({fullName:z.string().trim().min(1).max(120),birthDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),hometown:z.string().trim().min(1).max(160),nationalId:z.string().regex(/^(\d{9}|\d{12})$/),position:z.string().trim().min(1).max(100),startDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),phone:z.string().max(30).default(''),address:z.string().max(200).default(''),recoveryEmail:z.string().trim().email().max(254)}).safeParse(req.body);
  if(!b.success)return res.status(400).json({error:'Vui lòng nhập đủ thông tin bắt buộc, email khôi phục hợp lệ và CCCD gồm 9 hoặc 12 chữ số.'});
  if(req.session.user.role==='admin')return res.status(403).json({error:'Admin chỉ xem hồ sơ nhân viên, không nhập thay.'});
  const key=profileKey();const p=b.data;
  const client=await pool.connect();try{await client.query('BEGIN');await client.query('UPDATE users SET recovery_email=$1 WHERE id=$2',[p.recoveryEmail,req.session.user.id]);await client.query(`INSERT INTO employee_profiles(user_id,full_name,birth_date,hometown,national_id_ciphertext,position,start_date,phone,address) VALUES($1,$2,$3::date,$4,pgp_sym_encrypt($5,$6),$7,$8::date,$9,$10) ON CONFLICT(user_id) DO UPDATE SET full_name=EXCLUDED.full_name,birth_date=EXCLUDED.birth_date,hometown=EXCLUDED.hometown,national_id_ciphertext=EXCLUDED.national_id_ciphertext,position=EXCLUDED.position,start_date=EXCLUDED.start_date,phone=EXCLUDED.phone,address=EXCLUDED.address,updated_at=now()`,[req.session.user.id,p.fullName,p.birthDate,p.hometown,p.nationalId,key,p.position,p.startDate,p.phone,p.address]);await client.query('COMMIT')}catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}
  res.json({ok:true});
}));
app.get('/api/order-notifications',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
  const actor=req.session.user!;
  if(actor.role==='admin')await pool.query(`INSERT INTO employee_order_notifications(user_id,source_type,source_id,title,description)
    SELECT u.id,'complaint_overdue',c.id::text,'Khiếu nại quá hạn: '||c.tracking_code,COALESCE(NULLIF(c.source,''),'Nguồn đơn chưa rõ')||' · Hạn xử lý '||to_char(c.complaint_date+10,'DD/MM/YY')
    FROM order_complaint_cases c CROSS JOIN users u
    WHERE u.active=true AND u.role='admin' AND c.approved_at IS NULL AND c.complaint_date+10 < (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
    ON CONFLICT(user_id,source_type,source_id) DO NOTHING`);
  const {rows}=await pool.query(`WITH pending AS (
    SELECT id FROM employee_order_notifications WHERE user_id=$1 AND source_type IN ('order','complaint','complaint_overdue') AND read_at IS NULL ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 20
  ), marked AS (
    UPDATE employee_order_notifications n SET read_at=now() FROM pending p WHERE n.id=p.id
    RETURNING n.id,n.source_type AS "sourceType",n.title,n.description,n.created_at AS "createdAt"
  ) SELECT * FROM marked ORDER BY "createdAt" DESC`,[actor.id]);
  const website=await pool.query(`SELECT id,'website'::text AS "sourceType",'Đơn website chưa có mã PKE: '||customer_name AS title,customer_phone||' · '||to_char(total_vnd,'FM999G999G999G999')||' đ' AS description,created_at AS "createdAt" FROM camera_web_orders WHERE tracking_code IS NULL ORDER BY created_at DESC LIMIT 20`);
  const notifications=[...website.rows,...rows].sort((a,b)=>new Date(b.createdAt).getTime()-new Date(a.createdAt).getTime());res.json({notifications});
}));
app.get('/api/web-orders/pending-count',roles('admin','manager','staff'),asyncRoute(async(_req,res)=>{const {rows}=await pool.query(`SELECT count(*)::int AS count FROM camera_web_orders WHERE status IN ('new','contacted') AND tracking_code IS NULL`);res.json({count:rows[0].count})}));
app.get('/api/orders',asyncRoute(async(req,res)=>{
  if(!req.session.user)return res.status(401).json({error:'Vui lòng đăng nhập.'});
  const {q='',status='',invoiceStatus='',userId='',createdDate=''}=req.query as Record<string,string>;
  const vals:unknown[]=[];const where:string[]=[];const u=req.session.user;
  if(u.role==='staff'){vals.push(u.id);where.push(`o.owner_user_id=$${vals.length}`)}
  else if(userId){vals.push(userId);where.push(`o.owner_user_id=$${vals.length}`)}
  if(q){vals.push(`%${q}%`);where.push(`(o.tracking_code ILIKE $${vals.length} OR usr.display_name ILIKE $${vals.length})`)}
  if(status){vals.push(status);where.push(`o.status=$${vals.length}`)}
  if(invoiceStatus){vals.push(invoiceStatus);where.push(`o.invoice_status=$${vals.length}`)}
  if(createdDate&&/^\d{4}-\d{2}-\d{2}$/.test(createdDate)){vals.push(createdDate);where.push(`o.created_at >= ($${vals.length}::date::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh') AND o.created_at < (($${vals.length}::date + interval '1 day')::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')`)}
  const result=await pool.query(`SELECT o.id,o.tracking_code AS "trackingCode",o.amount_vnd AS "amountVnd",COALESCE((SELECT sum(part.amount_vnd) FROM orders part WHERE part.share_group_id=o.share_group_id),o.amount_vnd) AS "grossAmountVnd",o.status,CASE WHEN o.share_group_id IS NULL THEN o.status='delivered' ELSE EXISTS(SELECT 1 FROM orders pd WHERE pd.share_group_id=o.share_group_id AND pd.status='delivered') END AS "anyEmployeeDelivered",o.admin_status AS "adminStatus",o.admin_reconciled AS "employeeAdminReconciled",CASE WHEN o.share_group_id IS NULL THEN o.admin_reconciled ELSE COALESCE((SELECT bool_and(pa.admin_reconciled) FROM orders pa WHERE pa.share_group_id=o.share_group_id),false) END AS "adminReconciled",o.admin_cod_amount_vnd AS "adminCodAmountVnd",o.invoice_status AS "invoiceStatus",o.commission_excluded AS "commissionExcluded",o.owner_user_id AS "ownerUserId",usr.display_name AS "ownerName",COALESCE(ps.pet_type,'cat') AS "ownerPetType",o.share_group_id AS "shareGroupId",CASE WHEN o.share_group_id IS NULL THEN NULL ELSE (SELECT array_agg(u2.display_name ORDER BY u2.display_name) FROM orders p2 JOIN users u2 ON u2.id=p2.owner_user_id WHERE p2.share_group_id=o.share_group_id) END AS "shareNames",o.created_at AS "createdAt" FROM orders o JOIN users usr ON usr.id=o.owner_user_id LEFT JOIN pet_settings ps ON ps.user_id=o.owner_user_id ${where.length?'WHERE '+where.join(' AND '):''} ORDER BY o.created_at DESC`,vals);res.json({orders:result.rows});
}));
app.get('/api/orders/daily-sales',roles('admin'),asyncRoute(async(_req,res)=>{
  const {rows}=await pool.query(`WITH order_groups AS (
    SELECT COALESCE(share_group_id,id) AS group_id,
      SUM(amount_vnd)::bigint AS amount_vnd,
      MIN(created_at) AS created_at
    FROM orders
    GROUP BY COALESCE(share_group_id,id)
  ), daily AS (
    SELECT (created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS sale_date,
      SUM(amount_vnd)::bigint AS sales_vnd,
      COUNT(*)::int AS order_count
    FROM order_groups
    GROUP BY (created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
  ), calendar AS (
    SELECT generate_series(
      (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 6,
      (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,
      interval '1 day'
    )::date AS sale_date
  )
  SELECT to_char(calendar.sale_date,'YYYY-MM-DD') AS date,
    COALESCE(daily.sales_vnd,0)::text AS "salesVnd",
    COALESCE(daily.order_count,0)::int AS "orderCount",
    (SELECT COALESCE(SUM(og.amount_vnd),0)::text FROM order_groups og
      WHERE (og.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date >= date_trunc('month', now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
      AND (og.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date <= (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) AS "monthlySalesVnd"
  FROM calendar LEFT JOIN daily USING (sale_date)
  ORDER BY calendar.sale_date`);
  res.json({days:rows,monthlySalesVnd:rows[0]?.monthlySalesVnd??'0'});
}));
app.get('/api/orders/monthly-status',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
  const user=req.session.user!;
  const month=(await pool.query(`SELECT to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh','YYYY-MM') AS month`)).rows[0].month as string;
  const args:unknown[]=[month];
  const ownerFilter=user.role==='staff'?'AND owner_user_id=$2':'';
  if(user.role==='staff')args.push(user.id);
  const {rows}=await pool.query(`SELECT
    COUNT(*) FILTER (WHERE status='delivered')::int AS delivered,
    COUNT(*) FILTER (WHERE status='pending')::int AS pending,
    COUNT(*) FILTER (WHERE status='returned')::int AS returned
    FROM (SELECT DISTINCT ON (COALESCE(share_group_id,id)) COALESCE(share_group_id,id) AS group_id,status
      FROM orders
      WHERE created_at >= (to_date($1 || '-01','YYYY-MM-DD')::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
        AND created_at < ((to_date($1 || '-01','YYYY-MM-DD') + interval '1 month')::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
        ${ownerFilter}
      ORDER BY COALESCE(share_group_id,id),updated_at DESC,id) monthly_orders`,args);
  res.json({month,...rows[0]});
}));
app.patch('/api/orders/:id/reconcile',roles('admin'),asyncRoute(async(req,res)=>{
  const b=z.object({reconciled:z.boolean()}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Trạng thái đối soát không hợp lệ.'});
  const client=await pool.connect();let inTransaction=false;try{
    await client.query('BEGIN');inTransaction=true;
    const order=(await client.query('SELECT id,share_group_id FROM orders WHERE id=$1 FOR UPDATE',[req.params.id])).rows[0];
    if(!order){await client.query('ROLLBACK');inTransaction=false;return res.status(404).json({error:'Không tìm thấy đơn hàng.'});}
    const groupWhere=order.share_group_id?'share_group_id=$1':'id=$1';const updateWhere=order.share_group_id?'share_group_id=$3':'id=$3';const scope=order.share_group_id?[order.share_group_id]:[order.id];
    await client.query(`SELECT id FROM orders WHERE ${groupWhere} FOR UPDATE`,scope);
    if(b.data.reconciled){const delivered=await client.query(`SELECT count(*)::int AS count FROM orders WHERE ${groupWhere} AND status='delivered'`,scope);if(!Number(delivered.rows[0]?.count)){await client.query('ROLLBACK');inTransaction=false;return res.status(400).json({error:'Chưa có nhân viên nào ghi nhận đơn này là “Giao thành công”.'});}}
    const result=await client.query(`UPDATE orders SET admin_status=CASE WHEN $1 THEN 'delivered' ELSE NULL END,admin_reconciled=$1,reconciled_by=CASE WHEN $1 THEN $2::uuid ELSE NULL::uuid END,reconciled_at=CASE WHEN $1 THEN now() ELSE NULL END,updated_at=now() WHERE ${updateWhere} RETURNING id`,[b.data.reconciled,req.session.user!.id,scope[0]]);
    if(!result.rowCount)throw Object.assign(new Error('Không tìm thấy đơn hàng để đối soát.'),{status:404});
    await client.query('COMMIT');inTransaction=false;res.json({ok:true});
  }catch(e){if(inTransaction)await client.query('ROLLBACK');throw e}finally{client.release()}
}));
app.get('/api/orders/duplicates',asyncRoute(async(req,res)=>{
  if(!req.session.user)return res.status(401).json({error:'Vui lòng đăng nhập.'});const {rows}=await pool.query(`SELECT count(*)::int AS count FROM (SELECT lower(tracking_code) FROM orders GROUP BY lower(tracking_code) HAVING count(DISTINCT COALESCE(share_group_id,id))>1) duplicates`);res.json({duplicateCount:Number(rows[0].count),scope:'system'});
}));
app.post('/api/orders',asyncRoute(async(req,res)=>{
  if(!req.session.user)return res.status(401).json({error:'Vui lòng đăng nhập.'});
  const p=orderSchema.safeParse(req.body);if(!p.success)return res.status(400).json({error:'Đơn chưa hợp lệ. Mã 5–30 ký tự; giá trị 10.000–50.000.000 VNĐ.',details:p.error.flatten()});
  const actor=req.session.user;const {trackingCode,amountVnd,status,invoiceStatus}=p.data;
  if(actor.role!=='admin'){const eligibility=await pool.query('SELECT active,resignation_pending AS pending FROM users WHERE id=$1',[actor.id]);if(!eligibility.rows[0]?.active)return res.status(403).json({error:'Tài khoản không còn hoạt động.'});if(eligibility.rows[0].pending)return res.status(403).json({error:'Tài khoản đang trong quy trình nghỉ việc; không thể tạo đơn hàng mới.'});}
  const client=await pool.connect();try{await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended(lower($1),0))',[trackingCode]);const duplicate=await client.query('SELECT 1 FROM orders WHERE lower(tracking_code)=lower($1) LIMIT 1',[trackingCode]);if(duplicate.rowCount)throw Object.assign(new Error('Mã vận đơn này đã tồn tại trong hệ thống. Mỗi mã chỉ được dùng cho một đơn.'),{status:409});
    let owner=actor.id;if(actor.role==='admin'||actor.role==='manager'){owner=p.data.ownerUserId||actor.id;const check=await client.query('SELECT role,resignation_pending AS pending FROM users WHERE id=$1 AND active=true',[owner]);if(!check.rows[0])throw Object.assign(new Error('Không tìm thấy nhân viên.'),{status:400});if(check.rows[0].pending)throw Object.assign(new Error('Nhân viên đang trong quy trình nghỉ việc; không thể tạo đơn mới cho tài khoản này.'),{status:403});}
    const recipients=[...new Set((p.data.shareUserIds||[]).filter(id=>id!==owner))];
    if(recipients.length){const people=await client.query("SELECT id,role,resignation_pending AS pending FROM users WHERE id=ANY($1::uuid[]) AND active=true", [recipients]);if(people.rows.length!==recipients.length||people.rows.some(x=>!['staff','manager'].includes(x.role)||x.pending))throw Object.assign(new Error('Chỉ được chia cho nhân viên hoặc quản lý đang hoạt động và chưa trong quy trình nghỉ việc.'),{status:400});}
    const group=recipients.length?crypto.randomUUID():null;const all=[owner,...recipients];const each=Math.floor(amountVnd/all.length);let remainder=amountVnd-each*all.length;const createdOrderIds:string[]=[];
    for(const id of all){const assigned=each+(remainder>0?1:0);if(remainder>0)remainder--;const created=await client.query(`INSERT INTO orders(tracking_code,owner_user_id,amount_vnd,status,invoice_status,share_group_id,created_by,delivered_at) VALUES($1,$2,$3,$4,$5,$6,$7,CASE WHEN $4='delivered' THEN now() ELSE NULL END) RETURNING id`,[trackingCode,id,assigned,status,invoiceStatus,group,actor.id]);createdOrderIds.push(created.rows[0].id);}
    await client.query(`INSERT INTO employee_order_notifications(user_id,source_type,source_id,title,description) SELECT id,'order',$1,$2,$3 FROM users WHERE active=true AND role IN ('staff','manager') ON CONFLICT(user_id,source_type,source_id) DO NOTHING`,[group||createdOrderIds[0],`Đơn mới: ${trackingCode}`,`Giá trị ${new Intl.NumberFormat('vi-VN').format(amountVnd)} đ · do ${actor.displayName} tạo.`]);
    await client.query('COMMIT');res.status(201).json({ok:true,warning:amountVnd>=20000000?'Giá trị cao bất thường. Vui lòng kiểm tra lại.':null});
  }catch(e){await client.query('ROLLBACK');const err=e as Error&{code?:string;status?:number};if(err.code==='23505')return res.status(409).json({error:'Mã vận đơn này đã tồn tại trong hệ thống. Mỗi mã chỉ được dùng cho một đơn.'});return res.status(err.status||400).json({error:err.message||'Không thể lưu đơn.'});}finally{client.release();}
}));
app.patch('/api/orders/:id',asyncRoute(async(req,res)=>{
  if(!req.session.user)return res.status(401).json({error:'Vui lòng đăng nhập.'});
  const p=orderSchema.omit({shareUserIds:true}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Thông tin đơn hàng không hợp lệ.'});
  const u=req.session.user;const client=await pool.connect();try{await client.query('BEGIN');const vals:unknown[]=[req.params.id];const ownerFilter=u.role==='staff'?'AND owner_user_id=$2':'';if(u.role==='staff')vals.push(u.id);const current=(await client.query(`SELECT tracking_code AS "trackingCode",share_group_id AS "shareGroupId" FROM orders WHERE id=$1 ${ownerFilter} FOR UPDATE`,vals)).rows[0];if(!current){await client.query('ROLLBACK');return res.status(404).json({error:'Không tìm thấy đơn hàng.'});}
    if(String(current.trackingCode).toLowerCase()!==p.data.trackingCode.toLowerCase()){await client.query('SELECT pg_advisory_xact_lock(hashtextextended(lower($1),0))',[p.data.trackingCode]);const duplicate=await client.query(`SELECT 1 FROM orders WHERE lower(tracking_code)=lower($1) AND ($2::uuid IS NULL AND id<>$3 OR $2::uuid IS NOT NULL AND share_group_id IS DISTINCT FROM $2) LIMIT 1`,[p.data.trackingCode,current.shareGroupId,req.params.id]);if(duplicate.rowCount)throw Object.assign(new Error('Mã vận đơn này đã tồn tại trong hệ thống. Mỗi mã chỉ được dùng cho một đơn.'),{status:409});if(current.shareGroupId)await client.query('UPDATE orders SET tracking_code=$1,admin_status=NULL,admin_cod_amount_vnd=NULL,admin_reconciled=false,reconciled_by=NULL,reconciled_at=NULL WHERE share_group_id=$2',[p.data.trackingCode,current.shareGroupId]);}
    if(current.shareGroupId&&u.role==='staff'&&p.data.status==='delivered'){await client.query(`UPDATE orders SET status='delivered',admin_status=CASE WHEN status IS DISTINCT FROM 'delivered' THEN NULL ELSE admin_status END,admin_reconciled=CASE WHEN status IS DISTINCT FROM 'delivered' THEN false ELSE admin_reconciled END,reconciled_by=CASE WHEN status IS DISTINCT FROM 'delivered' THEN NULL ELSE reconciled_by END,admin_cod_amount_vnd=CASE WHEN status IS DISTINCT FROM 'delivered' THEN NULL ELSE admin_cod_amount_vnd END,reconciled_at=CASE WHEN status IS DISTINCT FROM 'delivered' THEN NULL ELSE reconciled_at END,delivered_at=COALESCE(delivered_at,now()),updated_at=CASE WHEN status IS DISTINCT FROM 'delivered' THEN now() ELSE updated_at END WHERE share_group_id=$1 AND id<>$2`,[current.shareGroupId,req.params.id]);}
    if(current.shareGroupId&&u.role!=='staff'){const members=await client.query('SELECT id FROM orders WHERE share_group_id=$1 ORDER BY created_at,id',[current.shareGroupId]);let each=Math.floor(p.data.amountVnd/members.rows.length),remainder=p.data.amountVnd-each*members.rows.length;for(const member of members.rows){const amount=each+(remainder>0?1:0);if(remainder>0)remainder--;await client.query(`UPDATE orders SET tracking_code=$1,amount_vnd=$2,status=$3,invoice_status=$4,admin_status=CASE WHEN tracking_code IS DISTINCT FROM $1 OR amount_vnd IS DISTINCT FROM $2 OR status IS DISTINCT FROM $3 THEN NULL ELSE admin_status END,admin_reconciled=CASE WHEN tracking_code IS DISTINCT FROM $1 OR amount_vnd IS DISTINCT FROM $2 OR status IS DISTINCT FROM $3 THEN false ELSE admin_reconciled END,reconciled_by=CASE WHEN tracking_code IS DISTINCT FROM $1 OR amount_vnd IS DISTINCT FROM $2 OR status IS DISTINCT FROM $3 THEN NULL ELSE reconciled_by END,admin_cod_amount_vnd=CASE WHEN tracking_code IS DISTINCT FROM $1 OR amount_vnd IS DISTINCT FROM $2 OR status IS DISTINCT FROM $3 THEN NULL ELSE admin_cod_amount_vnd END,reconciled_at=CASE WHEN tracking_code IS DISTINCT FROM $1 OR amount_vnd IS DISTINCT FROM $2 OR status IS DISTINCT FROM $3 THEN NULL ELSE reconciled_at END,delivered_at=CASE WHEN $3='delivered' THEN COALESCE(delivered_at,now()) ELSE NULL END,updated_at=now() WHERE id=$5`,[p.data.trackingCode,amount,p.data.status,p.data.invoiceStatus,member.id]);}}else{const updateVals=[p.data.trackingCode,p.data.amountVnd,p.data.status,p.data.invoiceStatus,req.params.id,...(u.role==='staff'?[u.id]:[])];const out=await client.query(`UPDATE orders SET tracking_code=$1,amount_vnd=$2,status=$3,invoice_status=$4,admin_status=CASE WHEN tracking_code IS DISTINCT FROM $1 OR amount_vnd IS DISTINCT FROM $2 OR status IS DISTINCT FROM $3 THEN NULL ELSE admin_status END,admin_reconciled=CASE WHEN tracking_code IS DISTINCT FROM $1 OR amount_vnd IS DISTINCT FROM $2 OR status IS DISTINCT FROM $3 THEN false ELSE admin_reconciled END,reconciled_by=CASE WHEN tracking_code IS DISTINCT FROM $1 OR amount_vnd IS DISTINCT FROM $2 OR status IS DISTINCT FROM $3 THEN NULL ELSE reconciled_by END,reconciled_at=CASE WHEN tracking_code IS DISTINCT FROM $1 OR amount_vnd IS DISTINCT FROM $2 OR status IS DISTINCT FROM $3 THEN NULL ELSE reconciled_at END,delivered_at=CASE WHEN $3='delivered' THEN COALESCE(delivered_at,now()) ELSE NULL END,updated_at=now() WHERE id=$5 ${u.role==='staff'?'AND owner_user_id=$6':''} RETURNING id`,updateVals);if(!out.rowCount)throw Object.assign(new Error('Không tìm thấy đơn hàng.'),{status:404});}await client.query('COMMIT');res.json({ok:true});
  }catch(e){await client.query('ROLLBACK');const err=e as Error&{status?:number};res.status(err.status||400).json({error:err.message||'Không thể cập nhật đơn hàng.'});}finally{client.release()}
}));
app.post('/api/orders/bulk-status',asyncRoute(async(req,res)=>{
  if(!req.session.user)return res.status(401).json({error:'Vui lòng đăng nhập.'});
  if(req.session.user.role==='manager')return res.status(403).json({error:'Quản lý không có quyền đối soát đơn hàng.'});
  const b=z.object({rows:z.array(z.object({trackingCode:z.string().trim().min(1).max(100),status:z.enum(['pending','delivered','returned']),codAmountVnd:z.number().int().nonnegative().nullable().optional()})).min(1).max(5000)}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Tệp cần có mã vận đơn, trạng thái và giá trị tiền thu hộ hợp lệ.'});
  if(req.session.user.role==='admin'&&b.data.rows.some(row=>row.codAmountVnd===undefined))return res.status(400).json({error:'File đối soát Admin cần có cột “Tiền thu hộ (4)”.'});
  if(req.session.user.role==='admin'&&b.data.rows.some(row=>row.status!=='delivered'))return res.status(400).json({error:'Admin chỉ được đối soát khi nhân viên đã cập nhật trạng thái giao thành công.'});
  const actor=req.session.user;const client=await pool.connect();let updated=0;const missing:string[]=[];const codMismatches:string[]=[];try{await client.query('BEGIN');for(const row of b.data.rows){let r;if(actor.role==='admin'){r=await client.query(`WITH matched AS (SELECT id,share_group_id,CASE WHEN share_group_id IS NULL THEN amount_vnd ELSE (SELECT sum(amount_vnd) FROM orders WHERE share_group_id=o.share_group_id) END AS expected_vnd FROM orders o WHERE lower(tracking_code)=lower($1)), changed AS (UPDATE orders o SET admin_status=$2,admin_cod_amount_vnd=$3,admin_reconciled=($2='delivered' AND $3::bigint=(SELECT max(expected_vnd) FROM matched)),reconciled_by=CASE WHEN $2='delivered' AND $3::bigint=(SELECT max(expected_vnd) FROM matched) THEN $4::uuid ELSE NULL END,reconciled_at=CASE WHEN $2='delivered' AND $3::bigint=(SELECT max(expected_vnd) FROM matched) THEN now() ELSE NULL END,updated_at=now() WHERE lower(o.tracking_code)=lower($1) AND o.status='delivered' AND $2='delivered' RETURNING o.id) SELECT (SELECT count(*)::int FROM changed) AS updated,(SELECT max(expected_vnd) FROM matched) AS expected_vnd`,[row.trackingCode,row.status,row.codAmountVnd,actor.id]);if(r.rows[0]?.updated&&row.status==='delivered'&&Number(r.rows[0].expected_vnd)!==row.codAmountVnd)codMismatches.push(row.trackingCode);}else{const owned=await client.query('SELECT share_group_id AS "shareGroupId" FROM orders WHERE lower(tracking_code)=lower($1) AND owner_user_id=$2 LIMIT 1',[row.trackingCode,actor.id]);if(owned.rows[0]?.shareGroupId&&row.status==='delivered'){r=await client.query(`UPDATE orders SET status=$2,admin_status=CASE WHEN status IS DISTINCT FROM $2 THEN NULL ELSE admin_status END,admin_cod_amount_vnd=CASE WHEN status IS DISTINCT FROM $2 THEN NULL ELSE admin_cod_amount_vnd END,admin_reconciled=CASE WHEN status IS DISTINCT FROM $2 THEN false ELSE admin_reconciled END,reconciled_by=CASE WHEN status IS DISTINCT FROM $2 THEN NULL ELSE reconciled_by END,reconciled_at=CASE WHEN status IS DISTINCT FROM $2 THEN NULL ELSE reconciled_at END,delivered_at=COALESCE(delivered_at,now()),updated_at=CASE WHEN status IS DISTINCT FROM $2 THEN now() ELSE updated_at END WHERE share_group_id=$1 RETURNING id`,[owned.rows[0].shareGroupId,row.status]);}else{r=await client.query(`UPDATE orders SET status=$2,admin_status=CASE WHEN status IS DISTINCT FROM $2 THEN NULL ELSE admin_status END,admin_cod_amount_vnd=CASE WHEN status IS DISTINCT FROM $2 THEN NULL ELSE admin_cod_amount_vnd END,admin_reconciled=CASE WHEN status IS DISTINCT FROM $2 THEN false ELSE admin_reconciled END,reconciled_by=CASE WHEN status IS DISTINCT FROM $2 THEN NULL ELSE reconciled_by END,reconciled_at=CASE WHEN status IS DISTINCT FROM $2 THEN NULL ELSE reconciled_at END,delivered_at=CASE WHEN $2='delivered' THEN COALESCE(delivered_at,now()) ELSE NULL END,updated_at=now() WHERE lower(tracking_code)=lower($1) AND owner_user_id=$3 RETURNING id`,[row.trackingCode,row.status,actor.id]);}}const count=Number(r.rows?.[0]?.updated??r.rowCount??0);if(count)updated+=count;else missing.push(row.trackingCode)}await client.query('COMMIT')}catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}res.json({updated,missing,codMismatches});
}));
app.delete('/api/orders/:id',asyncRoute(async(req,res)=>{
  if(!req.session.user)return res.status(401).json({error:'Vui lòng đăng nhập.'});if(!['admin','manager','staff'].includes(req.session.user.role))return res.status(403).json({error:'Bạn không có quyền xóa đơn.'});
  const {rows}=await pool.query(`DELETE FROM orders WHERE id=$1 ${req.session.user.role==='staff'?'AND owner_user_id=$2':''} RETURNING id`,req.session.user.role==='staff'?[req.params.id,req.session.user.id]:[req.params.id]);if(!rows[0])return res.status(404).json({error:'Không tìm thấy đơn hàng.'});res.status(204).end();
}));
app.delete('/api/users/:id',roles('admin'),asyncRoute(async(req,res)=>{
  const b=z.object({adminPassword:z.string().min(1)}).safeParse(req.body);
  if(!b.success)return res.status(400).json({error:'Cần mật khẩu Admin để xác nhận.'});
  if(req.params.id===req.session.user!.id)return res.status(400).json({error:'Không thể xóa tài khoản đang sử dụng.'});
  const admin=(await pool.query('SELECT password_hash FROM users WHERE id=$1',[req.session.user!.id])).rows[0];
  if(!await bcrypt.compare(b.data.adminPassword,admin.password_hash))return res.status(403).json({error:'Mật khẩu xác nhận không đúng.'});
  const result=await pool.query("UPDATE users SET active=false WHERE id=$1 AND role<>'admin' AND resignation_pending=false RETURNING id",[req.params.id]);
  if(!result.rowCount)return res.status(404).json({error:'Không tìm thấy tài khoản.'});
  res.status(204).end();
}));
const tiktokInvoiceImportSchema=z.object({
  fileName:z.string().trim().min(1).max(255),
  headers:z.object({a:z.string().max(120),e:z.string().max(120),f:z.string().max(120),g:z.string().max(120)}),
  rows:z.array(z.object({rowNumber:z.number().int().positive().max(100000),a:z.string().max(5000),e:z.string().max(5000),f:z.string().max(5000),g:z.string().max(5000)})).min(1).max(3000)
});
app.get('/api/tiktok-invoice-queue',roles('admin','manager','staff'),asyncRoute(async(_req,res)=>{
  const {rows}=await pool.query(`SELECT i.id,i.row_number AS "rowNumber",i.value_a AS "valueA",i.value_e AS "valueE",i.value_f AS "valueF",i.value_g AS "valueG",i.matched_time AS "matchedTime",i.matched_cod AS "matchedCod",i.exported_at AS "exportedAt",i.exported_by AS "exportedBy",exporter.display_name AS "exportedByName",b.id AS "batchId",b.file_name AS "fileName",b.header_a AS "headerA",b.header_e AS "headerE",b.header_f AS "headerF",b.header_g AS "headerG",b.uploaded_at AS "uploadedAt",u.display_name AS "uploadedByName" FROM tiktok_invoice_items i JOIN tiktok_invoice_batches b ON b.id=i.batch_id JOIN users u ON u.id=b.uploaded_by LEFT JOIN users exporter ON exporter.id=i.exported_by ORDER BY b.uploaded_at DESC,i.row_number ASC LIMIT 10000`);
  res.set('Cache-Control','no-store, max-age=0');res.json({items:rows});
}));
app.post('/api/tiktok-invoice-queue/import',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
  const parsed=tiktokInvoiceImportSchema.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'File Excel không có dữ liệu hợp lệ ở các cột A, E, F, G.'});
  const data=parsed.data;if(data.rows.some(row=>![row.a,row.e,row.f,row.g].some(value=>value.trim())))return res.status(400).json({error:'Danh sách có dòng trống. Hãy bỏ các dòng trống rồi tải lại.'});
  const client=await pool.connect();try{await client.query('BEGIN');const batch=(await client.query(`INSERT INTO tiktok_invoice_batches(file_name,header_a,header_e,header_f,header_g,uploaded_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,[data.fileName,data.headers.a||'A',data.headers.e||'E',data.headers.f||'F',data.headers.g||'G',req.session.user!.id])).rows[0];for(const row of data.rows)await client.query(`INSERT INTO tiktok_invoice_items(batch_id,row_number,value_a,value_e,value_f,value_g) VALUES($1,$2,$3,$4,$5,$6)`,[batch.id,row.rowNumber,row.a,row.e,row.f,row.g]);await client.query('COMMIT');res.status(201).json({batchId:batch.id,imported:data.rows.length});}catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}));
app.post('/api/tiktok-invoice-queue/match-cod',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
  const parsed=z.object({fileName:z.string().trim().min(1).max(255),entries:z.array(z.object({code:z.string().trim().min(1).max(5000),time:z.string().max(200),cod:z.string().max(200)})).min(1).max(10000)}).safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'File đối chiếu cần có dữ liệu hợp lệ ở cột A, C, F.'});
  const deduped=new Map<string,{code:string;time:string;cod:string}>();for(const entry of parsed.data.entries)deduped.set(entry.code.toLocaleLowerCase('vi'),entry);const entries=[...deduped.values()];
  const {rows}=await pool.query(`WITH matches AS (SELECT lower(btrim(code)) AS code_key,time,cod FROM jsonb_to_recordset($1::jsonb) AS x(code text,time text,cod text)),changed AS (UPDATE tiktok_invoice_items i SET matched_time=m.time,matched_cod=m.cod FROM matches m WHERE lower(btrim(i.value_a))=m.code_key RETURNING i.id) SELECT count(*)::int AS "matchedRows" FROM changed`,[JSON.stringify(entries)]);
  res.json({matchedRows:Number(rows[0].matchedRows),lookupRows:entries.length,fileName:parsed.data.fileName});
}));
app.patch('/api/tiktok-invoice-queue/:id/status',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
  const parsed=z.object({exported:z.boolean()}).safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'Trạng thái hóa đơn không hợp lệ.'});
  const exported=parsed.data.exported;const {rows}=await pool.query(`UPDATE tiktok_invoice_items SET exported_by=CASE WHEN $1 THEN $2::uuid ELSE NULL END,exported_at=CASE WHEN $1 THEN now() ELSE NULL END WHERE id=$3 RETURNING id,exported_by AS "exportedBy",exported_at AS "exportedAt"`,[exported,req.session.user!.id,req.params.id]);if(!rows.length)return res.status(404).json({error:'Không tìm thấy dòng hóa đơn.'});res.json({item:rows[0]});
}));
app.get('/api/tasks',asyncRoute(async(req,res)=>{
  if(!req.session.user)return res.status(401).json({error:'Vui lòng đăng nhập.'});
  const actor=req.session.user;const {month='',year='',userId=''}=req.query as Record<string,string>;
  const args:unknown[]=[];const where:string[]=[];
  if(actor.role==='staff'){args.push(actor.id);where.push(`t.assignee_user_id=$${args.length}`)}else if(actor.role==='manager'){args.push(actor.id);where.push(`(t.assignee_user_id=$${args.length} OR lower(btrim(t.work_type)) IN ('daily','hàng ngày','hang ngay','việc ngày','việc hằng ngày','quay video') OR t.created_by=$${args.length})`)}
  else if(userId){args.push(userId);where.push(`t.assignee_user_id=$${args.length}`)}
  if(month&&year){args.push(`${year}-${month.padStart(2,'0')}-01`);where.push(`date_trunc('month',t.deadline)=$${args.length}::date`)}
  const {rows}=await pool.query(`SELECT t.id,t.assignee_user_id AS "assigneeUserId",u.username AS "assigneeUsername",u.display_name AS "assigneeName",t.created_by AS "createdBy",creator.display_name AS "createdByName",t.work_type AS "workType",t.title,t.description,t.penalty_points AS "penaltyPoints",to_char(t.deadline,'YYYY-MM-DD') AS deadline,t.completion_submitted_at AS "completionSubmittedAt",t.completed_at AS "completedAt",t.review_note AS "reviewNote",(t.review_image IS NOT NULL) AS "hasReviewImage",t.created_at AS "createdAt" FROM assigned_tasks t JOIN users u ON u.id=t.assignee_user_id LEFT JOIN users creator ON creator.id=t.created_by ${where.length?'WHERE '+where.join(' AND '):''} ORDER BY t.deadline,t.created_at DESC`,args);
  res.json({tasks:rows});
}));
app.get('/api/tasks/review-notifications',roles('staff','manager'),asyncRoute(async(req,res)=>{
  const {rows}=await pool.query(`SELECT id,task_title AS "taskTitle",decision,review_note AS "reviewNote",created_at AS "createdAt" FROM task_review_notifications WHERE user_id=$1 AND read_at IS NULL ORDER BY created_at DESC LIMIT 50`,[req.session.user!.id]);
  res.json({notifications:rows});
}));
app.post('/api/tasks/review-notifications/acknowledge',roles('staff','manager'),asyncRoute(async(req,res)=>{
  const b=z.object({ids:z.array(z.string().uuid()).min(1).max(50)}).safeParse(req.body);
  if(!b.success)return res.status(400).json({error:'Danh sách thông báo cần xác nhận không hợp lệ.'});
  const {rowCount}=await pool.query(`UPDATE task_review_notifications SET read_at=now() WHERE user_id=$1 AND id=ANY($2::uuid[]) AND read_at IS NULL`,[req.session.user!.id,b.data.ids]);
  res.json({acknowledged:rowCount||0});
}));
app.get('/api/tasks/assignment-notifications',asyncRoute(async(req,res)=>{
  if(!req.session.user)return res.status(401).json({error:'Vui lòng đăng nhập.'});
  if(req.session.user.role==='admin')return res.json({notifications:[]});
  const {rows}=await pool.query(`WITH pending AS (SELECT id FROM task_assignment_notifications WHERE user_id=$1 AND read_at IS NULL ORDER BY created_at FOR UPDATE SKIP LOCKED), marked AS (UPDATE task_assignment_notifications n SET read_at=now() FROM pending p WHERE n.id=p.id RETURNING n.id,n.task_id AS "taskId",n.task_title AS title,to_char(n.deadline,'YYYY-MM-DD') AS deadline,n.event_type AS "eventType",n.created_at AS "createdAt") SELECT * FROM marked ORDER BY "createdAt" DESC`,[req.session.user.id]);
  res.json({notifications:rows});
}));
const monthlyExamPeriod=()=>{const parts=new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Ho_Chi_Minh',year:'numeric',month:'numeric'}).formatToParts(new Date());return{year:Number(parts.find(part=>part.type==='year')?.value),month:Number(parts.find(part=>part.type==='month')?.value)}};
const monthlyExamSaveBugRetake={username:'theta',year:2026,month:12,maxAttempts:3} as const;
const isMonthlyExamSaveBugRetake=(username:string,role:string,period:{year:number;month:number})=>role==='staff'&&username===monthlyExamSaveBugRetake.username&&period.year===monthlyExamSaveBugRetake.year&&period.month===monthlyExamSaveBugRetake.month;
const monthlyExamQuestionSchema=z.object({questionText:z.string().trim().min(1).max(2000),options:z.array(z.string().trim().min(1).max(500)).min(2).max(6),correctIndex:z.number().int().min(0).max(5),explanation:z.string().max(2000).default('')}).refine(question=>question.correctIndex<question.options.length,{message:'Đáp án đúng không nằm trong danh sách lựa chọn.'});
async function finishMonthlyExam(attemptId:string,userId:string){const result=await pool.query(`UPDATE monthly_exam_attempts a SET submitted_at=now(),score=(SELECT count(*)::int FROM monthly_exam_attempt_questions q JOIN monthly_exam_answers ans ON ans.attempt_id=q.attempt_id AND ans.position=q.position WHERE q.attempt_id=a.id AND ans.selected_index=q.correct_index) WHERE a.id=$1 AND a.user_id=$2 AND a.submitted_at IS NULL RETURNING id,period_year AS year,period_month AS month,started_at AS "startedAt",expires_at AS "expiresAt",submitted_at AS "submittedAt",score`,[attemptId,userId]);if(result.rows[0])return result.rows[0];const existing=await pool.query(`SELECT id,period_year AS year,period_month AS month,started_at AS "startedAt",expires_at AS "expiresAt",submitted_at AS "submittedAt",score FROM monthly_exam_attempts WHERE id=$1 AND user_id=$2`,[attemptId,userId]);return existing.rows[0]||null}
async function loadMonthlyExamAttempt(userId:string,year:number,month:number){const {rows}=await pool.query(`SELECT id,period_year AS year,period_month AS month,started_at AS "startedAt",expires_at AS "expiresAt",submitted_at AS "submittedAt",score FROM monthly_exam_attempts WHERE user_id=$1 AND period_year=$2 AND period_month=$3 ORDER BY started_at DESC LIMIT 1`,[userId,year,month]);let attempt=rows[0]||null;if(attempt&&!attempt.submittedAt&&Date.parse(attempt.expiresAt)<=Date.now())attempt=await finishMonthlyExam(attempt.id,userId);if(!attempt)return null;const questions=await pool.query(`SELECT q.position,q.question_text AS "questionText",q.options,ans.selected_index AS "selectedIndex" FROM monthly_exam_attempt_questions q LEFT JOIN monthly_exam_answers ans ON ans.attempt_id=q.attempt_id AND ans.position=q.position WHERE q.attempt_id=$1 ORDER BY q.position`,[attempt.id]);return{...attempt,questions:questions.rows}}
app.get('/api/monthly-exam/current',roles('staff','manager'),asyncRoute(async(req,res)=>{
  const user=req.session.user!,period=monthlyExamPeriod(),failedLimit=user.role==='manager'?27:24,userId=user.id;
  const [attempt,questionCount,attemptCount,failures]=await Promise.all([
    loadMonthlyExamAttempt(userId,period.year,period.month),
    pool.query('SELECT count(*)::int AS count FROM monthly_exam_questions WHERE active=true'),
    pool.query('SELECT count(*)::int AS count FROM monthly_exam_attempts WHERE user_id=$1 AND period_year=$2 AND period_month=$3',[userId,period.year,period.month]),
    pool.query(`SELECT COALESCE(bool_or(submitted_at IS NOT NULL AND score>$4),false) AS "hasPassed",CASE WHEN bool_or(submitted_at IS NOT NULL AND score>$4) THEN 0 WHEN count(*)>=2 AND (array_agg(submitted_at IS NOT NULL ORDER BY started_at DESC))[1] IS TRUE THEN 3 ELSE 0 END::int AS points FROM monthly_exam_attempts WHERE user_id=$1 AND period_year=$2 AND period_month=$3`,[userId,period.year,period.month,failedLimit])
  ]);
  const totalAttempts=Number(attemptCount.rows[0].count),failed=Boolean(attempt?.submittedAt)&&Number(attempt.score??30)<=failedLimit;
  const regularRetake=totalAttempts===1&&failed;
  const saveBugRetake=isMonthlyExamSaveBugRetake(user.username,user.role,period)&&totalAttempts===monthlyExamSaveBugRetake.maxAttempts-1&&failed&&!failures.rows[0].hasPassed;
  res.set('Cache-Control','no-store');res.json({period,...period,questionCount:Number(questionCount.rows[0].count),attempt,retakeAvailable:regularRetake||saveBugRetake,examFailurePoints:Number(failures.rows[0].points)});
}));
app.post('/api/monthly-exam/start',roles('staff','manager'),asyncRoute(async(req,res)=>{
  const user=req.session.user!,period=monthlyExamPeriod(),failedLimit=user.role==='manager'?27:24,userId=user.id,client=await pool.connect();let attemptId='';
  try{
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('monthly-exam:'||$1::text||':'||$2::text||':'||$3::text))",[userId,period.year,period.month]);
    const existing=await client.query('SELECT id,submitted_at AS "submittedAt",score FROM monthly_exam_attempts WHERE user_id=$1 AND period_year=$2 AND period_month=$3 ORDER BY started_at DESC LIMIT 1',[userId,period.year,period.month]);
    let canCreate=!existing.rows.length;
    if(existing.rows[0]&&!existing.rows[0].submittedAt)attemptId=existing.rows[0].id;
    else if(existing.rows[0]){
      const total=await client.query(`SELECT count(*)::int AS count,COALESCE(bool_or(submitted_at IS NOT NULL AND score>$4),false) AS "hasPassed",COALESCE(bool_and(submitted_at IS NOT NULL),false) AS "allSubmitted" FROM monthly_exam_attempts WHERE user_id=$1 AND period_year=$2 AND period_month=$3`,[userId,period.year,period.month,failedLimit]);
      const totalAttempts=Number(total.rows[0].count),failed=Number(existing.rows[0].score)<=failedLimit;
      const regularRetake=totalAttempts===1&&failed;
      const saveBugRetake=isMonthlyExamSaveBugRetake(user.username,user.role,period)&&totalAttempts===monthlyExamSaveBugRetake.maxAttempts-1&&failed&&Boolean(total.rows[0].allSubmitted)&&!total.rows[0].hasPassed;
      if(regularRetake||saveBugRetake)canCreate=true;else attemptId=existing.rows[0].id;
    }
    if(canCreate){
      const bank=await client.query('SELECT id,question_text,options,correct_index FROM monthly_exam_questions WHERE active=true ORDER BY random() LIMIT 30');
      if(bank.rows.length<30){await client.query('ROLLBACK');return res.status(400).json({error:`Ngân hàng hiện có ${bank.rows.length} câu hỏi. Cần ít nhất 30 câu để bắt đầu bài thi.`})}
      const created=await client.query(`INSERT INTO monthly_exam_attempts(user_id,period_year,period_month,expires_at) VALUES($1,$2,$3,now()+interval '15 minutes') RETURNING id`,[userId,period.year,period.month]);
      attemptId=created.rows[0].id;
      for(let i=0;i<bank.rows.length;i++){const q=bank.rows[i];await client.query('INSERT INTO monthly_exam_attempt_questions(attempt_id,position,question_id,question_text,options,correct_index) VALUES($1,$2,$3,$4,$5::jsonb,$6)',[attemptId,i+1,q.id,q.question_text,JSON.stringify(q.options),q.correct_index])}
      await client.query('COMMIT');
    }else await client.query('COMMIT');
  }catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
  const attempt=await loadMonthlyExamAttempt(userId,period.year,period.month);res.status(201).json({attempt});
}));
app.put('/api/monthly-exam/answer',roles('staff','manager'),asyncRoute(async(req,res)=>{const body=z.object({attemptId:z.string().uuid(),position:z.number().int().min(1).max(30),selectedIndex:z.number().int().min(0).max(5)}).safeParse(req.body);if(!body.success)return res.status(400).json({error:'Câu trả lời chưa hợp lệ.'});const {rowCount}=await pool.query(`INSERT INTO monthly_exam_answers(attempt_id,position,selected_index) SELECT a.id,q.position,$3::smallint FROM monthly_exam_attempts a JOIN monthly_exam_attempt_questions q ON q.attempt_id=a.id AND q.position=$2 WHERE a.id=$1 AND a.user_id=$4 AND a.submitted_at IS NULL AND a.expires_at>now() AND $3::smallint<jsonb_array_length(q.options)::smallint ON CONFLICT(attempt_id,position) DO UPDATE SET selected_index=EXCLUDED.selected_index,updated_at=now()`,[body.data.attemptId,body.data.position,body.data.selectedIndex,req.session.user!.id]);if(!rowCount)return res.status(409).json({error:'Bài thi đã hết giờ hoặc câu trả lời không còn được nhận.'});res.json({ok:true})}));
app.post('/api/monthly-exam/submit',roles('staff','manager'),asyncRoute(async(req,res)=>{const body=z.object({attemptId:z.string().uuid()}).safeParse(req.body);if(!body.success)return res.status(400).json({error:'Không tìm thấy bài thi cần nộp.'});const attempt=await finishMonthlyExam(body.data.attemptId,req.session.user!.id);if(!attempt)return res.status(404).json({error:'Không tìm thấy bài thi.'});res.json({attempt})}));
app.get('/api/monthly-exam/questions',roles('admin'),asyncRoute(async(_req,res)=>{const {rows}=await pool.query(`SELECT id,question_text AS "questionText",options,correct_index AS "correctIndex",explanation,active,created_at AS "createdAt" FROM monthly_exam_questions ORDER BY created_at DESC`);res.json({questions:rows})}));
app.post('/api/monthly-exam/questions',roles('admin'),asyncRoute(async(req,res)=>{const body=monthlyExamQuestionSchema.safeParse(req.body);if(!body.success)return res.status(400).json({error:'Câu hỏi, các lựa chọn và đáp án đúng chưa hợp lệ.'});const q=body.data,{rows}=await pool.query(`INSERT INTO monthly_exam_questions(question_text,options,correct_index,explanation,created_by) VALUES($1,$2::jsonb,$3,$4,$5) RETURNING id,question_text AS "questionText",options,correct_index AS "correctIndex",explanation,active,created_at AS "createdAt"`,[q.questionText,JSON.stringify(q.options),q.correctIndex,q.explanation,req.session.user!.id]);res.status(201).json({question:rows[0]})}));
app.post('/api/monthly-exam/questions/bulk',roles('admin'),asyncRoute(async(req,res)=>{const body=z.object({questions:z.array(monthlyExamQuestionSchema).min(1).max(2000)}).safeParse(req.body);if(!body.success)return res.status(400).json({error:'File chưa có câu hỏi hợp lệ hoặc vượt quá 2.000 câu.'});const client=await pool.connect();try{await client.query('BEGIN');for(const q of body.data.questions)await client.query('INSERT INTO monthly_exam_questions(question_text,options,correct_index,explanation,created_by) VALUES($1,$2::jsonb,$3,$4,$5)',[q.questionText,JSON.stringify(q.options),q.correctIndex,q.explanation,req.session.user!.id]);await client.query('COMMIT');res.status(201).json({created:body.data.questions.length})}catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}}));
app.delete('/api/monthly-exam/questions/:id',roles('admin'),asyncRoute(async(req,res)=>{const {rowCount}=await pool.query('UPDATE monthly_exam_questions SET active=false WHERE id=$1 AND active=true',[req.params.id]);if(!rowCount)return res.status(404).json({error:'Không tìm thấy câu hỏi đang hoạt động.'});res.status(204).end()}));
app.get('/api/monthly-exam/results',roles('admin'),asyncRoute(async(req,res)=>{res.set('Cache-Control','no-store, max-age=0');const month=Number(req.query.month),year=Number(req.query.year);if(!Number.isInteger(month)||month<1||month>12||!Number.isInteger(year)||year<2000||year>2200)return res.status(400).json({error:'Tháng/năm chưa hợp lệ.'});await pool.query(`UPDATE monthly_exam_attempts a SET submitted_at=now(),score=(SELECT count(*)::int FROM monthly_exam_attempt_questions q JOIN monthly_exam_answers ans ON ans.attempt_id=q.attempt_id AND ans.position=q.position WHERE q.attempt_id=a.id AND ans.selected_index=q.correct_index) WHERE a.period_month=$1 AND a.period_year=$2 AND a.submitted_at IS NULL AND a.expires_at<=now()`,[month,year]);const {rows}=await pool.query(`SELECT a.id,u.id AS "userId",u.username,u.display_name AS "displayName",u.role,CASE WHEN u.username='theta' AND $1=12 AND $2=2026 THEN 3 ELSE 2 END AS "attemptLimit",$1::smallint AS month,$2::smallint AS year,a.started_at AS "startedAt",a.expires_at AS "expiresAt",a.submitted_at AS "submittedAt",a.score,(SELECT count(*)::int FROM monthly_exam_attempts history WHERE history.user_id=u.id AND history.period_month=$1 AND history.period_year=$2) AS "attemptCount" FROM users u LEFT JOIN LATERAL (SELECT * FROM monthly_exam_attempts attempt WHERE attempt.user_id=u.id AND attempt.period_month=$1 AND attempt.period_year=$2 ORDER BY attempt.started_at DESC LIMIT 1) a ON true WHERE u.active=true AND u.resignation_pending=false AND u.role IN ('staff','manager') ORDER BY u.display_name`,[month,year]);res.json({results:rows})}));
app.get('/api/schedules',asyncRoute(async(req,res)=>{
  if(!req.session.user)return res.status(401).json({error:'Vui lòng đăng nhập.'});
  const {month='',year='',userId=''}=req.query as Record<string,string>;const args:unknown[]=[];const where:string[]=[];const actor=req.session.user;
  where.push('u.active=true');
  if(actor.role==='staff'){args.push(actor.id);where.push(`s.user_id=$${args.length}`)}else if(actor.role==='manager'){where.push("u.role='staff'")}else if(userId){args.push(userId);where.push(`s.user_id=$${args.length}`)}
  if(/^\d{1,2}$/.test(month)&&/^\d{4}$/.test(year)){args.push(`${year}-${month.padStart(2,'0')}-01`);where.push(`s.work_date >= $${args.length}::date AND s.work_date < ($${args.length}::date + interval '1 month')`)}
  const {rows}=await pool.query(`SELECT s.id,s.user_id AS "userId",u.username,u.display_name AS "displayName",to_char(s.work_date,'YYYY-MM-DD') AS "workDate",s.shift,(a.id IS NOT NULL) AS attended FROM work_schedules s JOIN users u ON u.id=s.user_id LEFT JOIN attendance a ON a.user_id=s.user_id AND a.work_date=s.work_date ${where.length?'WHERE '+where.join(' AND '):''} ORDER BY s.work_date,s.shift,u.display_name`,args);res.json({schedules:rows});
}));
app.put('/api/schedules/import',roles('admin'),asyncRoute(async(req,res)=>{
  const dateSchema=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v=>{const d=new Date(`${v}T00:00:00Z`);return !Number.isNaN(d.getTime())&&d.toISOString().slice(0,10)===v});
  const b=z.object({entries:z.array(z.object({workDate:dateSchema,shift:z.enum(['morning','afternoon']),userIds:z.array(z.string().uuid()).max(20)})).max(70)}).safeParse(req.body);
  if(!b.success)return res.status(400).json({error:'Dữ liệu lịch Excel không hợp lệ.'});
  const assigned=new Set<string>();for(const entry of b.data.entries)for(const id of entry.userIds){const key=`${entry.workDate}|${id}`;if(assigned.has(key))return res.status(400).json({error:'Một nhân viên đang được xếp hai ca trong cùng ngày. Hãy sửa lịch Excel rồi nhập lại.'});assigned.add(key)}
  const ids=[...new Set(b.data.entries.flatMap(e=>e.userIds))];if(ids.length){const people=await pool.query("SELECT id FROM users WHERE id=ANY($1::uuid[]) AND active=true AND resignation_pending=false AND role IN ('staff','manager')",[ids]);if(people.rows.length!==ids.length)return res.status(400).json({error:'Tệp có nhân viên không tồn tại hoặc tài khoản đã bị khóa.'})}
  const client=await pool.connect();try{await client.query('BEGIN');for(const entry of b.data.entries)for(const id of entry.userIds)await client.query(`INSERT INTO work_schedules(user_id,work_date,shift,created_by) VALUES($1,$2::date,$3,$4) ON CONFLICT(user_id,work_date) DO UPDATE SET shift=EXCLUDED.shift,created_by=EXCLUDED.created_by`,[id,entry.workDate,entry.shift,req.session.user!.id]);await client.query('COMMIT');res.json({assigned:assigned.size,slots:b.data.entries.length})}catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}
}));
app.put('/api/schedules',roles('admin'),asyncRoute(async(req,res)=>{
  const b=z.object({userIds:z.array(z.string().uuid()).max(20),workDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),shift:z.enum(['morning','afternoon'])}).safeParse(req.body);
  if(!b.success)return res.status(400).json({error:'Lịch làm việc không hợp lệ.'});
  const people=await pool.query("SELECT id FROM users WHERE id=ANY($1::uuid[]) AND active=true AND resignation_pending=false AND role IN ('staff','manager')",[b.data.userIds]);if(people.rows.length!==new Set(b.data.userIds).size)return res.status(400).json({error:'Danh sách có tài khoản không hợp lệ hoặc đã bị khóa.'});
  const client=await pool.connect();try{await client.query('BEGIN');for(const id of b.data.userIds)await client.query(`INSERT INTO work_schedules(user_id,work_date,shift,created_by) VALUES($1,$2::date,$3,$4) ON CONFLICT(user_id,work_date) DO UPDATE SET shift=EXCLUDED.shift,created_by=EXCLUDED.created_by`,[id,b.data.workDate,b.data.shift,req.session.user!.id]);await client.query('COMMIT');res.json({ok:true});}catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
}));
app.delete('/api/schedules/week',roles('admin'),asyncRoute(async(req,res)=>{const b=z.object({weekStart:z.string().regex(/^\d{4}-\d{2}-\d{2}$/)}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Tuần cần xóa lịch không hợp lệ.'});const r=await pool.query('DELETE FROM work_schedules WHERE work_date >= $1::date AND work_date < $1::date+7 RETURNING id',[b.data.weekStart]);res.json({deleted:r.rowCount||0});}));
app.delete('/api/schedules/:id',roles('admin'),asyncRoute(async(req,res)=>{const r=await pool.query('DELETE FROM work_schedules WHERE id=$1 RETURNING id',[req.params.id]);if(!r.rowCount)return res.status(404).json({error:'Không tìm thấy lịch.'});res.status(204).end();}));
app.post('/api/schedules/copy-previous-week',roles('admin'),asyncRoute(async(req,res)=>{
  const b=z.object({weekStart:z.string().regex(/^\d{4}-\d{2}-\d{2}$/)}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Tuần cần sao chép không hợp lệ.'});
  const r=await pool.query(`INSERT INTO work_schedules(user_id,work_date,shift,created_by) SELECT ws.user_id,ws.work_date+7,ws.shift,$2 FROM work_schedules ws JOIN users u ON u.id=ws.user_id WHERE ws.work_date >= $1::date-7 AND ws.work_date < $1::date AND u.active=true AND u.resignation_pending=false AND u.role IN ('staff','manager') ON CONFLICT(user_id,work_date) DO NOTHING`,[b.data.weekStart,req.session.user!.id]);res.json({copied:r.rowCount||0});
}));
app.get('/api/holidays',asyncRoute(async(req,res)=>{
  if(!req.session.user)return res.status(401).json({error:'Vui lòng đăng nhập.'});const {month='',year=''}=req.query as Record<string,string>;if(!/^\d{1,2}$/.test(month)||!/^[0-9]{4}$/.test(year))return res.status(400).json({error:'Cần chọn tháng và năm hợp lệ.'});const from=`${year}-${month.padStart(2,'0')}-01`;const {rows}=await pool.query(`SELECT to_char(work_date,'YYYY-MM-DD') AS "workDate",name FROM public_holidays WHERE work_date >= $1::date AND work_date < ($1::date+interval '1 month') ORDER BY work_date`,[from]);const settings=await pool.query('SELECT extra_pay_per_shift_vnd AS "extraPayPerShiftVnd" FROM holiday_pay_settings WHERE id=1');res.json({holidays:rows,extraPayPerShiftVnd:Number(settings.rows[0]?.extraPayPerShiftVnd||0)});
}));
app.put('/api/holidays',roles('admin'),asyncRoute(async(req,res)=>{
  const dateSchema=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v=>{const d=new Date(`${v}T00:00:00Z`);return !Number.isNaN(d.getTime())&&d.toISOString().slice(0,10)===v});const b=z.object({workDate:dateSchema,name:z.string().trim().min(1).max(100),enabled:z.boolean()}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Thông tin ngày lễ chưa hợp lệ.'});if(b.data.enabled){await pool.query(`INSERT INTO public_holidays(work_date,name,created_by,updated_at) VALUES($1::date,$2,$3,now()) ON CONFLICT(work_date) DO UPDATE SET name=EXCLUDED.name,created_by=EXCLUDED.created_by,updated_at=now()`,[b.data.workDate,b.data.name,req.session.user!.id]);}else await pool.query('DELETE FROM public_holidays WHERE work_date=$1::date',[b.data.workDate]);res.json({ok:true});
}));
app.put('/api/holidays/pay-rate',roles('admin'),asyncRoute(async(req,res)=>{
  const b=z.object({extraPayPerShiftVnd:z.number().int().min(0).max(100000000)}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Mức cộng mỗi ca phải là số nguyên từ 0 đến 100.000.000 đồng.'});await pool.query(`INSERT INTO holiday_pay_settings(id,extra_pay_per_shift_vnd,updated_by,updated_at) VALUES(1,$1,$2,now()) ON CONFLICT(id) DO UPDATE SET extra_pay_per_shift_vnd=EXCLUDED.extra_pay_per_shift_vnd,updated_by=EXCLUDED.updated_by,updated_at=now()`,[b.data.extraPayPerShiftVnd,req.session.user!.id]);res.json({extraPayPerShiftVnd:b.data.extraPayPerShiftVnd});
}));
// Persist per-month machine audit results so payroll recalculates from the latest admin-reviewed status.
app.get('/api/attendance-audits',asyncRoute(async(req,res)=>{
 const actor=req.session.user;if(!actor)return res.status(401).json({error:'Vui lòng đăng nhập.'});
 const {month='',year=''}=req.query as Record<string,string>;if(!/^\d{1,2}$/.test(month)||!/^\d{4}$/.test(year))return res.status(400).json({error:'Cần chọn tháng/năm hợp lệ.'});
 const period=year+'-'+month.padStart(2,'0')+'-01',args:unknown[]=[period],scope=actor.role==='admin'?'':' AND a.user_id=$2';if(scope)args.push(actor.id);
 const sql="SELECT a.id,a.user_id AS \"userId\",u.display_name AS \"displayName\",to_char(a.work_date,'YYYY-MM-DD') AS \"workDate\",a.shift,a.check_in AS \"checkIn\",a.check_out AS \"checkOut\",a.status FROM attendance_audit_results a JOIN users u ON u.id=a.user_id WHERE a.work_date >= $1::date AND a.work_date < ($1::date+interval '1 month')"+scope+" ORDER BY u.display_name,a.work_date,a.shift";
 const {rows}=await pool.query(sql,args);res.set('Cache-Control','no-store, max-age=0');res.json({audits:rows});
}));
app.put('/api/attendance-audits',roles('admin'),asyncRoute(async(req,res)=>{
 const b=z.object({month:z.number().int().min(1).max(12),year:z.number().int().min(2020).max(2100),replaceUserIds:z.array(z.string().uuid()).max(200),audits:z.array(z.object({userId:z.string().uuid(),workDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),displayName:z.string().max(100),shift:z.enum(['morning','afternoon']),checkIn:z.string().regex(/^$|^(?:[01]\d|2[0-3]):[0-5]\d$/),checkOut:z.string().regex(/^$|^(?:[01]\d|2[0-3]):[0-5]\d$/),status:z.enum(['ok','late','early','late-early','missing'])})).max(5000)}).safeParse(req.body);
 if(!b.success)return res.status(400).json({error:'Dữ liệu đối chiếu chấm công không hợp lệ.'});
 const d=b.data,period=String(d.year)+'-'+String(d.month).padStart(2,'0')+'-01',prefix=period.slice(0,7)+'-',replaceIds=[...new Set(d.replaceUserIds)];
 if(!replaceIds.length)return res.status(400).json({error:'Tệp không có nhân viên phù hợp để lưu.'});
 if(d.audits.some(a=>!replaceIds.includes(a.userId)||!a.workDate.startsWith(prefix)))return res.status(400).json({error:'Ngày hoặc nhân viên trong dữ liệu không thuộc kỳ đã chọn.'});
 const duplicates=new Set<string>();for(const a of d.audits){const k=a.userId+'|'+a.workDate+'|'+a.shift;if(duplicates.has(k))return res.status(400).json({error:'Tệp có ca bị trùng.'});duplicates.add(k)}
 const eligible=await pool.query("SELECT id FROM users WHERE id=ANY($1::uuid[]) AND active=true AND role IN ('staff','manager')",[replaceIds]);if(eligible.rowCount!==replaceIds.length)return res.status(400).json({error:'Danh sách có nhân viên không còn hoạt động.'});
 const client=await pool.connect();try{await client.query('BEGIN');await client.query("DELETE FROM attendance_audit_results WHERE work_date >= $1::date AND work_date < ($1::date+interval '1 month') AND user_id=ANY($2::uuid[])",[period,replaceIds]);for(const audit of d.audits)await client.query("INSERT INTO attendance_audit_results(user_id,work_date,shift,check_in,check_out,status,updated_by,updated_at) VALUES($1,$2::date,$3,$4,$5,$6,$7,now()) ON CONFLICT(user_id,work_date,shift) DO UPDATE SET check_in=EXCLUDED.check_in,check_out=EXCLUDED.check_out,status=EXCLUDED.status,updated_by=EXCLUDED.updated_by,updated_at=now()",[audit.userId,audit.workDate,audit.shift,audit.checkIn,audit.checkOut,audit.status,req.session.user!.id]);await client.query('COMMIT')}catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}
 const {rows}=await pool.query("SELECT a.id,a.user_id AS \"userId\",u.display_name AS \"displayName\",to_char(a.work_date,'YYYY-MM-DD') AS \"workDate\",a.shift,a.check_in AS \"checkIn\",a.check_out AS \"checkOut\",a.status FROM attendance_audit_results a JOIN users u ON u.id=a.user_id WHERE a.work_date >= $1::date AND a.work_date < ($1::date+interval '1 month') ORDER BY u.display_name,a.work_date,a.shift",[period]);
 res.json({saved:d.audits.length,audits:rows});
}));
app.patch('/api/attendance-audits/:id',roles('admin'),asyncRoute(async(req,res)=>{
 const b=z.object({status:z.enum(['ok','late','early','late-early','missing'])}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Kết quả chấm công không hợp lệ.'});
 const {rowCount}=await pool.query('UPDATE attendance_audit_results SET status=$1,updated_by=$2,updated_at=now() WHERE id=$3',[b.data.status,req.session.user!.id,req.params.id]);if(!rowCount)return res.status(404).json({error:'Không tìm thấy lượt chấm công.'});res.status(204).end();
}));
app.post('/api/payroll/lock',roles('admin'),asyncRoute(async(req,res)=>{
 const body=z.object({month:z.number().int().min(1).max(12),year:z.number().int().min(2020).max(2100),payslips:z.array(z.record(z.unknown())).min(1).max(200),totalAll:z.number().finite()}).safeParse(req.body);
 if(!body.success)return res.status(400).json({error:'Chỉ chốt lương khi đã tải đầy đủ bảng lương của kỳ.'});
 const period=String(body.data.year)+'-'+String(body.data.month).padStart(2,'0')+'-01';
 const snapshot={payslips:body.data.payslips,totalAll:body.data.totalAll};
 await pool.query('INSERT INTO payroll_period_locks(period_start,locked,snapshot,locked_by,locked_at,unlocked_by,unlocked_at) VALUES($1::date,true,$2::jsonb,$3,now(),NULL,NULL) ON CONFLICT(period_start) DO UPDATE SET locked=true,snapshot=EXCLUDED.snapshot,locked_by=EXCLUDED.locked_by,locked_at=now(),unlocked_by=NULL,unlocked_at=NULL',[period,JSON.stringify(snapshot),req.session.user!.id]);
 res.json({locked:true});
}));
app.post('/api/payroll/unlock',roles('admin'),asyncRoute(async(req,res)=>{
 const body=z.object({month:z.number().int().min(1).max(12),year:z.number().int().min(2020).max(2100),password:z.string().min(1).max(200)}).safeParse(req.body);
 if(!body.success)return res.status(400).json({error:'Vui lòng nhập mật khẩu admin để mở khóa kỳ lương.'});
 const account=await pool.query('SELECT password_hash FROM users WHERE id=$1 AND role=$2 AND active=true',[req.session.user!.id,'admin']);
 if(!account.rowCount||!(await bcrypt.compare(body.data.password,account.rows[0].password_hash)))return res.status(401).json({error:'Mật khẩu admin không chính xác.'});
 const period=String(body.data.year)+'-'+String(body.data.month).padStart(2,'0')+'-01';
 const unlocked=await pool.query('UPDATE payroll_period_locks SET locked=false,unlocked_by=$2,unlocked_at=now() WHERE period_start=$1::date AND locked=true',[period,req.session.user!.id]);
 if(!unlocked.rowCount)return res.status(409).json({error:'Kỳ lương chưa được chốt hoặc đã mở khóa.'});
 res.json({locked:false});
}));
app.get('/api/payroll',asyncRoute(async(req,res)=>{
  if(!req.session.user)return res.status(401).json({error:'Vui lòng đăng nhập.'});const actor=req.session.user;
  const {month='',year='',userId=''}=req.query as Record<string,string>;if(!/^\d{1,2}$/.test(month)||!/^\d{4}$/.test(year))return res.status(400).json({error:'Cần chọn kỳ lương hợp lệ.'});
  const period=String(year)+'-'+month.padStart(2,'0')+'-01';const savedLock=await pool.query('SELECT locked,snapshot,locked_at AS "lockedAt" FROM payroll_period_locks WHERE period_start=$1::date',[period]);if(savedLock.rows[0]?.locked){const snapshot=savedLock.rows[0].snapshot as {payslips:Array<{userId:string;netSalary?:number|string;[key:string]:unknown}>;totalAll:number};const selected=snapshot.payslips.filter(row=>actor.role!=='admin'?row.userId===actor.id:userId?row.userId===userId:true);return res.json({...snapshot,payslips:selected,totalAll:selected.reduce((sum,row)=>sum+Number(row.netSalary||0),0),period,locked:true,lockedAt:savedLock.rows[0].lockedAt})}const commissionStart=new Date(Date.UTC(Number(year),Number(month)-1,-5)).toISOString().slice(0,10),commissionEnd=String(year)+'-'+month.padStart(2,'0')+'-25',commissionUntil=String(year)+'-'+month.padStart(2,'0')+'-26';const args:unknown[]=[period,commissionStart,commissionUntil];const scope=actor.role!=='admin'?'AND u.id=$4':userId?'AND u.id=$4':'';if(actor.role!=='admin')args.push(actor.id);else if(userId)args.push(userId);
  const query=`WITH shifts AS (SELECT user_id,count(*)::int AS count FROM attendance WHERE work_date >= $1::date AND work_date < ($1::date+interval '1 month') GROUP BY user_id), revenue AS (SELECT owner_user_id,sum(amount_vnd)::bigint AS total FROM orders WHERE status='delivered' AND admin_status='delivered' AND admin_reconciled=true AND commission_excluded=false AND created_at >= ($2::date::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh') AND created_at < ($3::date::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh') GROUP BY owner_user_id), order_mismatches AS (SELECT owner_user_id,count(*)::int AS mismatch_count FROM orders WHERE status='delivered' AND admin_status IN ('pending','returned') AND created_at >= ($2::date::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh') AND created_at < ($3::date::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh') GROUP BY owner_user_id), exam_results AS (SELECT u.id AS user_id,CASE WHEN COALESCE(e.has_pass,false) THEN 0 WHEN COALESCE(e.attempt_count,0)>=2 AND e.latest_submitted IS TRUE THEN 3 WHEN $1::date+interval '1 month' <= (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date THEN 3 ELSE 0 END::int AS fail_count FROM users u LEFT JOIN LATERAL (SELECT count(*)::int AS attempt_count,bool_or(a.submitted_at IS NOT NULL AND a.score>CASE WHEN u.role='manager' THEN 27 ELSE 24 END) AS has_pass,(array_agg(a.submitted_at IS NOT NULL ORDER BY a.started_at DESC))[1] AS latest_submitted FROM monthly_exam_attempts a WHERE a.user_id=u.id AND a.period_year=extract(year FROM $1::date)::int AND a.period_month=extract(month FROM $1::date)::int) e ON true WHERE u.role IN ('staff','manager')), overdue_tasks AS (SELECT assignee_user_id AS user_id,count(*)::int AS late_count,sum(penalty_points)::int AS penalty_points FROM assigned_tasks WHERE deadline >= $1::date AND deadline < ($1::date+interval '1 month') AND ((COALESCE(completed_at,completion_submitted_at) IS NULL AND deadline < (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) OR (COALESCE(completed_at,completion_submitted_at) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date > deadline) GROUP BY assignee_user_id), overdue_warranties AS (SELECT created_by AS user_id,count(*)::int AS late_count FROM warranty_cases WHERE (received_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date+11 >= $1::date AND (received_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date+11 < ($1::date+interval '1 month') AND ((customer_returned_at IS NULL AND (received_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date+10 < (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) OR ((customer_returned_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date > (received_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date+10)) GROUP BY created_by), holiday_pay AS (SELECT a.user_id,(count(*)*(SELECT extra_pay_per_shift_vnd FROM holiday_pay_settings WHERE id=1))::bigint AS total FROM attendance a JOIN public_holidays h ON h.work_date=a.work_date WHERE a.work_date >= $1::date AND a.work_date < ($1::date+interval '1 month') GROUP BY a.user_id), manual_penalties AS (SELECT user_id,sum(points)::numeric AS points,sum(fine_amount_vnd)::bigint AS fine FROM payroll_penalties WHERE period_start=$1::date GROUP BY user_id), machine_attendance AS (SELECT user_id,sum(CASE status WHEN 'late-early' THEN 2 WHEN 'late' THEN 1 WHEN 'early' THEN 1 WHEN 'missing' THEN 1 ELSE 0 END)::int AS points,sum(CASE WHEN status IN ('late','late-early') THEN 1 ELSE 0 END)::int AS late_count,sum(CASE WHEN status IN ('early','late-early') THEN 1 ELSE 0 END)::int AS early_count,sum(CASE WHEN status='missing' THEN 1 ELSE 0 END)::int AS missing_count,sum(CASE status WHEN 'late-early' THEN 100000 WHEN 'late' THEN 50000 WHEN 'early' THEN 50000 ELSE 0 END)::bigint AS fine FROM attendance_audit_results WHERE work_date >= $1::date AND work_date < ($1::date+interval '1 month') GROUP BY user_id) SELECT u.id AS "userId",u.username,u.display_name AS "displayName",u.role,u.employee_grade AS "employeeGrade",u.hourly_rate_override_vnd AS "hourlyRateOverrideVnd",COALESCE(p.work_shifts_override,s.count,0) AS "workShifts",(p.work_shifts_override IS NOT NULL) AS "hasWorkShiftsOverride",COALESCE(r.total,0) AS revenue,COALESCE(hp.total,0) AS "holidayBonus",COALESCE(p.base_override_vnd,0) AS "baseOverride",(p.base_override_vnd IS NOT NULL) AS "hasBaseOverride",GREATEST(0,round(COALESCE(p.completion_rate,100)-COALESCE(ot.penalty_points,0)-round(COALESCE(mp.points,0))-COALESCE(om.mismatch_count,0)-COALESCE(ow.late_count,0)-COALESCE(ma.points,0)-COALESCE(qz.fail_count,0))::int) AS "completionRate",round(COALESCE(p.completion_rate,100))::int AS "completionBaseRate",COALESCE(ot.late_count,0)::int AS "overdueTaskCount",COALESCE(ot.penalty_points,0)::int AS "overdueTaskPoints",COALESCE(qz.fail_count,0)::int AS "examFailurePoints",round(COALESCE(mp.points,0))::int AS "penaltyPoints",COALESCE(om.mismatch_count,0)::int AS "mismatchedOrderCount",COALESCE(ow.late_count,0)::int AS "overdueWarrantyCount",COALESCE(ma.points,0)::int AS "machineAuditPoints",COALESCE(ma.late_count,0)::int AS "machineLateCount",COALESCE(ma.early_count,0)::int AS "machineEarlyCount",COALESCE(ma.missing_count,0)::int AS "machineMissingCount",COALESCE(ma.fine,0)::bigint AS "machineAttendanceFine",COALESCE(mp.fine,0) AS "penaltyFineAmount",COALESCE(p.other_income_vnd,0) AS "otherIncome",(COALESCE(p.late_penalty_vnd,0)+COALESCE(ma.fine,0))::bigint AS "latePenalty",COALESCE(p.loss_penalty_vnd,0) AS "lossPenalty",COALESCE(p.insurance_vnd,0) AS insurance,COALESCE(p.advance_vnd,0) AS advance,CASE WHEN u.role='staff' AND COALESCE(ep.start_date,(u.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) >= $1::date AND COALESCE(ep.start_date,(u.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) < ($1::date+interval '1 month') AND NOT COALESCE(p.holdback_override,false) THEN 500000 ELSE COALESCE(p.holdback_vnd,0) END AS holdback,(u.role='staff' AND COALESCE(ep.start_date,(u.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) >= $1::date AND COALESCE(ep.start_date,(u.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) < ($1::date+interval '1 month') AND NOT COALESCE(p.holdback_override,false)) AS "firstMonthHoldback" FROM users u LEFT JOIN employee_profiles ep ON ep.user_id=u.id LEFT JOIN shifts s ON s.user_id=u.id LEFT JOIN revenue r ON r.owner_user_id=u.id LEFT JOIN holiday_pay hp ON hp.user_id=u.id LEFT JOIN order_mismatches om ON om.owner_user_id=u.id LEFT JOIN payroll_adjustments p ON p.user_id=u.id AND p.period_start=$1::date LEFT JOIN overdue_tasks ot ON ot.user_id=u.id LEFT JOIN overdue_warranties ow ON ow.user_id=u.id LEFT JOIN manual_penalties mp ON mp.user_id=u.id LEFT JOIN machine_attendance ma ON ma.user_id=u.id LEFT JOIN exam_results qz ON qz.user_id=u.id WHERE (u.active=true OR u.resignation_period_start=$1::date) AND (u.resignation_period_start IS NULL OR u.resignation_period_start=$1::date) AND u.role IN ('staff','manager') ${scope} ORDER BY u.display_name`;
  const {rows}=await pool.query(query,args);const payslips=rows.map(r=>{const rate=r.role==='manager'?Number(r.hourlyRateOverrideVnd||40000):[20000,25000,30000][Math.max(0,Math.min(2,Number(r.employeeGrade)-1))];const base=Number(r.workShifts)*8*rate;const allowanceRatio=Math.min(Number(r.workShifts),26)/26;const attendanceBonus=Math.round(200000*allowanceRatio),mealAllowance=Math.round(500000*allowanceRatio),holidayBonus=Number(r.holidayBonus),revenue=Number(r.revenue),revenueBonus=Math.round(revenue*.015);const net=Math.round(base*Number(r.completionRate)/100+revenueBonus+attendanceBonus+mealAllowance+holidayBonus+Number(r.otherIncome)-Number(r.latePenalty)-Number(r.lossPenalty)-Number(r.penaltyFineAmount)-Number(r.insurance)-Number(r.advance)-Number(r.holdback));return {...r,hourlyRate:rate,baseSalary:base,attendanceBonus,mealAllowance,holidayBonus,revenueBonus,netSalary:net};});
  let totalAll=0;if(actor.role==='admin'&&userId){const all=await pool.query(query.replace('AND u.id=$4',''),[period,commissionStart,commissionUntil]);for(const r of all.rows){const rate=r.role==='manager'?Number(r.hourlyRateOverrideVnd||40000):[20000,25000,30000][Math.max(0,Math.min(2,Number(r.employeeGrade)-1))];const base=Number(r.workShifts)*8*rate;const ratio=Math.min(Number(r.workShifts),26)/26;totalAll+=Math.round(base*Number(r.completionRate)/100+Math.round(Number(r.revenue)*.015)+Math.round(700000*ratio)+Number(r.holidayBonus)+Number(r.otherIncome)-Number(r.latePenalty)-Number(r.lossPenalty)-Number(r.penaltyFineAmount)-Number(r.insurance)-Number(r.advance)-Number(r.holdback));}}else totalAll=payslips.reduce((n,p)=>n+Number(p.netSalary),0);
  res.json({payslips,totalAll,period,commissionPeriod:{from:commissionStart,to:commissionEnd},locked:false});
}));
const penaltyTypes=[
  {key:'wrong_package',name:'Gói sai / gói thiếu',points:1,fineAmount:50000},
  {key:'wrong_or_missed_order',name:'Tạo sai đơn / sót đơn',points:1,fineAmount:50000},
  {key:'missed_package_order',name:'Gói sót đơn',points:1,fineAmount:0},
  {key:'unpacked_order',name:'Không gói đơn',points:2,fineAmount:0},
  {key:'duplicate_package_order',name:'Tạo/gói trùng đơn',points:1,fineAmount:0},
  {key:'unprocessed_viettel',name:'Không xử lý đơn chờ xử lý Viettel',points:1,fineAmount:0},
  {key:'late_customer_reply',name:'Rep khách chậm / không rep khách',points:1,fineAmount:0},
  {key:'unclean_workplace',name:'Không vệ sinh vị trí làm việc',points:1,fineAmount:0},
  {key:'unprocessed_return',name:'Không xử lý đơn hoàn trả',points:1,fineAmount:0},
  {key:'utilities_left_on',name:'Không tắt thiết bị điện, nước khi ra về',points:1,fineAmount:0},
  {key:'out_of_stock_notice',name:'Không báo hết hàng',points:5,fineAmount:0},
  {key:'warranty_customer_return_late',name:'Không gửi trả bảo hành cho khách đúng hạn',points:1,fineAmount:0},
  {key:'missing_warranty_or_complaint',name:'Không nhập bảo hành / khiếu nại',points:2,fineAmount:0},
  {key:'personal_work',name:'Làm việc riêng trong giờ làm',points:5,fineAmount:0},
  {key:'copy_order_after_hours',name:'Copy đơn ngoài giờ',points:5,fineAmount:0},
  {key:'low_customer_rating',name:'Sai phạm dẫn đến khách đánh giá 1, 2 sao',points:5,fineAmount:0},
  {key:'unapproved_absence',name:'Nghỉ không phép',points:10,fineAmount:0},
  {key:'missed_lost_order_claim',name:'Không khiếu nại khi có đơn thất lạc',points:10,fineAmount:null},
  {key:'unauthorized_return',name:'Tự ý xác nhận đơn hoàn khi chưa có hàng hoàn về · đền bù toàn bộ giá trị đơn hàng',points:20,fineAmount:null},
] as const;
app.get('/api/payroll/penalty-types',roles('admin','staff','manager'),asyncRoute(async(_req,res)=>res.json({types:penaltyTypes})));
app.get('/api/payroll/penalties',roles('admin','staff','manager'),asyncRoute(async(req,res)=>{
  const {month='',year='',userId=''}=req.query as Record<string,string>;if(!/^\d{1,2}$/.test(month)||!/^[0-9]{4}$/.test(year))return res.status(400).json({error:'Cần chọn kỳ lương hợp lệ.'});
  const period=`${year}-${month.padStart(2,'0')}-01`,isAdmin=req.session.user!.role==='admin',target=isAdmin?userId:req.session.user!.id,args:unknown[]=[period],scope=target?'AND p.user_id=$2':'';if(target)args.push(target);
  const {rows}=await pool.query(`SELECT p.id,p.user_id AS "userId",u.display_name AS "displayName",u.username,p.description,p.note,round(p.points)::int AS points,p.fine_amount_vnd AS "fineAmount",to_char(p.violation_date,'DD/MM/YY') AS "violationDate",to_char(p.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh','DD/MM/YY HH24:MI') AS "createdAt" FROM payroll_penalties p JOIN users u ON u.id=p.user_id WHERE p.period_start=$1::date ${scope} ORDER BY p.created_at DESC,p.violation_date DESC`,args);
  const totalsByEmployee=isAdmin?(await pool.query(`SELECT p.user_id AS "userId",u.display_name AS "displayName",sum(round(p.points))::int AS points,count(*)::int AS violations FROM payroll_penalties p JOIN users u ON u.id=p.user_id WHERE p.period_start=$1::date GROUP BY p.user_id,u.display_name ORDER BY u.display_name`,[period])).rows:[];
  res.json({penalties:rows,totalsByEmployee});
}));
app.post('/api/payroll/penalties',roles('admin'),asyncRoute(async(req,res)=>{
  const b=z.object({userId:z.string().uuid(),violationDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),typeKey:z.string(),note:z.string().trim().max(500).default(''),fineAmount:z.number().int().min(0).max(1000000000).optional(),compensationAmount:z.number().int().min(0).max(1000000000).default(0)}).safeParse(req.body);
  if(!b.success)return res.status(400).json({error:'Chọn nhân viên, lỗi vi phạm và ngày vi phạm hợp lệ.'});
  const p=b.data,type=penaltyTypes.find(t=>t.key===p.typeKey);if(!type)return res.status(400).json({error:'Loại vi phạm không hợp lệ.'});if(type.fineAmount===null&&(p.fineAmount===undefined||p.fineAmount<=0))return res.status(400).json({error:'Nhập số tiền đền bù do admin xác định.'});
  if(p.compensationAmount>0&&p.typeKey!=='wrong_package')return res.status(400).json({error:'Khoản đền bù đơn hàng chỉ áp dụng cho lỗi Gói sai / gói thiếu.'});
  const fineAmount=(type.fineAmount===null?p.fineAmount!:type.fineAmount)+p.compensationAmount,exists=await pool.query("SELECT id FROM users WHERE id=$1 AND role IN ('staff','manager') AND active=true AND resignation_pending=false",[p.userId]);if(!exists.rowCount)return res.status(404).json({error:'Không tìm thấy nhân viên.'});
  const {rows}=await pool.query(`INSERT INTO payroll_penalties(user_id,period_start,violation_date,description,note,points,fine_amount_vnd,created_by) VALUES($1,date_trunc('month',now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,$2::date,$3,$4,$5,$6,$7) RETURNING id`,[p.userId,p.violationDate,type.name,p.note,type.points,fineAmount,req.session.user!.id]);res.status(201).json({ok:true,id:rows[0].id});
}));
app.put('/api/payroll/penalties/:id/compensation',roles('admin'),asyncRoute(async(req,res)=>{
  const b=z.object({compensationAmount:z.number().int().min(0).max(1000000000)}).safeParse(req.body);
  if(!b.success)return res.status(400).json({error:'Số tiền đền bù phải là số nguyên không âm.'});
  const existing=await pool.query('SELECT description FROM payroll_penalties WHERE id=$1',[req.params.id]);
  if(!existing.rowCount)return res.status(404).json({error:'Không tìm thấy khoản phạt.'});
  const type=penaltyTypes.find(t=>t.key==='wrong_package'&&t.name===existing.rows[0].description);
  if(!type)return res.status(400).json({error:'Chỉ lỗi gói sai / gói thiếu có thể chỉnh tiền đền bù.'});
  const fineAmount=(type.fineAmount??0)+b.data.compensationAmount;
  await pool.query('UPDATE payroll_penalties SET fine_amount_vnd=$2 WHERE id=$1',[req.params.id,fineAmount]);
  res.json({ok:true,fineAmount,compensationAmount:b.data.compensationAmount});
}));
app.delete('/api/payroll/penalties/:id',roles('admin'),asyncRoute(async(req,res)=>{const {rowCount}=await pool.query('DELETE FROM payroll_penalties WHERE id=$1',[req.params.id]);if(!rowCount)return res.status(404).json({error:'Không tìm thấy khoản phạt.'});res.status(204).end()}));
app.put('/api/payroll/:userId',roles('admin'),asyncRoute(async(req,res)=>{
  const b=z.object({month:z.number().int().min(1).max(12),year:z.number().int().min(2020).max(2100),workShiftsOverride:z.number().int().min(0).max(100).nullable().default(null),baseOverride:z.number().int().nonnegative().nullable().default(null),completionRate:z.number().int().min(0).max(100).default(100),otherIncome:z.number().int().nonnegative().default(0),latePenalty:z.number().int().nonnegative().default(0),lossPenalty:z.number().int().nonnegative().default(0),insurance:z.number().int().nonnegative().default(0),advance:z.number().int().nonnegative().default(0),holdback:z.number().int().nonnegative().default(0),holdbackOverride:z.boolean().default(false)}).safeParse(req.body);
  if(!b.success)return res.status(400).json({error:'Các khoản lương phải là số không âm; tỷ lệ hoàn thành từ 0 đến 300%.'});
  const exists=await pool.query("SELECT id,resignation_pending AS pending,to_char(resignation_period_start,'YYYY-MM-DD') AS final_period FROM users WHERE id=$1 AND role IN ('staff','manager') AND active=true",[req.params.userId]);if(!exists.rowCount)return res.status(404).json({error:'Không tìm thấy nhân viên.'});const p=b.data;const period=`${p.year}-${String(p.month).padStart(2,'0')}-01`;if(exists.rows[0].pending&&exists.rows[0].final_period===period)return res.status(409).json({error:'Kỳ lương cuối đã được chốt và đang chờ nhân viên xác nhận.'});const salaryLock=await pool.query('SELECT locked FROM payroll_period_locks WHERE period_start=$1::date',[period]);if(salaryLock.rows[0]?.locked)return res.status(423).json({error:'Kỳ lương đã chốt. Nhập mật khẩu admin để mở khóa trước khi thay đổi.'});const storedCompletionRate=p.completionRate;
  await pool.query(`INSERT INTO payroll_adjustments(user_id,period_start,work_shifts_override,base_override_vnd,completion_rate,other_income_vnd,late_penalty_vnd,loss_penalty_vnd,insurance_vnd,advance_vnd,holdback_vnd,holdback_override) VALUES($1,$2::date,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(user_id,period_start) DO UPDATE SET work_shifts_override=EXCLUDED.work_shifts_override,base_override_vnd=EXCLUDED.base_override_vnd,completion_rate=EXCLUDED.completion_rate,other_income_vnd=EXCLUDED.other_income_vnd,late_penalty_vnd=EXCLUDED.late_penalty_vnd,loss_penalty_vnd=EXCLUDED.loss_penalty_vnd,insurance_vnd=EXCLUDED.insurance_vnd,advance_vnd=EXCLUDED.advance_vnd,holdback_vnd=EXCLUDED.holdback_vnd,holdback_override=payroll_adjustments.holdback_override OR EXCLUDED.holdback_override,updated_at=now()`,[req.params.userId,period,p.workShiftsOverride,p.baseOverride,storedCompletionRate,p.otherIncome,p.latePenalty,p.lossPenalty,p.insurance,p.advance,p.holdback,p.holdbackOverride]);res.json({ok:true});
}));
app.post('/api/tasks',roles('admin','manager'),asyncRoute(async(req,res)=>{
  const b=z.object({assigneeUserId:z.string().uuid(),workType:z.enum(['Việc ngày','Việc tuần','Đột xuất','Quay video']),title:z.string().trim().min(1).max(160),description:z.string().max(1000).default(''),penaltyPoints:z.number().int().min(0).max(100).default(1),deadline:z.string().regex(/^\d{4}-\d{2}-\d{2}$/)}).safeParse(req.body);
  if(!b.success)return res.status(400).json({error:'Vui lòng kiểm tra nhân viên, kiểu công việc, tên công việc và deadline.'});
  const check=await pool.query("SELECT id FROM users WHERE id=$1 AND active=true AND role IN ('staff','manager') AND ($2<>'manager' OR role='staff')",[b.data.assigneeUserId,req.session.user!.role]);
  if(!check.rowCount)return res.status(400).json({error:'Chỉ có thể giao việc cho nhân viên hoặc quản lý đang hoạt động.'});
  const client=await pool.connect();try{await client.query('BEGIN');const {rows}=await client.query(`INSERT INTO assigned_tasks(assignee_user_id,work_type,title,description,deadline,penalty_points,created_by) VALUES($1,$2,$3,$4,$5::date,$6,$7) RETURNING id,assignee_user_id AS "assigneeUserId",work_type AS "workType",title,description,penalty_points AS "penaltyPoints",to_char(deadline,'YYYY-MM-DD') AS deadline,completed_at AS "completedAt",review_note AS "reviewNote"`,[b.data.assigneeUserId,b.data.workType,b.data.title,b.data.description,b.data.deadline,b.data.penaltyPoints,req.session.user!.id]);await client.query(`INSERT INTO task_assignment_notifications(user_id,task_id,task_title,deadline) VALUES($1,$2,$3,$4::date)`,[b.data.assigneeUserId,rows[0].id,b.data.title,b.data.deadline]);await client.query('COMMIT');res.status(201).json({task:rows[0]})}catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}
}));
app.post('/api/tasks/bulk',roles('admin','manager'),asyncRoute(async(req,res)=>{
  const b=z.object({assigneeUserId:z.string().uuid(),workType:z.enum(['Việc ngày','Việc tuần','Đột xuất','Quay video']),deadline:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),tasks:z.array(z.object({title:z.string().trim().min(1).max(160),description:z.string().max(1000).default(''),penaltyPoints:z.number().int().min(0).max(100).default(1)})).min(1).max(100)}).safeParse(req.body);
  if(!b.success)return res.status(400).json({error:'Vui lòng kiểm tra nhân viên, kiểu công việc, deadline và tên các nhiệm vụ.'});
  const check=await pool.query("SELECT id FROM users WHERE id=$1 AND active=true AND role IN ('staff','manager') AND ($2<>'manager' OR role='staff')",[b.data.assigneeUserId,req.session.user!.role]);
  if(!check.rowCount)return res.status(400).json({error:'Chỉ có thể giao việc cho nhân viên hoặc quản lý đang hoạt động.'});
  const client=await pool.connect();try{await client.query('BEGIN');const created=[];for(const item of b.data.tasks){const {rows}=await client.query(`INSERT INTO assigned_tasks(assignee_user_id,work_type,title,description,deadline,penalty_points,created_by) VALUES($1,$2,$3,$4,$5::date,$6,$7) RETURNING id,assignee_user_id AS "assigneeUserId",work_type AS "workType",title,description,penalty_points AS "penaltyPoints",to_char(deadline,'YYYY-MM-DD') AS deadline,completed_at AS "completedAt"`,[b.data.assigneeUserId,b.data.workType,item.title,item.description,b.data.deadline,item.penaltyPoints,req.session.user!.id]);await client.query(`INSERT INTO task_assignment_notifications(user_id,task_id,task_title,deadline) VALUES($1,$2,$3,$4::date)`,[b.data.assigneeUserId,rows[0].id,item.title,b.data.deadline]);created.push(rows[0]);}await client.query('COMMIT');res.status(201).json({created:created.length,tasks:created})}catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}
}));
app.patch('/api/tasks/:id',roles('admin'),asyncRoute(async(req,res)=>{
  const b=z.object({title:z.string().trim().min(1).max(160),description:z.string().max(1000).default('')}).safeParse(req.body);
  if(!b.success)return res.status(400).json({error:'Tên công việc không được để trống; mô tả tối đa 1.000 ký tự.'});
  const client=await pool.connect();try{await client.query('BEGIN');const {rows}=await client.query(`UPDATE assigned_tasks SET title=$1,description=$2 WHERE id=$3 RETURNING id,title,description`,[b.data.title,b.data.description,req.params.id]);if(!rows.length){await client.query('ROLLBACK');return res.status(404).json({error:'Không tìm thấy công việc.'});}await client.query('UPDATE task_assignment_notifications SET task_title=$1 WHERE task_id=$2 AND read_at IS NULL',[b.data.title,req.params.id]);await client.query('COMMIT');res.json({task:rows[0]})}catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}
}));
app.patch('/api/tasks/:id/deadline',roles('admin'),asyncRoute(async(req,res)=>{
  const dateSchema=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v=>{const d=new Date(`${v}T00:00:00Z`);return !Number.isNaN(d.getTime())&&d.toISOString().slice(0,10)===v});
  const b=z.object({deadline:dateSchema}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Ngày gia hạn không hợp lệ.'});
  const client=await pool.connect();try{await client.query('BEGIN');const {rows}=await client.query(`UPDATE assigned_tasks SET deadline=$1::date WHERE id=$2 AND deadline<$1::date AND $1::date >= (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AND completed_at IS NULL AND completion_submitted_at IS NULL RETURNING id,assignee_user_id AS "assigneeUserId",title,to_char(deadline,'YYYY-MM-DD') AS deadline`,[b.data.deadline,req.params.id]);if(!rows.length){const exists=await client.query('SELECT id,completed_at,completion_submitted_at FROM assigned_tasks WHERE id=$1',[req.params.id]);await client.query('ROLLBACK');if(!exists.rows.length)return res.status(404).json({error:'Không tìm thấy công việc.'});return res.status(409).json({error:'Deadline mới phải từ hôm nay trở đi và sau deadline hiện tại; không thể gia hạn công việc đã hoàn thành hoặc đang chờ duyệt.'});}const task=rows[0];await client.query(`INSERT INTO task_assignment_notifications(user_id,task_id,task_title,deadline,event_type) VALUES($1,$2,$3,$4::date,'deadline_extended')`,[task.assigneeUserId,task.id,task.title,task.deadline]);await client.query('COMMIT');res.json({task})}catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}
}));
app.delete('/api/tasks/bulk',roles('admin'),asyncRoute(async(req,res)=>{
  const b=z.object({ids:z.array(z.string().uuid()).min(1).max(1000),adminPassword:z.string().min(1).max(128)}).safeParse(req.body);
  if(!b.success)return res.status(400).json({error:'Chọn công việc cần xóa và nhập mật khẩu Admin.'});
  const admin=(await pool.query('SELECT password_hash FROM users WHERE id=$1 AND role=\'admin\' AND active=true',[req.session.user!.id])).rows[0];if(!admin||!await bcrypt.compare(b.data.adminPassword,admin.password_hash))return res.status(403).json({error:'Mật khẩu Admin không đúng.'});
  const uniqueIds=[...new Set(b.data.ids)];
  const {rowCount}=await pool.query('DELETE FROM assigned_tasks WHERE id=ANY($1::uuid[])',[uniqueIds]);
  res.json({deleted:rowCount||0});
}));
app.patch('/api/tasks/:id/completion',asyncRoute(async(req,res)=>{
  if(!req.session.user)return res.status(401).json({error:'Vui lòng đăng nhập.'});
  if(req.session.user.role==='admin')return res.status(403).json({error:'Admin phê duyệt qua thao tác duyệt công việc.'});
  const b=z.object({completed:z.literal(true)}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Yêu cầu hoàn thành không hợp lệ.'});
  const {rows}=await pool.query(`UPDATE assigned_tasks SET completion_submitted_at=now() WHERE id=$1 AND assignee_user_id=$2 AND completed_at IS NULL AND completion_submitted_at IS NULL AND deadline >= (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date RETURNING id,completion_submitted_at AS "completionSubmittedAt",completed_at AS "completedAt"`,[req.params.id,req.session.user.id]);
  if(!rows[0])return res.status(409).json({error:'Không tìm thấy công việc của bạn, đã gửi chờ duyệt hoặc công việc đã quá deadline.'});
  res.json({task:rows[0]});
}));
app.patch('/api/tasks/:id/review',roles('admin','manager'),asyncRoute(async(req,res)=>{
  const b=z.object({approved:z.boolean(),note:z.string().max(1000).optional().default(''),imageData:z.string().max(1500000).optional(),imageContentType:z.enum(['image/jpeg','image/png','image/webp']).optional()}).refine(value=>Boolean(value.imageData)===Boolean(value.imageContentType),'Ảnh hoặc định dạng ảnh không hợp lệ.').safeParse(req.body);if(!b.success)return res.status(400).json({error:'Nội dung phản hồi không hợp lệ.'});

  let image:Buffer|null=null;let imageContentType:string|null=null;
  if(!b.data.approved&&b.data.imageData){const match=b.data.imageData.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/);if(!match||match[1]!==b.data.imageContentType)return res.status(400).json({error:'Ảnh đính kèm không hợp lệ.'});image=Buffer.from(match[2],'base64');imageContentType=match[1];if(!image.length||image.length>1024*1024)return res.status(413).json({error:'Ảnh tối đa 1 MB.'});const valid=imageContentType==='image/jpeg'?image[0]===0xff&&image[1]===0xd8&&image[2]===0xff:imageContentType==='image/png'?image.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):image.subarray(0,4).toString('ascii')==='RIFF'&&image.subarray(8,12).toString('ascii')==='WEBP';if(!valid)return res.status(415).json({error:'Nội dung tệp không đúng định dạng ảnh đã chọn.'});}
  const client=await pool.connect();let task:Record<string,unknown>|undefined;
  try{
    await client.query('BEGIN');
    const result=await client.query(`UPDATE assigned_tasks SET completed_at=CASE WHEN $1 THEN completion_submitted_at ELSE NULL END,completion_submitted_at=CASE WHEN $1 THEN completion_submitted_at ELSE NULL END,review_note=CASE WHEN $1 THEN NULL ELSE NULLIF(btrim($3),'') END,review_image=CASE WHEN $1 THEN NULL::bytea ELSE $4::bytea END,review_image_content_type=CASE WHEN $1 THEN NULL ELSE $5 END WHERE id=$2 AND completion_submitted_at IS NOT NULL AND completed_at IS NULL AND ($6::boolean OR lower(btrim(work_type)) IN ('daily','hàng ngày','hang ngay','việc ngày','việc hằng ngày','quay video') OR created_by=$7) RETURNING id,assignee_user_id,title,completion_submitted_at AS "completionSubmittedAt",completed_at AS "completedAt",review_note AS "reviewNote"`,[b.data.approved,req.params.id,b.data.note,image,imageContentType,req.session.user!.role==='admin',req.session.user!.id]);
    if(!result.rowCount){
      await client.query('ROLLBACK');
      const existing=await pool.query(`SELECT id,assignee_user_id,title,completion_submitted_at AS "completionSubmittedAt",completed_at AS "completedAt",review_note AS "reviewNote" FROM assigned_tasks WHERE id=$1`,[req.params.id]);
      if(b.data.approved&&existing.rows[0]?.completedAt){return res.json({task:existing.rows[0],alreadyApproved:true});}
      return res.status(409).json({error:'Công việc không còn yêu cầu duyệt.'});
    }
    task=result.rows[0];
    await client.query('COMMIT');
  }catch(error){
    await client.query('ROLLBACK');
    console.error('Task review state update failed',error);
    throw error;
  }finally{client.release();}
  // Approval/rejection is the primary action. Keep notification and pet rewards
  // outside its transaction so an auxiliary write cannot undo the admin decision.
  try{await pool.query(`INSERT INTO task_review_notifications(user_id,task_title,decision,review_note) VALUES($1,$2,$3,$4)`,[task!.assignee_user_id,task!.title,b.data.approved?'approved':'rejected',task!.reviewNote]);}
  catch(error){console.error('Task review notification could not be saved',error);}
  if(b.data.approved){try{await pool.query(`INSERT INTO pet_settings(user_id,food_count) VALUES($1,1) ON CONFLICT(user_id) DO UPDATE SET food_count=pet_settings.food_count+1,updated_at=now()`,[task!.assignee_user_id]);}catch(error){console.error('Task approval pet reward could not be saved',error);}}
  res.json({task});
}));
app.get('/api/tasks/:id/review-image',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
 const {rows}=await pool.query('SELECT assignee_user_id,created_by,work_type,review_image,review_image_content_type FROM assigned_tasks WHERE id=$1',[req.params.id]);if(!rows.length||!rows[0].review_image)return res.status(404).json({error:'Không tìm thấy ảnh.'});const actor=req.session.user!;const isDaily=['daily','hàng ngày','hang ngay','việc ngày','việc hằng ngày'].includes(String(rows[0].work_type).trim().toLocaleLowerCase('vi'));if(actor.role==='staff'&&rows[0].assignee_user_id!==actor.id||actor.role==='manager'&&rows[0].assignee_user_id!==actor.id&&rows[0].created_by!==actor.id&&!isDaily)return res.status(403).json({error:'Bạn không có quyền xem ảnh này.'});res.setHeader('Cache-Control','private, no-store');res.type(rows[0].review_image_content_type);res.send(rows[0].review_image);
}));
app.patch('/api/tasks/review-bulk',roles('admin','manager'),asyncRoute(async(req,res)=>{
  const b=z.object({ids:z.array(z.string().uuid()).min(1).max(1000)}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Chọn ít nhất một việc đang chờ phê duyệt.'});
  const actor=req.session.user!;const client=await pool.connect();try{await client.query('BEGIN');const changed=await client.query(`WITH approved AS (UPDATE assigned_tasks SET completed_at=completion_submitted_at WHERE id=ANY($1::uuid[]) AND completion_submitted_at IS NOT NULL AND completed_at IS NULL AND ($2::boolean OR lower(btrim(work_type)) IN ('daily','hàng ngày','hang ngay','việc ngày','việc hằng ngày','quay video') OR created_by=$3) RETURNING id,assignee_user_id,title),reward AS (INSERT INTO pet_settings(user_id,food_count) SELECT assignee_user_id,count(*)::int FROM approved GROUP BY assignee_user_id ON CONFLICT(user_id) DO UPDATE SET food_count=pet_settings.food_count+EXCLUDED.food_count,updated_at=now() RETURNING user_id) SELECT id,assignee_user_id AS "userId",title FROM approved`,[[...new Set(b.data.ids)],actor.role==='admin',actor.id]);for(const task of changed.rows)await client.query(`INSERT INTO task_review_notifications(user_id,task_title,decision) VALUES($1,$2,'approved')`,[task.userId,task.title]);await client.query('COMMIT');res.json({approved:changed.rowCount||0})}catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}
}));
app.delete('/api/tasks/:id',roles('admin'),asyncRoute(async(req,res)=>{
  const b=z.object({adminPassword:z.string().min(1).max(128)}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Vui lòng nhập mật khẩu Admin để xóa công việc.'});
  const admin=(await pool.query('SELECT password_hash FROM users WHERE id=$1 AND role=\'admin\' AND active=true',[req.session.user!.id])).rows[0];if(!admin||!await bcrypt.compare(b.data.adminPassword,admin.password_hash))return res.status(403).json({error:'Mật khẩu Admin không đúng.'});
  const {rowCount}=await pool.query('DELETE FROM assigned_tasks WHERE id=$1',[req.params.id]);
  if(!rowCount)return res.status(404).json({error:'Không tìm thấy công việc.'});res.status(204).end();
}));
app.get('/api/pet',asyncRoute(async(req,res)=>{
  if(!req.session.user)return res.status(401).json({error:'Vui lòng đăng nhập.'});const userId=req.session.user.id;
  const {rows}=await pool.query(`SELECT COALESCE(p.pet_type,'cat') AS "petType",COALESCE(p.food_count,0) AS "foodCount",(p.fed_date=(now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) AS "fedToday",count(t.id) FILTER(WHERE t.completed_at IS NOT NULL AND (t.completed_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date<=t.deadline)::int AS "onTimeTasks",count(t.id) FILTER(WHERE (t.completed_at IS NULL AND t.deadline<(now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) OR (t.completed_at IS NOT NULL AND (t.completed_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date>t.deadline))::int AS "lateTasks" FROM users u LEFT JOIN pet_settings p ON p.user_id=u.id LEFT JOIN assigned_tasks t ON t.assignee_user_id=u.id WHERE u.id=$1 GROUP BY p.pet_type,p.food_count,p.fed_date`,[userId]);const p=rows[0];const total=Number(p.onTimeTasks)+Number(p.lateTasks);const mood=total===0?'relaxed':Number(p.onTimeTasks)/total>=.5?'happy':'sad';res.json({pet:{...p,mood}});
}));
app.put('/api/pet',asyncRoute(async(req,res)=>{
  if(!req.session.user)return res.status(401).json({error:'Vui lòng đăng nhập.'});const b=z.object({petType:z.enum(['cat','dog','rabbit','panda','fox','frog','bear','unicorn'])}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Loại pet không hợp lệ.'});
  const {rows}=await pool.query('INSERT INTO pet_settings(user_id,pet_type) VALUES($1,$2) ON CONFLICT(user_id) DO UPDATE SET pet_type=EXCLUDED.pet_type,updated_at=now() RETURNING pet_type AS "petType",food_count AS "foodCount",fed_date AS "fedDate"',[req.session.user.id,b.data.petType]);res.json({pet:rows[0]});
}));
app.post('/api/pet/feed',asyncRoute(async(req,res)=>{
  if(!req.session.user)return res.status(401).json({error:'Vui lòng đăng nhập.'});const {rows}=await pool.query(`UPDATE pet_settings SET food_count=food_count-1,fed_date=(now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,updated_at=now() WHERE user_id=$1 AND food_count>0 AND (fed_date IS NULL OR fed_date<>(now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) RETURNING food_count AS "foodCount"`,[req.session.user.id]);if(!rows[0])return res.status(409).json({error:'Chưa có thức ăn hoặc hôm nay pet đã được ăn.'});res.json({pet:{...rows[0],excited:true}});
}));
app.get('/api/reminders',asyncRoute(async(req,res)=>{if(!req.session.user)return res.status(401).json({error:'Vui lòng đăng nhập.'});const u=req.session.user;const {rows}=await pool.query(`SELECT r.id,r.user_id AS "userId",u.username,u.display_name AS "displayName",r.title,r.description,r.created_at AS "createdAt" FROM daily_reminders r LEFT JOIN users u ON u.id=r.user_id WHERE r.active=true AND ($1='admin' OR r.user_id IS NULL OR r.user_id=$2) ORDER BY r.created_at DESC`,[u.role,u.id]);res.json({reminders:rows});}));
app.post('/api/reminders/claim',roles('staff','manager'),asyncRoute(async(req,res)=>{const b=z.object({slot:z.enum(['09','14'])}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Khung giờ nhắc việc không hợp lệ.'});const {rowCount}=await pool.query("INSERT INTO reminder_prompts(user_id,prompt_date,slot) VALUES($1,(now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,$2) ON CONFLICT(user_id,prompt_date,slot) DO NOTHING",[req.session.user!.id,b.data.slot]);res.json({shouldShow:Boolean(rowCount)});}));
app.post('/api/reminders',roles('admin'),asyncRoute(async(req,res)=>{const b=z.object({userIds:z.array(z.string().uuid()).max(200).default([]),title:z.string().trim().min(1).max(160),description:z.string().max(500).default('')}).safeParse(req.body);if(!b.success)return res.status(400).json({error:'Thông tin nhắc việc không hợp lệ.'});const client=await pool.connect();try{await client.query('BEGIN');let recipients:({id:string;displayName:string})[]=[];if(b.data.userIds.length){const result=await client.query("SELECT id,display_name AS \"displayName\" FROM users WHERE id=ANY($1::uuid[]) AND active=true AND role<>'admin'",[b.data.userIds]);if(result.rows.length!==new Set(b.data.userIds).size){await client.query('ROLLBACK');return res.status(400).json({error:'Danh sách nhân viên áp dụng không hợp lệ.'})}recipients=result.rows;}const rows=[];for(const recipient of recipients.length?recipients:[{id:null as unknown as string,displayName:''}]){const result=await client.query('INSERT INTO daily_reminders(user_id,title,description,created_by) VALUES($1,$2,$3,$4) RETURNING id,user_id AS "userId",title,description,created_at AS "createdAt"',[recipient.id,b.data.title,b.data.description,req.session.user!.id]);rows.push(result.rows[0]);}await client.query('COMMIT');res.status(201).json({reminders:rows});}catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}}));
app.delete('/api/reminders/:id',roles('admin'),asyncRoute(async(req,res)=>{const r=await pool.query('UPDATE daily_reminders SET active=false WHERE id=$1 AND active=true RETURNING id',[req.params.id]);if(!r.rowCount)return res.status(404).json({error:'Không tìm thấy nhắc việc.'});res.status(204).end();}));
const dealerReceivableNames=['Mai Linh','ONVIZ','Thành Nam'] as const;
const dealerReceivableSchema=z.object({
  dealer:z.enum(dealerReceivableNames),
  entryDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  description:z.string().trim().min(1).max(300),
  quantity:z.number().min(0).nullable().optional(),
  unitPrice:z.number().min(0).nullable().optional(),
  debitAmount:z.number().min(0),
  creditAmount:z.number().min(0)
}).superRefine((v,ctx)=>{
  if((v.quantity==null)!==(v.unitPrice==null))ctx.addIssue({code:z.ZodIssueCode.custom,message:'Số lượng và đơn giá cần nhập cùng nhau.',path:['quantity']});
  if(v.debitAmount>0&&v.creditAmount>0)ctx.addIssue({code:z.ZodIssueCode.custom,message:'Một dòng chỉ được ghi Nợ hoặc Có.',path:['creditAmount']});
  if(v.debitAmount===0&&v.creditAmount===0)ctx.addIssue({code:z.ZodIssueCode.custom,message:'Vui lòng nhập số phát sinh Nợ hoặc Có.',path:['debitAmount']});
});
app.get('/api/dealer-receivables',roles('admin'),asyncRoute(async(req,res)=>{
  const dealer=String(req.query.dealer||'');
  if(dealer&&!dealerReceivableNames.includes(dealer as typeof dealerReceivableNames[number]))return res.status(400).json({error:'Đại lý không hợp lệ.'});
  const args:unknown[]=[];let where='';
  if(dealer){args.push(dealer);where='WHERE dealer=$1'}
  const {rows}=await pool.query(`SELECT id,dealer,to_char(entry_date,'YYYY-MM-DD') AS "entryDate",description,quantity,unit_price AS "unitPrice",debit_amount AS "debitAmount",credit_amount AS "creditAmount",created_at AS "createdAt",SUM(debit_amount-credit_amount) OVER(PARTITION BY dealer ORDER BY entry_date,created_at,id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS balance FROM dealer_receivable_entries ${where} ORDER BY entry_date DESC,created_at DESC,id DESC`,args);
  const {rows:totals}=await pool.query('SELECT dealer,COALESCE(SUM(debit_amount-credit_amount),0) AS balance FROM dealer_receivable_entries GROUP BY dealer');
  res.json({entries:rows,balances:Object.fromEntries(dealerReceivableNames.map(name=>[name,Number(totals.find((row:{dealer:string})=>row.dealer===name)?.balance||0)]))});
}));
app.post('/api/dealer-receivables',roles('admin'),asyncRoute(async(req,res)=>{
  const b=dealerReceivableSchema.safeParse(req.body);if(!b.success)return res.status(400).json({error:b.error.issues[0]?.message||'Dữ liệu công nợ chưa hợp lệ.'});
  const v=b.data;const {rows}=await pool.query(`INSERT INTO dealer_receivable_entries(dealer,entry_date,description,quantity,unit_price,debit_amount,credit_amount,created_by) VALUES($1,$2::date,$3,$4,$5,$6,$7,$8) RETURNING id`,[v.dealer,v.entryDate,v.description,v.quantity??null,v.unitPrice??null,v.debitAmount,v.creditAmount,req.session.user!.id]);
  res.status(201).json({id:rows[0].id});
}));
app.patch('/api/dealer-receivables/:id',roles('admin'),asyncRoute(async(req,res)=>{
  const id=z.string().uuid().safeParse(req.params.id);const b=dealerReceivableSchema.safeParse(req.body);if(!id.success||!b.success)return res.status(400).json({error:b.success?'Mã dòng công nợ không hợp lệ.':b.error.issues[0]?.message||'Dữ liệu công nợ chưa hợp lệ.'});
  const v=b.data;const result=await pool.query(`UPDATE dealer_receivable_entries SET dealer=$1,entry_date=$2::date,description=$3,quantity=$4,unit_price=$5,debit_amount=$6,credit_amount=$7,updated_at=now() WHERE id=$8`,[v.dealer,v.entryDate,v.description,v.quantity??null,v.unitPrice??null,v.debitAmount,v.creditAmount,id.data]);
  if(!result.rowCount)return res.status(404).json({error:'Không tìm thấy dòng công nợ.'});res.json({ok:true});
}));
app.delete('/api/dealer-receivables/:id',roles('admin'),asyncRoute(async(req,res)=>{
  const id=z.string().uuid().safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Mã dòng công nợ không hợp lệ.'});
  const result=await pool.query('DELETE FROM dealer_receivable_entries WHERE id=$1',[id.data]);if(!result.rowCount)return res.status(404).json({error:'Không tìm thấy dòng công nợ.'});res.status(204).end();
}));
const warrantyDealers=['ONVIZ','An Camera','GOGA','Thành Nam','Mai Linh','Khác'] as const;
async function resolveInventorySkus(codes:string[]){
  const keys=[...new Set(codes.map(code=>code.trim().toLocaleLowerCase()))];
  const {rows}=await pool.query('SELECT sku,btrim(name) AS name FROM inventory_items WHERE lower(btrim(sku))=ANY($1::text[])',[keys]);
  return new Map<string,{sku:string;name:string}>(rows.map((row:{sku:string;name:string})=>[row.sku.trim().toLocaleLowerCase(),row]));
}
const orderComplaintSchema=z.object({orderCode:z.string().trim().max(100).default(''),trackingCode:z.string().trim().min(1).max(100),source:z.string().trim().max(300).default(''),products:z.array(z.string().trim().max(1000)).max(100).default([]),complaintDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),complaintType:z.enum(['Tráo hàng','Hoàn thiếu hàng','Thất lạc hàng','Hàng bể, vỡ']),warehouse:z.string().trim().max(200).default(''),complained:z.boolean().default(false),compensated:z.boolean().default(false),responsibleUserId:z.string().uuid().nullable().optional()});
const complaintAssignee=async(source:string)=>{const normalized=source.toLocaleLowerCase('vi');const username=normalized.includes('shopee')?'vanphuong':normalized.includes('tiktok')||normalized.includes('tik tok')||normalized.includes('laz')?'thuy nhien':normalized.includes('viettel')?'kieuthu':'';if(!username)return null;const {rows}=await pool.query("SELECT id FROM users WHERE active=true AND role IN ('staff','manager') AND (lower(username)=lower($1) OR lower(display_name) LIKE $2) ORDER BY CASE WHEN lower(username)=lower($1) THEN 0 ELSE 1 END LIMIT 1",[username,username==='vanphuong'?'%phương%':username==='kieuthu'?'%thư%':'%nhiên%']);return rows[0]?.id||null};
app.get('/api/order-complaints',roles('admin','manager','staff'),asyncRoute(async(_req,res)=>{
 const [cases,returns,users]=await Promise.all([
  pool.query(`SELECT c.id,c.order_code AS "orderCode",c.tracking_code AS "trackingCode",c.source,c.products,c.complaint_date AS "complaintDate",c.complaint_type AS "complaintType",c.warehouse,c.complained,c.compensated,c.approved_at AS "approvedAt",c.approved_by AS "approvedBy",c.responsible_user_id AS "responsibleUserId",u.display_name AS "responsibleName",c.created_at AS "createdAt" FROM order_complaint_cases c LEFT JOIN users u ON u.id=c.responsible_user_id ORDER BY c.complaint_date DESC,c.created_at DESC`),
  pool.query(`SELECT order_code AS "orderCode",tracking_code AS "trackingCode",source,products FROM return_reconciliation_orders ORDER BY imported_at DESC LIMIT 5000`),
  pool.query("SELECT id,display_name AS name FROM users WHERE active=true AND role IN ('staff','manager') ORDER BY display_name")
 ]);
 res.json({cases:cases.rows,orders:returns.rows,employees:users.rows});
}));
app.post('/api/order-complaints',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
 const parsed=orderComplaintSchema.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'Vui lòng nhập mã vận đơn, ngày, loại khiếu nại và thông tin hợp lệ.'});
 const d=parsed.data;const {rows:sourceRows}=await pool.query('SELECT order_code AS "orderCode",source,products FROM return_reconciliation_orders WHERE lower(tracking_code)=lower($1) LIMIT 1',[d.trackingCode]);
 const sourceOrder=sourceRows[0];const source=d.source||sourceOrder?.source||'';const assigned=d.responsibleUserId===undefined?await complaintAssignee(source):d.responsibleUserId;
 if(assigned){const valid=await pool.query("SELECT 1 FROM users WHERE id=$1 AND active=true AND role IN ('staff','manager')",[assigned]);if(!valid.rowCount)return res.status(400).json({error:'Nhân viên chịu trách nhiệm không hợp lệ.'})}
 const {rows}=await pool.query(`INSERT INTO order_complaint_cases(order_code,tracking_code,source,products,complaint_date,complaint_type,warehouse,complained,compensated,responsible_user_id,created_by)
 VALUES($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9,$10,$11)
 RETURNING id,order_code AS "orderCode",tracking_code AS "trackingCode",source,products,complaint_date AS "complaintDate",complaint_type AS "complaintType",warehouse,complained,compensated,responsible_user_id AS "responsibleUserId"`,
 [d.orderCode||sourceOrder?.orderCode||'',d.trackingCode.toUpperCase(),source,d.products.length?JSON.stringify(d.products):JSON.stringify(sourceOrder?.products||[]),d.complaintDate,d.complaintType,d.warehouse,d.complained,d.compensated,assigned,req.session.user!.id]);
 if(assigned)await pool.query(`INSERT INTO employee_order_notifications(user_id,source_type,source_id,title,description) VALUES($1,'complaint',$2,$3,$4) ON CONFLICT(user_id,source_type,source_id) DO NOTHING`,[assigned,rows[0].id,`Khiếu nại mới: ${rows[0].trackingCode}`,`${source||'Nguồn đơn chưa rõ'} · ${rows[0].complaintType} · Hạn xử lý sau 10 ngày`]);
 res.status(201).json({case:rows[0]});
}));
app.patch('/api/order-complaints/:id/status',roles('admin','staff','manager'),asyncRoute(async(req,res)=>{
 const id=z.string().uuid().safeParse(req.params.id);const body=z.object({complained:z.boolean(),compensated:z.boolean()}).safeParse(req.body);
 if(!id.success||!body.success)return res.status(400).json({error:'Trạng thái khiếu nại không hợp lệ.'});
 const actor=req.session.user!;const assignedUserId=actor.role==='admin'?null:actor.id;
 const {rows}=await pool.query(`UPDATE order_complaint_cases SET complained=$2,compensated=$3,updated_at=now() WHERE id=$1 AND approved_at IS NULL AND ($4::uuid IS NULL OR responsible_user_id=$4) RETURNING id,complained,compensated`,[id.data,body.data.complained,body.data.compensated,assignedUserId]);
 if(!rows.length){const existing=await pool.query('SELECT responsible_user_id AS "responsibleUserId",approved_at AS "approvedAt" FROM order_complaint_cases WHERE id=$1',[id.data]);if(!existing.rows.length)return res.status(404).json({error:'Không tìm thấy khiếu nại.'});if(existing.rows[0].approvedAt)return res.status(409).json({error:'Khiếu nại đã được admin duyệt hoàn thành.'});return res.status(403).json({error:'Chỉ nhân viên chịu trách nhiệm hoặc admin mới được cập nhật.'})}
 res.json({case:rows[0]});
}));
app.patch('/api/order-complaints/:id',roles('admin'),asyncRoute(async(req,res)=>{
 const id=z.string().uuid().safeParse(req.params.id);const parsed=orderComplaintSchema.safeParse(req.body);if(!id.success||!parsed.success)return res.status(400).json({error:'Thông tin khiếu nại không hợp lệ.'});
 const d=parsed.data;const assigned=d.responsibleUserId===undefined?await complaintAssignee(d.source):d.responsibleUserId;
 if(assigned){const valid=await pool.query("SELECT 1 FROM users WHERE id=$1 AND active=true AND role IN ('staff','manager')",[assigned]);if(!valid.rowCount)return res.status(400).json({error:'Nhân viên chịu trách nhiệm không hợp lệ.'})}
 const {rows}=await pool.query(`UPDATE order_complaint_cases SET order_code=$2,tracking_code=$3,source=$4,products=$5::jsonb,complaint_date=$6,complaint_type=$7,warehouse=$8,complained=$9,compensated=$10,responsible_user_id=$11,updated_at=now() WHERE id=$1
 RETURNING id,order_code AS "orderCode",tracking_code AS "trackingCode",source,products,complaint_date AS "complaintDate",complaint_type AS "complaintType",warehouse,complained,compensated,responsible_user_id AS "responsibleUserId"`,
 [id.data,d.orderCode,d.trackingCode.toUpperCase(),d.source,JSON.stringify(d.products),d.complaintDate,d.complaintType,d.warehouse,d.complained,d.compensated,assigned]);
 if(!rows.length)return res.status(404).json({error:'Không tìm thấy khiếu nại.'});res.json({case:rows[0]});
}));
app.patch('/api/order-complaints/:id/approve',roles('admin'),asyncRoute(async(req,res)=>{
 const id=z.string().uuid().safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Mã khiếu nại không hợp lệ.'});
 const {rows}=await pool.query(`UPDATE order_complaint_cases SET approved_at=now(),approved_by=$2,updated_at=now() WHERE id=$1 AND approved_at IS NULL RETURNING id,approved_at AS "approvedAt",approved_by AS "approvedBy"`,[id.data,req.session.user!.id]);
 if(!rows.length){const existing=await pool.query('SELECT id,approved_at AS "approvedAt" FROM order_complaint_cases WHERE id=$1',[id.data]);if(!existing.rows.length)return res.status(404).json({error:'Không tìm thấy khiếu nại.'});return res.status(409).json({error:'Khiếu nại này đã được duyệt hoàn thành.'})}
 await pool.query("UPDATE employee_order_notifications SET read_at=now() WHERE source_type='complaint_overdue' AND source_id=$1 AND read_at IS NULL",[id.data]);
 res.json({case:rows[0]});
}));
app.delete('/api/order-complaints/:id',roles('admin'),asyncRoute(async(req,res)=>{
 const id=z.string().uuid().safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Mã khiếu nại không hợp lệ.'});
 const result=await pool.query('DELETE FROM order_complaint_cases WHERE id=$1',[id.data]);if(!result.rowCount)return res.status(404).json({error:'Không tìm thấy khiếu nại.'});res.status(204).end();
}));
const returnOrderImportSchema=z.object({orders:z.array(z.object({orderCode:z.string().trim().min(1).max(100),trackingCode:z.string().trim().min(1).max(100),source:z.string().trim().min(1).max(300),products:z.array(z.string().trim().min(1).max(1000)).min(1).max(100)})).min(1).max(10000)});
app.delete('/api/return-reconciliation/orders',roles('admin'),asyncRoute(async(req,res)=>{
 const parsed=z.object({ids:z.array(z.string().uuid()).min(1).max(5000)}).safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'Vui lòng chọn ít nhất một đơn hoàn hợp lệ.'});
 const ids=[...new Set(parsed.data.ids)];const {rowCount}=await pool.query('DELETE FROM return_reconciliation_orders WHERE id=ANY($1::uuid[])',[ids]);res.json({deleted:rowCount||0});
}));
app.get('/api/return-reconciliation/orders',roles('admin','manager','staff'),asyncRoute(async(_req,res)=>{
 const {rows}=await pool.query(`SELECT id,order_code AS "orderCode",tracking_code AS "trackingCode",source,products,photo_sha256 AS "photoSha256",confirmed_at AS "confirmedAt" FROM return_reconciliation_orders ORDER BY (confirmed_at IS NULL) DESC,imported_at DESC,order_code`);
 const seenPhotoHashes=new Set<string>();
 for(const row of rows){if(row.confirmedAt&&!row.photoSha256){const photo=await pool.query('SELECT photo_data FROM return_reconciliation_orders WHERE id=$1',[row.id]);if(photo.rows[0]?.photo_data){const hash=createHash('sha256').update(photo.rows[0].photo_data).digest('hex');if(!seenPhotoHashes.has(hash)){try{await pool.query('UPDATE return_reconciliation_orders SET photo_sha256=$1 WHERE id=$2 AND photo_sha256 IS NULL',[hash,row.id])}catch(error){if((error as {code?:string}).code!=='23505')throw error}}row.photoSha256=hash;seenPhotoHashes.add(hash);}}else if(row.photoSha256)seenPhotoHashes.add(row.photoSha256);}
 res.json({orders:rows});
}));
app.post('/api/return-reconciliation/import',roles('admin','manager','staff'),asyncRoute(async(req,res)=>{
 const parsed=returnOrderImportSchema.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'Tệp cần có mã đơn hàng, mã vận đơn, nguồn đơn và sản phẩm hợp lệ.'});
 const unique=new Map<string,typeof parsed.data.orders[number]>();
 for(const order of parsed.data.orders){const key=order.trackingCode.trim().toUpperCase();const previous=unique.get(key);if(previous){if(previous.orderCode!==order.orderCode)return res.status(400).json({error:'Một mã vận đơn đang gắn với nhiều mã đơn hàng trong tệp.'});previous.products=[...new Set([...previous.products,...order.products])];}else unique.set(key,{...order,trackingCode:key,products:[...new Set(order.products)]});}
 const client=await pool.connect();try{await client.query('BEGIN');for(const order of unique.values())await client.query(`INSERT INTO return_reconciliation_orders(order_code,tracking_code,source,products,imported_by) VALUES($1,$2,$3,$4::jsonb,$5) ON CONFLICT(tracking_code) DO UPDATE SET order_code=EXCLUDED.order_code,source=EXCLUDED.source,products=EXCLUDED.products,updated_at=now()`,[order.orderCode,order.trackingCode,order.source,JSON.stringify(order.products),req.session.user!.id]);await client.query('COMMIT');res.json({imported:unique.size});}catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
}));
app.post('/api/return-reconciliation/orders/:id/confirm',roles('admin','manager','staff'),express.raw({type:()=>true,limit:'5mb'}),asyncRoute(async(req,res)=>{
 const id=z.string().uuid().safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Mã đơn không hợp lệ.'});
 const mime=req.get('content-type')?.split(';')[0].trim().toLowerCase()||'';if(!['image/jpeg','image/png','image/webp'].includes(mime))return res.status(415).json({error:'Chỉ nhận ảnh JPG, PNG hoặc WebP.'});
 const image=Buffer.isBuffer(req.body)?req.body:Buffer.alloc(0);if(!image.length)return res.status(400).json({error:'Vui lòng tải ảnh xác nhận.'});if(image.length>5*1024*1024)return res.status(413).json({error:'Ảnh tối đa 5 MB.'});const validImage=mime==='image/jpeg'?image[0]===0xff&&image[1]===0xd8&&image[2]===0xff:mime==='image/png'?image.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):image.subarray(0,4).toString('ascii')==='RIFF'&&image.subarray(8,12).toString('ascii')==='WEBP';if(!validImage)return res.status(415).json({error:'Nội dung tệp không đúng định dạng ảnh đã chọn.'});
 let fileName='anh-xac-nhan';try{fileName=decodeURIComponent(req.get('x-file-name')||fileName)}catch{}fileName=fileName.replace(/[\\/\\\\\u0000-\u001f]/g,'_').slice(0,180)||'anh-xac-nhan';
 const photoSha256=createHash('sha256').update(image).digest('hex');
 const hashes=await pool.query('SELECT photo_sha256 FROM return_reconciliation_orders WHERE confirmed_at IS NOT NULL AND photo_sha256 IS NOT NULL AND id<>$1',[id.data]);const usedHashes=new Set<string>(hashes.rows.map((row:{photo_sha256:string})=>row.photo_sha256));
 if(usedHashes.has(photoSha256))return res.status(409).json({error:'Ảnh này đã được dùng cho một đơn khác. Vui lòng chọn ảnh khác.'});
 const legacy=await pool.query('SELECT id,photo_data FROM return_reconciliation_orders WHERE confirmed_at IS NOT NULL AND photo_sha256 IS NULL AND id<>$1',[id.data]);
 for(const existing of legacy.rows){const hash=createHash('sha256').update(existing.photo_data).digest('hex');if(hash===photoSha256)return res.status(409).json({error:'Ảnh này đã được dùng cho một đơn khác. Vui lòng chọn ảnh khác.'});if(!usedHashes.has(hash)){try{await pool.query('UPDATE return_reconciliation_orders SET photo_sha256=$1 WHERE id=$2 AND photo_sha256 IS NULL',[hash,existing.id]);usedHashes.add(hash)}catch(error){if((error as {code?:string}).code==='23505')usedHashes.add(hash);else throw error}}}
 let rows:{id:string}[]=[];try{({rows}=await pool.query(`UPDATE return_reconciliation_orders SET confirmed_by=$1,confirmed_at=now(),photo_data=$2,photo_content_type=$3,photo_file_name=$4,photo_sha256=$5,updated_at=now() WHERE id=$6 AND confirmed_at IS NULL RETURNING id`,[req.session.user!.id,image,mime,fileName,photoSha256,id.data]));}catch(error){if((error as {code?:string}).code==='23505')return res.status(409).json({error:'Ảnh này đã được dùng cho một đơn khác. Vui lòng chọn ảnh khác.'});throw error}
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

