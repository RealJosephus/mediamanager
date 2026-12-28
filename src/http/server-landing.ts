import { createHash } from 'node:crypto';
import { BinaryResult } from './binary-result.js';

const messages = [
  ["en","Finish setting up your server","Your server is ready","Open Media library in MediaManager Client and choose Add source. Enter this address.","Choose Set up server to review media folders and create the administrator on your trusted network.","Sign in with your server account. For migration instructions, choose Create or migrate a server before signing in.","Server URL","Copy","Copied","Address selected. Copy it manually.","Open web client"],
  ["zh-CN","完成服务器设置","服务器已就绪","在 MediaManager 客户端打开“媒体库”，选择“添加来源”，输入此地址。","在可信网络内选择“设置服务器”，确认媒体文件夹并创建管理员账号。","使用服务器账号登录。如需迁移，请在登录前选择“创建或迁移服务器”。","服务器地址","复制","已复制","已选中地址，请手动复制。","打开网页客户端"],
  ["zh-TW","完成伺服器設定","伺服器已就緒","在 MediaManager 用戶端開啟「媒體庫」，選擇「新增來源」，輸入此位址。","在可信任的網路中選擇「設定伺服器」，確認媒體資料夾並建立管理員帳號。","使用伺服器帳號登入。如需遷移，請在登入前選擇「建立或遷移伺服器」。","伺服器位址","複製","已複製","已選取位址，請手動複製。","開啟網頁用戶端"],
  ["zh-HK","完成伺服器設定","伺服器已就緒","在 MediaManager 客戶端開啟「媒體庫」，選擇「添加來源」，輸入此地址。","在可信任的網絡中選擇「設定伺服器」，確認媒體資料夾並建立管理員帳戶。","使用伺服器帳戶登入。如需遷移，請在登入前選擇「建立或遷移伺服器」。","伺服器地址","複製","已複製","已選取地址，請手動複製。","開啟網頁客戶端"],
  ["de","Servereinrichtung abschließen","Dein Server ist bereit","Öffne die Mediathek in MediaManager Client, wähle „Quelle hinzufügen“ und gib diese Adresse ein.","Wähle im vertrauenswürdigen Netzwerk „Server einrichten“. Prüfe die Medienordner und erstelle das Administratorkonto.","Melde dich mit deinem Serverkonto an. Für eine Migration wähle vor der Anmeldung „Server erstellen oder umziehen“.","Serveradresse","Kopieren","Kopiert","Adresse ausgewählt. Kopiere sie manuell.","Webclient öffnen"],
  ["es","Termina de configurar tu servidor","Tu servidor está listo","Abre la biblioteca multimedia de MediaManager Client, elige «Añadir fuente» e introduce esta dirección.","Elige «Configurar servidor» en una red de confianza para revisar las carpetas y crear la cuenta de administrador.","Inicia sesión con tu cuenta del servidor. Para ver las instrucciones de migración, elige antes «Crear o migrar un servidor».","Dirección del servidor","Copiar","Copiada","Dirección seleccionada. Cópiala manualmente.","Abrir el cliente web"],
  ["fr","Terminer la configuration","Votre serveur est prêt","Ouvrez la médiathèque de MediaManager Client, choisissez « Ajouter une source » et saisissez cette adresse.","Sur un réseau de confiance, choisissez « Configurer le serveur », vérifiez les dossiers et créez le compte administrateur.","Connectez-vous avec votre compte serveur. Pour une migration, choisissez « Créer ou migrer un serveur » avant de vous connecter.","Adresse du serveur","Copier","Copiée","Adresse sélectionnée. Copiez-la manuellement.","Ouvrir le client web"],
  ["ja","サーバーの設定を完了","サーバーの準備ができました","MediaManager クライアントでメディアライブラリを開き、「ソースを追加」を選んでこのアドレスを入力します。","信頼できるネットワークで「サーバーを設定」を選び、メディアフォルダーを確認して管理者を作成します。","サーバーのアカウントでサインインします。移行手順はサインイン前に「サーバーの作成と移行」を選ぶと表示されます。","サーバーのアドレス","コピー","コピーしました","選択したアドレスを手動でコピーしてください。","ウェブクライアントを開く"],
  ["ko","서버 설정 완료하기","서버가 준비되었습니다","MediaManager 클라이언트에서 미디어 라이브러리를 열고 ‘소스 추가’를 선택한 다음 이 주소를 입력하세요.","신뢰하는 네트워크에서 ‘서버 설정’을 선택하고 미디어 폴더를 확인한 후 관리자 계정을 만드세요.","서버 계정으로 로그인하세요. 이전 방법은 로그인 전에 ‘서버 만들기 또는 이전’을 선택하면 확인할 수 있습니다.","서버 주소","복사","복사됨","주소가 선택되었습니다. 직접 복사하세요.","웹 클라이언트 열기"],
  ["ar","إكمال إعداد الخادم","خادمك جاهز","افتح مكتبة الوسائط في تطبيق MediaManager واختر «إضافة مصدر» وأدخل هذا العنوان.","على شبكة موثوقة اختر «إعداد الخادم» وراجع مجلدات الوسائط وأنشئ حساب المسؤول.","سجّل الدخول بحسابك على الخادم. لعرض خطوات الترحيل اختر «إنشاء خادم أو ترحيله» قبل تسجيل الدخول.","عنوان الخادم","نسخ","تم النسخ","تم تحديد العنوان. انسخه يدويًا.","فتح تطبيق الويب"],
  ["he","השלמת הגדרת השרת","השרת מוכן","פתחו את ספריית המדיה ביישום MediaManager, בחרו ״הוספת מקור״ והזינו את הכתובת הזו.","ברשת מהימנה בחרו ״הגדרת השרת״, בדקו את תיקיות המדיה וצרו חשבון מנהל.","היכנסו עם חשבון השרת. להוראות העברה בחרו ״יצירה או העברה של שרת״ לפני הכניסה.","כתובת השרת","העתקה","הכתובת הועתקה","הכתובת נבחרה. יש להעתיק אותה ידנית.","פתיחת יישום האינטרנט"],
] as const;

