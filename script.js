const demoSignals = [
  {id:1,league:'لیگ برتر انگلیس',home:'آرسنال',away:'چلسی',market:'1X2',marketName:'نتیجه مسابقه',pick:'برد آرسنال',score:87,probability:68,quality:91,time:'امروز • ۲۰:۳۰'},
  {id:2,league:'لالیگا اسپانیا',home:'رئال مادرید',away:'سویا',market:'Goals',marketName:'مجموع گل',pick:'بالای ۲.۵ گل',score:83,probability:72,quality:88,time:'امروز • ۲۲:۰۰'},
  {id:3,league:'سری آ ایتالیا',home:'اینتر',away:'میلان',market:'BTTS',marketName:'هر دو تیم گل می‌زنند',pick:'بله',score:79,probability:64,quality:84,time:'فردا • ۲۱:۰۰'},
  {id:4,league:'بوندسلیگا آلمان',home:'بایرن مونیخ',away:'دورتموند',market:'Corners',marketName:'مجموع کرنر',pick:'بالای ۸.۵ کرنر',score:74,probability:61,quality:82,time:'فردا • ۲۰:۰۰'}
];
const $ = (s) => document.querySelector(s);
const fa = (n) => new Intl.NumberFormat('fa-IR').format(n);
function renderSignals(){
  const query = $('#searchInput').value.trim().toLocaleLowerCase('fa');
  const market = $('#marketFilter').value;
  const filtered = demoSignals.filter(s => (market==='all'||s.market===market) && `${s.home} ${s.away} ${s.league}`.toLocaleLowerCase('fa').includes(query));
  $('#signalList').innerHTML = filtered.length ? filtered.map(s => `
    <article class="signal-card">
      <div class="signal-top"><span class="league">${s.league} · ${s.marketName}</span><span class="score">${fa(s.score)} / ۱۰۰</span></div>
      <div class="teams"><span class="team">${s.home}</span><span class="vs">VS</span><span class="team">${s.away}</span></div>
      <div class="prediction"><span>پیشنهاد مدل</span><b>${s.pick}</b></div>
      <div class="signal-bottom"><span>احتمال مدل: ${fa(s.probability)}٪</span><span class="quality">کیفیت داده: ${fa(s.quality)}٪</span></div>
      <div class="signal-bottom"><span>${s.time}</span><span>ضریب: ناموجود</span></div>
    </article>`).join('') : '<div class="empty">موردی با این فیلتر پیدا نشد.</div>';
}
function setTheme(theme){document.documentElement.dataset.theme=theme;document.querySelector('meta[name="theme-color"]').content=theme==='blue'?'#050c19':'#06110d';}
function autoTheme(){const now=new Date();const tehran=new Date(now.toLocaleString('en-US',{timeZone:'Asia/Tehran'}));const h=tehran.getHours();return h>=7&&h<21?'green':'blue';}
setTheme(autoTheme());
$('#themeButton').addEventListener('click',()=>setTheme(document.documentElement.dataset.theme==='green'?'blue':'green'));
$('#searchInput').addEventListener('input',renderSignals);$('#marketFilter').addEventListener('change',renderSignals);
$('#moreButton').addEventListener('click',()=>showToast('بخش‌های تاریخچه، تنظیمات و مرکز اسکن در مراحل بعدی فعال می‌شوند.'));
$('#menuButton').addEventListener('click',()=>showToast('منوی تکمیلی در نسخه بعدی اضافه می‌شود.'));
function showToast(message){const el=$('#toast');el.textContent=message;el.classList.add('show');clearTimeout(window.toastTimer);window.toastTimer=setTimeout(()=>el.classList.remove('show'),2600);}
$('#activeCount').textContent=fa(demoSignals.length);$('#bestScore').textContent=fa(Math.max(...demoSignals.map(s=>s.score)));$('#matchCount').textContent=fa(demoSignals.length);renderSignals();
