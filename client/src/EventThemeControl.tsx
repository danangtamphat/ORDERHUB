import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { CalendarDays, Check, Palette, X } from 'lucide-react';

type ThemeKey='default'|'tet'|'women_day'|'liberation'|'children_day'|'national_day'|'sale_99'|'sale_1010'|'vietnam_women'|'sale_1111'|'black_friday'|'sale_1212'|'christmas'|'new_year';
type ThemeMode='auto'|'manual';
type ThemeSettings={mode:ThemeMode;themeKey:ThemeKey};
type ThemeOption={key:ThemeKey;name:string;event:string;color:string;accent:string;period:string};
const themes:ThemeOption[]=[
 {key:'default',name:'Mặc định',event:'Giao diện OrderHub',color:'#315ce8',accent:'#7452e9',period:'Dùng ngoài thời gian sự kiện'},
 {key:'tet',name:'Tết Nguyên Đán',event:'Tết Việt Nam',color:'#b51f2e',accent:'#efad36',period:'Tự động ±7 ngày quanh mùng 1 Tết (âm lịch Việt Nam)'},
 {key:'women_day',name:'Quốc tế Phụ nữ',event:'8/3',color:'#bd3a83',accent:'#7042bd',period:'06/03 – 09/03 hằng năm'},
 {key:'liberation',name:'30/4 – 1/5',event:'Ngày Thống nhất & Quốc tế Lao động',color:'#c83435',accent:'#e5a52d',period:'27/04 – 03/05 hằng năm'},
 {key:'children_day',name:'Ngày Quốc tế Thiếu nhi',event:'1/6',color:'#1689ae',accent:'#ed7255',period:'30/05 – 02/06 hằng năm'},
 {key:'sale_99',name:'Siêu sale 9/9',event:'Ngày đôi 9/9',color:'#ea4c55',accent:'#ff8b28',period:'08/09 – 10/09 hằng năm'},
 {key:'national_day',name:'Quốc khánh Việt Nam',event:'2/9',color:'#ba2838',accent:'#e8a932',period:'30/08 – 03/09 hằng năm'},
 {key:'sale_1010',name:'Siêu sale 10/10',event:'Ngày đôi 10/10',color:'#de5135',accent:'#f0ae2d',period:'09/10 – 11/10 hằng năm'},
 {key:'vietnam_women',name:'Phụ nữ Việt Nam',event:'20/10',color:'#bd385e',accent:'#f1914d',period:'18/10 – 22/10 hằng năm'},
 {key:'sale_1111',name:'Siêu sale 11/11',event:'Ngày đôi 11/11',color:'#df442b',accent:'#f69b22',period:'10/11 – 12/11 hằng năm'},
 {key:'black_friday',name:'Black Friday',event:'Thứ Sáu đen tối',color:'#202636',accent:'#d2a735',period:'Từ thứ Năm đến Chủ nhật, quanh thứ Sáu cuối tháng 11'},
 {key:'sale_1212',name:'Siêu sale 12/12',event:'Ngày đôi 12/12',color:'#6043c8',accent:'#df4e93',period:'11/12 – 13/12 hằng năm'},
 {key:'christmas',name:'Giáng sinh',event:'Christmas',color:'#176849',accent:'#d9484b',period:'20/12 – 26/12 hằng năm'},
 {key:'new_year',name:'Năm mới',event:'Chào năm mới',color:'#3158ad',accent:'#8a58d6',period:'29/12 – 02/01 hằng năm'}
];
const themeArt:Partial<Record<ThemeKey,[string,string]>>={
 tet:['🌸 🏮','🧧 ✨'],women_day:['🌷 💐','💝 🦋'],liberation:['🇻🇳 ⭐','🎖️ 🇻🇳'],children_day:['🎈 🧸','🎉 🪁'],sale_99:['🛍️ 🏷️','🔥 💸'],national_day:['🇻🇳 ⭐','🟥 ⭐'],sale_1010:['🛍️ 🏷️','🔥 💸'],vietnam_women:['🌹 👩‍🦰','💐 💝'],sale_1111:['🛒 🏷️','🔥 💸'],black_friday:['🏷️ ⚡','🛍️ 💥'],sale_1212:['🛍️ 💜','🏷️ ✨'],christmas:['🎅🏻 ❄️','🦌 🎄']
};
const tetDay:Record<number,string>={2026:'2026-02-17',2027:'2027-02-06',2028:'2028-01-26',2029:'2029-02-13',2030:'2030-02-02',2031:'2031-01-23',2032:'2032-02-11',2033:'2033-01-31',2034:'2034-02-19',2035:'2035-02-08',2036:'2036-01-28',2037:'2037-02-15',2038:'2038-02-04',2039:'2039-01-24',2040:'2040-02-12',2041:'2041-02-01',2042:'2042-01-22',2043:'2043-02-10',2044:'2044-01-30',2045:'2045-02-17'};
const vietnamToday=()=>{const p=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Ho_Chi_Minh',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date());const get=(k:string)=>p.find(x=>x.type===k)?.value||'00';return get('year')+'-'+get('month')+'-'+get('day')};
const inWindow=(md:string,start:string,end:string)=>md>=start&&md<=end;
function autoTheme(date:string):ThemeKey{
 const year=Number(date.slice(0,4)),md=date.slice(5),stamp=Date.parse(date+'T12:00:00Z'),tet=tetDay[year];
 if(tet&&Math.abs(stamp-Date.parse(tet+'T12:00:00Z'))<=7*86400000)return 'tet';
 if(inWindow(md,'03-06','03-09'))return 'women_day';
 if(inWindow(md,'04-27','05-03'))return 'liberation';
 if(inWindow(md,'05-30','06-02'))return 'children_day';
 if(inWindow(md,'09-08','09-10'))return 'sale_99';
 if(inWindow(md,'08-30','09-03'))return 'national_day';
 if(inWindow(md,'10-09','10-11'))return 'sale_1010';
 if(inWindow(md,'10-18','10-22'))return 'vietnam_women';
 if(inWindow(md,'11-10','11-12'))return 'sale_1111';
 const lastFriday=new Date(Date.UTC(year,11,0));while(lastFriday.getUTCDay()!==5)lastFriday.setUTCDate(lastFriday.getUTCDate()-1);
 const blackFriday=Date.UTC(year,10,lastFriday.getUTCDate()),difference=(stamp-blackFriday)/86400000;
 if(difference>=-1&&difference<=2)return 'black_friday';
 if(inWindow(md,'12-11','12-13'))return 'sale_1212';
 if(inWindow(md,'12-20','12-26'))return 'christmas';
 if(md>='12-29'||md<='01-02')return 'new_year';
 return 'default';
}
async function request<T>(method:'GET'|'PUT',body?:ThemeSettings):Promise<T>{
 const response=await fetch('/api/site-theme',{method,credentials:'include',headers:{'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
 if(!response.ok){const result=await response.json().catch(()=>({}));throw new Error(result.error||'Không thể lưu giao diện sự kiện.')}
 return response.json() as Promise<T>;
}

export default function EventThemeControl({admin,onError,onNotice}:{admin:boolean;onError:(message:string)=>void;onNotice:(message:string)=>void}){
 const [settings,setSettings]=useState<ThemeSettings>({mode:'auto',themeKey:'default'}),[today,setToday]=useState(vietnamToday),[open,setOpen]=useState(false),[busy,setBusy]=useState(false);
 const [headerTarget,setHeaderTarget]=useState<HTMLElement|null>(null);
 const activeKey=settings.mode==='manual'?settings.themeKey:autoTheme(today),activeTheme=themes.find(t=>t.key===activeKey)||themes[0];
 useEffect(()=>{let live=true;const load=()=>request<ThemeSettings>('GET').then(next=>{if(live&&next?.mode&&next?.themeKey)setSettings(next)}).catch(()=>{});void load();const poll=window.setInterval(()=>{setToday(vietnamToday());void load()},30000);return()=>{live=false;window.clearInterval(poll)}},[]);
 useEffect(()=>{const frame=window.requestAnimationFrame(()=>{const target=document.querySelector('.brand-header');if(target instanceof HTMLElement)setHeaderTarget(target)});return()=>window.cancelAnimationFrame(frame)},[]);
 useEffect(()=>{document.body.dataset.siteTheme=activeKey;return()=>{delete document.body.dataset.siteTheme}},[activeKey]);
 useEffect(()=>{if(!open)return;const prior=document.body.style.overflow;document.body.style.overflow='hidden';return()=>{document.body.style.overflow=prior}},[open]);
 const save=async(next:ThemeSettings)=>{setBusy(true);try{const saved=await request<ThemeSettings>('PUT',next);setSettings(saved);onNotice(saved.mode==='auto'?'Đã bật giao diện tự đổi theo lịch sự kiện.':`Đã chọn giao diện ${themes.find(t=>t.key===saved.themeKey)?.name||saved.themeKey} cho toàn hệ thống.`)}catch(e){onError((e as Error).message)}finally{setBusy(false)}};
 return <>
  {headerTarget&&(themeArt[activeKey]||activeKey==='new_year')&&createPortal(<div className={`event-art event-art-${activeKey}`} aria-hidden="true">{activeKey==='christmas'?<img className="event-art-image" src="/event-art/christmas-banner.svg" alt=""/>:activeKey==='new_year'?<img className="event-art-image" src="/event-art/new-year-2027.png" alt=""/>:<><span>{themeArt[activeKey]?.[0]}</span><span>{themeArt[activeKey]?.[1]}</span></>}</div>,headerTarget)}
  {admin&&<button type="button" className="header-password event-theme-trigger" onClick={()=>setOpen(true)} title={`Theme hiện tại: ${activeTheme.name}`}><Palette size={14}/> Giao diện</button>}
  {admin&&open&&createPortal(<div className="event-theme-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget)setOpen(false)}}><section className="event-theme-dialog" role="dialog" aria-modal="true" aria-labelledby="event-theme-title">
   <header className="event-theme-heading"><div><span className="eyebrow dark"><CalendarDays size={13}/> GIAO DIỆN THEO SỰ KIỆN</span><h2 id="event-theme-title">Chọn theme website</h2><p>Áp dụng đồng bộ cho admin, quản lý và nhân viên.</p></div><button type="button" className="event-theme-close" onClick={()=>setOpen(false)} aria-label="Đóng"><X size={20}/></button></header>
   <div className="event-theme-mode-row"><button type="button" disabled={busy} className={settings.mode==='auto'?'selected':''} onClick={()=>void save({...settings,mode:'auto'})}><CalendarDays size={16}/><span><b>Tự động theo lịch</b><small>Đổi theo sự kiện và ngày sale</small></span>{settings.mode==='auto'&&<Check size={16}/>}</button><button type="button" disabled={busy} className={settings.mode==='manual'?'selected':''} onClick={()=>void save({mode:'manual',themeKey:activeKey})}><Palette size={16}/><span><b>Admin chọn thủ công</b><small>Giữ theme đã chọn cho đến khi đổi</small></span>{settings.mode==='manual'&&<Check size={16}/>}</button></div>
   <div className="event-theme-active"><span>ĐANG HIỂN THỊ {settings.mode==='auto'?'· TỰ ĐỘNG':'· THỦ CÔNG'}</span><strong><i style={{background:activeTheme.color}}/>{activeTheme.name}</strong><small>{settings.mode==='auto'?activeTheme.period:`Được chọn thủ công · ${today.split('-').reverse().join('/')}`}</small></div>
   <h3 className="event-theme-list-title">{settings.mode==='auto'?'Xem các theme và lịch tự đổi':'Chọn theme áp dụng'}</h3>
   <div className="event-theme-options">{themes.map(theme=><button type="button" key={theme.key} disabled={busy} className={activeKey===theme.key?'current':''} onClick={()=>void save({mode:'manual',themeKey:theme.key})}><span className="event-theme-swatch" style={{background:`linear-gradient(135deg,${theme.color},${theme.accent})`}}/><span className="event-theme-option-copy"><b>{theme.name}</b><small>{theme.period}</small></span>{activeKey===theme.key&&<Check size={17}/>}</button>)}</div>
   <footer className="event-theme-footer"><small>Ngày hiện tại tại Việt Nam: {today.split('-').reverse().join('/')} · Lựa chọn tự động được đồng bộ cho mọi tài khoản.</small><button type="button" className="btn-secondary" onClick={()=>setOpen(false)}>Đóng</button></footer>
  </section></div>,document.body)}
 </>;
}
