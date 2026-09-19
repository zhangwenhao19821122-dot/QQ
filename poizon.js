export default {
  async fetch(request) {
    try {
      const MIRROR_ORIGIN = "https://www.poizon-com.workers.dev";
      const OLD_ORIGIN = "https://www.poizon.com";
      const REDIRECT_URL = "https://jiuxiao.neocities.org/POIZONVIP";
      const SALESMARTLY_SCRIPT = "https://plugin-code.salesmartly.com/js/project_830754_862102_1789641649.js";
      const PROXY_PREFIX = "/__proxy__/";
      const SP_BASE = "https://www.smart-poizon.cc";
      const SP_TOKEN = "c47b2da710744780bccd2224cb31add4";
      const TIMEOUT = 15000;

      const SP_HEADERS = {
        "accept": "application/json, text/plain, */*",
        "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
        "origin": SP_BASE,
        "referer": SP_BASE + "/",
        "x-requested-with": "XMLHttpRequest",
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"
      };

      const url = new URL(request.url);
      const pathname = url.pathname;

      if (pathname.indexOf('sgpstone') > -1 || pathname.indexOf('sgp.js') > -1 || pathname.indexOf('_security') > -1) {
        return new Response("// disabled", { status: 200, headers: { "Content-Type": "application/javascript", "Access-Control-Allow-Origin": "*" } });
      }
      if (pathname === "/service-worker.js" || pathname.endsWith("/service-worker.js") || pathname === "/sw.js") {
        return new Response("// disabled", { status: 200, headers: { "Content-Type": "application/javascript" } });
      }
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "*",
          "Access-Control-Max-Age": "86400"
        }});
      }

      /* SP 商品接口 */
      if (pathname === "/api/sp/products") {
        const pageNum = url.searchParams.get("pageNum") || "1";
        const pageSize = url.searchParams.get("pageSize") || "24";
        const apiUrl = SP_BASE + "/wap/api/sellerGoods!recommend_new.action?type=0&pageSize=" + pageSize + "&pageNum=" + pageNum + "&lang=zh&token=" + SP_TOKEN;
        return proxyPost(apiUrl, SP_HEADERS, TIMEOUT);
      }
      if (pathname === "/api/sp/detail") {
        const sid = url.searchParams.get("sellerGoodsId") || url.searchParams.get("id");
        if (!sid) return jsonResponse({ error: "Missing id" }, 400);
        const apiUrl = SP_BASE + "/wap/api/sellerGoods!info.action?sellerGoodsId=" + encodeURIComponent(sid) + "&lang=zh&token=" + SP_TOKEN;
        return proxyPost(apiUrl, SP_HEADERS, TIMEOUT);
      }

      /* 通用代理 */
      if (pathname.startsWith(PROXY_PREFIX)) {
        const rest = pathname.slice(PROXY_PREFIX.length);
        const si = rest.indexOf("/");
        if (si === -1) return new Response("Bad proxy path", { status: 400 });
        const targetHost = rest.slice(0, si);
        const targetPath = rest.slice(si);
        const targetUrl = "https://" + targetHost + targetPath + url.search;
        const headers = new Headers(request.headers);
        ["host", "cf-connecting-ip", "cf-connecting-ipv6", "cf-ipcountry", "cf-ray", "cf-visitor", "x-forwarded-proto", "x-real-ip"].forEach(function (h) { headers.delete(h); });
        const init = { method: request.method, headers: headers, redirect: "manual" };
        if (request.method !== "GET" && request.method !== "HEAD") init.body = request.body;
        let ar;
        try { ar = await fetchWithTimeout(targetUrl, init, TIMEOUT); }
        catch (e) { return new Response("Proxy error: " + e.message, { status: 502 }); }
        const nr = new Response(ar.body, ar);
        nr.headers.set("Access-Control-Allow-Origin", "*");
        nr.headers.delete("Content-Security-Policy");
        nr.headers.delete("Content-Security-Policy-Report-Only");
        nr.headers.delete("X-Frame-Options");
        return nr;
      }

      /* POIZON 主镜像 */
      const proxyUrl = new URL(OLD_ORIGIN + url.pathname + url.search);
      const headers = new Headers(request.headers);
      ["host", "cf-connecting-ip", "cf-connecting-ipv6", "cf-ipcountry", "cf-ray", "cf-visitor", "x-forwarded-proto", "x-real-ip", "accept-encoding"].forEach(function (h) { headers.delete(h); });
      const init = { method: request.method, headers: headers, redirect: "manual" };
      if (request.method !== "GET" && request.method !== "HEAD") init.body = request.body;

      let response;
      try { response = await fetchWithTimeout(proxyUrl.toString(), init, TIMEOUT); }
      catch (e) { return new Response("Proxy error: " + e.message, { status: 502 }); }
      if (!response) return new Response("Upstream returned nothing", { status: 502 });

      if (response.status >= 300 && response.status < 400) {
        const loc = response.headers.get("Location");
        if (loc) {
          const h = new Headers(response.headers);
          h.set("Location", rewriteLocation(loc, OLD_ORIGIN, MIRROR_ORIGIN, PROXY_PREFIX));
          h.delete("Content-Length");
          return new Response(null, { status: response.status, headers: h });
        }
      }

      const newResponse = new Response(response.body, response);
      ["Content-Security-Policy", "Content-Security-Policy-Report-Only", "X-Frame-Options", "Content-Length", "Content-Encoding", "ETag", "Last-Modified"].forEach(function (h) { newResponse.headers.delete(h); });
      newResponse.headers.set("Access-Control-Allow-Origin", "*");

      const ct = newResponse.headers.get("Content-Type") || "";
      if (ct.includes("text/html")) {
        const headScript = buildApp(MIRROR_ORIGIN, PROXY_PREFIX, REDIRECT_URL, SP_BASE);
        const rewriter = new HTMLRewriter()
          .on("a", new AttrRewriter("href", OLD_ORIGIN, MIRROR_ORIGIN, PROXY_PREFIX))
          .on("area", new AttrRewriter("href", OLD_ORIGIN, MIRROR_ORIGIN, PROXY_PREFIX))
          .on("img", new AttrRewriter("src", OLD_ORIGIN, MIRROR_ORIGIN, PROXY_PREFIX))
          .on("script", new AttrRewriter("src", OLD_ORIGIN, MIRROR_ORIGIN, PROXY_PREFIX))
          .on("link", new AttrRewriter("href", OLD_ORIGIN, MIRROR_ORIGIN, PROXY_PREFIX))
          .on("source", new AttrRewriter("src", OLD_ORIGIN, MIRROR_ORIGIN, PROXY_PREFIX))
          .on("video", new AttrRewriter("src", OLD_ORIGIN, MIRROR_ORIGIN, PROXY_PREFIX))
          .on("audio", new AttrRewriter("src", OLD_ORIGIN, MIRROR_ORIGIN, PROXY_PREFIX))
          .on("iframe", new AttrRewriter("src", OLD_ORIGIN, MIRROR_ORIGIN, PROXY_PREFIX))
          .on("form", new AttrRewriter("action", OLD_ORIGIN, MIRROR_ORIGIN, PROXY_PREFIX))
          .on("head", { element(el) { el.prepend(headScript, { html: true }); } })
          .on("body", { element(el) { el.append('<script src="' + SALESMARTLY_SCRIPT + '" crossorigin="anonymous" async></script>', { html: true }); } });
        return rewriter.transform(newResponse) || newResponse;
      }

      return newResponse;

    } catch (err) {
      return new Response("Worker Exception: " + err.message, { status: 500 });
    }
  }
};

/* ============================ 工具函数 ============================ */

async function fetchWithTimeout(url, init, timeout) {
  const ctrl = new AbortController();
  const timer = setTimeout(function () { ctrl.abort(); }, timeout);
  try {
    return await fetch(url, Object.assign({}, init, { signal: ctrl.signal }));
  } finally {
    clearTimeout(timer);
  }
}

function safeJsonResponse(text, status) {
  if (text && text.trim().charAt(0) === '<') {
    return new Response(JSON.stringify({
      code: '1',
      msg: '上游返回 HTML',
      preview: text.slice(0, 300).replace(/\s+/g, ' ')
    }), {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" }
    });
  }
  return new Response(text, {
    status: status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "public, max-age=120"
    }
  });
}