function translation(culture: string) {
  const language = culture.toLowerCase();
  const key = language.startsWith('zh') ? /^zh-(?:hk|mo)/u.test(language) ? 'zh-HK'
    : /^zh-(?:tw|hant)/u.test(language) ? 'zh-TW' : 'zh-CN' : language.split('-')[0];
  return messages.find(row => row[0] === key) ?? messages[0];
}

const css = `
:root{color-scheme:light dark;--paper:#f4f6fb;--card:white;--ink:#172132;--quiet:#475467;--edge:#d8e0ea;--accent:#1859ae;--on:#fff}
@media(prefers-color-scheme:dark){:root{--paper:#0e131a;--card:#19212c;--ink:#eff5ff;--quiet:#bbc8da;--edge:#344052;--accent:#99c6ff;--on:#0a1c33}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;min-height:100dvh;padding:clamp(12px,4vw,36px);display:grid;place-items:center;
background:var(--paper);color:var(--ink);font:16px/1.6 system-ui,sans-serif}
main{width:min(100%,36rem);min-width:0;padding:clamp(18px,5vw,36px);background:var(--card);border:1px solid var(--edge);border-radius:24px;overflow-wrap:anywhere}
header{display:flex;align-items:center;gap:12px;font-weight:650;color:var(--accent)}
h1{font-size:clamp(1.5rem,5vw,2rem);line-height:1.2;letter-spacing:-.02em;margin:28px 0 12px}
p{margin:0 0 24px;color:var(--quiet)}p:last-child{margin:0}
label{display:block;font-size:.875rem;font-weight:600;margin-bottom:6px}
.row{display:flex;flex-wrap:wrap;gap:8px}
input,button,a{border-radius:10px;font:inherit;min-height:46px;padding:10px 14px}
input{min-width:0;width:100%;flex:1 1 14rem;color:inherit;background:var(--paper);border:1px solid var(--edge)}
button,a{border:0;font-weight:600;background:var(--accent);color:var(--on);cursor:pointer}
a{display:inline-block;text-decoration:none;margin-top:20px}
output{display:block;font-size:.875rem;color:var(--quiet);min-height:28px}
`;

// Use only the origin and base path in the browser. Never interpolate a Host,
// forwarded header, query parameter or client credential into this document.
const script = String.raw`
const box = document.getElementById('server');
const origin = location.origin;
let path = location.pathname.replace(/\/web(?:\/index\.html)?\/?$/i, '');
if (box.dataset.alias === 'yes') path = path.slice(0, path.lastIndexOf('/'));
box.value = origin + path;
const link = document.getElementById('invite');
if (link) link.hash = 'add-source=' + encodeURIComponent(box.value);
document.getElementById('address').hidden = false;
document.getElementById('copy').addEventListener('click', async () => {
  const status = document.getElementById('result');
  try {
    await navigator.clipboard.writeText(box.value);
    status.textContent = status.dataset.copied;
  } catch {
    box.focus();
    box.select();
    status.textContent = status.dataset.selected;
  }
});
`;
const integrity = (value: string) => "'sha256-" + createHash('sha256').update(value.replaceAll('\r\n', '\n')).digest('base64') + "'";
const security = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; style-src "
  + integrity(css) + '; script-src ' + integrity(script);

export function serverLanding(culture: string, ready: boolean, alias: boolean, client: boolean, invitation?: URL) {
  const [language, setup, connected, start, create, signIn, label, copy, copied, selected, open] = translation(culture);
  const title = ready ? connected : setup;
  const href = invitation?.href.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') ?? './';
  const html = `<!doctype html>
<html lang="${language}" dir="${language === 'he' || language === 'ar' ? 'rtl' : 'ltr'}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · MediaManager</title><style>${css}</style></head>
<body><main data-state="${ready ? 'ready' : 'setup'}">
<header><svg aria-hidden="true" width="32" height="32" viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="2">
<rect x="2" y="4" width="28" height="24" rx="6"/><path d="M13 11l8 5-8 5z" fill="currentColor" stroke-linejoin="round"/></svg>MediaManager</header>
<h1>${title}</h1><p>${start}</p>
<div id="address" hidden><label for="server">${label}</label>
<div class="row"><input id="server" dir="ltr" spellcheck="false" readonly data-alias="${alias ? 'yes' : 'no'}">
<button id="copy" type="button">${copy}</button></div>
<output id="result" aria-live="polite" data-copied="${copied}" data-selected="${selected}"></output></div>
<p>${ready ? signIn : create}</p>${client ? '<a ' + (invitation ? 'id="invite" ' : '') + 'href="' + href + '" rel="noreferrer">' + open + '</a>' : ''}
</main><script>${script}</script></body></html>`;
  return BinaryResult.bytes(Buffer.from(html), 'text/html; charset=utf-8', { headers: {
    'Content-Security-Policy': security, 'Content-Language': language, 'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
  } });
}