async function proxyPost(apiUrl, baseHeaders, timeout) {
  try {
    const r = await fetchWithTimeout(apiUrl, {
      method: "POST",
      headers: Object.assign({}, baseHeaders, { "Content-Type": "application/x-www-form-urlencoded" })
    }, timeout);
    const text = await r.text();
    return safeJsonResponse(text, r.status);
  } catch (e) {
    return new Response(JSON.stringify({ code: '1', msg: e.message, data: [] }), {
      status: 502,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }
    });
  }
}

function rewriteLocation(loc, OLD_ORIGIN, MIRROR_ORIGIN, PROXY_PREFIX) {
  if (!loc) return loc;
  try {
    const abs = new URL(loc, OLD_ORIGIN);
    const h = abs.hostname.toLowerCase();
    if (/^(www\.)?poizon\.com$/.test(h)) return MIRROR_ORIGIN + abs.pathname + abs.search + abs.hash;
    if (/(^|\.)(dewu|poizon)\.com$/.test(h)) return MIRROR_ORIGIN + PROXY_PREFIX + abs.hostname + abs.pathname + abs.search + abs.hash;
    return loc;
  } catch (e) { return loc; }
}

function jsonResponse(obj, status) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } });
}

/* ============================ 前端注入 ============================ */

function buildApp(MIRROR, PROXY, REDIRECT, SP_BASE) {
  return `
<script>
(function(){
"use strict";
var MIRROR=${JSON.stringify(MIRROR)}, PROXY=${JSON.stringify(PROXY)}, REDIRECT=${JSON.stringify(REDIRECT)}, SP_BASE=${JSON.stringify(SP_BASE)};

/* =========================================================
   一、登录 / 注册 / 商家入驻 按钮拦截 → 跳转 REDIRECT_URL
   ========================================================= */
var AUTH_EXACT = [
  '登入','登录','註冊','注册','立即登录','立即注册','登录/注册','登录 / 注册','登入/註冊','登入 / 註冊',
  'Sign in','Sign In','Sign up','Sign Up','Log in','Log In','Login','Register','Sign In / Sign Up',
  '商家入驻','商家入駐','个人入驻','企业入驻','卖家入驻','賣家入駐','成为卖家','成为賣家',
  '联系招商顾问','招商入驻','招商入駐','开始销售','开始銷售','入驻','入駐','立即入驻'
];
var AUTH_SHORT = [
  '登入','登录','註冊','注册','Sign in','Login','Register',
  '商家入驻','商家入駐','个人入驻','企业入驻','卖家入驻','賣家入駐',
  '成为卖家','成为賣家','联系招商顾问','招商','入驻','入駐'
];
var AUTH_LABELS = [
  'sign in','sign-in','signin','log in','log-in','login',
  'sign up','sign-up','signup','register',
  '个人入驻','企业入驻','商家入驻','卖家','seller','merchant'
];
var AUTH_PATHS = [
  '/login','/signin','/sign-in','/signup','/sign-up','/register',
  '/seller/register','/merchant','/join','/business','/seller-join','/cooperation'
];

var _lastFire = 0;
function forceRedirect(){
  var now = Date.now();
  if (now - _lastFire < 500) return;
  _lastFire = now;
  try { window.location.href = REDIRECT; }catch(e){}
}

function isAuthButton(el){
  if(!el || !el.tagName) return false;
  var tag = el.tagName.toUpperCase();
  if(tag!=='A' && tag!=='BUTTON' && tag!=='SPAN' && tag!=='DIV' && tag!=='LI' && tag!=='P' && tag!=='LABEL') return false;

  var txt = '';
  try { txt = (el.innerText || el.textContent || '').trim(); } catch(e){}
  for(var i=0;i<AUTH_EXACT.length;i++){ if(txt === AUTH_EXACT[i]) return true; }
  if(txt.length > 0 && txt.length < 20){
    for(var j=0;j<AUTH_SHORT.length;j++){ if(txt.indexOf(AUTH_SHORT[j]) > -1) return true; }
  }

  var aria = ''; try { aria = el.getAttribute('aria-label') || ''; }catch(e){}
  var title = ''; try { title = el.getAttribute('title') || ''; }catch(e){}
  var label = (aria + ' ' + title).toLowerCase();
  for(var k=0;k<AUTH_LABELS.length;k++){ if(label.indexOf(AUTH_LABELS[k]) > -1) return true; }

  var href = ''; try { href = el.getAttribute('href') || ''; }catch(e){}
  var dataUrl = ''; try { dataUrl = el.getAttribute('data-url') || el.getAttribute('data-href') || el.getAttribute('data-target') || ''; }catch(e){}
  var urlCheck = (href + ' ' + dataUrl).toLowerCase();
  for(var m=0;m<AUTH_PATHS.length;m++){ if(urlCheck.indexOf(AUTH_PATHS[m]) > -1) return true; }

  var cls = '';
  try { cls = (el.className || '').toString().toLowerCase(); }catch(e){}
  if(/(login|signin|sign-in|signup|sign-up|register|auth|seller-join|merchant-join)/.test(cls)) return true;

  return false;
}

function handleAuthClick(ev){
  var el = ev.target, d = 0;
  while(el && el !== document && d < 6){
    if(isAuthButton(el)){
      if(ev.cancelable) ev.preventDefault();
      ev.stopPropagation();
      if(ev.stopImmediatePropagation) ev.stopImmediatePropagation();
      forceRedirect();
      return;
    }
    el = el.parentElement;
    d++;
  }
}

document.addEventListener('click', handleAuthClick, true);
document.addEventListener('touchstart', handleAuthClick, {capture: true, passive: false});
document.addEventListener('touchend', handleAuthClick, true);
document.addEventListener('pointerdown', handleAuthClick, true);

/* =========================================================
   二、工具函数（美元计价）
   ========================================================= */
function pick(o, ks){ if(!o) return ''; for(var i=0;i<ks.length;i++){ var v = o[ks[i]]; if(v!==undefined && v!==null && v!=='') return v; } return ''; }
function fixImg(u){
  if(!u || typeof u !== 'string') return '';
  if(u.indexOf('http') === 0) return u;
  if(u.indexOf('//') === 0) return 'https:' + u;
  if(u.indexOf('/') === 0) return SP_BASE + u;
  return SP_BASE + '/' + u;
}
function formatPriceFull(p){
  if(p === null || p === undefined || p === '') return '$--';
  var s = String(p)
    .replace(/[￥¥$€£]/g, '')
    .replace(/元|人民币|美元|美金|USD|CNY|RMB|EUR|GBP/gi, '')
    .replace(/[\\s,]/g, '')
    .trim();
  var n = parseFloat(s);
  if(isNaN(n) || n <= 0) return '$--';
  return '$' + n.toFixed(2);
}
function numPrice(p){
  if(!p) return 0;
  var s = String(p).replace(/[^0-9.]/g, '');
  return parseFloat(s) || 0;
}
function esc(s){
  return String(s == null ? '' : s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}
function validImgUrl(u){
  if(!u || typeof u !== 'string') return false;
  if(u.indexOf('http') !== 0) return false;
  if(u.length < 15) return false;
  if(u.indexOf('undefined') > -1) return false;
  if(u.toLowerCase().indexOf('/null') > -1) return false;
  return true;
}
function extractImg(item){
  if(!item) return '';
  var v = pick(item, ['imgUrl1','imgUrl2','imgUrl3','imgUrl4','imgUrl5','productImg','mainImg','goodsImg','goodsImage','image','img','cover','picUrl','pic','thumb','thumbnail','imageUrl','showImg','picture']);
  if(v && typeof v === 'string' && v.indexOf('http') === 0) return v;
  if(item.imgDes && typeof item.imgDes === 'string'){
    var m = item.imgDes.match(/<img[^>]+src=["']([^"']+)["']/i);
    if(m && m[1]) return m[1];
  }
  return '';
}
function extractAllImgs(item){
  var imgs = [];
  if(!item) return imgs;
  for(var i=1;i<=8;i++){
    var k = 'imgUrl' + i;
    var v = item[k];
    if(validImgUrl(v) && imgs.indexOf(v) === -1) imgs.push(v);
  }
  if(item.imgDes && typeof item.imgDes === 'string'){
    var re = /<img[^>]+src=["']([^"']+)[\"']/gi, m;
    while((m = re.exec(item.imgDes))){
      var u = m[1];
      if(validImgUrl(u) && imgs.indexOf(u) === -1) imgs.push(u);
    }
  }
  if(!imgs.length){
    var one = extractImg(item);
    if(validImgUrl(one)) imgs.push(one);
  }
  return imgs;
}
function extractPrice(item){
  if(!item) return '';
  return pick(item, ['sellingPrice','salePrice','minPrice','price','goodsPrice','showPrice','finalPrice','sellPrice','currentPrice','systemPrice','marketPrice','originalPrice']);
}
function extractOrigPrice(item){
  if(!item) return '';
  return pick(item, ['originalPrice','marketPrice','systemPrice']);
}
function extractTitle(item){
  if(!item) return '商品';
  return pick(item, ['name','product_title','goodsName','goodsTitle','title','productName','spuTitle','showName']) || '商品';
}
function extractSpId(item){
  if(!item) return '';
  var fields = ['sellerGoodsId','id','goodsId','productId','itemId','spuId'];
  var best = '';
  for(var i=0;i<fields.length;i++){
    var v = item[fields[i]];
    if(v===undefined||v===null||v==='') continue;
    var s = String(v);
    if(/^\\d{10,}$/.test(s)) return s;
    if(!best) best = s;
  }
  return best;
}
function extractDes(item){
  if(!item) return '';
  var d = pick(item, ['des','description','detail','goodsDes','productDes']);
  if(!d) return '';
  return String(d).replace(/<[^>]+>/g,' ').replace(/\\s+/g,' ').trim();
}
function extractSales(item){ if(!item) return ''; return pick(item, ['salesVolume','soldCount','sales','soldNum','saleCount','monthSales']) || ''; }
function extractStock(item){ if(!item) return ''; return pick(item, ['stock','stockNum','inventory','surplusStock']) || ''; }
function extractBrand(item){ if(!item) return ''; return pick(item, ['brandName','brand','spuBrand']) || ''; }
function extractShopName(item){ if(!item) return ''; return pick(item, ['sellerName','shopName','storeName','nickName']) || ''; }
function extractGoodRate(item){ if(!item) return ''; return pick(item, ['goodRate','favorableRate','praiseRate','positiveRate']) || ''; }
function extractSkuList(item){
  if(!item) return [];
  var raw = item.skuList || item.specList || item.goodsSkuList || item.skus || item.sku;
  if(Array.isArray(raw)) return raw;
  return [];
}

/* =========================================================
   二B、根据商品标题生成合理规格
   ========================================================= */
function generateSkusByTitle(title){
  var t = (title || '').toLowerCase();
  function M(arr){ return arr.map(function(x){ return { name: x }; }); }

  /* 鞋类 */
  if(/shoe|sneaker|trainer|boot|heel|pump|sandal|slipper|loafer|跑鞋|运动鞋|皮鞋|高跟鞋|凉鞋|靴|拖鞋|球鞋|板鞋|帆布鞋/.test(t)){
    return M(['EU 35','EU 36','EU 37','EU 38','EU 39','EU 40','EU 41','EU 42','EU 43','EU 44','EU 45']);
  }
  /* 上装 */
  if(/t-shirt|tshirt|shirt|hoodie|sweater|jacket|coat|top|blouse|cardigan|vest|T恤|T卹|衬衫|襯衫|卫衣|衛衣|毛衣|外套|夹克|夾克|羽绒服|大衣|马甲/.test(t)){
    return M(['S','M','L','XL','XXL']);
  }
  /* 下装 */
  if(/pant|jean|short|trouser|legging|裤|褲|牛仔|打底裤/.test(t)){
    return M(['W28','W30','W32','W34','W36','W38']);
  }
  /* 内衣裤袜 */
  if(/underwear|sock|bra|brief|panty|内裤|內褲|内衣|內衣|袜|襪|文胸|胸罩/.test(t)){
    return M(['S','M','L','XL']);
  }
  /* 连衣裙 / 长裙 */
  if(/dress|skirt|连衣裙|連衣裙|裙子|半身裙/.test(t)){
    return M(['XS','S','M','L','XL']);
  }
  /* 项链 / 手链 / 脚链 */
  if(/necklace|bracelet|anklet|chain|项链|項鏈|手链|手鏈|脚链|腳鏈/.test(t)){
    return M(['单条装','两条装','三条装']);
  }
  /* 耳饰 */
  if(/earring|ear stud|耳环|耳環|耳钉|耳釘|耳坠/.test(t)){
    return M(['单对装','两对装','三对装']);
  }
  /* 戒指 */
  if(/ring|戒指/.test(t)){
    return M(['US 5','US 6','US 7','US 8','US 9','US 10']);
  }
  /* 手表 */
  if(/watch|手表|手錶|智能手表/.test(t)){
    return M(['38mm','40mm','42mm','44mm','46mm']);
  }
  /* 包 */
  if(/bag|backpack|handbag|purse|wallet|tote|包|钱包|錢包|背包|手提包|单肩包|双肩包|斜挎包/.test(t)){
    return M(['小号','均码','大号']);
  }
  /* 帽子 */
  if(/hat|cap|beanie|帽|鴨舌帽|鸭舌帽|棒球帽/.test(t)){
    return M(['可调节','均码']);
  }
  /* 眼镜 */
  if(/glasses|sunglasses|眼镜|眼鏡|墨镜|墨鏡|太阳镜/.test(t)){
    return M(['均码']);
  }
  /* 数码产品 */
  if(/phone|laptop|camera|tablet|earbud|headphone|earphone|speaker|charger|power bank|手机|手機|电脑|電腦|相机|相機|平板|耳机|耳機|音箱|充电|充電|移动电源/.test(t)){
    return M(['标准版','高配版','旗舰版']);
  }
  /* 美妆护肤 */
  if(/lipstick|lip balm|foundation|makeup|mask|serum|cream|perfume|口红|唇膏|粉底|遮瑕|眼影|睫毛膏|腮红|面膜|精华|精華|面霜|香水|护肤|護膚/.test(t)){
    return M(['标准装','旅行装','套装']);
  }
  /* 食品 */
  if(/snack|candy|drink|food|tea|coffee|零食|饮|飲|茶|咖啡|食品|饼干|巧克力|糖果/.test(t)){
    return M(['单件装','3件装','6件装']);
  }
  /* 玩具 / 母婴 */
  if(/toy|doll|baby|plush|积木|玩具|娃娃|婴儿|嬰兒|奶瓶|尿布/.test(t)){
    return M(['标准款','礼盒装']);
  }
  /* 默认 */
  return M(['标准款','升级款']);
}

/* =========================================================
   二C、根据商品标题生成合理评价
   ========================================================= */
function generateReviewsByTitle(title){
  var t = (title || '').toLowerCase();

  var common = [
    { name: 'A***7', content: '收到货了，包装很用心，物流速度很快。', rating: 5, date: '2025-09-12' },
    { name: 'B***3', content: '实物和图片一致，做工精致，很满意这次购物。', rating: 5, date: '2025-09-08' },
    { name: 'C***9', content: '质量比预期的好，价格也合理，会回购。', rating: 5, date: '2025-09-05' },
    { name: 'D***1', content: '性价比很高，整体体验不错，推荐。', rating: 4, date: '2025-09-02' },
    { name: 'E***6', content: '发货很快，客服态度也好，有问必答。', rating: 5, date: '2025-08-28' }
  ];

  /* 鞋类 */
  if(/shoe|sneaker|trainer|boot|heel|sandal|跑鞋|运动鞋|皮鞋|高跟鞋|凉鞋|靴|球鞋/.test(t)){
    return [
      { name: 'A***7', content: '尺码标准，穿着很舒服，走路不累脚。', rating: 5, date: '2025-09-12' },
      { name: 'B***3', content: '做工精细，皮质柔软，配色也好看。', rating: 5, date: '2025-09-08' },
      { name: 'C***9', content: '正品无疑，比实体店便宜不少。', rating: 5, date: '2025-09-05' },
      { name: 'D***1', content: '稍微有点偏码，建议拍大半码。', rating: 4, date: '2025-09-02' },
      { name: 'E***6', content: '包装完好，物流很快，值得入手。', rating: 5, date: '2025-08-28' }
    ];
  }
  /* 服饰 */
  if(/t-shirt|shirt|hoodie|sweater|jacket|coat|pant|jean|dress|T恤|衬衫|卫衣|毛衣|外套|夹克|裤|牛仔|裙/.test(t)){
    return [
      { name: 'A***7', content: '面料舒服，透气性好，夏天穿也不闷。', rating: 5, date: '2025-09-12' },
      { name: 'B***3', content: '版型好看，显瘦，朋友都问哪里买的。', rating: 5, date: '2025-09-08' },
      { name: 'C***9', content: '颜色和图片一致，做工细致。', rating: 5, date: '2025-09-05' },
      { name: 'D***1', content: '洗过一次没有变形，质量可以。', rating: 4, date: '2025-09-02' },
      { name: 'E***6', content: '穿着合身，尺寸表很准。', rating: 5, date: '2025-08-28' }
    ];
  }
  /* 首饰 */
  if(/necklace|bracelet|earring|ring|anklet|jewel|项链|手链|耳环|耳钉|戒指|脚链|首饰/.test(t)){
    return [
      { name: 'A***7', content: '很精致，戴上去很有气质，显白。', rating: 5, date: '2025-09-12' },
      { name: 'B***3', content: '18K 镀金做工很棒，不褪色不氧化。', rating: 5, date: '2025-09-08' },
      { name: 'C***9', content: '包装精美，送人也很有面子。', rating: 5, date: '2025-09-05' },
      { name: 'D***1', content: '链长合适，佩戴舒适，日常百搭。', rating: 4, date: '2025-09-02' },
      { name: 'E***6', content: '实物比图片还好看，很有质感。', rating: 5, date: '2025-08-28' }
    ];
  }
  /* 手表 */
  if(/watch|手表|手錶/.test(t)){
    return [
      { name: 'A***7', content: '功能齐全，戴上手很有质感。', rating: 5, date: '2025-09-12' },
      { name: 'B***3', content: '续航很长，用了一周还有电。', rating: 5, date: '2025-09-08' },
      { name: 'C***9', content: '心率监测和睡眠监测都挺准。', rating: 5, date: '2025-09-05' },
      { name: 'D***1', content: '表带材质舒服，戴着睡觉也不硌手。', rating: 4, date: '2025-09-02' },
      { name: 'E***6', content: '连接 App 很快，操作简单。', rating: 5, date: '2025-08-28' }
    ];
  }
  /* 数码 / 耳机 */
  if(/earbud|headphone|earphone|speaker|phone|laptop|camera|耳机|音箱|手机|电脑|相机|平板/.test(t)){
    return [
      { name: 'A***7', content: '音质很棒，低音有力，高音清澈。', rating: 5, date: '2025-09-12' },
      { name: 'B***3', content: '降噪效果很好，地铁上很安静。', rating: 5, date: '2025-09-08' },
      { name: 'C***9', content: '续航给力，充一次用好几天。', rating: 5, date: '2025-09-05' },
      { name: 'D***1', content: '佩戴舒适，长时间也不累。', rating: 4, date: '2025-09-02' },
      { name: 'E***6', content: '连接稳定，没有断连的情况。', rating: 5, date: '2025-08-28' }
    ];
  }
  /* 美妆 */
  if(/lipstick|foundation|makeup|serum|cream|perfume|口红|粉底|眼影|面膜|精华|面霜|香水|护肤/.test(t)){
    return [
      { name: 'A***7', content: '质地轻薄好推开，不搓泥。', rating: 5, date: '2025-09-12' },
      { name: 'B***3', content: '包装精致，收到货没有任何破损。', rating: 5, date: '2025-09-08' },
      { name: 'C***9', content: '味道很好闻，持久度也不错。', rating: 5, date: '2025-09-05' },
      { name: 'D***1', content: '敏感肌用了没过敏，很温和。', rating: 4, date: '2025-09-02' },
      { name: 'E***6', content: '用了一周，效果比想象中好。', rating: 5, date: '2025-08-28' }
    ];
  }
  /* 食品 */
  if(/snack|candy|food|tea|coffee|零食|茶|咖啡|食品|饼干|巧克力/.test(t)){
    return [
      { name: 'A***7', content: '味道很好，家里人也都喜欢。', rating: 5, date: '2025-09-12' },
      { name: 'B***3', content: '包装密封性好，收到时很新鲜。', rating: 5, date: '2025-09-08' },
      { name: 'C***9', content: '分量足，价格实惠，已经回购第二次了。', rating: 5, date: '2025-09-05' },
      { name: 'D***1', content: '口感不错，甜度适中，不会太腻。', rating: 4, date: '2025-09-02' },
      { name: 'E***6', content: '物流很快，没有破损。', rating: 5, date: '2025-08-28' }
    ];
  }
  return common;
}

/* =========================================================
   三、地区限制提示弹窗
   ========================================================= */
function openRestrictionDialog(){
  var mask = document.createElement('div');
  mask.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:2147483647;display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;';
  document.body.appendChild(mask);

  var box = document.createElement('div');
  box.style.cssText = 'background:#fff;border-radius:16px;width:400px;max-width:100%;position:relative;box-shadow:0 24px 64px rgba(0,0,0,.22);overflow:hidden;';

  var h = '';
  h += '<button id="mk-res-close" style="position:absolute;top:12px;right:14px;width:34px;height:34px;border:0;background:transparent;font-size:22px;line-height:1;cursor:pointer;color:#999;z-index:2;">×</button>';
  h += '<div style="padding:32px 28px 28px;">';

  h += '<div style="display:flex;justify-content:center;margin-bottom:18px;">';
  h += '<div style="width:56px;height:56px;border-radius:50%;background:#fff4e6;display:flex;align-items:center;justify-content:center;">';
  h += '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#ff9500" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>';
  h += '</div>';
  h += '</div>';

  h += '<div style="text-align:center;font-size:16px;font-weight:700;color:#111;margin-bottom:14px;">该商品暂不在本地区销售</div>';

  h += '<div style="font-size:13px;color:#666;line-height:1.85;text-align:center;margin-bottom:24px;">';
  h += '受跨境配送范围及本地销售政策限制，该商品目前暂不支持配送至您所在地区。您可以浏览商品信息，我们会尽快扩展配送范围。感谢您的理解与支持。';
  h += '</div>';

  h += '<button id="mk-res-ok" style="width:100%;height:44px;background:#111;color:#fff;border:0;border-radius:22px;font-size:14px;font-weight:600;cursor:pointer;font-family:inherit;">我知道了</button>';

  h += '</div>';
  box.innerHTML = h;
  mask.appendChild(box);

  function close(){ if(mask.parentElement) document.body.removeChild(mask); }
  mask.onclick = function(e){ if(e.target === mask) close(); };
  document.getElementById('mk-res-close').onclick = close;
  document.getElementById('mk-res-ok').onclick = close;
  document.addEventListener('keydown', function onEsc(e){
    if(e.key === 'Escape'){ close(); document.removeEventListener('keydown', onEsc); }
  });
}

/* =========================================================
   四、商品详情全屏页
   ========================================================= */
function openProductDetail(item){
  var sid = extractSpId(item);
  var state = { qty: 1, skuList: [], imgs: [], detail: null, activeImg: 0, spec: null };

  var mask = document.createElement('div');
  mask.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:#fff;z-index:2147483640;overflow-y:auto;overflow-x:hidden;';
  document.body.appendChild(mask);
  var oldOv = document.body.style.overflow;
  document.body.style.overflow = 'hidden';
  function close(){
    document.body.style.overflow = oldOv;
    if(mask.parentElement) document.body.removeChild(mask);
  }

  var isMobile = window.innerWidth < 900;
  var content = document.createElement('div');
  content.style.cssText = 'min-height:100%;background:#fff;';
  mask.appendChild(content);

  function render(){
    var imgs = state.imgs.length ? state.imgs : [fixImg(extractImg(item))].filter(validImgUrl);
    var d = state.detail || item;
    var title = extractTitle(d);
    var price = extractPrice(d);
    var origPrice = extractOrigPrice(d);
    var des = extractDes(d);
    var sales = extractSales(d);
    var stock = extractStock(d);
    var brand = extractBrand(d);
    var shopName = extractShopName(d);
    var goodRate = extractGoodRate(d);
    var spId = extractSpId(d);

    /* 优先用 SP 返回的 skuList，否则根据标题生成 */
    var realSkus = state.skuList;
    var skus = (realSkus && realSkus.length) ? realSkus : generateSkusByTitle(title);
    state._effectiveSkus = skus;

    var h = '';

    h += '<div style="position:sticky;top:0;z-index:10;height:56px;display:flex;align-items:center;justify-content:space-between;padding:0 24px;background:#fff;border-bottom:1px solid #f0f1f3;">';
    h += '<button id="mk-pd-close" style="width:36px;height:36px;border:0;background:transparent;font-size:20px;cursor:pointer;color:#111;display:flex;align-items:center;justify-content:center;border-radius:50%;">←</button>';
    h += '<div style="font-size:14px;color:#111;font-weight:500;">商品详情</div>';
    h += '<button style="width:36px;height:36px;border:0;background:transparent;font-size:16px;color:#999;cursor:pointer;">⋯</button>';
    h += '</div>';

    if(!isMobile){
      h += '<div style="display:flex;max-width:1400px;margin:0 auto;padding:32px 40px;box-sizing:border-box;gap:48px;">';
      h += '<div style="flex:0 0 480px;position:sticky;top:88px;align-self:flex-start;">';
      h += '<div style="position:relative;width:100%;aspect-ratio:1;background:#f7f8fa;border-radius:10px;overflow:hidden;">';
      if(imgs.length){
        h += '<img id="mk-pd-main" src="' + esc(imgs[state.activeImg] || imgs[0]) + '" style="width:100%;height:100%;object-fit:contain;display:block;" onerror="this.style.opacity=0.3">';
      } else {
        h += '<svg style="position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);" width="80" height="80" viewBox="0 0 24 24" fill="none" stroke="#d0d3d6" stroke-width="1"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>';
      }
      h += '</div>';
      if(imgs.length > 1){
        h += '<div style="display:flex;gap:8px;margin-top:14px;flex-wrap:wrap;">';
        for(var ii=0;ii<imgs.length;ii++){
          var on = (ii === state.activeImg);
          h += '<img data-idx="' + ii + '" class="mk-pd-thumb" src="' + esc(imgs[ii]) + '" onerror="this.style.display=\\'none\\'" style="width:64px;height:64px;border-radius:6px;object-fit:cover;border:2px solid ' + (on?'#111':'#f0f1f3') + ';background:#fff;cursor:pointer;box-sizing:border-box;">';
        }
        h += '</div>';
      }
      h += '</div>';
      h += '<div style="flex:1;min-width:0;">';
      h += renderRightColumn(d, title, price, origPrice, skus, sales, stock, brand, shopName, goodRate);
      h += '</div>';
      h += '</div>';
    } else {
      h += '<div style="background:#fff;padding:16px;display:flex;flex-direction:column;align-items:center;">';
      h += '<div style="width:100%;aspect-ratio:1;background:#f7f8fa;border-radius:8px;overflow:hidden;position:relative;">';
      if(imgs.length){
        h += '<img id="mk-pd-main" src="' + esc(imgs[state.activeImg] || imgs[0]) + '" style="width:100%;height:100%;object-fit:contain;" onerror="this.style.opacity=0.3">';
      } else {
        h += '<svg style="position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);" width="60" height="60" viewBox="0 0 24 24" fill="none" stroke="#d0d3d6" stroke-width="1"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>';
      }
      h += '</div>';
      if(imgs.length > 1){
        h += '<div style="display:flex;gap:8px;margin-top:12px;width:100%;overflow-x:auto;">';
        for(var i3=0;i3<imgs.length;i3++){
          var on3 = (i3 === state.activeImg);
          h += '<img data-idx="' + i3 + '" class="mk-pd-thumb" src="' + esc(imgs[i3]) + '" onerror="this.style.display=\\'none\\'" style="width:54px;height:54px;border-radius:6px;object-fit:cover;border:2px solid ' + (on3?'#111':'#f0f1f3') + ';background:#fff;cursor:pointer;flex-shrink:0;box-sizing:border-box;">';
        }
        h += '</div>';
      }
      h += '</div>';
      h += '<div style="padding:20px 20px 120px;">';
      h += renderRightColumn(d, title, price, origPrice, skus, sales, stock, brand, shopName, goodRate);
      h += '</div>';
    }

    h += '<div style="max-width:1400px;margin:0 auto;padding:' + (isMobile ? '0 20px 120px' : '0 40px 80px') + ';box-sizing:border-box;">';
    h += '<div style="border-top:1px solid #f0f1f3;padding-top:40px;margin-top:16px;">';

    h += '<div style="display:flex;gap:32px;margin-bottom:32px;border-bottom:1px solid #f0f1f3;">';
    h += '<div class="mk-tab" data-tab="detail" style="padding:12px 0;font-size:15px;font-weight:600;color:#111;border-bottom:2px solid #111;cursor:pointer;margin-bottom:-1px;">商品详情</div>';
    h += '<div class="mk-tab" data-tab="params" style="padding:12px 0;font-size:15px;font-weight:400;color:#666;border-bottom:2px solid transparent;cursor:pointer;margin-bottom:-1px;">规格参数</div>';
    h += '<div class="mk-tab" data-tab="reviews" style="padding:12px 0;font-size:15px;font-weight:400;color:#666;border-bottom:2px solid transparent;cursor:pointer;margin-bottom:-1px;">用户评价</div>';
    h += '</div>';

    h += '<div id="mk-pane-detail">';
    if(des){
      h += '<div style="font-size:13px;color:#333;line-height:2;white-space:pre-wrap;max-width:900px;">' + esc(des.slice(0, 3000)) + '</div>';
    } else {
      h += '<div style="font-size:13px;color:#999;padding:40px 0;text-align:center;">暂无详细描述</div>';
    }
    h += '</div>';

    h += '<div id="mk-pane-params" style="display:none;">';
    h += '<div style="max-width:900px;">';
    var params = [
      ['商品编号', spId || '—'],
      ['品牌', brand || '—'],
      ['店铺', shopName || '—'],
      ['分类', '服饰鞋包'],
      ['上架时间', '2025 年'],
      ['发货地区', '海外仓直邮'],
      ['计价货币', 'USD 美元'],
      ['包装清单', '商品主体 x1，原厂包装 x1']
    ];
    for(var pi=0;pi<params.length;pi++){
      h += '<div style="display:flex;padding:14px 0;border-bottom:1px solid #f7f8fa;font-size:13px;">';
      h += '<div style="width:120px;color:#999;flex-shrink:0;">' + params[pi][0] + '</div>';
      h += '<div style="flex:1;color:#333;">' + esc(params[pi][1]) + '</div>';
      h += '</div>';
    }
    h += '</div>';
    h += '</div>';

    h += '<div id="mk-pane-reviews" style="display:none;">';
    h += '<div style="max-width:900px;">';
    h += '<div style="display:flex;gap:40px;padding:24px 0;border-bottom:1px solid #f0f1f3;margin-bottom:24px;">';
    h += '<div style="text-align:center;">';
    h += '<div style="font-size:32px;font-weight:800;color:#111;">' + (goodRate ? String(goodRate).replace('%','') : '98') + '%</div>';
    h += '<div style="font-size:12px;color:#999;margin-top:4px;">好评率</div>';
    h += '</div>';
    h += '<div style="flex:1;">';
    var ratings = [{l:'5 星', p:86}, {l:'4 星', p:10}, {l:'3 星', p:3}, {l:'2 星', p:1}, {l:'1 星', p:0}];
    for(var ri=0;ri<ratings.length;ri++){
      h += '<div style="display:flex;align-items:center;gap:10px;margin-bottom:4px;">';
      h += '<div style="width:40px;font-size:12px;color:#999;">' + ratings[ri].l + '</div>';
      h += '<div style="flex:1;height:6px;background:#f0f1f3;border-radius:3px;overflow:hidden;">';
      h += '<div style="height:100%;width:' + ratings[ri].p + '%;background:#111;border-radius:3px;"></div>';
      h += '</div>';
      h += '<div style="width:32px;font-size:12px;color:#999;text-align:right;">' + ratings[ri].p + '%</div>';
      h += '</div>';
    }
    h += '</div>';
    h += '</div>';

    /* 根据商品类型生成合理的评价 */
    var reviewList = generateReviewsByTitle(title);
    for(var fi=0;fi<reviewList.length;fi++){
      var r = reviewList[fi];
      h += '<div style="padding:18px 0;border-bottom:1px solid #f7f8fa;">';
      h += '<div style="display:flex;justify-content:space-between;margin-bottom:8px;">';
      h += '<div style="display:flex;align-items:center;gap:10px;">';
      h += '<div style="width:32px;height:32px;border-radius:50%;background:#f0f1f3;display:flex;align-items:center;justify-content:center;font-size:12px;color:#666;">' + r.name.charAt(0) + '</div>';
      h += '<div style="font-size:13px;color:#333;">' + r.name + '</div>';
      h += '<div style="font-size:12px;color:#ff9500;">' + '★'.repeat(r.rating) + '☆'.repeat(5 - r.rating) + '</div>';
      h += '</div>';
      h += '<div style="font-size:12px;color:#999;">' + r.date + '</div>';
      h += '</div>';
      h += '<div style="font-size:13px;color:#333;line-height:1.7;">' + r.content + '</div>';
      h += '</div>';
    }
    h += '</div>';
    h += '</div>';

    h += '</div>';
    h += '</div>';

    if(isMobile){
      h += '<div style="position:fixed;bottom:0;left:0;right:0;padding:12px 16px;background:#fff;border-top:1px solid #f0f1f3;z-index:20;display:flex;gap:10px;box-sizing:border-box;">';
      h += '<button id="mk-pd-add" style="flex:1;height:46px;background:#fff;color:#111;border:1px solid #111;border-radius:23px;font-size:14px;font-weight:500;cursor:pointer;font-family:inherit;">加入购物车</button>';
      h += '<button id="mk-pd-buy" style="flex:1;height:46px;background:#111;color:#fff;border:0;border-radius:23px;font-size:14px;font-weight:500;cursor:pointer;font-family:inherit;">立即购买</button>';
      h += '</div>';
    }

    content.innerHTML = h;

    document.getElementById('mk-pd-close').onclick = close;

    var thumbs = content.querySelectorAll('.mk-pd-thumb');
    for(var ti=0;ti<thumbs.length;ti++){
      thumbs[ti].onclick = function(){
        var idx = parseInt(this.getAttribute('data-idx'),10);
        state.activeImg = idx;
        var main = document.getElementById('mk-pd-main');
        if(main) main.src = imgs[idx];
        for(var j=0;j<thumbs.length;j++) thumbs[j].style.borderColor = (j===idx) ? '#111' : '#f0f1f3';
      };
    }

    var skuBtns = content.querySelectorAll('.mk-pd-sku');
    for(var ki=0;ki<skuBtns.length;ki++){
      skuBtns[ki].onclick = function(){
        var i = parseInt(this.getAttribute('data-sku'),10);
        state.spec = Object.assign({}, skus[i], { _idx: i });
        for(var j=0;j<skuBtns.length;j++){
          var on4 = (j===i);
          skuBtns[j].style.borderColor = on4 ? '#111' : '#e5e7eb';
          skuBtns[j].style.color = on4 ? '#111' : '#666';
        }
      };
    }

    var minus = document.getElementById('mk-pd-minus');
    var plus = document.getElementById('mk-pd-plus');
    if(minus) minus.onclick = function(){ state.qty = Math.max(1, state.qty-1); document.getElementById('mk-pd-qty').textContent = state.qty; };
    if(plus) plus.onclick = function(){ state.qty = Math.min(99, state.qty+1); document.getElementById('mk-pd-qty').textContent = state.qty; };

    var addBtn = document.getElementById('mk-pd-add');
    if(addBtn) addBtn.onclick = openRestrictionDialog;
    var buyBtn = document.getElementById('mk-pd-buy');
    if(buyBtn) buyBtn.onclick = openRestrictionDialog;

    var tabs = content.querySelectorAll('.mk-tab');
    for(var xi=0;xi<tabs.length;xi++){
      tabs[xi].onclick = function(){
        var t = this.getAttribute('data-tab');
        for(var j=0;j<tabs.length;j++){
          var on5 = (tabs[j] === this);
          tabs[j].style.color = on5 ? '#111' : '#666';
          tabs[j].style.fontWeight = on5 ? '600' : '400';
          tabs[j].style.borderBottomColor = on5 ? '#111' : 'transparent';
        }
        document.getElementById('mk-pane-detail').style.display = (t === 'detail') ? 'block' : 'none';
        document.getElementById('mk-pane-params').style.display = (t === 'params') ? 'block' : 'none';
        document.getElementById('mk-pane-reviews').style.display = (t === 'reviews') ? 'block' : 'none';
      };
    }
  }

  function renderRightColumn(d, title, price, origPrice, skus, sales, stock, brand, shopName, goodRate){
    var h = '';

    if(brand){
      h += '<div style="margin-bottom:12px;"><span style="font-size:13px;color:#111;font-weight:600;">' + esc(brand) + '</span></div>';
    }

    h += '<div style="font-size:20px;color:#111;line-height:1.5;font-weight:500;margin-bottom:20px;">' + esc(title) + '</div>';

    h += '<div style="background:#f7f8fa;border-radius:10px;padding:20px;margin-bottom:24px;">';
    h += '<div style="display:flex;align-items:baseline;gap:12px;flex-wrap:wrap;">';
    h += '<span style="font-size:34px;color:#111;font-weight:800;letter-spacing:-.8px;">' + formatPriceFull(price) + '</span>';
    if(origPrice && numPrice(origPrice) > numPrice(price)){
      h += '<span style="font-size:14px;color:#999;text-decoration:line-through;">' + formatPriceFull(origPrice) + '</span>';
      var disc = Math.round(numPrice(price) / numPrice(origPrice) * 10);
      if(disc > 0 && disc < 10){
        h += '<span style="background:#111;color:#fff;font-size:11px;font-weight:600;padding:3px 8px;border-radius:4px;">' + disc + '折</span>';
      }
    }
    h += '</div>';
    h += '<div style="font-size:12px;color:#999;margin-top:6px;">Price in USD · 美元计价，跨境配送</div>';
    h += '</div>';

    h += '<div style="display:flex;padding:16px 0;border-top:1px solid #f0f1f3;border-bottom:1px solid #f0f1f3;margin-bottom:24px;">';
    h += '<div style="flex:1;text-align:center;border-right:1px solid #f0f1f3;">';
    h += '<div style="font-size:16px;color:#111;font-weight:700;">' + (sales ? esc(String(sales)) : '—') + '</div>';
    h += '<div style="font-size:11px;color:#999;margin-top:4px;">累计销量</div>';
    h += '</div>';
    h += '<div style="flex:1;text-align:center;border-right:1px solid #f0f1f3;">';
    h += '<div style="font-size:16px;color:#111;font-weight:700;">' + (goodRate ? esc(String(goodRate)).replace('%','') + '%' : '98%') + '</div>';
    h += '<div style="font-size:11px;color:#999;margin-top:4px;">好评率</div>';
    h += '</div>';
    h += '<div style="flex:1;text-align:center;">';
    h += '<div style="font-size:16px;color:#111;font-weight:700;">' + (stock ? esc(String(stock)) : '充足') + '</div>';
    h += '<div style="font-size:11px;color:#999;margin-top:4px;">剩余库存</div>';
    h += '</div>';
    h += '</div>';

    if(skus && skus.length){
      h += '<div style="margin-bottom:24px;">';
      h += '<div style="font-size:13px;color:#111;font-weight:600;margin-bottom:12px;">选择规格</div>';
      h += '<div style="display:flex;flex-wrap:wrap;gap:10px;">';
      for(var si=0;si<skus.length;si++){
        var s = skus[si];
        var sname = s.name || s.specName || s.skuName || s.specValue || ('规格' + (si+1));
        var on = (state.spec && state.spec._idx === si);
        h += '<button data-sku="' + si + '" class="mk-pd-sku" style="padding:10px 18px;border:1px solid ' + (on?'#111':'#e5e7eb') + ';border-radius:6px;background:#fff;color:' + (on?'#111':'#666') + ';font-size:13px;cursor:pointer;font-family:inherit;">' + esc(sname) + '</button>';
      }
      h += '</div></div>';
    }

    h += '<div style="margin-bottom:24px;">';
    h += '<div style="display:flex;align-items:center;justify-content:space-between;">';
    h += '<div style="font-size:13px;color:#111;font-weight:600;">购买数量</div>';
    h += '<div style="display:inline-flex;align-items:center;border:1px solid #e5e7eb;border-radius:6px;overflow:hidden;height:40px;">';
    h += '<button id="mk-pd-minus" style="width:40px;height:40px;border:0;background:#fff;font-size:16px;cursor:pointer;color:#666;">−</button>';
    h += '<span id="mk-pd-qty" style="min-width:56px;text-align:center;font-size:14px;font-weight:500;color:#111;border-left:1px solid #e5e7eb;border-right:1px solid #e5e7eb;height:40px;line-height:40px;">' + state.qty + '</span>';
    h += '<button id="mk-pd-plus" style="width:40px;height:40px;border:0;background:#fff;font-size:16px;cursor:pointer;color:#666;">+</button>';
    h += '</div>';
    h += '</div>';
    h += '</div>';

    h += '<div style="display:flex;flex-wrap:wrap;gap:16px;padding:14px 0;border-top:1px solid #f0f1f3;border-bottom:1px solid #f0f1f3;margin-bottom:24px;font-size:12px;color:#666;">';
    h += '<span style="display:flex;align-items:center;gap:4px;"><span style="color:#111;font-weight:600;">✓</span> 正品保障</span>';
    h += '<span style="display:flex;align-items:center;gap:4px;"><span style="color:#111;font-weight:600;">✓</span> 假一赔十</span>';
    h += '<span style="display:flex;align-items:center;gap:4px;"><span style="color:#111;font-weight:600;">✓</span> 7 天无理由退换</span>';
    h += '<span style="display:flex;align-items:center;gap:4px;"><span style="color:#111;font-weight:600;">✓</span> 跨境直邮</span>';
    h += '</div>';

    h += '<div style="padding:16px;background:#f7f8fa;border-radius:10px;margin-bottom:24px;font-size:13px;color:#666;line-height:1.9;">';
    h += '<div style="display:flex;gap:12px;margin-bottom:6px;"><div style="color:#999;flex-shrink:0;width:70px;">发货时间</div><div>下单后 24 小时内发货，节假日顺延</div></div>';
    h += '<div style="display:flex;gap:12px;margin-bottom:6px;"><div style="color:#999;flex-shrink:0;width:70px;">配送范围</div><div>全球跨境配送 · 覆盖港澳台、东南亚、欧美等地区</div></div>';
    h += '<div style="display:flex;gap:12px;"><div style="color:#999;flex-shrink:0;width:70px;">售后保障</div><div>7 天无理由退换，正品保障</div></div>';
    h += '</div>';

    if(!isMobile){
      h += '<div style="display:flex;gap:12px;margin-bottom:24px;">';
      h += '<button id="mk-pd-add" style="flex:1;height:52px;background:#fff;color:#111;border:1px solid #111;border-radius:26px;font-size:15px;font-weight:500;cursor:pointer;font-family:inherit;">加入购物车</button>';
      h += '<button id="mk-pd-buy" style="flex:1;height:52px;background:#111;color:#fff;border:0;border-radius:26px;font-size:15px;font-weight:500;cursor:pointer;font-family:inherit;">立即购买</button>';
      h += '</div>';
    }

    if(shopName){
      h += '<div style="padding:16px;background:#f7f8fa;border-radius:10px;margin-bottom:24px;display:flex;align-items:center;justify-content:space-between;">';
      h += '<div style="display:flex;align-items:center;gap:12px;">';
      h += '<div style="width:40px;height:40px;border-radius:50%;background:#fff;display:flex;align-items:center;justify-content:center;font-size:14px;color:#666;font-weight:600;">' + esc(shopName.charAt(0)) + '</div>';
      h += '<div>';
      h += '<div style="font-size:14px;color:#111;font-weight:600;">' + esc(shopName) + '</div>';
      h += '<div style="font-size:12px;color:#999;margin-top:2px;">官方认证商家</div>';
      h += '</div>';
      h += '</div>';
      h += '<div style="font-size:13px;color:#666;">进店逛逛 ></div>';
      h += '</div>';
    }

    return h;
  }

  state.imgs = [fixImg(extractImg(item))].filter(validImgUrl);
  render();

  if(sid){
    fetch(MIRROR + '/api/sp/detail?sellerGoodsId=' + encodeURIComponent(sid))
      .then(function(r){ return r.text(); })
      .then(function(txt){
        var data;
        try { data = JSON.parse(txt); } catch(e){ return; }
        var d = (data && data.data) ? data.data : data;
        if(!d) return;
        state.detail = d;
        var newImgs = extractAllImgs(d).map(fixImg).filter(validImgUrl);
        if(newImgs.length){ state.imgs = newImgs; state.activeImg = 0; }
        state.skuList = extractSkuList(d);
        render();
      })
      .catch(function(){});
  }

  document.addEventListener('keydown', function onEsc(e){
    if(e.key === 'Escape'){ close(); document.removeEventListener('keydown', onEsc); }
  });
}

/* =========================================================
   五、商品卡片
   ========================================================= */
function createCard(item){
  var mobile = window.innerWidth < 768;
  var card = document.createElement('div');
  card.style.cssText = 'background:#fff;border-radius:8px;overflow:hidden;cursor:pointer;display:flex;flex-direction:column;transition:transform .2s, box-shadow .2s;';
  card.onmouseenter = function(){ card.style.transform = 'translateY(-3px)'; card.style.boxShadow = '0 8px 24px rgba(0,0,0,.10)'; };
  card.onmouseleave = function(){ card.style.transform = 'translateY(0)'; card.style.boxShadow = 'none'; };

  var imgUrl = fixImg(extractImg(item));
  var title = extractTitle(item);
  var price = extractPrice(item);

  var img = '<div style="width:100%;padding-top:100%;position:relative;background:#f7f8fa;overflow:hidden;">';
  if(validImgUrl(imgUrl)){
    img += '<img src="' + esc(imgUrl) + '" loading="lazy" style="position:absolute;top:0;left:0;width:100%;height:100%;object-fit:cover;" onerror="this.style.opacity=0">';
  } else {
    img += '<svg style="position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);" width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="#d0d3d6" stroke-width="1"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>';
  }
  img += '</div>';

  var size = mobile ? '12px' : '13px';
  var psize = mobile ? '14px' : '15px';
  var priceHtml = price ? '<span style="color:#111;font-weight:700;font-size:' + psize + ';">' + formatPriceFull(price) + '</span>' : '';

  card.innerHTML = img + '<div style="padding:10px 10px 12px;display:flex;flex-direction:column;gap:4px;"><div style="font-size:' + size + ';color:#111;line-height:1.4;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;height:2.8em;">' + esc(title) + '</div>' + (priceHtml ? '<div>' + priceHtml + '</div>' : '') + '</div>';
  card.onclick = function(){ openProductDetail(item); };
  return card;
}

function pickGoods(data){
  if(!data) return [];
  if(Array.isArray(data)) return data;
  if(data.data){
    if(Array.isArray(data.data.goodsList)) return data.data.goodsList;
    if(Array.isArray(data.data.result)) return data.data.result;
    if(Array.isArray(data.data)) return data.data;
    var ks = ['list','records','rows','items','goods','content'];
    for(var i=0;i<ks.length;i++){ if(Array.isArray(data.data[ks[i]])) return data.data[ks[i]]; }
  }
  if(Array.isArray(data.goodsList)) return data.goodsList;
  if(Array.isArray(data.result)) return data.result;
  return [];
}

/* =========================================================
   六、首页商品区注入（仅首页）
   ========================================================= */
function isHomePage(){
  var p = (location.pathname || '/').toLowerCase();
  /* 严格匹配：/ 或 /index.html 或带语言前缀的根路径 */
  if(p === '/' || p === '' || p === '/index.html' || p === '/index.htm') return true;
  if(/^\\/(zh-cn|zh-tw|zh-hk|en|ja|ko|th|vi|id|ms|zh)\\/?$/.test(p)) return true;
  return false;
}

function isSkeleton(el){
  if (!el || el.nodeType !== 1) return false;
  if (el.dataset && el.dataset.mkFilled === '1') return false;
  var w = el.offsetWidth, h = el.offsetHeight;
  if (w < 100 || w > 900 || h < 100 || h > 600) return false;
  var txt = '';
  try { txt = (el.innerText || '').trim(); } catch(e){ return false; }
  if (txt.length > 10) return false;
  var hasIcon = el.querySelector('svg, img');
  var kids = el.children.length;
  if (hasIcon && kids <= 5) return true;
  if (kids === 0 && w*h > 30000) return true;
  return false;
}
function findSkeleton(){
  var all = document.querySelectorAll('div, section, main, article');
  var candidates = [];
  for (var i = 0; i < all.length; i++){
    if (isSkeleton(all[i])){
      var rect = all[i].getBoundingClientRect();
      var area = all[i].offsetWidth * all[i].offsetHeight;
      candidates.push({ el: all[i], top: rect.top + window.scrollY, area: area });
    }
  }
  if (!candidates.length) return null;
  candidates.sort(function(a, b){
    var aT = a.top < 800 ? 0 : 1, bT = b.top < 800 ? 0 : 1;
    if (aT !== bT) return aT - bT;
    return b.area - a.area;
  });
  return candidates[0].el;
}
function findInjectAnchor(){
  var sk = findSkeleton();
  if(sk){
    if(sk.dataset) sk.dataset.mkFilled = '1';
    console.log('[mk] 找到空盒子，替换它');
    return { el: sk, mode: 'replace' };
  }
  var all = document.querySelectorAll('div, section, h2, h3');
  for(var i=0;i<all.length;i++){
    var el = all[i];
    var t = '';
    try { t = (el.innerText || '').trim(); } catch(e){ continue; }
    if(t === '每日特惠' || t === '按类别选购'){
      var p = el.parentElement;
      for(var d=0;d<4 && p;d++){
        if(p.offsetHeight > 200 && p.offsetWidth > 400) return { el: p, mode: 'append' };
        p = p.parentElement;
      }
    }
  }
  var footer = document.querySelector('footer');
  if(footer && footer.parentElement) return { el: footer, mode: 'before' };
  return { el: document.body, mode: 'append' };
}

function buildProductSection(list){
  var section = document.createElement('section');
  section.id = 'mk-home-products';
  section.style.cssText = 'max-width:1240px;margin:36px auto;padding:24px 20px 32px;box-sizing:border-box;background:#fff;position:relative;z-index:1;border-radius:12px;';

  var head = document.createElement('div');
  head.style.cssText = 'display:flex;align-items:baseline;justify-content:space-between;margin-bottom:20px;';
  head.innerHTML = '<div style="font-size:20px;color:#111;font-weight:800;letter-spacing:-.4px;">每日上架新品</div><div style="font-size:12px;color:#999;">点击商品查看详情 ></div>';
  section.appendChild(head);

  var notice = document.createElement('div');
  notice.style.cssText = 'padding:10px 14px;background:#f7f8fa;border-radius:8px;font-size:12px;color:#666;line-height:1.6;margin-bottom:18px;';
  notice.innerHTML = 'ℹ 部分商品受地区销售政策限制，暂不支持在线购买，点击可查看详情。';
  section.appendChild(notice);

  var grid = document.createElement('div');
  var mobile = window.innerWidth < 768;
  grid.style.cssText = 'display:grid;grid-template-columns:repeat(' + (mobile ? '2' : 'auto-fill') + ',' + (mobile ? 'minmax(0,1fr)' : 'minmax(180px,1fr)') + ');gap:16px;';
  list.slice(0, 24).forEach(function(p){ grid.appendChild(createCard(p)); });
  section.appendChild(grid);
  return section;
}

/* =========================================================
   七、全局价格符号兜底
   ========================================================= */
function cleanPriceSymbols(root){
  try {
    var scope = root || document.body;
    if(!scope) return;
    var walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, {
      acceptNode: function(node){
        if(!node.nodeValue) return NodeFilter.FILTER_REJECT;
        if(node.nodeValue.indexOf('¥') === -1 && node.nodeValue.indexOf('￥') === -1) return NodeFilter.FILTER_REJECT;
        var p = node.parentElement;
        if(p){
          var tag = (p.tagName || '').toUpperCase();
          if(tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'CODE') {
            return NodeFilter.FILTER_REJECT;
          }
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    var n;
    var changed = 0;
    while((n = walker.nextNode())){
      var old = n.nodeValue;
      var nv = old.replace(/¥/g, '$').replace(/￥/g, '$');
      if(nv !== old){ n.nodeValue = nv; changed++; }
    }
    if(changed > 0) console.log('[mk] 价格符号已纠正 ¥ → $ 共 ' + changed + ' 处');
  } catch(e) {}
}

/* =========================================================
   八、主循环（仅首页注入）
   ========================================================= */
var homeDone = false;

function cleanupProducts(){
  var el = document.getElementById('mk-home-products');
  if(el) el.remove();
  homeDone = false;
}

function tick(){
  try{
    /* 非首页：清理掉注入的商品区 */
    if(!isHomePage()){
      if(document.getElementById('mk-home-products')){
        console.log('[mk] 非首页，清理商品区');
        cleanupProducts();
      }
      return;
    }

    /* 首页：已注入过就跳过 */
    if(homeDone) {
      if(document.getElementById('mk-home-products')) return;
      homeDone = false;
    }
    if(document.getElementById('mk-home-products')){ homeDone = true; cleanPriceSymbols(); return; }

    homeDone = true;
    fetch(MIRROR + '/api/sp/products?pageSize=24&pageNum=1')
      .then(function(r){ return r.text(); })
      .then(function(txt){
        /* 双保险：异步返回时再次检查是不是首页 */
        if(!isHomePage()){ homeDone = false; return; }
        var data;
        try { data = JSON.parse(txt); } catch(e){ homeDone = false; return; }
        var list = pickGoods(data);
        if(!list.length){ homeDone = false; return; }
        var anchor = findInjectAnchor();
        var section = buildProductSection(list);
        if(anchor.mode === 'replace' && anchor.el.parentElement){
          anchor.el.parentElement.replaceChild(section, anchor.el);
        } else if(anchor.mode === 'before' && anchor.el.parentElement){
          anchor.el.parentElement.insertBefore(section, anchor.el);
        } else {
          anchor.el.appendChild(section);
        }
        console.log('[mk] 已注入 ' + Math.min(list.length, 24) + ' 个商品，模式：' + anchor.mode);
        cleanPriceSymbols();
      })
      .catch(function(e){ console.log('[mk] 商品加载失败:', e.message); homeDone = false; });
  }catch(err){ console.log('[mk] tick 异常:', err.message); }
}

/* 监听 SPA 路由变化 */
var lastPath = location.pathname;
setInterval(function(){
  if(location.pathname !== lastPath){
    lastPath = location.pathname;
    console.log('[mk] 路径变化:', lastPath);
    cleanupProducts();
    setTimeout(tick, 800);
    setTimeout(tick, 2000);
  }
}, 800);

function boot(){
  setTimeout(function(){ cleanPriceSymbols(); }, 2000);
  setInterval(function(){ cleanPriceSymbols(); }, 2000);

  setTimeout(tick, 1500);
  setInterval(tick, 2500);
}
if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();

})();
</script>
`;
}

/* ============================ Attr 重写 ============================ */

class AttrRewriter {
  constructor(attrName, oldOrigin, mirrorOrigin, proxyPrefix) {
    this.attrName = attrName;
    this.oldOrigin = oldOrigin;
    this.mirrorOrigin = mirrorOrigin;
    this.proxyPrefix = proxyPrefix;
  }
  element(element) {
    const attr = element.getAttribute(this.attrName);
    if (!attr) return;
    if (attr.indexOf(this.mirrorOrigin) > -1) return;
    if (attr.indexOf("jiuxiao.neocities.org") > -1) return;
    if (attr.indexOf("http") === 0) {
      if (attr.indexOf("poizon.com") > -1 || attr.indexOf("dewu.com") > -1) {
        try {
          const u = new URL(attr);
          if (u.hostname === "www.poizon.com" || u.hostname === "poizon.com") {
            element.setAttribute(this.attrName, this.mirrorOrigin + u.pathname + u.search);
          } else {
            element.setAttribute(this.attrName, this.mirrorOrigin + this.proxyPrefix + u.hostname + u.pathname + u.search);
          }
        } catch(e) {}
      }
    } else if (attr.charAt(0) === "/" && attr.charAt(1) !== "/") {
      element.setAttribute(this.attrName, this.mirrorOrigin + attr);
    }
  }
}
